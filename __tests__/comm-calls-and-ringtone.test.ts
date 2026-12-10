import crypto from "crypto";
import mongoose from "mongoose";
import bcrypt from "bcryptjs";
import { NextRequest } from "next/server";
import dbConnect from "@/lib/db";
import User from "@/models/User";
import UserBlock from "@/models/UserBlock";
import ChatConversation from "@/models/ChatConversation";
import ChatMessage from "@/models/ChatMessage";
import CallSession from "@/models/CallSession";
import Workspace from "@/models/Workspace";
import WorkspaceMembership from "@/models/WorkspaceMembership";
import { clearCommRateLimitsForTests } from "@/lib/comm/rate-limit";
import {
  clearRealtimeHubForTests,
  getActiveCallRoom,
  leaveCallRoom,
  touchUserPresence,
} from "@/lib/comm/realtime-hub";
import {
  deriveCallStatusInfo,
  formatCallDuration,
} from "@/lib/comm/call-status";
import { registerSSEClient } from "@/lib/notifications/sse-service";
import { getCommAuthSession } from "@/lib/comm/auth-helper";
import { getFreeIceServers, WebRTCMeshManager } from "@/lib/comm/webrtc-engine";
import { serializeMessages } from "@/lib/comm/server-helpers";

const mockSendPushNotification = jest.fn().mockResolvedValue(null);
jest.mock("@/lib/notifications/firebase-server", () => ({
  sendPushNotification: (...args: unknown[]) => mockSendPushNotification(...args),
}));

const mockGetServerSession = jest.fn();
jest.mock("next-auth", () => ({
  getServerSession: () => mockGetServerSession(),
}));

const mockDeleteAttachments = jest.fn().mockResolvedValue({ success: true });
const mockGetSignedUrl = jest
  .fn()
  .mockResolvedValue({ success: true, url: "https://signed.cloudinary.test/ringtone.mp3" });
jest.mock("@/actions/cloudinary.actions", () => ({
  deleteAttachments: (...args: unknown[]) => mockDeleteAttachments(...args),
  getSignedUrl: (...args: unknown[]) => mockGetSignedUrl(...args),
}));

const mockCloudinaryUploadStream = jest.fn();
const mockCloudinaryDestroy = jest.fn();
jest.mock("cloudinary", () => ({
  v2: {
    config: jest.fn(),
    uploader: {
      upload_stream: (...args: unknown[]) => mockCloudinaryUploadStream(...args),
      destroy: (...args: unknown[]) => mockCloudinaryDestroy(...args),
    },
  },
}));

jest.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
}));

import { GET as getAsset } from "@/app/api/assets/[...publicId]/route";
import {
  GET as getConversations,
  POST as createConversation,
} from "@/app/api/comm/conversations/route";
import { PATCH as patchConversation } from "@/app/api/comm/conversations/[id]/route";
import { GET as getCalls, POST as createCall } from "@/app/api/comm/calls/route";
import {
  GET as getCallDetails,
  POST as callAction,
} from "@/app/api/comm/calls/[callId]/route";
import {
  GET as getCallSignals,
  POST as sendCallSignal,
} from "@/app/api/comm/calls/[callId]/signal/route";
import { GET as getIceConfig } from "@/app/api/comm/ice-config/route";
import { PATCH as patchCommPrefs } from "@/app/api/comm/preferences/route";
import {
  POST as uploadRingtone,
  DELETE as deleteRingtone,
} from "@/app/api/comm/ringtone-upload/route";
import {
  isValidRingtoneFile,
  MAX_RINGTONE_BYTES,
} from "@/lib/comm/ringtone-validation";
import {
  GET as getMobileAuth,
  POST as postMobileAuth,
} from "@/app/api/comm/mobile-auth/route";

interface TestUser {
  _id: mongoose.Types.ObjectId;
  name: string;
  email: string;
}

interface SseSpy {
  frames: string[];
  events: Array<Record<string, unknown>>;
  clear: () => void;
  cleanup: () => void;
}

function setSessionUser(user: TestUser | null) {
  if (!user) {
    mockGetServerSession.mockResolvedValue(null);
    return;
  }
  mockGetServerSession.mockResolvedValue({
    user: { id: user._id.toString(), name: user.name, email: user.email },
  });
}

function makeJsonReq(
  url: string,
  method: string,
  body?: unknown,
  headers: Record<string, string> = {}
) {
  return new NextRequest(url, {
    method,
    headers: { "Content-Type": "application/json", ...headers },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

function registerSseSpy(userId: string): SseSpy {
  const frames: string[] = [];
  const events: Array<Record<string, unknown>> = [];
  const controller = {
    close: jest.fn(),
    enqueue: jest.fn((chunk: Uint8Array) => {
      const text = Buffer.from(chunk).toString("utf8");
      frames.push(text);
      for (const line of text.split("\n")) {
        if (line.startsWith("data: ")) {
          try {
            const parsed = JSON.parse(line.slice(6)) as Record<string, unknown>;
            events.push(parsed);
          } catch {
            // ignore non-json frames
          }
        }
      }
    }),
  };

  const cleanup = registerSSEClient(
    userId,
    controller as unknown as ReadableStreamDefaultController
  );

  // Clear initial "connected" frame
  frames.length = 0;
  events.length = 0;

  return {
    frames,
    events,
    clear: () => {
      frames.length = 0;
      events.length = 0;
    },
    cleanup,
  };
}

describe("Comm Calls, Hangup, 1-Click Join, Direct vs Professional Meet, Custom Ringtones & Mobile Auth", () => {
  let alice: TestUser;
  let bob: TestUser;
  let charlie: TestUser;
  let uploadCounter = 0;
  const activeSseCleanups: Array<() => void> = [];

  function trackSseSpy(userId: string): SseSpy {
    const spy = registerSseSpy(userId);
    activeSseCleanups.push(spy.cleanup);
    return spy;
  }

  async function createAcceptedDirectConversation(initiator: TestUser, recipient: TestUser) {
    setSessionUser(initiator);
    const dmRes = await createConversation(
      makeJsonReq("http://localhost/api/comm/conversations", "POST", {
        type: "direct",
        targetUserId: recipient._id.toString(),
      })
    );
    expect(dmRes.status).toBe(201);
    const dmJson = await dmRes.json();

    if (dmJson.conversation.requestStatus === "pending") {
      setSessionUser(recipient);
      const acceptRes = await patchConversation(
        makeJsonReq(
          `http://localhost/api/comm/conversations/${dmJson.conversation.id}`,
          "PATCH",
          { requestAction: "accept" }
        ),
        { params: Promise.resolve({ id: dmJson.conversation.id }) }
      );
      expect(acceptRes.status).toBe(200);
    }

    return dmJson.conversation.id as string;
  }

  beforeAll(async () => {
    if (!process.env.NEXTAUTH_SECRET) {
      process.env.NEXTAUTH_SECRET = "manageo-calls-ringtone-test-secret-2026";
    }
    await dbConnect();
  });

  beforeEach(async () => {
    clearRealtimeHubForTests();
    clearCommRateLimitsForTests();
    while (activeSseCleanups.length > 0) {
      const fn = activeSseCleanups.pop();
      fn?.();
    }

    uploadCounter = 0;
    mockGetServerSession.mockReset();
    mockDeleteAttachments.mockClear();
    mockGetSignedUrl.mockReset().mockResolvedValue({
      success: true,
      url: "https://signed.cloudinary.test/ringtone.mp3",
    });

    mockCloudinaryDestroy.mockReset().mockResolvedValue({ result: "ok" });
    mockCloudinaryUploadStream.mockReset().mockImplementation(
      (
        _options: unknown,
        cb: (
          err: Error | null,
          result?: { secure_url: string; public_id: string }
        ) => void
      ) => {
        uploadCounter += 1;
        const publicId = `manageo/ringtones/custom-tone-${uploadCounter}`;
        return {
          end: () => {
            cb(null, {
              secure_url: `https://res.cloudinary.test/video/authenticated/v1/${publicId}.mp3`,
              public_id: publicId,
            });
          },
        };
      }
    );

    await Promise.all([
      User.deleteMany({}),
      UserBlock.deleteMany({}),
      ChatConversation.deleteMany({}),
      ChatMessage.deleteMany({}),
      CallSession.deleteMany({}),
      Workspace.deleteMany({}),
      WorkspaceMembership.deleteMany({}),
    ]);

    const alicePasswordHash = await bcrypt.hash("AlicePass!2026", 10);
    const created = await User.create([
      {
        name: "Alice Rahman",
        email: "alice@manageo.test",
        passwordHash: alicePasswordHash,
      },
      { name: "Bob Karim", email: "bob@manageo.test", passwordHash: "hashed-bob" },
      { name: "Charlie Hasan", email: "charlie@manageo.test", passwordHash: "hashed-charlie" },
    ]);

    alice = { _id: created[0]._id, name: created[0].name, email: created[0].email };
    bob = { _id: created[1]._id, name: created[1].name, email: created[1].email };
    charlie = { _id: created[2]._id, name: created[2].name, email: created[2].email };
  });

  afterAll(async () => {
    while (activeSseCleanups.length > 0) {
      const fn = activeSseCleanups.pop();
      fn?.();
    }
    clearRealtimeHubForTests();
    clearCommRateLimitsForTests();
    if (mongoose.connection.readyState !== 0) {
      await mongoose.connection.close();
    }
  });

  describe("1. 1-on-1 Hangup (Ringing & Active) + DB-Fallback Hangup", () => {
    it("Scenario A: host cancelling a ringing 1-on-1 call marks CallSession missed, updates linked chat message, and emits call:ended to peer", async () => {
      const convId = await createAcceptedDirectConversation(alice, bob);
      const bobSse = trackSseSpy(bob._id.toString());

      setSessionUser(alice);
      const startRes = await createCall(
        makeJsonReq("http://localhost/api/comm/calls", "POST", {
          conversationId: convId,
          mode: "video",
        })
      );
      expect(startRes.status).toBe(201);
      const { call } = await startRes.json();
      expect(call.status).toBe("ringing");
      expect(call.callCategory).toBe("direct");

      // Bob receives call:incoming SSE frame
      expect(
        bobSse.events.some(
          (ev) => ev.type === "call:incoming" && (ev.call as { callId?: string })?.callId === call.callId
        )
      ).toBe(true);

      // Verify leaveCallRoom semantics directly on a temporary room as well as via API
      bobSse.clear();
      setSessionUser(alice);
      const leaveRes = await callAction(
        makeJsonReq(`http://localhost/api/comm/calls/${call.callId}`, "POST", {
          action: "leave",
        }),
        { params: Promise.resolve({ callId: call.callId }) }
      );
      expect(leaveRes.status).toBe(200);
      const leaveJson = await leaveRes.json();
      expect(leaveJson).toEqual({ left: true, ended: true });

      // Room removed from memory
      expect(getActiveCallRoom(call.callId)).toBeNull();

      // DB CallSession updated to missed
      const dbCall = await CallSession.findById(call.callId).lean();
      expect(dbCall?.status).toBe("missed");
      expect(dbCall?.durationSeconds).toBe(0);
      expect(dbCall?.endedAt).toBeTruthy();

      // Linked chat call message updated to missed
      const linkedMsg = await ChatMessage.findOne({ "callMetadata.callId": call.callId }).lean();
      expect(linkedMsg?.callMetadata?.status).toBe("missed");

      // Bob receives call:ended SSE frame & chat:message_updated
      expect(
        bobSse.frames.some((f) => f.includes('"type":"call:ended"'))
      ).toBe(true);
      expect(
        bobSse.events.some(
          (ev) =>
            ev.type === "call:ended" &&
            ev.callId === call.callId &&
            ev.reason === "missed"
        )
      ).toBe(true);
      expect(
        bobSse.events.some(
          (ev) =>
            ev.type === "chat:message_updated" &&
            (ev.message as { callMetadata?: { status?: string } })?.callMetadata?.status === "missed"
        )
      ).toBe(true);
    });

    it("Scenario B: 1-click accept transitions 1-on-1 call to active, and peer leave immediately ends room & notifies host", async () => {
      const convId = await createAcceptedDirectConversation(alice, bob);
      const aliceSse = trackSseSpy(alice._id.toString());
      const bobSse = trackSseSpy(bob._id.toString());

      setSessionUser(alice);
      const startRes = await createCall(
        makeJsonReq("http://localhost/api/comm/calls", "POST", {
          conversationId: convId,
          mode: "audio",
        })
      );
      expect(startRes.status).toBe(201);
      const { call } = await startRes.json();
      expect(call.status).toBe("ringing");
      expect(bobSse.events.some((ev) => ev.type === "call:incoming")).toBe(true);

      // Bob performs 1-click accept
      aliceSse.clear();
      setSessionUser(bob);
      const acceptRes = await callAction(
        makeJsonReq(`http://localhost/api/comm/calls/${call.callId}`, "POST", {
          action: "accept",
        }),
        { params: Promise.resolve({ callId: call.callId }) }
      );
      expect(acceptRes.status).toBe(200);
      const acceptJson = await acceptRes.json();
      expect(acceptJson.call.status).toBe("active");
      expect(acceptJson.call.participants).toHaveLength(2);
      expect(
        aliceSse.events.some(
          (ev) => ev.type === "call:accepted" && ev.callId === call.callId
        )
      ).toBe(true);

      // Bob hangs up via leave -> 1-on-1 room closes immediately
      aliceSse.clear();
      setSessionUser(bob);
      const hangupRes = await callAction(
        makeJsonReq(`http://localhost/api/comm/calls/${call.callId}`, "POST", {
          action: "leave",
        }),
        { params: Promise.resolve({ callId: call.callId }) }
      );
      expect(hangupRes.status).toBe(200);
      expect(await hangupRes.json()).toEqual({ left: true, ended: true });

      expect(getActiveCallRoom(call.callId)).toBeNull();

      const dbCall = await CallSession.findById(call.callId).lean();
      expect(dbCall?.status).toBe("ended");
      expect(dbCall?.endedAt).toBeTruthy();

      const linkedMsg = await ChatMessage.findOne({ "callMetadata.callId": call.callId }).lean();
      expect(linkedMsg?.callMetadata?.status).toBe("ended");

      expect(
        aliceSse.events.some(
          (ev) =>
            ev.type === "call:ended" &&
            ev.callId === call.callId &&
            ev.reason === "ended"
        )
      ).toBe(true);
    });

    it("Scenario C: DB-fallback hangup marks CallSession missed/ended and emits call:ended even after in-memory hub eviction", async () => {
      const convId = await createAcceptedDirectConversation(alice, bob);

      // C1: Ringing call evicted from in-memory hub before host hangs up
      setSessionUser(alice);
      const ringStartRes = await createCall(
        makeJsonReq("http://localhost/api/comm/calls", "POST", {
          conversationId: convId,
          mode: "video",
        })
      );
      expect(ringStartRes.status).toBe(201);
      const { call: ringCall } = await ringStartRes.json();

      // Simulate HMR / multi-worker eviction
      clearRealtimeHubForTests();
      expect(getActiveCallRoom(ringCall.callId)).toBeNull();
      expect(leaveCallRoom(ringCall.callId, alice._id.toString()).call).toBeNull();

      const bobSse1 = trackSseSpy(bob._id.toString());
      setSessionUser(alice);
      const fallbackLeave1 = await callAction(
        makeJsonReq(`http://localhost/api/comm/calls/${ringCall.callId}`, "POST", {
          action: "leave",
        }),
        { params: Promise.resolve({ callId: ringCall.callId }) }
      );
      expect(fallbackLeave1.status).toBe(200);
      expect(await fallbackLeave1.json()).toEqual({ left: true, ended: true });

      const dbRingCall = await CallSession.findById(ringCall.callId).lean();
      expect(dbRingCall?.status).toBe("missed");
      const linkedRingMsg = await ChatMessage.findOne({
        "callMetadata.callId": ringCall.callId,
      }).lean();
      expect(linkedRingMsg?.callMetadata?.status).toBe("missed");
      expect(
        bobSse1.events.some(
          (ev) =>
            ev.type === "call:ended" &&
            ev.callId === ringCall.callId &&
            ev.reason === "missed"
        )
      ).toBe(true);

      // C2: Active call (both joined) evicted from memory before Alice leaves
      setSessionUser(alice);
      const activeStartRes = await createCall(
        makeJsonReq("http://localhost/api/comm/calls", "POST", {
          conversationId: convId,
          mode: "audio",
        })
      );
      expect(activeStartRes.status).toBe(201);
      const { call: activeCall } = await activeStartRes.json();

      setSessionUser(bob);
      const bobAccept = await callAction(
        makeJsonReq(`http://localhost/api/comm/calls/${activeCall.callId}`, "POST", {
          action: "accept",
        }),
        { params: Promise.resolve({ callId: activeCall.callId }) }
      );
      expect(bobAccept.status).toBe(200);

      clearRealtimeHubForTests();
      expect(getActiveCallRoom(activeCall.callId)).toBeNull();

      bobSse1.clear();
      setSessionUser(alice);
      const fallbackLeave2 = await callAction(
        makeJsonReq(`http://localhost/api/comm/calls/${activeCall.callId}`, "POST", {
          action: "leave",
        }),
        { params: Promise.resolve({ callId: activeCall.callId }) }
      );
      expect(fallbackLeave2.status).toBe(200);
      expect(await fallbackLeave2.json()).toEqual({ left: true, ended: true });

      const dbActiveCall = await CallSession.findById(activeCall.callId).lean();
      expect(dbActiveCall?.status).toBe("ended");
      expect(
        bobSse1.events.some(
          (ev) =>
            ev.type === "call:ended" &&
            ev.callId === activeCall.callId &&
            ev.reason === "ended"
        )
      ).toBe(true);
    });
  });

  describe("2. Group Call vs Ringing Cancel & Direct vs Professional Call Metadata", () => {
    it("keeps group call active when 1 of 3 participants leaves, forbids non-host end, and ends for everyone when host calls end", async () => {
      setSessionUser(alice);
      const groupRes = await createConversation(
        makeJsonReq("http://localhost/api/comm/conversations", "POST", {
          type: "group",
          name: "Engineering Standup",
          memberIds: [bob._id.toString(), charlie._id.toString()],
        })
      );
      expect(groupRes.status).toBe(201);
      const { conversation } = await groupRes.json();

      const bobSse = trackSseSpy(bob._id.toString());
      const charlieSse = trackSseSpy(charlie._id.toString());

      // Host Alice starts group call
      const startRes = await createCall(
        makeJsonReq("http://localhost/api/comm/calls", "POST", {
          conversationId: conversation.id,
          mode: "video",
        })
      );
      expect(startRes.status).toBe(201);
      const { call } = await startRes.json();
      expect(call.isGroup).toBe(true);
      expect(call.status).toBe("ringing");

      // Bob accepts & Charlie joins -> 3 active participants
      setSessionUser(bob);
      const bobAcceptRes = await callAction(
        makeJsonReq(`http://localhost/api/comm/calls/${call.callId}`, "POST", {
          action: "accept",
        }),
        { params: Promise.resolve({ callId: call.callId }) }
      );
      expect(bobAcceptRes.status).toBe(200);

      setSessionUser(charlie);
      const charlieJoinRes = await callAction(
        makeJsonReq(`http://localhost/api/comm/calls/${call.callId}`, "POST", {
          action: "join",
        }),
        { params: Promise.resolve({ callId: call.callId }) }
      );
      expect(charlieJoinRes.status).toBe(200);
      expect((await charlieJoinRes.json()).call.participants).toHaveLength(3);

      // Bob leaves -> call stays active (ended: false)
      charlieSse.clear();
      setSessionUser(bob);
      const bobLeaveRes = await callAction(
        makeJsonReq(`http://localhost/api/comm/calls/${call.callId}`, "POST", {
          action: "leave",
        }),
        { params: Promise.resolve({ callId: call.callId }) }
      );
      expect(bobLeaveRes.status).toBe(200);
      expect(await bobLeaveRes.json()).toEqual({ left: true, ended: false });

      const activeRoom = getActiveCallRoom(call.callId);
      expect(activeRoom).not.toBeNull();
      expect(activeRoom?.participants).toHaveLength(2);
      expect(
        charlieSse.events.some(
          (ev) => ev.type === "call:participant_left" && ev.userId === bob._id.toString()
        )
      ).toBe(true);

      // Non-host Charlie cannot end group call for everyone
      setSessionUser(charlie);
      const charlieEndRes = await callAction(
        makeJsonReq(`http://localhost/api/comm/calls/${call.callId}`, "POST", {
          action: "end",
        }),
        { params: Promise.resolve({ callId: call.callId }) }
      );
      expect(charlieEndRes.status).toBe(403);

      // Host Alice ends the group call -> everyone receives call:ended
      bobSse.clear();
      charlieSse.clear();
      setSessionUser(alice);
      const hostEndRes = await callAction(
        makeJsonReq(`http://localhost/api/comm/calls/${call.callId}`, "POST", {
          action: "end",
        }),
        { params: Promise.resolve({ callId: call.callId }) }
      );
      expect(hostEndRes.status).toBe(200);
      expect(await hostEndRes.json()).toEqual({ ended: true });
      expect(getActiveCallRoom(call.callId)).toBeNull();

      const dbCall = await CallSession.findById(call.callId).lean();
      expect(dbCall?.status).toBe("ended");

      expect(
        bobSse.events.some((ev) => ev.type === "call:ended" && ev.callId === call.callId)
      ).toBe(true);
      expect(
        charlieSse.events.some((ev) => ev.type === "call:ended" && ev.callId === call.callId)
      ).toBe(true);
    });

    it("cancels a ringing group call when host leaves before anyone joins", async () => {
      setSessionUser(alice);
      const groupRes = await createConversation(
        makeJsonReq("http://localhost/api/comm/conversations", "POST", {
          type: "group",
          name: "Quick Triage",
          memberIds: [bob._id.toString(), charlie._id.toString()],
        })
      );
      const { conversation } = await groupRes.json();

      const bobSse = trackSseSpy(bob._id.toString());
      const charlieSse = trackSseSpy(charlie._id.toString());

      const startRes = await createCall(
        makeJsonReq("http://localhost/api/comm/calls", "POST", {
          conversationId: conversation.id,
          mode: "audio",
        })
      );
      expect(startRes.status).toBe(201);
      const { call } = await startRes.json();
      expect(call.status).toBe("ringing");

      bobSse.clear();
      charlieSse.clear();
      const leaveRes = await callAction(
        makeJsonReq(`http://localhost/api/comm/calls/${call.callId}`, "POST", {
          action: "leave",
        }),
        { params: Promise.resolve({ callId: call.callId }) }
      );
      expect(leaveRes.status).toBe(200);
      expect(await leaveRes.json()).toEqual({ left: true, ended: true });
      expect(getActiveCallRoom(call.callId)).toBeNull();

      const dbCall = await CallSession.findById(call.callId).lean();
      expect(dbCall?.status).toBe("missed");
      expect(bobSse.events.some((ev) => ev.type === "call:ended")).toBe(true);
      expect(charlieSse.events.some((ev) => ev.type === "call:ended")).toBe(true);
    });

    it("persists and exposes Professional Meet metadata (callCategory, agenda, workspaceId) in CallSession, ActiveCallDTO, and GET /api/comm/calls", async () => {
      const workspace = await Workspace.create({
        name: "Product Org",
        slug: `product-org-${Date.now()}`,
        type: "team",
        ownerId: alice._id,
      });

      setSessionUser(alice);
      const meetRes = await createCall(
        makeJsonReq("http://localhost/api/comm/calls", "POST", {
          callCategory: "professional",
          agenda: "Sprint Q4 Review",
          workspaceId: workspace._id.toString(),
          title: "Q4 Sprint Review Meet",
          mode: "video",
          isInstantMeet: true,
          invitedUserIds: [bob._id.toString()],
        })
      );
      expect(meetRes.status).toBe(201);
      const { call } = await meetRes.json();

      // ActiveCallDTO assertions
      expect(call.callCategory).toBe("professional");
      expect(call.agenda).toBe("Sprint Q4 Review");
      expect(call.workspaceId).toBe(workspace._id.toString());

      // DB CallSession assertions
      const dbCall = await CallSession.findById(call.callId).lean();
      expect(dbCall?.callCategory).toBe("professional");
      expect(dbCall?.agenda).toBe("Sprint Q4 Review");
      expect(dbCall?.workspaceId?.toString()).toBe(workspace._id.toString());

      // GET /api/comm/calls (activeCalls + history) assertions
      const listRes = await getCalls(new NextRequest("http://localhost/api/comm/calls"));
      expect(listRes.status).toBe(200);
      const listJson = await listRes.json();

      const activeItem = listJson.activeCalls.find(
        (c: { callId: string }) => c.callId === call.callId
      );
      expect(activeItem).toBeDefined();
      expect(activeItem.callCategory).toBe("professional");
      expect(activeItem.agenda).toBe("Sprint Q4 Review");
      expect(activeItem.workspaceId).toBe(workspace._id.toString());

      const historyItem = listJson.history.find(
        (h: { id: string }) => h.id === call.callId
      );
      expect(historyItem).toBeDefined();
      expect(historyItem.callCategory).toBe("professional");
      expect(historyItem.agenda).toBe("Sprint Q4 Review");
      expect(historyItem.workspaceId).toBe(workspace._id.toString());

      // GET /api/comm/calls/[callId] assertions
      const detailRes = await getCallDetails(
        new NextRequest(`http://localhost/api/comm/calls/${call.callId}`),
        { params: Promise.resolve({ callId: call.callId }) }
      );
      expect(detailRes.status).toBe(200);
      const detailJson = await detailRes.json();
      expect(detailJson.call.callCategory).toBe("professional");
      expect(detailJson.session.callCategory).toBe("professional");
      expect(detailJson.session.agenda).toBe("Sprint Q4 Review");
      expect(detailJson.session.workspaceId).toBe(workspace._id.toString());
    });
  });

  describe("3. Host Mute All Action (action: 'mute_all')", () => {
    it("mutes all non-host participants, emits call:force_mute & call:media_updated SSE events, and rejects non-host callers with 403", async () => {
      setSessionUser(alice);
      const startRes = await createCall(
        makeJsonReq("http://localhost/api/comm/calls", "POST", {
          isInstantMeet: true,
          callCategory: "professional",
          title: "All Hands",
          mode: "video",
          invitedUserIds: [bob._id.toString(), charlie._id.toString()],
        })
      );
      expect(startRes.status).toBe(201);
      const { call } = await startRes.json();

      setSessionUser(bob);
      const bobJoin = await callAction(
        makeJsonReq(`http://localhost/api/comm/calls/${call.callId}`, "POST", {
          action: "join",
          media: { audioEnabled: true },
        }),
        { params: Promise.resolve({ callId: call.callId }) }
      );
      expect(bobJoin.status).toBe(200);

      setSessionUser(charlie);
      const charlieJoin = await callAction(
        makeJsonReq(`http://localhost/api/comm/calls/${call.callId}`, "POST", {
          action: "join",
          media: { audioEnabled: true },
        }),
        { params: Promise.resolve({ callId: call.callId }) }
      );
      expect(charlieJoin.status).toBe(200);

      const aliceSse = trackSseSpy(alice._id.toString());
      const bobSse = trackSseSpy(bob._id.toString());
      const charlieSse = trackSseSpy(charlie._id.toString());

      // Non-host Bob calling mute_all gets 403
      setSessionUser(bob);
      const bobMuteRes = await callAction(
        makeJsonReq(`http://localhost/api/comm/calls/${call.callId}`, "POST", {
          action: "mute_all",
        }),
        { params: Promise.resolve({ callId: call.callId }) }
      );
      expect(bobMuteRes.status).toBe(403);

      // Host Alice calling mute_all gets 200
      aliceSse.clear();
      bobSse.clear();
      charlieSse.clear();
      setSessionUser(alice);
      const hostMuteRes = await callAction(
        makeJsonReq(`http://localhost/api/comm/calls/${call.callId}`, "POST", {
          action: "mute_all",
        }),
        { params: Promise.resolve({ callId: call.callId }) }
      );
      expect(hostMuteRes.status).toBe(200);
      const hostMuteJson = await hostMuteRes.json();
      expect(hostMuteJson.mutedAll).toBe(true);

      const room = getActiveCallRoom(call.callId);
      expect(room).not.toBeNull();
      const alicePart = room?.participants.find((p) => p.userId === alice._id.toString());
      const bobPart = room?.participants.find((p) => p.userId === bob._id.toString());
      const charliePart = room?.participants.find((p) => p.userId === charlie._id.toString());

      expect(alicePart?.media.audioEnabled).toBe(true);
      expect(bobPart?.media.audioEnabled).toBe(false);
      expect(charliePart?.media.audioEnabled).toBe(false);

      // Peers receive call:force_mute and call:media_updated; host does not get force_mute
      expect(aliceSse.events.some((ev) => ev.type === "call:force_mute")).toBe(false);
      expect(
        bobSse.events.some(
          (ev) =>
            ev.type === "call:force_mute" &&
            ev.callId === call.callId &&
            ev.byUserId === alice._id.toString()
        )
      ).toBe(true);
      expect(
        charlieSse.events.some(
          (ev) =>
            ev.type === "call:force_mute" &&
            ev.callId === call.callId &&
            ev.byUserId === alice._id.toString()
        )
      ).toBe(true);
      expect(
        bobSse.events.some(
          (ev) =>
            ev.type === "call:media_updated" &&
            ev.userId === bob._id.toString() &&
            (ev.media as { audioEnabled?: boolean })?.audioEnabled === false
        )
      ).toBe(true);
      expect(
        charlieSse.events.some(
          (ev) =>
            ev.type === "call:media_updated" &&
            ev.userId === charlie._id.toString() &&
            (ev.media as { audioEnabled?: boolean })?.audioEnabled === false
        )
      ).toBe(true);
    });
  });

  describe("4. Custom Ringtone Upload Validation, Cleanup & Strict Owner ACL", () => {
    it("isValidRingtoneFile validates size limits, empty files, and audio extensions/MIME types", () => {
      expect(
        isValidRingtoneFile({ name: "empty.mp3", type: "audio/mpeg", size: 0 })
      ).toEqual(expect.objectContaining({ ok: false }));

      expect(
        isValidRingtoneFile({
          name: "too-big.mp3",
          type: "audio/mpeg",
          size: MAX_RINGTONE_BYTES + 1,
        })
      ).toEqual(expect.objectContaining({ ok: false }));

      expect(
        isValidRingtoneFile({ name: "notes.txt", type: "text/plain", size: 1024 })
      ).toEqual(expect.objectContaining({ ok: false }));

      expect(
        isValidRingtoneFile({
          name: "payload.exe",
          type: "application/octet-stream",
          size: 1024,
        })
      ).toEqual(expect.objectContaining({ ok: false }));

      expect(
        isValidRingtoneFile({ name: "chime.mp3", type: "audio/mpeg", size: 2048 })
      ).toEqual({ ok: true });

      expect(
        isValidRingtoneFile({
          name: "bell.wav",
          type: "audio/wav",
          size: MAX_RINGTONE_BYTES,
        })
      ).toEqual({ ok: true });
    });

    it("uploads custom ringtone, enforces preferences guard, cleans up replaced Cloudinary asset, enforces strict owner ACL on /api/assets, and deletes cleanly", async () => {
      // Cannot select "custom" before uploading
      setSessionUser(alice);
      const preCustomPref = await patchCommPrefs(
        makeJsonReq("http://localhost/api/comm/preferences", "PATCH", {
          ringtone: "custom",
        })
      );
      expect(preCustomPref.status).toBe(400);

      // Upload 1st MP3 for Alice
      const form1 = new FormData();
      form1.append(
        "file",
        new File([new Uint8Array([1, 2, 3, 4])], "alice-tone-1.mp3", {
          type: "audio/mpeg",
        })
      );
      const upload1Res = await uploadRingtone(
        new NextRequest("http://localhost/api/comm/ringtone-upload", {
          method: "POST",
          body: form1,
        })
      );
      expect(upload1Res.status).toBe(201);
      const upload1Json = await upload1Res.json();
      const firstPublicId = upload1Json.commSettings.customRingtonePublicId as string;

      expect(upload1Json.commSettings.ringtone).toBe("custom");
      expect(upload1Json.commSettings.customRingtoneUrl).toContain("/api/assets/");
      expect(firstPublicId).toBe("manageo/ringtones/custom-tone-1");
      expect(upload1Json.commSettings.customRingtoneName).toBe("alice-tone-1.mp3");
      expect(mockCloudinaryDestroy).not.toHaveBeenCalled();

      // Now Alice can switch preset away and back to "custom" (returns 200)
      const switchPreset = await patchCommPrefs(
        makeJsonReq("http://localhost/api/comm/preferences", "PATCH", {
          ringtone: "classic_ring",
        })
      );
      expect(switchPreset.status).toBe(200);

      const selectCustom = await patchCommPrefs(
        makeJsonReq("http://localhost/api/comm/preferences", "PATCH", {
          ringtone: "custom",
        })
      );
      expect(selectCustom.status).toBe(200);
      expect((await selectCustom.json()).commSettings.ringtone).toBe("custom");

      // Upload 2nd custom ringtone -> triggers Cloudinary destroy for 1st publicId
      const form2 = new FormData();
      form2.append(
        "file",
        new File([new Uint8Array([5, 6, 7, 8])], "alice-tone-2.wav", {
          type: "audio/wav",
        })
      );
      const upload2Res = await uploadRingtone(
        new NextRequest("http://localhost/api/comm/ringtone-upload", {
          method: "POST",
          body: form2,
        })
      );
      expect(upload2Res.status).toBe(201);
      const upload2Json = await upload2Res.json();
      const secondPublicId = upload2Json.commSettings.customRingtonePublicId as string;

      expect(secondPublicId).toBe("manageo/ringtones/custom-tone-2");
      expect(mockCloudinaryDestroy).toHaveBeenCalledTimes(1);
      expect(mockCloudinaryDestroy).toHaveBeenCalledWith(firstPublicId, {
        resource_type: "video",
        type: "authenticated",
      });

      const aliceDbAfterUpload = await User.findById(alice._id).lean();
      expect(aliceDbAfterUpload?.preferences?.commSettings?.customRingtonePublicId).toBe(
        secondPublicId
      );

      // Strict owner ACL on GET /api/assets/[...publicId]
      const segments = secondPublicId.split("/");
      setSessionUser(alice);
      const aliceAssetRes = await getAsset(
        new NextRequest(`http://localhost/api/assets/${secondPublicId}?resourceType=video`),
        { params: Promise.resolve({ publicId: segments }) }
      );
      expect(aliceAssetRes.status).toBe(307);
      expect(aliceAssetRes.headers.get("location")).toBe(
        "https://signed.cloudinary.test/ringtone.mp3"
      );
      expect(mockGetSignedUrl).toHaveBeenCalledWith(secondPublicId, "video");

      setSessionUser(bob);
      const bobAssetRes = await getAsset(
        new NextRequest(`http://localhost/api/assets/${secondPublicId}?resourceType=video`),
        { params: Promise.resolve({ publicId: segments }) }
      );
      expect(bobAssetRes.status).toBe(403);

      // DELETE /api/comm/ringtone-upload removes Cloudinary asset and reverts to manageo_chime
      mockCloudinaryDestroy.mockClear();
      setSessionUser(alice);
      const deleteRes = await deleteRingtone(
        new NextRequest("http://localhost/api/comm/ringtone-upload", { method: "DELETE" })
      );
      expect(deleteRes.status).toBe(200);
      const deleteJson = await deleteRes.json();
      expect(deleteJson.commSettings.ringtone).toBe("manageo_chime");
      expect(deleteJson.commSettings.customRingtonePublicId).toBeUndefined();
      expect(deleteJson.commSettings.customRingtoneUrl).toBeUndefined();

      expect(mockCloudinaryDestroy).toHaveBeenCalledTimes(1);
      expect(mockCloudinaryDestroy).toHaveBeenCalledWith(secondPublicId, {
        resource_type: "video",
        type: "authenticated",
      });

      const aliceDbAfterDelete = await User.findById(alice._id).lean();
      expect(aliceDbAfterDelete?.preferences?.commSettings?.ringtone).toBe("manageo_chime");
      expect(aliceDbAfterDelete?.preferences?.commSettings?.customRingtonePublicId).toBeUndefined();
    });
  });

  describe("5. Mobile Auth JWT (POST / GET /api/comm/mobile-auth) & Bearer Token Auth", () => {
    it("issues JWT on valid credentials, rejects wrong password with 401, and authenticates Bearer token when NextAuth cookie session is null", async () => {
      // Wrong password -> 401
      const badLoginRes = await postMobileAuth(
        makeJsonReq("http://localhost/api/comm/mobile-auth", "POST", {
          email: "alice@manageo.test",
          password: "WrongPassword!",
        })
      );
      expect(badLoginRes.status).toBe(401);

      // Valid credentials -> 200 with { token, user }
      const loginRes = await postMobileAuth(
        makeJsonReq("http://localhost/api/comm/mobile-auth", "POST", {
          email: "alice@manageo.test",
          password: "AlicePass!2026",
        })
      );
      expect(loginRes.status).toBe(200);
      const loginJson = await loginRes.json();
      expect(typeof loginJson.token).toBe("string");
      expect(loginJson.token.length).toBeGreaterThan(20);
      expect(loginJson.user.id).toBe(alice._id.toString());
      expect(loginJson.user.email).toBe("alice@manageo.test");

      // Create a conversation for Alice using web session first
      const convId = await createAcceptedDirectConversation(alice, bob);

      // Now simulate mobile client with NO web NextAuth session (getServerSession -> null)
      setSessionUser(null);

      const reqWithoutAuth = new NextRequest("http://localhost/api/comm/conversations");
      expect(await getCommAuthSession(reqWithoutAuth)).toBeNull();

      const reqWithBearer = new NextRequest("http://localhost/api/comm/conversations", {
        headers: { Authorization: `Bearer ${loginJson.token}` },
      });
      const bearerSession = await getCommAuthSession(reqWithBearer);
      expect(bearerSession).not.toBeNull();
      expect(bearerSession?.user.id).toBe(alice._id.toString());
      expect(bearerSession?.user.email).toBe("alice@manageo.test");

      // GET /api/comm/mobile-auth with Bearer token returns user profile
      const mobileMeRes = await getMobileAuth(
        new NextRequest("http://localhost/api/comm/mobile-auth", {
          headers: { Authorization: `Bearer ${loginJson.token}` },
        })
      );
      expect(mobileMeRes.status).toBe(200);
      const mobileMeJson = await mobileMeRes.json();
      expect(mobileMeJson.user.id).toBe(alice._id.toString());
      expect(mobileMeJson.user.email).toBe("alice@manageo.test");

      // GET /api/comm/conversations with Bearer token authenticates cleanly and returns Alice's conversation
      const convListRes = await getConversations(reqWithBearer);
      expect(convListRes.status).toBe(200);
      const convListJson = await convListRes.json();
      expect(
        convListJson.conversations.some((c: { id: string }) => c.id === convId)
      ).toBe(true);
    });
  });

  describe("6. Call Status Transitions (Calling vs Ringing vs Connecting vs Connected Timer)", () => {
    it("deriveCallStatusInfo distinguishes calling (offline), ringing (online), waiting (solo), connecting, and connected timer", () => {
      const baseCall = {
        status: "ringing" as const,
        hostId: "host-1",
        isGroup: false,
        invitedUserIds: ["peer-1"],
        invitedOnlineUserIds: [],
        calleeOnline: false,
        answeredAt: null,
        connectedAt: null,
        participants: [
          {
            userId: "host-1",
            name: "Alice",
            joinedAt: 1000,
            media: {
              audioEnabled: true,
              videoEnabled: false,
              screenSharing: false,
              handRaised: false,
            },
          },
        ],
      };

      // 1. Offline invited peer -> "calling" ("Calling..."), timer OFF
      const callingState = deriveCallStatusInfo({
        call: baseCall,
        currentUserId: "host-1",
      });
      expect(callingState.phase).toBe("calling");
      expect(callingState.label).toBe("Calling...");
      expect(callingState.showTimer).toBe(false);
      expect(callingState.connectedAt).toBeNull();
      expect(callingState.calleeOnline).toBe(false);

      // 2. Online invited peer (via invitedOnlineUserIds or live presenceOverrides) -> "ringing" ("Ringing..."), timer OFF
      const ringingFromServer = deriveCallStatusInfo({
        call: { ...baseCall, invitedOnlineUserIds: ["peer-1"], calleeOnline: true },
        currentUserId: "host-1",
      });
      expect(ringingFromServer.phase).toBe("ringing");
      expect(ringingFromServer.label).toBe("Ringing...");
      expect(ringingFromServer.showTimer).toBe(false);

      const ringingFromSseOverride = deriveCallStatusInfo({
        call: baseCall,
        currentUserId: "host-1",
        presenceOverrides: { "peer-1": true },
      });
      expect(ringingFromSseOverride.phase).toBe("ringing");
      expect(ringingFromSseOverride.calleeOnline).toBe(true);
      expect(ringingFromSseOverride.showTimer).toBe(false);

      // 3. Solo instant meet room (nobody invited yet) -> "waiting", timer OFF
      const waitingState = deriveCallStatusInfo({
        call: { ...baseCall, invitedUserIds: [], status: "active" },
        currentUserId: "host-1",
      });
      expect(waitingState.phase).toBe("waiting");
      expect(waitingState.label).toBe("Waiting for others...");
      expect(waitingState.showTimer).toBe(false);

      // 4. Peer joined/answered, WebRTC handshake still connecting -> "connecting", timer STILL OFF
      const withPeer = {
        ...baseCall,
        status: "active" as const,
        answeredAt: 2000,
        participants: [
          ...baseCall.participants,
          {
            userId: "peer-1",
            name: "Bob",
            joinedAt: 2000,
            media: {
              audioEnabled: true,
              videoEnabled: false,
              screenSharing: false,
              handRaised: false,
            },
          },
        ],
      };
      const connectingState = deriveCallStatusInfo({
        call: withPeer,
        currentUserId: "host-1",
        peerConnectionStates: { "peer-1": "connecting" },
        requireWebRtc: true,
      });
      expect(connectingState.phase).toBe("connecting");
      expect(connectingState.label).toBe("Connecting...");
      expect(connectingState.showTimer).toBe(false);

      // 5. WebRTC connected -> "connected", timer ON from connectedAt
      const connectedState = deriveCallStatusInfo({
        call: { ...withPeer, connectedAt: 4500 },
        currentUserId: "host-1",
        peerConnectionStates: { "peer-1": "connected" },
        localConnectedAt: 4500,
        requireWebRtc: true,
      });
      expect(connectedState.phase).toBe("connected");
      expect(connectedState.showTimer).toBe(true);
      expect(connectedState.connectedAt).toBe(4500);
      expect(formatCallDuration(65)).toBe("01:05");
    });

    it("tracks offline vs online presence, answeredAt vs connectedAt, call:connected SSE, and 0s unanswered duration", async () => {
      const convId = await createAcceptedDirectConversation(alice, bob);
      const aliceSse = trackSseSpy(alice._id.toString());

      // Case A: Bob is OFFLINE -> calleeOnline: false, connectedAt: null; ending unanswered -> durationSeconds: 0
      setSessionUser(alice);
      const offlineCallRes = await createCall(
        makeJsonReq("http://localhost/api/comm/calls", "POST", {
          conversationId: convId,
          mode: "audio",
        })
      );
      expect(offlineCallRes.status).toBe(201);
      const offlineJson = await offlineCallRes.json();
      expect(offlineJson.call.calleeOnline).toBe(false);
      expect(offlineJson.call.invitedOnlineUserIds).toEqual([]);
      expect(offlineJson.call.connectedAt).toBeNull();
      expect(offlineJson.call.answeredAt).toBeNull();

      const endUnanswered = await callAction(
        makeJsonReq(`http://localhost/api/comm/calls/${offlineJson.call.callId}`, "POST", {
          action: "end",
        }),
        { params: Promise.resolve({ callId: offlineJson.call.callId }) }
      );
      expect(endUnanswered.status).toBe(200);
      const dbMissed = await CallSession.findById(offlineJson.call.callId).lean();
      expect(dbMissed?.durationSeconds).toBe(0);

      // Case B: Bob is ONLINE -> calleeOnline: true; accept sets answeredAt ONLY; connected sets connectedAt & emits call:connected
      touchUserPresence(bob._id.toString());
      aliceSse.clear();
      setSessionUser(alice);
      const onlineCallRes = await createCall(
        makeJsonReq("http://localhost/api/comm/calls", "POST", {
          conversationId: convId,
          mode: "video",
        })
      );
      expect(onlineCallRes.status).toBe(201);
      const onlineJson = await onlineCallRes.json();
      const onlineCallId = onlineJson.call.callId as string;
      expect(onlineJson.call.calleeOnline).toBe(true);
      expect(onlineJson.call.invitedOnlineUserIds).toEqual([bob._id.toString()]);
      expect(onlineJson.call.connectedAt).toBeNull();

      // Bob accepts -> answeredAt set, connectedAt STILL null
      setSessionUser(bob);
      const acceptRes = await callAction(
        makeJsonReq(`http://localhost/api/comm/calls/${onlineCallId}`, "POST", {
          action: "accept",
        }),
        { params: Promise.resolve({ callId: onlineCallId }) }
      );
      expect(acceptRes.status).toBe(200);
      const acceptJson = await acceptRes.json();
      expect(typeof acceptJson.call.answeredAt).toBe("number");
      expect(acceptJson.call.connectedAt).toBeNull();

      const dbAfterAccept = await CallSession.findById(onlineCallId).lean();
      expect(dbAfterAccept?.answeredAt).toBeTruthy();
      expect(dbAfterAccept?.connectedAt).toBeNull();

      // WebRTC connects -> action: "connected" sets connectedAt on room + DB and emits call:connected
      setSessionUser(alice);
      const connectedRes = await callAction(
        makeJsonReq(`http://localhost/api/comm/calls/${onlineCallId}`, "POST", {
          action: "connected",
        }),
        { params: Promise.resolve({ callId: onlineCallId }) }
      );
      expect(connectedRes.status).toBe(200);
      const connectedJson = await connectedRes.json();
      expect(typeof connectedJson.connectedAt).toBe("number");
      expect(connectedJson.call.connectedAt).toBe(connectedJson.connectedAt);

      const dbAfterConnect = await CallSession.findById(onlineCallId).lean();
      expect(dbAfterConnect?.connectedAt).toBeTruthy();

      expect(
        aliceSse.events.some(
          (ev) => ev.type === "call:connected" && ev.callId === onlineCallId
        )
      ).toBe(true);

      // Clean up active room
      await callAction(
        makeJsonReq(`http://localhost/api/comm/calls/${onlineCallId}`, "POST", {
          action: "end",
        }),
        { params: Promise.resolve({ callId: onlineCallId }) }
      );
    });

    it("provides fast STUN ICE config, dispatches push to offline callees, and reconciles stale active/ringing callMetadata", async () => {
      const iceServers = getFreeIceServers();
      expect(iceServers[0]?.urls).toEqual([
        "stun:stun.l.google.com:19302",
        "stun:stun.cloudflare.com:3478",
      ]);

      const convId = await createAcceptedDirectConversation(alice, bob);
      mockSendPushNotification.mockClear();

      // Bob is offline (not connected to SSE) -> POST /api/comm/calls sends push notification to Bob
      setSessionUser(alice);
      const res = await createCall(
        makeJsonReq("http://localhost/api/comm/calls", "POST", {
          conversationId: convId,
          mode: "audio",
        })
      );
      expect(res.status).toBe(201);
      const { call } = await res.json();
      expect(mockSendPushNotification).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: [bob._id.toString()],
          type: "comm_call",
          entityId: call.callId,
        })
      );

      // End live room so realtime-hub no longer holds it
      await callAction(
        makeJsonReq(`http://localhost/api/comm/calls/${call.callId}`, "POST", {
          action: "end",
        }),
        { params: Promise.resolve({ callId: call.callId }) }
      );

      // Simulate stale ChatMessage still stuck in "active" / "ringing" in DB without an active room
      const staleMissed = await ChatMessage.create({
        conversationId: new mongoose.Types.ObjectId(convId),
        senderId: alice._id,
        type: "call",
        content: "Started a video call",
        callMetadata: {
          callId: "dead-room-id-1",
          mode: "video",
          status: "ringing",
          participantCount: 1,
        },
      });
      const staleEnded = await ChatMessage.create({
        conversationId: new mongoose.Types.ObjectId(convId),
        senderId: bob._id,
        type: "call",
        content: "Started an audio call",
        callMetadata: {
          callId: "dead-room-id-2",
          mode: "audio",
          status: "active",
          participantCount: 2,
        },
      });

      const dtos = await serializeMessages([
        staleMissed.toObject() as unknown as Record<string, unknown>,
        staleEnded.toObject() as unknown as Record<string, unknown>,
      ]);
      expect(dtos[0].callMetadata?.status).toBe("missed");
      expect(dtos[1].callMetadata?.status).toBe("ended");
    });

    it("buffers WebRTC signals on POST and replays missed signals on GET while enforcing participant ACL", async () => {
      const convId = await createAcceptedDirectConversation(alice, bob);

      setSessionUser(alice);
      const startRes = await createCall(
        makeJsonReq("http://localhost/api/comm/calls", "POST", {
          conversationId: convId,
          mode: "audio",
        })
      );
      expect(startRes.status).toBe(201);
      const { call } = await startRes.json();

      // Bob accepts so both Alice and Bob are active call participants
      setSessionUser(bob);
      const acceptRes = await callAction(
        makeJsonReq(`http://localhost/api/comm/calls/${call.callId}`, "POST", {
          action: "accept",
        }),
        { params: Promise.resolve({ callId: call.callId }) }
      );
      expect(acceptRes.status).toBe(200);

      // Bob has no SSE connected yet -> delivered: false, but signal is buffered with signalId
      setSessionUser(alice);
      const offerRes = await sendCallSignal(
        makeJsonReq(`http://localhost/api/comm/calls/${call.callId}/signal`, "POST", {
          targetUserId: bob._id.toString(),
          signalType: "offer",
          payload: { type: "offer", sdp: "v=0-offer" },
        }),
        { params: Promise.resolve({ callId: call.callId }) }
      );
      expect(offerRes.status).toBe(200);
      const offerJson = await offerRes.json();
      expect(offerJson.ok).toBe(true);
      expect(typeof offerJson.signalId).toBe("string");
      expect(offerJson.delivered).toBe(false);

      const iceRes = await sendCallSignal(
        makeJsonReq(`http://localhost/api/comm/calls/${call.callId}/signal`, "POST", {
          targetUserId: bob._id.toString(),
          signalType: "ice",
          payload: { candidate: "candidate:1 1 udp 2122260223 127.0.0.1 5000 typ host" },
        }),
        { params: Promise.resolve({ callId: call.callId }) }
      );
      expect(iceRes.status).toBe(200);

      // Charlie (non-participant) receives 403 on GET /signal
      setSessionUser(charlie);
      const charlieSignals = await getCallSignals(
        new NextRequest(`http://localhost/api/comm/calls/${call.callId}/signal`),
        { params: Promise.resolve({ callId: call.callId }) }
      );
      expect(charlieSignals.status).toBe(403);

      // Bob fetches missed signals via GET /signal
      setSessionUser(bob);
      const bobSignalsRes = await getCallSignals(
        new NextRequest(`http://localhost/api/comm/calls/${call.callId}/signal`),
        { params: Promise.resolve({ callId: call.callId }) }
      );
      expect(bobSignalsRes.status).toBe(200);
      const bobSignalsJson = await bobSignalsRes.json();
      expect(bobSignalsJson.signals).toHaveLength(2);
      expect(bobSignalsJson.signals[0].signalId).toBe(offerJson.signalId);
      expect(bobSignalsJson.signals[0].signalType).toBe("offer");
      expect(bobSignalsJson.signals[1].signalType).toBe("ice");

      // Clean up call
      setSessionUser(alice);
      await callAction(
        makeJsonReq(`http://localhost/api/comm/calls/${call.callId}`, "POST", {
          action: "end",
        }),
        { params: Promise.resolve({ callId: call.callId }) }
      );
    });

    it("GET /api/comm/ice-config requires auth, returns STUN defaults, and mints Coturn HMAC credentials", async () => {
      setSessionUser(null);
      const unauthRes = await getIceConfig(
        new NextRequest("http://localhost/api/comm/ice-config")
      );
      expect(unauthRes.status).toBe(401);

      const prevCoturnUrls = process.env.COTURN_URLS;
      const prevCoturnSecret = process.env.COTURN_SECRET;
      try {
        delete process.env.COTURN_URLS;
        delete process.env.COTURN_SECRET;

        setSessionUser(alice);
        const stunOnlyRes = await getIceConfig(
          new NextRequest("http://localhost/api/comm/ice-config")
        );
        expect(stunOnlyRes.status).toBe(200);
        const stunOnlyJson = await stunOnlyRes.json();
        expect(stunOnlyJson.iceServers[0].urls).toEqual([
          "stun:stun.l.google.com:19302",
          "stun:stun.cloudflare.com:3478",
        ]);

        process.env.COTURN_URLS = "turn:turn.example.com:3478,turns:turn.example.com:5349";
        process.env.COTURN_SECRET = "super-secret-coturn-key";

        const turnRes = await getIceConfig(
          new NextRequest("http://localhost/api/comm/ice-config")
        );
        expect(turnRes.status).toBe(200);
        const turnJson = await turnRes.json();
        expect(turnJson.hasTurn).toBe(true);
        const coturnEntry = turnJson.iceServers.find(
          (s: { username?: string }) =>
            typeof s.username === "string" && s.username.endsWith(`:${alice._id.toString()}`)
        );
        expect(coturnEntry).toBeDefined();
        expect(coturnEntry.urls).toEqual([
          "turn:turn.example.com:3478",
          "turns:turn.example.com:5349",
        ]);
        const expectedCred = crypto
          .createHmac("sha1", "super-secret-coturn-key")
          .update(coturnEntry.username)
          .digest("base64");
        expect(coturnEntry.credential).toBe(expectedCred);
      } finally {
        if (prevCoturnUrls === undefined) delete process.env.COTURN_URLS;
        else process.env.COTURN_URLS = prevCoturnUrls;
        if (prevCoturnSecret === undefined) delete process.env.COTURN_SECRET;
        else process.env.COTURN_SECRET = prevCoturnSecret;
      }
    });

    it("deriveCallStatusInfo never shows Connected when local peerConnectionStates is connecting, disconnected, or failed", () => {
      const activeCallWithConnectedAt = {
        status: "active" as const,
        hostId: "host-1",
        isGroup: false,
        invitedUserIds: ["peer-1"],
        invitedOnlineUserIds: ["peer-1"],
        calleeOnline: true,
        answeredAt: 2000,
        connectedAt: 3000,
        participants: [
          {
            userId: "host-1",
            name: "Alice",
            joinedAt: 1000,
            media: {
              audioEnabled: true,
              videoEnabled: false,
              screenSharing: false,
              handRaised: false,
            },
          },
          {
            userId: "peer-1",
            name: "Bob",
            joinedAt: 2000,
            media: {
              audioEnabled: true,
              videoEnabled: false,
              screenSharing: false,
              handRaised: false,
            },
          },
        ],
      };

      const connectingEvenWithTimestamp = deriveCallStatusInfo({
        call: activeCallWithConnectedAt,
        currentUserId: "host-1",
        peerConnectionStates: { "peer-1": "connecting" },
        localConnectedAt: 3000,
        requireWebRtc: true,
      });
      expect(connectingEvenWithTimestamp.phase).toBe("connecting");
      expect(connectingEvenWithTimestamp.showTimer).toBe(false);

      const disconnectedState = deriveCallStatusInfo({
        call: activeCallWithConnectedAt,
        currentUserId: "host-1",
        peerConnectionStates: { "peer-1": "disconnected" },
        localConnectedAt: 3000,
        requireWebRtc: true,
      });
      expect(disconnectedState.phase).toBe("connecting");
      expect(disconnectedState.label).toBe("Reconnecting...");
      expect(disconnectedState.showTimer).toBe(false);

      const failedState = deriveCallStatusInfo({
        call: activeCallWithConnectedAt,
        currentUserId: "host-1",
        peerConnectionStates: { "peer-1": "failed" },
        localConnectedAt: 3000,
        requireWebRtc: true,
      });
      expect(failedState.phase).toBe("connecting");
      expect(failedState.label).toBe("Reconnecting...");
      expect(failedState.showTimer).toBe(false);
    });

    it("WebRTCMeshManager uses deterministic offerer, serializes signals, and rolls back polite offer glare", async () => {
      const globalAny = globalThis as unknown as {
        RTCPeerConnection?: unknown;
        MediaStream?: unknown;
      };
      const origRtc = globalAny.RTCPeerConnection;
      const origStream = globalAny.MediaStream;

      const opsLog: string[] = [];

      class MockMediaStream {
        private tracks: unknown[] = [];
        constructor(tracks: unknown[] = []) {
          this.tracks = [...tracks];
        }
        getTracks() {
          return this.tracks;
        }
        getAudioTracks() {
          return [];
        }
        getVideoTracks() {
          return [];
        }
        addTrack(t: unknown) {
          this.tracks.push(t);
        }
        removeTrack(t: unknown) {
          this.tracks = this.tracks.filter((x) => x !== t);
        }
      }

      class MockRTCPeerConnection {
        signalingState: RTCSignalingState = "stable";
        connectionState: RTCPeerConnectionState = "new";
        iceConnectionState: RTCIceConnectionState = "new";
        localDescription: { type: string; sdp: string; toJSON: () => unknown } | null = null;
        remoteDescription: RTCSessionDescriptionInit | null = null;
        onicecandidate: ((ev: unknown) => void) | null = null;
        ontrack: ((ev: unknown) => void) | null = null;
        onnegotiationneeded: (() => void) | null = null;
        oniceconnectionstatechange: (() => void) | null = null;
        onconnectionstatechange: (() => void) | null = null;

        addTrack() {}
        addTransceiver() {}
        getTransceivers() {
          return [];
        }
        setConfiguration() {}
        close() {
          this.connectionState = "closed";
          this.iceConnectionState = "closed";
        }
        async createOffer() {
          return { type: "offer", sdp: "v=0-ice-restart" };
        }
        async setLocalDescription(desc?: { type?: string; sdp?: string }) {
          if (desc?.type === "rollback") {
            opsLog.push("rollback");
            this.signalingState = "stable";
            this.localDescription = null;
            return;
          }
          if (this.signalingState === "have-remote-offer") {
            opsLog.push("setLocal(answer)");
            this.signalingState = "stable";
            const d = { type: "answer", sdp: "v=0-answer" };
            this.localDescription = { ...d, toJSON: () => d };
            return;
          }
          opsLog.push("setLocal(offer)");
          this.signalingState = "have-local-offer";
          const d = { type: desc?.type || "offer", sdp: desc?.sdp || "v=0-offer" };
          this.localDescription = { ...d, toJSON: () => d };
        }
        async setRemoteDescription(desc: RTCSessionDescriptionInit) {
          opsLog.push(`setRemote(${desc.type})`);
          await new Promise((r) => setTimeout(r, 10));
          this.remoteDescription = desc;
          this.signalingState = desc.type === "offer" ? "have-remote-offer" : "stable";
        }
        async addIceCandidate(c: RTCIceCandidateInit) {
          opsLog.push(`addIce(${c.candidate})`);
        }
      }

      globalAny.MediaStream = MockMediaStream;
      globalAny.RTCPeerConnection = MockRTCPeerConnection;

      try {
        const sentSignals: Array<{ targetUserId: string; signalType: string }> = [];
        // "user-a" < "user-z" -> polite = true
        const politeManager = new WebRTCMeshManager("user-a", {
          onSendSignal: (targetUserId, signalType) => {
            sentSignals.push({ targetUserId, signalType });
          },
          onLocalStreamChange: () => {},
          onLocalScreenStreamChange: () => {},
          onRemoteStreamChange: () => {},
        });

        const peerState = politeManager.ensurePeer("user-z")!;
        expect(peerState.polite).toBe(true);

        // Polite peer skips initial onnegotiationneeded so it won't glare with impolite peer
        peerState.pc.onnegotiationneeded?.(new Event("negotiationneeded"));
        await new Promise((r) => setTimeout(r, 20));
        expect(sentSignals).toHaveLength(0);

        // Simulate rare collision where polite peer already created a local offer, then receives remote offer + ICE concurrently
        await peerState.pc.setLocalDescription();
        expect(peerState.pc.signalingState).toBe("have-local-offer");

        await Promise.all([
          politeManager.handleIncomingSignal("user-z", "offer", {
            type: "offer",
            sdp: "v=0-remote-offer",
          }),
          politeManager.handleIncomingSignal("user-z", "ice", {
            candidate: "candidate:queued-1",
            sdpMid: "0",
          }),
        ]);

        expect(opsLog).toContain("rollback");
        expect(opsLog).toContain("setRemote(offer)");
        expect(opsLog).toContain("setLocal(answer)");
        expect(opsLog).toContain("addIce(candidate:queued-1)");
        expect(sentSignals.some((s) => s.signalType === "answer")).toBe(true);

        politeManager.destroy();
      } finally {
        globalAny.RTCPeerConnection = origRtc;
        globalAny.MediaStream = origStream;
      }
    });
  });
});
