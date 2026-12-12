import React from "react";
import { renderToString } from "react-dom/server";
import mongoose from "mongoose";
import { NextRequest } from "next/server";
import dbConnect from "@/lib/db";
import User from "@/models/User";
import UserBlock from "@/models/UserBlock";
import ChatConversation from "@/models/ChatConversation";
import ChatMessage from "@/models/ChatMessage";
import CallSession from "@/models/CallSession";
import IncidentAlert from "@/models/IncidentAlert";
import IncidentWatchConfig from "@/models/IncidentWatchConfig";
import { clearCommRateLimitsForTests } from "@/lib/comm/rate-limit";
import { resolveUserAvatarUrl } from "@/lib/comm/avatars";
import {
  clearRealtimeHubForTests,
  createCallRoom,
  EMPTY_ROOM_TTL_MS,
  getActiveCallRoom,
  isUserOnline,
  joinCallRoom,
  leaveCallRoom,
  markUserOffline,
  MAX_MESH_PARTICIPANTS,
  PRESENCE_TTL_MS,
  RING_TIMEOUT_MS,
  runRealtimeHubGC,
  touchUserPresence,
} from "@/lib/comm/realtime-hub";
import {
  getActiveSSEConnectionCount,
  publishCommEvent,
  publishCommEventToMany,
  registerSSEClient,
} from "@/lib/notifications/sse-service";

const mockGetServerSession = jest.fn();
jest.mock("next-auth", () => ({
  getServerSession: () => mockGetServerSession(),
}));

const mockDeleteAttachments = jest.fn().mockResolvedValue({ success: true });
const mockGetSignedUrl = jest
  .fn()
  .mockResolvedValue({ success: true, url: "https://signed.cloudinary.test/file.png" });
jest.mock("@/actions/cloudinary.actions", () => ({
  deleteAttachments: (...args: unknown[]) => mockDeleteAttachments(...args),
  getSignedUrl: (...args: unknown[]) => mockGetSignedUrl(...args),
}));

const mockCloudinaryDestroy = jest.fn().mockResolvedValue({ result: "ok" });
jest.mock("cloudinary", () => ({
  v2: {
    config: jest.fn(),
    uploader: {
      destroy: (...args: unknown[]) => mockCloudinaryDestroy(...args),
      upload_stream: jest.fn(),
    },
  },
}));

jest.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
}));

import { GET as getAsset } from "@/app/api/assets/[...publicId]/route";
import {
  GET as getBlocks,
  POST as blockUser,
  DELETE as unblockUser,
} from "@/app/api/comm/blocks/route";
import {
  GET as getCommPrefs,
  PATCH as patchCommPrefs,
} from "@/app/api/comm/preferences/route";
import { PATCH as patchUserProfile } from "@/app/api/user/profile/route";
import { GET as getIncidentsHealth } from "@/app/api/incidents/health/route";
import {
  GET as getIncidents,
  POST as createIncident,
} from "@/app/api/incidents/route";
import { PATCH as updateIncidentStatus } from "@/app/api/incidents/[id]/route";
import {
  GET as getIncidentConfig,
  PATCH as patchIncidentConfig,
} from "@/app/api/incidents/config/route";
import { CommProvider } from "@/context/CommContext";
import { CommAvatar } from "@/components/comm/CommAvatar";
import { GlobalCallLayer } from "@/components/comm/GlobalCallLayer";
import { MessengerWorkspace } from "@/components/comm/MessengerWorkspace";
import { MeetLobbyClient } from "@/components/comm/MeetLobbyClient";
import { AiIncidentWatchdogCard } from "@/components/admin/AiIncidentWatchdogCard";

import { GET as getUsers } from "@/app/api/comm/users/route";
import {
  GET as getConversations,
  POST as createConversation,
} from "@/app/api/comm/conversations/route";
import {
  PATCH as patchConversation,
  DELETE as deleteConversation,
} from "@/app/api/comm/conversations/[id]/route";
import {
  GET as getMessages,
  POST as sendMessage,
} from "@/app/api/comm/conversations/[id]/messages/route";
import {
  PATCH as patchMessage,
  DELETE as deleteMessage,
} from "@/app/api/comm/conversations/[id]/messages/[messageId]/route";
import { POST as markRead } from "@/app/api/comm/conversations/[id]/read/route";
import { GET as getCalls, POST as createCall } from "@/app/api/comm/calls/route";
import {
  GET as getCallDetails,
  POST as callAction,
} from "@/app/api/comm/calls/[callId]/route";
import { POST as sendSignal } from "@/app/api/comm/calls/[callId]/signal/route";

function setSessionUser(user: { _id: mongoose.Types.ObjectId; name: string; email: string }) {
  mockGetServerSession.mockResolvedValue({
    user: { id: user._id.toString(), name: user.name, email: user.email },
  });
}

function makeJsonReq(url: string, method: string, body?: unknown) {
  return new NextRequest(url, {
    method,
    headers: { "Content-Type": "application/json" },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

describe("Messages, Real-time SSE Hub, WebRTC Calls & Meet Suite", () => {
  let alice: { _id: mongoose.Types.ObjectId; name: string; email: string };
  let bob: { _id: mongoose.Types.ObjectId; name: string; email: string };
  let charlie: { _id: mongoose.Types.ObjectId; name: string; email: string };
  let dave: { _id: mongoose.Types.ObjectId; name: string; email: string };

  beforeAll(async () => {
    await dbConnect();
  });

  beforeEach(async () => {
    clearRealtimeHubForTests();
    clearCommRateLimitsForTests();
    mockDeleteAttachments.mockClear();
    mockCloudinaryDestroy.mockClear();

    await Promise.all([
      User.deleteMany({}),
      UserBlock.deleteMany({}),
      ChatConversation.deleteMany({}),
      ChatMessage.deleteMany({}),
      CallSession.deleteMany({}),
      IncidentAlert.deleteMany({}),
      IncidentWatchConfig.deleteMany({}),
    ]);

    const created = await User.create([
      { name: "Alice Rahman", email: "alice@manageo.test", passwordHash: "h" },
      { name: "Bob Karim", email: "bob@manageo.test", passwordHash: "h" },
      { name: "Charlie Hasan", email: "charlie@manageo.test", passwordHash: "h" },
      { name: "Dave Noor", email: "dave@manageo.test", passwordHash: "h" },
    ]);

    alice = { _id: created[0]._id, name: created[0].name, email: created[0].email };
    bob = { _id: created[1]._id, name: created[1].name, email: created[1].email };
    charlie = { _id: created[2]._id, name: created[2].name, email: created[2].email };
    dave = { _id: created[3]._id, name: created[3].name, email: created[3].email };
  });

  describe("SSE Multiplexing & Memory Guardrails", () => {
    it("caps per-user SSE tabs to 8 and prunes dead throwing controllers", () => {
      const uid = "sse-cap-user";
      const controllers: Array<{ close: jest.Mock; enqueue: jest.Mock }> = [];
      const cleanups: Array<() => void> = [];

      for (let i = 0; i < 9; i++) {
        const ctrl = {
          close: jest.fn(),
          enqueue: jest.fn(),
        };
        controllers.push(ctrl);
        cleanups.push(
          registerSSEClient(uid, ctrl as unknown as ReadableStreamDefaultController)
        );
      }

      expect(getActiveSSEConnectionCount(uid)).toBe(8);
      expect(controllers[0].close).toHaveBeenCalledTimes(1);

      // Simulate controller 1 throwing on enqueue -> auto-pruned
      controllers[1].enqueue.mockImplementation(() => {
        throw new Error("Stream closed");
      });
      controllers[2].enqueue.mockClear();

      publishCommEvent(uid, {
        type: "presence:update",
        userId: "someone",
        online: true,
      });

      expect(getActiveSSEConnectionCount(uid)).toBe(7);

      const frame = Buffer.from(controllers[2].enqueue.mock.calls[0][0]).toString("utf8");
      expect(frame).toContain("event: comm\n");
      expect(frame).toContain('"type":"presence:update"');

      // Cleanup
      for (const cleanup of cleanups) {
        cleanup();
      }
      expect(getActiveSSEConnectionCount(uid)).toBe(0);
    });

    it("excludes excludeUserId in publishCommEventToMany", () => {
      const u1Ctrl = { close: jest.fn(), enqueue: jest.fn() };
      const u2Ctrl = { close: jest.fn(), enqueue: jest.fn() };
      const clean1 = registerSSEClient("u1", u1Ctrl as unknown as ReadableStreamDefaultController);
      const clean2 = registerSSEClient("u2", u2Ctrl as unknown as ReadableStreamDefaultController);
      u1Ctrl.enqueue.mockClear();
      u2Ctrl.enqueue.mockClear();

      publishCommEventToMany(
        ["u1", "u2"],
        { type: "presence:update", userId: "u1", online: true },
        "u1"
      );

      expect(u1Ctrl.enqueue).not.toHaveBeenCalled();
      expect(u2Ctrl.enqueue).toHaveBeenCalledTimes(1);

      clean1();
      clean2();
    });
  });

  describe("Realtime Hub Presence, Caps & GC", () => {
    it("enforces MAX_MESH_PARTICIPANTS = 8 and expires stale rooms & presence via GC", () => {
      touchUserPresence("u-pres");
      expect(isUserOnline("u-pres")).toBe(true);
      markUserOffline("u-pres");
      expect(isUserOnline("u-pres")).toBe(false);

      touchUserPresence("u-ttl");
      runRealtimeHubGC(Date.now() + PRESENCE_TTL_MS + 1000);
      expect(isUserOnline("u-ttl")).toBe(false);

      const room = createCallRoom({
        callId: "call-cap",
        roomCode: "cap-room-001",
        title: "Big Call",
        mode: "video",
        isGroup: true,
        hostId: "host-0",
        hostName: "Host",
        invitedUserIds: ["u1", "u2"],
      });
      expect(room.participants).toHaveLength(1);

      for (let i = 1; i < MAX_MESH_PARTICIPANTS; i++) {
        const res = joinCallRoom({
          callId: "call-cap",
          userId: `peer-${i}`,
          name: `Peer ${i}`,
        });
        expect(res.ok).toBe(true);
      }

      const overflow = joinCallRoom({
        callId: "call-cap",
        userId: "peer-overflow",
        name: "Overflow",
      });
      expect(overflow.ok).toBe(false);

      // Simulate ringing room timeout
      createCallRoom({
        callId: "ring-timeout",
        roomCode: "ring-001",
        title: "Missed Ring",
        mode: "audio",
        isGroup: false,
        hostId: "h1",
        hostName: "H1",
        invitedUserIds: ["p1"],
      });
      runRealtimeHubGC(Date.now() + RING_TIMEOUT_MS + 1000);
      expect(getActiveCallRoom("ring-timeout")).toBeNull();

      // 1-on-1 call ends immediately when participant leaves
      const dmRoom = createCallRoom({
        callId: "dm-room",
        roomCode: "dm-001",
        title: "DM Call",
        mode: "audio",
        isGroup: false,
        hostId: "h1",
        hostName: "H1",
        invitedUserIds: ["h2"],
      });
      const dmLeft = leaveCallRoom(dmRoom.callId, "h1");
      expect(dmLeft.shouldEndRoom).toBe(true);

      // Open group Meet waits EMPTY_ROOM_TTL_MS before GC evicts it
      const solo = createCallRoom({
        callId: "solo-room",
        roomCode: "solo-001",
        title: "Solo Meet",
        mode: "video",
        isGroup: true,
        hostId: "h2",
        hostName: "H2",
        invitedUserIds: [],
      });
      const left = leaveCallRoom(solo.callId, "h2");
      expect(left.shouldEndRoom).toBe(false);
      runRealtimeHubGC(Date.now() + EMPTY_ROOM_TTL_MS + 1000);
      expect(getActiveCallRoom("solo-room")).toBeNull();
    });
  });

  describe("1-on-1 & Group Messaging APIs", () => {
    it("deduplicates direct conversations between Alice and Bob", async () => {
      setSessionUser(alice);
      const res1 = await createConversation(
        makeJsonReq("http://localhost/api/comm/conversations", "POST", {
          type: "direct",
          targetUserId: bob._id.toString(),
        })
      );
      expect(res1.status).toBe(201);
      const data1 = await res1.json();

      setSessionUser(bob);
      const res2 = await createConversation(
        makeJsonReq("http://localhost/api/comm/conversations", "POST", {
          type: "direct",
          targetUserId: alice._id.toString(),
        })
      );
      expect(res2.status).toBe(201);
      const data2 = await res2.json();

      expect(data1.conversation.id).toBe(data2.conversation.id);
    });

    it("supports user directory search", async () => {
      setSessionUser(alice);
      const res = await getUsers(
        new NextRequest("http://localhost/api/comm/users?q=charlie")
      );
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.users).toHaveLength(1);
      expect(data.users[0].name).toBe("Charlie Hasan");
    });

    it("handles group creation, admin authorization, pagination, reply, reaction, edit, read receipts, and soft delete + Cloudinary cleanup", async () => {
      setSessionUser(alice);
      const groupRes = await createConversation(
        makeJsonReq("http://localhost/api/comm/conversations", "POST", {
          type: "group",
          name: "Engineering Sync",
          memberIds: [bob._id.toString(), charlie._id.toString()],
        })
      );
      expect(groupRes.status).toBe(201);
      const { conversation } = await groupRes.json();
      const convId = conversation.id as string;

      // Bob (member, non-admin) cannot rename group
      setSessionUser(bob);
      const bobRename = await patchConversation(
        makeJsonReq(`http://localhost/api/comm/conversations/${convId}`, "PATCH", {
          name: "Hacked Name",
        }),
        { params: Promise.resolve({ id: convId }) }
      );
      expect(bobRename.status).toBe(403);

      // Alice (admin) renames and adds Dave
      setSessionUser(alice);
      const aliceEdit = await patchConversation(
        makeJsonReq(`http://localhost/api/comm/conversations/${convId}`, "PATCH", {
          name: "Core Engineering",
          addMemberIds: [dave._id.toString()],
        }),
        { params: Promise.resolve({ id: convId }) }
      );
      expect(aliceEdit.status).toBe(200);
      const updatedGroup = await aliceEdit.json();
      expect(updatedGroup.conversation.name).toBe("Core Engineering");
      expect(updatedGroup.conversation.participants).toHaveLength(4);

      // Send 3 messages with replyTo and Cloudinary attachment on msg3
      const m1Res = await sendMessage(
        makeJsonReq(`http://localhost/api/comm/conversations/${convId}/messages`, "POST", {
          content: "First message",
        }),
        { params: Promise.resolve({ id: convId }) }
      );
      const { message: m1 } = await m1Res.json();

      await sendMessage(
        makeJsonReq(`http://localhost/api/comm/conversations/${convId}/messages`, "POST", {
          content: "Second message",
        }),
        { params: Promise.resolve({ id: convId }) }
      );

      const m3Res = await sendMessage(
        makeJsonReq(`http://localhost/api/comm/conversations/${convId}/messages`, "POST", {
          content: "Third message with attachment",
          replyToMessageId: m1.id,
          attachments: [
            {
              url: "https://res.cloudinary.com/demo/image/upload/v1/doc.png",
              publicId: `manageo/chat/${alice._id}/doc-123`,
              resourceType: "image",
              originalFilename: "spec.png",
            },
          ],
        }),
        { params: Promise.resolve({ id: convId }) }
      );
      expect(m3Res.status).toBe(201);
      const { message: m3 } = await m3Res.json();
      expect(m3.replyTo.messageId).toBe(m1.id);

      // Bob marks conversation read -> unread count drops to 0
      setSessionUser(bob);
      const convListBefore = await getConversations(
        new NextRequest("http://localhost/api/comm/conversations")
      );
      const beforeJson = await convListBefore.json();
      const bobConvBefore = beforeJson.conversations.find(
        (c: { id: string }) => c.id === convId
      );
      expect(bobConvBefore.unreadCount).toBeGreaterThanOrEqual(3);

      const readRes = await markRead(
        makeJsonReq(`http://localhost/api/comm/conversations/${convId}/read`, "POST"),
        { params: Promise.resolve({ id: convId }) }
      );
      expect(readRes.status).toBe(200);

      const convListAfter = await getConversations(
        new NextRequest("http://localhost/api/comm/conversations")
      );
      const afterJson = await convListAfter.json();
      const bobConvAfter = afterJson.conversations.find(
        (c: { id: string }) => c.id === convId
      );
      expect(bobConvAfter.unreadCount).toBe(0);

      // Pagination check (limit=2 returns latest 2 and hasMore=true)
      const page1Res = await getMessages(
        new NextRequest(`http://localhost/api/comm/conversations/${convId}/messages?limit=2`),
        { params: Promise.resolve({ id: convId }) }
      );
      const page1 = await page1Res.json();
      expect(page1.messages).toHaveLength(2);
      expect(page1.hasMore).toBe(true);
      expect(page1.nextCursor).toBeTruthy();

      const page2Res = await getMessages(
        new NextRequest(
          `http://localhost/api/comm/conversations/${convId}/messages?limit=2&cursor=${page1.nextCursor}`
        ),
        { params: Promise.resolve({ id: convId }) }
      );
      const page2 = await page2Res.json();
      expect(page2.messages.length).toBeGreaterThanOrEqual(2);

      // Bob reacts to m1, cannot edit m1 (403)
      const reactAdd = await patchMessage(
        makeJsonReq(
          `http://localhost/api/comm/conversations/${convId}/messages/${m1.id}`,
          "PATCH",
          { emoji: "🔥" }
        ),
        { params: Promise.resolve({ id: convId, messageId: m1.id }) }
      );
      expect((await reactAdd.json()).message.reactions[0].userIds).toContain(
        bob._id.toString()
      );

      const bobEditFail = await patchMessage(
        makeJsonReq(
          `http://localhost/api/comm/conversations/${convId}/messages/${m1.id}`,
          "PATCH",
          { content: "Tampered" }
        ),
        { params: Promise.resolve({ id: convId, messageId: m1.id }) }
      );
      expect(bobEditFail.status).toBe(403);

      // Alice edits m1 and soft-deletes m3 -> Cloudinary deleteAttachments called!
      setSessionUser(alice);
      const aliceEditMsg = await patchMessage(
        makeJsonReq(
          `http://localhost/api/comm/conversations/${convId}/messages/${m1.id}`,
          "PATCH",
          { content: "Edited first message" }
        ),
        { params: Promise.resolve({ id: convId, messageId: m1.id }) }
      );
      expect((await aliceEditMsg.json()).message.editedAt).toBeTruthy();

      const delM3 = await deleteMessage(
        makeJsonReq(
          `http://localhost/api/comm/conversations/${convId}/messages/${m3.id}`,
          "DELETE"
        ),
        { params: Promise.resolve({ id: convId, messageId: m3.id }) }
      );
      expect(delM3.status).toBe(200);
      expect(mockCloudinaryDestroy).toHaveBeenCalledWith(
        `manageo/chat/${alice._id}/doc-123`,
        expect.objectContaining({ resource_type: expect.any(String), type: "authenticated" })
      );

      // Bob leaves group, then Alice deletes the whole group
      setSessionUser(bob);
      const leaveRes = await patchConversation(
        makeJsonReq(`http://localhost/api/comm/conversations/${convId}`, "PATCH", {
          leaveGroup: true,
        }),
        { params: Promise.resolve({ id: convId }) }
      );
      expect(leaveRes.status).toBe(200);

      setSessionUser(alice);
      const delGroup = await deleteConversation(
        makeJsonReq(`http://localhost/api/comm/conversations/${convId}`, "DELETE"),
        { params: Promise.resolve({ id: convId }) }
      );
      expect(delGroup.status).toBe(200);
    });
  });

  describe("Calls, WebRTC Signaling Security & Instant Meet", () => {
    it("runs full 1-on-1 video call lifecycle with membership checks, WebRTC signal relay, and duration recording", async () => {
      setSessionUser(alice);
      const dmRes = await createConversation(
        makeJsonReq("http://localhost/api/comm/conversations", "POST", {
          type: "direct",
          targetUserId: bob._id.toString(),
        })
      );
      const { conversation } = await dmRes.json();

      // Pending DM cannot initiate audio/video calls before recipient accepts
      const blockedCallBeforeAccept = await createCall(
        makeJsonReq("http://localhost/api/comm/calls", "POST", {
          conversationId: conversation.id,
          mode: "video",
        })
      );
      expect(blockedCallBeforeAccept.status).toBe(403);

      // Recipient accepts DM request
      setSessionUser(bob);
      const acceptRes = await patchConversation(
        makeJsonReq(`http://localhost/api/comm/conversations/${conversation.id}`, "PATCH", {
          requestAction: "accept",
        }),
        { params: Promise.resolve({ id: conversation.id }) }
      );
      expect(acceptRes.status).toBe(200);

      setSessionUser(alice);
      const startCallRes = await createCall(
        makeJsonReq("http://localhost/api/comm/calls", "POST", {
          conversationId: conversation.id,
          mode: "video",
        })
      );
      expect(startCallRes.status).toBe(201);
      const { call, message } = await startCallRes.json();
      expect(call.mode).toBe("video");
      expect(call.roomCode).toBeTruthy();
      expect(message.type).toBe("call");

      // Charlie is NOT in the Alice-Bob DM -> must receive 403 on call inspection, join, and signaling
      setSessionUser(charlie);
      const charlieGet = await getCallDetails(
        new NextRequest(`http://localhost/api/comm/calls/${call.callId}`),
        { params: Promise.resolve({ callId: call.callId }) }
      );
      expect(charlieGet.status).toBe(403);

      const charlieSignal = await sendSignal(
        makeJsonReq(`http://localhost/api/comm/calls/${call.callId}/signal`, "POST", {
          targetUserId: alice._id.toString(),
          signalType: "offer",
          payload: { sdp: "fake", type: "offer" },
        }),
        { params: Promise.resolve({ callId: call.callId }) }
      );
      expect(charlieSignal.status).toBe(403);

      // Bob accepts call
      setSessionUser(bob);
      const bobAccept = await callAction(
        makeJsonReq(`http://localhost/api/comm/calls/${call.callId}`, "POST", {
          action: "accept",
          media: { audioEnabled: true, videoEnabled: true },
        }),
        { params: Promise.resolve({ callId: call.callId }) }
      );
      expect(bobAccept.status).toBe(200);
      const acceptedJson = await bobAccept.json();
      expect(acceptedJson.call.participants).toHaveLength(2);

      // Alice relays offer & ICE to Bob via SSE
      const bobCtrl = { close: jest.fn(), enqueue: jest.fn() };
      const cleanBob = registerSSEClient(
        bob._id.toString(),
        bobCtrl as unknown as ReadableStreamDefaultController
      );
      bobCtrl.enqueue.mockClear();

      setSessionUser(alice);
      const signalRes = await sendSignal(
        makeJsonReq(`http://localhost/api/comm/calls/${call.callId}/signal`, "POST", {
          targetUserId: bob._id.toString(),
          signalType: "offer",
          payload: { type: "offer", sdp: "v=0..." },
        }),
        { params: Promise.resolve({ callId: call.callId }) }
      );
      expect(signalRes.status).toBe(200);
      expect(bobCtrl.enqueue).toHaveBeenCalledTimes(1);
      const sigFrame = Buffer.from(bobCtrl.enqueue.mock.calls[0][0]).toString("utf8");
      expect(sigFrame).toContain('"type":"rtc:signal"');
      expect(sigFrame).toContain('"signalType":"offer"');

      cleanBob();

      // End call cleanly
      const endRes = await callAction(
        makeJsonReq(`http://localhost/api/comm/calls/${call.callId}`, "POST", {
          action: "end",
        }),
        { params: Promise.resolve({ callId: call.callId }) }
      );
      expect(endRes.status).toBe(200);

      const historyRes = await getCalls(
        new NextRequest("http://localhost/api/comm/calls")
      );
      const historyData = await historyRes.json();
      expect(historyData.history.length).toBeGreaterThanOrEqual(1);
      expect(historyData.history[0].status).toBe("ended");
    });

    it("supports Instant Meet room creation & joining via roomCode", async () => {
      setSessionUser(alice);
      const meetRes = await createCall(
        makeJsonReq("http://localhost/api/comm/calls", "POST", {
          isInstantMeet: true,
          mode: "video",
          title: "Design Review",
        })
      );
      expect(meetRes.status).toBe(201);
      const { call, meetPath } = await meetRes.json();
      expect(meetPath).toContain(call.roomCode);

      setSessionUser(bob);
      const bobJoin = await callAction(
        makeJsonReq(`http://localhost/api/comm/calls/${call.roomCode}`, "POST", {
          action: "join",
        }),
        { params: Promise.resolve({ callId: call.roomCode }) }
      );
      expect(bobJoin.status).toBe(200);
      expect((await bobJoin.json()).call.participants).toHaveLength(2);
    });

    it("enforces strict conversation membership ACL on chat attachments in /api/assets/[...publicId]", async () => {
      setSessionUser(alice);
      const dmRes = await createConversation(
        makeJsonReq("http://localhost/api/comm/conversations", "POST", {
          type: "direct",
          targetUserId: bob._id.toString(),
        })
      );
      const { conversation } = await dmRes.json();

      await sendMessage(
        makeJsonReq(
          `http://localhost/api/comm/conversations/${conversation.id}/messages`,
          "POST",
          {
            content: "Private contract PDF",
            attachments: [
              {
                url: "https://res.cloudinary.com/demo/image/upload/v1/contract.png",
                publicId: "manageo/chat/private-contract-99",
                resourceType: "image",
                originalFilename: "contract.png",
              },
            ],
          }
        ),
        { params: Promise.resolve({ id: conversation.id }) }
      );

      // Participant (Bob) is allowed and redirected to signed URL
      setSessionUser(bob);
      const bobAssetRes = await getAsset(
        new NextRequest("http://localhost/api/assets/manageo/chat/private-contract-99"),
        { params: Promise.resolve({ publicId: ["manageo", "chat", "private-contract-99"] }) }
      );
      expect(bobAssetRes.status).toBe(307);

      // Non-participant (Charlie) must be denied with 403
      setSessionUser(charlie);
      const charlieAssetRes = await getAsset(
        new NextRequest("http://localhost/api/assets/manageo/chat/private-contract-99"),
        { params: Promise.resolve({ publicId: ["manageo", "chat", "private-contract-99"] }) }
      );
      expect(charlieAssetRes.status).toBe(403);
    });
  });

  describe("SSR & Provider Export Verification", () => {
    it("verifies next-auth/react SessionProvider export and renders CommProvider, GlobalCallLayer, MessengerWorkspace & MeetLobbyClient via SSR", () => {
      const nextAuthReact = jest.requireActual("next-auth/react") as {
        SessionProvider?: unknown;
      };
      expect(typeof nextAuthReact.SessionProvider).toBe("function");

      const currentUser = {
        id: alice._id.toString(),
        name: alice.name,
        email: alice.email,
      };

      const workspaceHtml = renderToString(
        React.createElement(CommProvider, {
          currentUser,
          children: React.createElement(
            React.Fragment,
            null,
            React.createElement(MessengerWorkspace, { initialConversations: [] }),
            React.createElement(GlobalCallLayer)
          ),
        })
      );
      expect(workspaceHtml).toContain("Messages &amp; Meet");

      const lobbyHtml = renderToString(
        React.createElement(CommProvider, {
          currentUser,
          children: React.createElement(MeetLobbyClient, {
            roomCode: "abc-defg-hij",
            callId: "call-ssr-1",
            title: "SSR Verification Meet",
            defaultMode: "video",
            status: "active",
            activeParticipantCount: 1,
          }),
        })
      );
      expect(lobbyHtml).toContain("SSR Verification Meet");
      expect(lobbyHtml).toContain("Join Meeting Now");

      const avatarHtml = renderToString(
        React.createElement(CommAvatar, {
          name: "Alice Rahman",
          userId: currentUser.id,
          avatarUrl: "preset:aurora",
          online: true,
        })
      );
      expect(avatarHtml).toContain("<svg");
      expect(avatarHtml).toContain("bg-dev_coder");

      const watchdogHtml = renderToString(
        React.createElement(AiIncidentWatchdogCard, {
          users: [
            {
              _id: alice._id.toString(),
              name: alice.name,
              email: alice.email,
              isPlatformAdmin: true,
            },
          ],
        })
      );
      expect(watchdogHtml).toContain("AI System Incident Watchdog");
    });
  });

  describe("Requests, Blocking, Delete Scope, Avatars, Ringtones, Room Lock & AI Incident Watchdog", () => {
    it("enforces first message request flow (1 intro msg limit until accepted) & block/unblock", async () => {
      setSessionUser(alice);
      const dmRes = await createConversation(
        makeJsonReq("http://localhost/api/comm/conversations", "POST", {
          type: "direct",
          targetUserId: bob._id.toString(),
          introMessage: "Hi Bob, can we discuss Q4 tasks?",
        })
      );
      expect(dmRes.status).toBe(201);
      const { conversation } = await dmRes.json();
      expect(conversation.requestStatus).toBe("pending");
      expect(conversation.requestMessageCount).toBe(1);

      // Alice cannot send a 2nd message while Bob hasn't accepted
      const secondMsg = await sendMessage(
        makeJsonReq(`http://localhost/api/comm/conversations/${conversation.id}/messages`, "POST", {
          content: "Following up!",
        }),
        { params: Promise.resolve({ id: conversation.id }) }
      );
      expect(secondMsg.status).toBe(403);

      // Alice cannot accept her own outgoing request
      const aliceSelfAccept = await patchConversation(
        makeJsonReq(`http://localhost/api/comm/conversations/${conversation.id}`, "PATCH", {
          requestAction: "accept",
        }),
        { params: Promise.resolve({ id: conversation.id }) }
      );
      expect(aliceSelfAccept.status).toBe(403);

      // Bob accepts the request -> both can message & call freely
      setSessionUser(bob);
      const bobAccept = await patchConversation(
        makeJsonReq(`http://localhost/api/comm/conversations/${conversation.id}`, "PATCH", {
          requestAction: "accept",
        }),
        { params: Promise.resolve({ id: conversation.id }) }
      );
      expect(bobAccept.status).toBe(200);

      setSessionUser(alice);
      const postAcceptMsg = await sendMessage(
        makeJsonReq(`http://localhost/api/comm/conversations/${conversation.id}/messages`, "POST", {
          content: "Thanks for accepting!",
        }),
        { params: Promise.resolve({ id: conversation.id }) }
      );
      expect(postAcceptMsg.status).toBe(201);

      // Bob blocks Alice -> Alice disappears from Bob's block list? Wait: Alice is in Bob's block list, and Alice cannot search/DM Bob!
      setSessionUser(bob);
      const blockRes = await blockUser(
        makeJsonReq("http://localhost/api/comm/blocks", "POST", {
          targetUserId: alice._id.toString(),
          reason: "Spam",
        })
      );
      expect(blockRes.status).toBe(201);

      const blocksListRes = await getBlocks(
        new NextRequest("http://localhost/api/comm/blocks")
      );
      const blocksJson = await blocksListRes.json();
      expect(blocksJson.blockedUsers).toHaveLength(1);
      expect(blocksJson.blockedUsers[0].id).toBe(alice._id.toString());

      // Alice is rejected from messaging or calling Bob while blocked
      setSessionUser(alice);
      const blockedMsgRes = await sendMessage(
        makeJsonReq(`http://localhost/api/comm/conversations/${conversation.id}/messages`, "POST", {
          content: "Should fail",
        }),
        { params: Promise.resolve({ id: conversation.id }) }
      );
      expect(blockedMsgRes.status).toBe(403);

      const blockedUsersDir = await getUsers(
        new NextRequest("http://localhost/api/comm/users?q=Bob")
      );
      expect((await blockedUsersDir.json()).users).toHaveLength(0);

      // Bob unblocks Alice -> messaging works again
      setSessionUser(bob);
      const unblockRes = await unblockUser(
        new NextRequest(
          `http://localhost/api/comm/blocks?targetUserId=${alice._id.toString()}`,
          { method: "DELETE" }
        )
      );
      expect(unblockRes.status).toBe(200);

      setSessionUser(alice);
      const unblockedMsg = await sendMessage(
        makeJsonReq(`http://localhost/api/comm/conversations/${conversation.id}/messages`, "POST", {
          content: "Back online!",
        }),
        { params: Promise.resolve({ id: conversation.id }) }
      );
      expect(unblockedMsg.status).toBe(201);
    });

    it("supports Delete for Me (hidden only for deleter, Cloudinary intact) vs Delete for Everyone", async () => {
      setSessionUser(alice);
      const grpRes = await createConversation(
        makeJsonReq("http://localhost/api/comm/conversations", "POST", {
          type: "group",
          name: "Media Group",
          memberIds: [bob._id.toString()],
        })
      );
      const { conversation } = await grpRes.json();

      const msgRes = await sendMessage(
        makeJsonReq(`http://localhost/api/comm/conversations/${conversation.id}/messages`, "POST", {
          content: "Confidential photo",
          attachments: [
            {
              url: "https://res.cloudinary.com/demo/image/upload/v1/secret.png",
              publicId: "manageo/chat/secret-img-1",
              resourceType: "image",
              originalFilename: "secret.png",
            },
          ],
        }),
        { params: Promise.resolve({ id: conversation.id }) }
      );
      const { message } = await msgRes.json();

      // Bob deletes message ONLY for himself (scope=me)
      setSessionUser(bob);
      const delMeRes = await deleteMessage(
        new NextRequest(
          `http://localhost/api/comm/conversations/${conversation.id}/messages/${message.id}?scope=me`,
          { method: "DELETE" }
        ),
        { params: Promise.resolve({ id: conversation.id, messageId: message.id }) }
      );
      expect(delMeRes.status).toBe(200);
      expect(mockDeleteAttachments).not.toHaveBeenCalled();

      // Bob no longer sees it, but Alice still sees it intact
      const bobMsgs = await getMessages(
        new NextRequest(`http://localhost/api/comm/conversations/${conversation.id}/messages`),
        { params: Promise.resolve({ id: conversation.id }) }
      );
      const bobIds = (await bobMsgs.json()).messages.map((m: { id: string }) => m.id);
      expect(bobIds).not.toContain(message.id);

      setSessionUser(alice);
      const aliceMsgs = await getMessages(
        new NextRequest(`http://localhost/api/comm/conversations/${conversation.id}/messages`),
        { params: Promise.resolve({ id: conversation.id }) }
      );
      const aliceIds = (await aliceMsgs.json()).messages.map((m: { id: string }) => m.id);
      expect(aliceIds).toContain(message.id);

      // Bob (non-admin member) cannot delete Alice's message for everyone
      setSessionUser(bob);
      const bobDelAllFail = await deleteMessage(
        new NextRequest(
          `http://localhost/api/comm/conversations/${conversation.id}/messages/${message.id}?scope=everyone`,
          { method: "DELETE" }
        ),
        { params: Promise.resolve({ id: conversation.id, messageId: message.id }) }
      );
      expect(bobDelAllFail.status).toBe(403);

      // Alice deletes for everyone -> Cloudinary cleanup runs
      setSessionUser(alice);
      const aliceDelAll = await deleteMessage(
        new NextRequest(
          `http://localhost/api/comm/conversations/${conversation.id}/messages/${message.id}?scope=everyone`,
          { method: "DELETE" }
        ),
        { params: Promise.resolve({ id: conversation.id, messageId: message.id }) }
      );
      expect(aliceDelAll.status).toBe(200);
      expect(mockCloudinaryDestroy).toHaveBeenCalledWith(
        "manageo/chat/secret-img-1",
        expect.objectContaining({ resource_type: "image", type: "authenticated" })
      );
    });

    it("resolves user profile avatars (presets & uploaded) and persists ringtone settings", async () => {
      const autoAvatar = resolveUserAvatarUrl({ id: alice._id.toString(), name: alice.name });
      expect(autoAvatar.startsWith("preset:")).toBe(true);

      const proxyAvatar = resolveUserAvatarUrl({
        id: alice._id.toString(),
        avatarPublicId: "manageo/avatars/pic1",
      });
      expect(proxyAvatar).toBe("/api/assets/manageo/avatars/pic1?resourceType=image");

      setSessionUser(alice);
      const presetSaveRes = await patchUserProfile(
        makeJsonReq("http://localhost/api/user/profile", "PATCH", {
          avatarUrl: "preset:nebula",
          avatarPublicId: null,
        })
      );
      expect(presetSaveRes.status).toBe(200);
      const aliceUpdated = await User.findById(alice._id).lean();
      expect(aliceUpdated?.avatarUrl).toBe("preset:nebula");

      const patchRing = await patchCommPrefs(
        makeJsonReq("http://localhost/api/comm/preferences", "PATCH", {
          ringtone: "crystal_marimba",
          ringtoneVolume: 0.65,
          muteMessageChime: true,
        })
      );
      expect(patchRing.status).toBe(200);
      const getRing = await getCommPrefs(
        new NextRequest("http://localhost/api/comm/preferences")
      );
      const ringJson = await getRing.json();
      expect(ringJson.commSettings.ringtone).toBe("crystal_marimba");
      expect(ringJson.commSettings.ringtoneVolume).toBe(0.65);
      expect(ringJson.commSettings.muteMessageChime).toBe(true);
    });

    it("enforces host room locking and participant kick in Meet rooms", async () => {
      setSessionUser(alice);
      const meetRes = await createCall(
        makeJsonReq("http://localhost/api/comm/calls", "POST", {
          isInstantMeet: true,
          mode: "video",
          title: "Private Boardroom",
          isLocked: true,
        })
      );
      expect(meetRes.status).toBe(201);
      const { call } = await meetRes.json();
      expect(call.isLocked).toBe(true);

      // Uninvited Charlie is blocked when locked
      setSessionUser(charlie);
      const charlieJoinLocked = await callAction(
        makeJsonReq(`http://localhost/api/comm/calls/${call.roomCode}`, "POST", {
          action: "join",
        }),
        { params: Promise.resolve({ callId: call.roomCode }) }
      );
      expect(charlieJoinLocked.status).toBe(403);

      // Alice unlocks -> Charlie can join -> Alice kicks Charlie
      setSessionUser(alice);
      const unlockRes = await callAction(
        makeJsonReq(`http://localhost/api/comm/calls/${call.callId}`, "POST", {
          action: "lock",
          locked: false,
        }),
        { params: Promise.resolve({ callId: call.callId }) }
      );
      expect(unlockRes.status).toBe(200);

      setSessionUser(charlie);
      const charlieJoinUnlocked = await callAction(
        makeJsonReq(`http://localhost/api/comm/calls/${call.roomCode}`, "POST", {
          action: "join",
        }),
        { params: Promise.resolve({ callId: call.roomCode }) }
      );
      expect(charlieJoinUnlocked.status).toBe(200);

      const charlieCtrl = { close: jest.fn(), enqueue: jest.fn() };
      const cleanCharlie = registerSSEClient(
        charlie._id.toString(),
        charlieCtrl as unknown as ReadableStreamDefaultController
      );
      charlieCtrl.enqueue.mockClear();

      setSessionUser(alice);
      const kickRes = await callAction(
        makeJsonReq(`http://localhost/api/comm/calls/${call.callId}`, "POST", {
          action: "kick",
          targetUserId: charlie._id.toString(),
        }),
        { params: Promise.resolve({ callId: call.callId }) }
      );
      expect(kickRes.status).toBe(200);
      const kickFrame = Buffer.from(charlieCtrl.enqueue.mock.calls[0][0]).toString("utf8");
      expect(kickFrame).toContain('"type":"call:kicked"');
      cleanCharlie();
    });

    it("triggers AI System Incident Alert Calls to Admins + added responders and enforces admin ACL", async () => {
      await User.updateOne({ _id: alice._id }, { $set: { isPlatformAdmin: true } });

      // Non-admin Bob cannot read or mutate Watchdog config
      setSessionUser(bob);
      const bobCfgFail = await getIncidentConfig();
      expect(bobCfgFail.status).toBe(403);

      const bobServerIncidentFail = await createIncident(
        makeJsonReq("http://localhost/api/incidents", "POST", {
          title: "Unauthorized fake server error",
          source: "server_error",
          summary: "Should fail",
        })
      );
      expect(bobServerIncidentFail.status).toBe(403);

      // Admin Alice adds Charlie as an extra incident responder
      setSessionUser(alice);
      const patchCfgRes = await patchIncidentConfig(
        makeJsonReq("http://localhost/api/incidents/config", "PATCH", {
          recipientUserIds: [charlie._id.toString()],
          voiceLang: "bn-BD",
          cooldownSeconds: 300,
        })
      );
      expect(patchCfgRes.status).toBe(200);

      // Health endpoint reports live status cleanly
      const healthRes = await getIncidentsHealth(
        new NextRequest("http://localhost/api/incidents/health")
      );
      expect(healthRes.status).toBe(200);
      const healthJson = await healthRes.json();
      expect(healthJson.dbConnected).toBe(true);

      // Connect SSE streams for Admin Alice & added responder Charlie
      const aliceCtrl = { close: jest.fn(), enqueue: jest.fn() };
      const charlieCtrl = { close: jest.fn(), enqueue: jest.fn() };
      const cleanAlice = registerSSEClient(
        alice._id.toString(),
        aliceCtrl as unknown as ReadableStreamDefaultController
      );
      const cleanCharlie = registerSSEClient(
        charlie._id.toString(),
        charlieCtrl as unknown as ReadableStreamDefaultController
      );
      aliceCtrl.enqueue.mockClear();
      charlieCtrl.enqueue.mockClear();

      // Script reports critical outage via webhook secret
      process.env.INCIDENT_WEBHOOK_SECRET = "test-watchdog-secret-123";
      const scriptPost = await createIncident(
        new NextRequest("http://localhost/api/incidents", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer test-watchdog-secret-123",
          },
          body: JSON.stringify({
            title: "Production 500 Spike",
            severity: "critical",
            source: "script",
            route: "/dashboard/money",
            summary: "HTTP 500 returned twice consecutively",
          }),
        })
      );
      expect(scriptPost.status).toBe(201);
      const scriptJson = await scriptPost.json();
      expect(scriptJson.notifiedCount).toBe(2);
      expect(scriptJson.deduplicated).toBe(false);

      const aliceFrame = Buffer.from(aliceCtrl.enqueue.mock.calls[0][0]).toString("utf8");
      const charlieFrame = Buffer.from(charlieCtrl.enqueue.mock.calls[0][0]).toString("utf8");
      expect(aliceFrame).toContain('"type":"ai:incident_call"');
      expect(charlieFrame).toContain('"type":"ai:incident_call"');

      // Duplicate occurrence within cooldown is deduplicated without ringing again
      const dupPost = await createIncident(
        new NextRequest("http://localhost/api/incidents", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer test-watchdog-secret-123",
          },
          body: JSON.stringify({
            title: "Production 500 Spike",
            severity: "critical",
            source: "script",
            route: "/dashboard/money",
            summary: "HTTP 500 repeated",
          }),
        })
      );
      const dupJson = await dupPost.json();
      expect(dupJson.deduplicated).toBe(true);
      expect(dupJson.incident.occurrences).toBe(2);

      // Responder Charlie can list & resolve the incident, emitting ai:incident_resolved
      aliceCtrl.enqueue.mockClear();
      setSessionUser(charlie);
      const charlieIncList = await getIncidents(
        new NextRequest("http://localhost/api/incidents")
      );
      expect(charlieIncList.status).toBe(200);

      const resolveRes = await updateIncidentStatus(
        makeJsonReq(`http://localhost/api/incidents/${scriptJson.incident._id}`, "PATCH", {
          action: "resolve",
        }),
        { params: Promise.resolve({ id: scriptJson.incident._id }) }
      );
      expect(resolveRes.status).toBe(200);
      const resolvedFrame = Buffer.from(aliceCtrl.enqueue.mock.calls[0][0]).toString("utf8");
      expect(resolvedFrame).toContain('"type":"ai:incident_resolved"');

      cleanAlice();
      cleanCharlie();
      delete process.env.INCIDENT_WEBHOOK_SECRET;
    });
  });
});
