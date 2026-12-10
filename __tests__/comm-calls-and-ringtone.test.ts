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
} from "@/lib/comm/realtime-hub";
import { registerSSEClient } from "@/lib/notifications/sse-service";
import { getCommAuthSession } from "@/lib/comm/auth-helper";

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
});
