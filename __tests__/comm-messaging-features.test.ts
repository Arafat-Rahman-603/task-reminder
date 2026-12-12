import fs from "fs";
import path from "path";
import React from "react";
import { renderToString } from "react-dom/server";
import mongoose from "mongoose";
import { NextRequest } from "next/server";
import dbConnect from "@/lib/db";
import User from "@/models/User";
import UserBlock from "@/models/UserBlock";
import Workspace from "@/models/Workspace";
import WorkspaceMembership from "@/models/WorkspaceMembership";
import UpgradeRequest from "@/models/UpgradeRequest";
import ChatConversation from "@/models/ChatConversation";
import ChatMessage from "@/models/ChatMessage";
import CallSession from "@/models/CallSession";
import { isAudioAsset, isImageAsset, isVideoAsset } from "@/lib/media-utils";
import {
  AVATAR_PRESET_IDS,
  AVATAR_PRESETS,
  LEGACY_PRESET_MAP,
  getAvatarPresetConfig,
  normalizeAvatarPresetId,
  resolveUserAvatarUrl,
  type LegacyAvatarPresetId,
} from "@/lib/comm/avatars";
import { clearCommRateLimitsForTests } from "@/lib/comm/rate-limit";
import { clearRealtimeHubForTests } from "@/lib/comm/realtime-hub";
import { ensureWorkspaceTeamChannels } from "@/lib/comm/team-sync";
import {
  getActiveSSEConnectionCount,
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

const mockSendEmail = jest.fn().mockResolvedValue(true);
jest.mock("@/lib/email/resend", () => ({
  sendEmail: (...args: unknown[]) => mockSendEmail(...args),
}));

jest.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
}));

import { CommAvatar } from "@/components/comm/CommAvatar";
import { detectPreviewFileType } from "@/components/ui/FilePreviewModal";
import { GET as getUsers } from "@/app/api/comm/users/route";
import { DELETE as deleteDraftUpload } from "@/app/api/comm/upload/route";
import {
  GET as getUpgradeRequests,
  POST as submitUpgradeRequest,
  DELETE as cancelUpgradeRequest,
} from "@/app/api/upgrade-request/route";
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
  DELETE as deleteMessageRoute,
} from "@/app/api/comm/conversations/[id]/messages/[messageId]/route";
import { POST as openViewOnce } from "@/app/api/comm/conversations/[id]/messages/[messageId]/view-once/route";
import { POST as clearChat } from "@/app/api/comm/conversations/[id]/clear/route";
import { POST as createCall } from "@/app/api/comm/calls/route";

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

describe("Messaging, Media/Voice Notes, Search, Clear Chat, Team Workspace Sync, Group Permissions & Character Avatars", () => {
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
    mockSendEmail.mockClear();

    await Promise.all([
      User.deleteMany({}),
      UserBlock.deleteMany({}),
      Workspace.deleteMany({}),
      WorkspaceMembership.deleteMany({}),
      UpgradeRequest.deleteMany({}),
      ChatConversation.deleteMany({}),
      ChatMessage.deleteMany({}),
      CallSession.deleteMany({}),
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

  afterAll(async () => {
    clearRealtimeHubForTests();
    clearCommRateLimitsForTests();
  });

  describe("1. Media & Voice Note Classification", () => {
    it("isAudioAsset classifies voice notes, audio extensions, and audio MIME types accurately", () => {
      expect(
        isAudioAsset({
          resourceType: "video",
          originalFilename: "voice-note-123.webm",
          url: "https://res.cloudinary.com/demo/video/upload/voice-note-123.webm",
        })
      ).toBe(true);
      expect(isAudioAsset({ originalFilename: "podcast-clip.mp3" })).toBe(true);
      expect(isAudioAsset({ originalFilename: "memo.wav" })).toBe(true);
      expect(isAudioAsset({ originalFilename: "recording.m4a" })).toBe(true);
      expect(isAudioAsset({ mimeType: "audio/ogg", originalFilename: "clip" })).toBe(true);
      expect(isAudioAsset({ mimeType: "audio/webm", originalFilename: "blob" })).toBe(true);

      expect(isAudioAsset({ originalFilename: "screenshot.png", mimeType: "image/png" })).toBe(
        false
      );
      expect(
        isAudioAsset({ originalFilename: "contract.pdf", mimeType: "application/pdf" })
      ).toBe(false);
      expect(
        isAudioAsset({
          originalFilename: "proposal.docx",
          mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        })
      ).toBe(false);
    });

    it("isImageAsset classifies image extensions/MIME types and excludes voice notes and PDFs", () => {
      expect(isImageAsset({ originalFilename: "photo.png" })).toBe(true);
      expect(isImageAsset({ originalFilename: "avatar.webp", mimeType: "image/webp" })).toBe(
        true
      );
      expect(
        isImageAsset({
          resourceType: "video",
          originalFilename: "voice-note-123.webm",
          mimeType: "audio/webm",
        })
      ).toBe(false);
      expect(
        isImageAsset({
          originalFilename: "invoice.pdf",
          mimeType: "application/pdf",
        })
      ).toBe(false);
    });
  });

  describe("2. In-Thread Message Search (?q=) & Shared Media Gallery Filter (?mediaOnly=1)", () => {
    it("filters messages by text query, safely escapes regex special characters, and filters mediaOnly=1", async () => {
      // Make Alice & Bob workspace teammates so their DM is accepted immediately
      const ws = await Workspace.create({
        name: "Search Squad",
        type: "team",
        ownerId: alice._id,
      });
      await WorkspaceMembership.create([
        { workspaceId: ws._id, userId: alice._id, role: "owner", status: "active" },
        { workspaceId: ws._id, userId: bob._id, role: "member", status: "active" },
      ]);

      setSessionUser(alice);
      const convRes = await createConversation(
        makeJsonReq("http://localhost/api/comm/conversations", "POST", {
          type: "direct",
          targetUserId: bob._id.toString(),
        })
      );
      expect(convRes.status).toBe(201);
      const { conversation } = await convRes.json();
      const convId = conversation.id as string;

      // 1) Plain text message containing "deadline alpha"
      const m1 = await sendMessage(
        makeJsonReq(`http://localhost/api/comm/conversations/${convId}/messages`, "POST", {
          content: "Please finalize deadline alpha before EOD.",
        }),
        { params: Promise.resolve({ id: convId }) }
      );
      expect(m1.status).toBe(201);

      // 2) Photo attachment message
      const m2 = await sendMessage(
        makeJsonReq(`http://localhost/api/comm/conversations/${convId}/messages`, "POST", {
          content: "Design mockup attached",
          attachments: [
            {
              url: "https://res.cloudinary.com/demo/image/upload/mockup.png",
              publicId: `manageo/chat/${alice._id}/mockup`,
              resourceType: "image",
              originalFilename: "mockup-banner.png",
            },
          ],
        }),
        { params: Promise.resolve({ id: convId }) }
      );
      expect(m2.status).toBe(201);

      // 3) Voice note attachment message (no text)
      const m3 = await sendMessage(
        makeJsonReq(`http://localhost/api/comm/conversations/${convId}/messages`, "POST", {
          content: "",
          attachments: [
            {
              url: "https://res.cloudinary.com/demo/video/upload/voice-note-999.webm",
              publicId: `manageo/chat/${alice._id}/voice-note-999`,
              resourceType: "video",
              originalFilename: "voice-note-999.webm",
            },
          ],
        }),
        { params: Promise.resolve({ id: convId }) }
      );
      expect(m3.status).toBe(201);

      // 4) Message with regex special characters
      const m4 = await sendMessage(
        makeJsonReq(`http://localhost/api/comm/conversations/${convId}/messages`, "POST", {
          content: "Updated pricing (v2) sheet ready",
        }),
        { params: Promise.resolve({ id: convId }) }
      );
      expect(m4.status).toBe(201);

      // Search ?q=alpha
      const searchAlphaRes = await getMessages(
        new NextRequest(`http://localhost/api/comm/conversations/${convId}/messages?q=alpha`),
        { params: Promise.resolve({ id: convId }) }
      );
      expect(searchAlphaRes.status).toBe(200);
      const searchAlphaJson = await searchAlphaRes.json();
      expect(searchAlphaJson.messages).toHaveLength(1);
      expect(searchAlphaJson.messages[0].content).toContain("deadline alpha");

      // Search ?q=(v2) with regex special chars (parentheses)
      const searchRegexRes = await getMessages(
        new NextRequest(
          `http://localhost/api/comm/conversations/${convId}/messages?q=${encodeURIComponent("(v2)")}`
        ),
        { params: Promise.resolve({ id: convId }) }
      );
      expect(searchRegexRes.status).toBe(200);
      const searchRegexJson = await searchRegexRes.json();
      expect(searchRegexJson.messages).toHaveLength(1);
      expect(searchRegexJson.messages[0].content).toBe("Updated pricing (v2) sheet ready");

      // Media-only gallery filter ?mediaOnly=1
      const mediaOnlyRes = await getMessages(
        new NextRequest(
          `http://localhost/api/comm/conversations/${convId}/messages?mediaOnly=1`
        ),
        { params: Promise.resolve({ id: convId }) }
      );
      expect(mediaOnlyRes.status).toBe(200);
      const mediaOnlyJson = await mediaOnlyRes.json();
      expect(mediaOnlyJson.messages).toHaveLength(2);
      const filenames = mediaOnlyJson.messages.map(
        (m: { attachments: Array<{ originalFilename: string }> }) =>
          m.attachments[0]?.originalFilename
      );
      expect(filenames).toEqual(["mockup-banner.png", "voice-note-999.webm"]);
    });
  });

  describe("3. Clear Chat for Me (POST /api/comm/conversations/[id]/clear)", () => {
    it("clears messages only for the requesting user, fires chat:cleared SSE event, and keeps peer history intact", async () => {
      setSessionUser(alice);
      const convRes = await createConversation(
        makeJsonReq("http://localhost/api/comm/conversations", "POST", {
          type: "group",
          name: "Clear Chat Group",
          memberIds: [bob._id.toString()],
        })
      );
      expect(convRes.status).toBe(201);
      const { conversation } = await convRes.json();
      const convId = conversation.id as string;

      await sendMessage(
        makeJsonReq(`http://localhost/api/comm/conversations/${convId}/messages`, "POST", {
          content: "Message one from Alice",
        }),
        { params: Promise.resolve({ id: convId }) }
      );

      setSessionUser(bob);
      await sendMessage(
        makeJsonReq(`http://localhost/api/comm/conversations/${convId}/messages`, "POST", {
          content: "Message two from Bob",
        }),
        { params: Promise.resolve({ id: convId }) }
      );

      const aliceCtrl = { close: jest.fn(), enqueue: jest.fn() };
      const bobCtrl = { close: jest.fn(), enqueue: jest.fn() };
      const cleanAlice = registerSSEClient(
        alice._id.toString(),
        aliceCtrl as unknown as ReadableStreamDefaultController
      );
      const cleanBob = registerSSEClient(
        bob._id.toString(),
        bobCtrl as unknown as ReadableStreamDefaultController
      );

      // Clear the initial `event: connected` frame emitted by registerSSEClient
      aliceCtrl.enqueue.mockClear();
      bobCtrl.enqueue.mockClear();

      try {
        setSessionUser(alice);
        const clearRes = await clearChat(
          makeJsonReq(`http://localhost/api/comm/conversations/${convId}/clear`, "POST"),
          { params: Promise.resolve({ id: convId }) }
        );
        expect(clearRes.status).toBe(200);
        const clearJson = await clearRes.json();
        expect(clearJson.cleared).toBe(true);
        expect(clearJson.modifiedCount).toBeGreaterThanOrEqual(2);

        // Verify chat:cleared SSE event fired to Alice only
        expect(aliceCtrl.enqueue).toHaveBeenCalledTimes(1);
        const aliceFrame = Buffer.from(aliceCtrl.enqueue.mock.calls[0][0]).toString("utf8");
        expect(aliceFrame).toContain('"type":"chat:cleared"');
        expect(aliceFrame).toContain(`"conversationId":"${convId}"`);
        expect(aliceFrame).toContain(`"userId":"${alice._id.toString()}"`);
        expect(bobCtrl.enqueue).not.toHaveBeenCalled();

        // Alice now sees 0 messages
        const aliceMsgsRes = await getMessages(
          new NextRequest(`http://localhost/api/comm/conversations/${convId}/messages`),
          { params: Promise.resolve({ id: convId }) }
        );
        expect(aliceMsgsRes.status).toBe(200);
        const aliceMsgsJson = await aliceMsgsRes.json();
        expect(aliceMsgsJson.messages).toHaveLength(0);

        // Bob still sees all messages intact (system group-created + 2 chat messages)
        setSessionUser(bob);
        const bobMsgsRes = await getMessages(
          new NextRequest(`http://localhost/api/comm/conversations/${convId}/messages`),
          { params: Promise.resolve({ id: convId }) }
        );
        expect(bobMsgsRes.status).toBe(200);
        const bobMsgsJson = await bobMsgsRes.json();
        expect(bobMsgsJson.messages.length).toBeGreaterThanOrEqual(3);
        const bobTexts = bobMsgsJson.messages.map((m: { content: string }) => m.content);
        expect(bobTexts).toContain("Message one from Alice");
        expect(bobTexts).toContain("Message two from Bob");
      } finally {
        cleanAlice();
        cleanBob();
        expect(getActiveSSEConnectionCount(alice._id.toString())).toBe(0);
        expect(getActiveSSEConnectionCount(bob._id.toString())).toBe(0);
      }
    });
  });

  describe("4. Team Workspace Auto-Connect & Workspace Team Channel Sync", () => {
    it("auto-accepts DM between team workspace members and keeps non-teammate DM pending", async () => {
      const ws = await Workspace.create({
        name: "Acme Engineering",
        type: "team",
        ownerId: alice._id,
      });
      await WorkspaceMembership.create([
        { workspaceId: ws._id, userId: alice._id, role: "owner", status: "active" },
        { workspaceId: ws._id, userId: bob._id, role: "member", status: "active" },
      ]);

      // Alice -> Bob (share team workspace): accepted immediately
      setSessionUser(alice);
      const teammateDmRes = await createConversation(
        makeJsonReq("http://localhost/api/comm/conversations", "POST", {
          type: "direct",
          targetUserId: bob._id.toString(),
        })
      );
      expect(teammateDmRes.status).toBe(201);
      const teammateDmJson = await teammateDmRes.json();
      expect(teammateDmJson.conversation.requestStatus).toBe("accepted");

      // Alice -> Charlie (no shared workspace): cold message request -> pending
      const strangerDmRes = await createConversation(
        makeJsonReq("http://localhost/api/comm/conversations", "POST", {
          type: "direct",
          targetUserId: charlie._id.toString(),
        })
      );
      expect(strangerDmRes.status).toBe(201);
      const strangerDmJson = await strangerDmRes.json();
      expect(strangerDmJson.conversation.requestStatus).toBe("pending");
    });

    it("syncs built-in Workspace Team Channel with roles, returns via GET, and blocks direct deletion (403)", async () => {
      const ws = await Workspace.create({
        name: "Product Core",
        type: "team",
        ownerId: alice._id,
      });
      await WorkspaceMembership.create([
        { workspaceId: ws._id, userId: alice._id, role: "owner", status: "active" },
        { workspaceId: ws._id, userId: bob._id, role: "admin", status: "active" },
        { workspaceId: ws._id, userId: charlie._id, role: "member", status: "active" },
      ]);

      await ensureWorkspaceTeamChannels(alice._id.toString());

      // Calling GET /api/comm/conversations returns the synced channel
      setSessionUser(alice);
      const listRes = await getConversations(
        new NextRequest("http://localhost/api/comm/conversations")
      );
      expect(listRes.status).toBe(200);
      const listJson = await listRes.json();

      const teamChannel = listJson.conversations.find(
        (c: { isWorkspaceChannel?: boolean; name?: string }) =>
          c.isWorkspaceChannel === true && c.name === "Product Core · Team"
      );
      expect(teamChannel).toBeDefined();
      expect(teamChannel.type).toBe("group");
      expect(teamChannel.isWorkspaceChannel).toBe(true);
      expect(teamChannel.workspaceId).toBe(ws._id.toString());

      const roleByUserId = new Map<string, string>(
        teamChannel.participants.map((p: { userId: string; role: string }) => [p.userId, p.role])
      );
      expect(roleByUserId.get(alice._id.toString())).toBe("admin");
      expect(roleByUserId.get(bob._id.toString())).toBe("admin");
      expect(roleByUserId.get(charlie._id.toString())).toBe("member");

      // Adding Dave to the workspace syncs him into the existing channel on next GET
      await WorkspaceMembership.create({
        workspaceId: ws._id,
        userId: dave._id,
        role: "member",
        status: "active",
      });
      setSessionUser(dave);
      const daveListRes = await getConversations(
        new NextRequest("http://localhost/api/comm/conversations")
      );
      expect(daveListRes.status).toBe(200);
      const daveListJson = await daveListRes.json();
      const daveChannel = daveListJson.conversations.find(
        (c: { id: string }) => c.id === teamChannel.id
      );
      expect(daveChannel).toBeDefined();
      expect(
        daveChannel.participants.some(
          (p: { userId: string; role: string }) =>
            p.userId === dave._id.toString() && p.role === "member"
        )
      ).toBe(true);

      // Deleting a built-in workspace channel is forbidden even for an admin
      setSessionUser(alice);
      const delRes = await deleteConversation(
        makeJsonReq(`http://localhost/api/comm/conversations/${teamChannel.id}`, "DELETE"),
        { params: Promise.resolve({ id: teamChannel.id }) }
      );
      expect(delRes.status).toBe(403);
    });
  });

  describe("5. Granular Group Permissions & Admin Role Management", () => {
    it("enforces sendMessages, editGroupInfo, startCalls, role promotion, admin-only mutations, and last-admin protection", async () => {
      // Create 3-member group: Alice (admin), Bob (member), Charlie (member)
      setSessionUser(alice);
      const groupRes = await createConversation(
        makeJsonReq("http://localhost/api/comm/conversations", "POST", {
          type: "group",
          name: "Ops Council",
          memberIds: [bob._id.toString(), charlie._id.toString()],
        })
      );
      expect(groupRes.status).toBe(201);
      const { conversation } = await groupRes.json();
      const groupId = conversation.id as string;

      // 1) Admin sets groupPermissions.sendMessages = "admins_only"
      const setSendAdminsOnly = await patchConversation(
        makeJsonReq(`http://localhost/api/comm/conversations/${groupId}`, "PATCH", {
          groupPermissions: { sendMessages: "admins_only" },
        }),
        { params: Promise.resolve({ id: groupId }) }
      );
      expect(setSendAdminsOnly.status).toBe(200);

      // Bob (member) gets 403 on POST /messages
      setSessionUser(bob);
      const bobBlockedMsg = await sendMessage(
        makeJsonReq(`http://localhost/api/comm/conversations/${groupId}/messages`, "POST", {
          content: "Can I speak?",
        }),
        { params: Promise.resolve({ id: groupId }) }
      );
      expect(bobBlockedMsg.status).toBe(403);

      // Alice (admin) succeeds 201 on POST /messages
      setSessionUser(alice);
      const aliceAllowedMsg = await sendMessage(
        makeJsonReq(`http://localhost/api/comm/conversations/${groupId}/messages`, "POST", {
          content: "Admin announcement",
        }),
        { params: Promise.resolve({ id: groupId }) }
      );
      expect(aliceAllowedMsg.status).toBe(201);

      // 2) Admin sets groupPermissions.editGroupInfo = "everyone" -> Bob can rename group (200)
      const setEditEveryone = await patchConversation(
        makeJsonReq(`http://localhost/api/comm/conversations/${groupId}`, "PATCH", {
          groupPermissions: { editGroupInfo: "everyone" },
        }),
        { params: Promise.resolve({ id: groupId }) }
      );
      expect(setEditEveryone.status).toBe(200);

      setSessionUser(bob);
      const bobRenameRes = await patchConversation(
        makeJsonReq(`http://localhost/api/comm/conversations/${groupId}`, "PATCH", {
          name: "Ops Council Renamed",
        }),
        { params: Promise.resolve({ id: groupId }) }
      );
      expect(bobRenameRes.status).toBe(200);
      const bobRenameJson = await bobRenameRes.json();
      expect(bobRenameJson.conversation.name).toBe("Ops Council Renamed");

      // 3) Admin sets groupPermissions.startCalls = "admins_only" -> Bob gets 403, Alice gets 201
      setSessionUser(alice);
      const setCallsAdminsOnly = await patchConversation(
        makeJsonReq(`http://localhost/api/comm/conversations/${groupId}`, "PATCH", {
          groupPermissions: { startCalls: "admins_only" },
        }),
        { params: Promise.resolve({ id: groupId }) }
      );
      expect(setCallsAdminsOnly.status).toBe(200);

      setSessionUser(bob);
      const bobCallRes = await createCall(
        makeJsonReq("http://localhost/api/comm/calls", "POST", {
          conversationId: groupId,
          mode: "audio",
        })
      );
      expect(bobCallRes.status).toBe(403);

      setSessionUser(alice);
      const aliceCallRes = await createCall(
        makeJsonReq("http://localhost/api/comm/calls", "POST", {
          conversationId: groupId,
          mode: "audio",
        })
      );
      expect(aliceCallRes.status).toBe(201);

      // 4) Non-admin (Charlie) cannot change groupPermissions or updateMemberRole (403)
      setSessionUser(charlie);
      const charliePermRes = await patchConversation(
        makeJsonReq(`http://localhost/api/comm/conversations/${groupId}`, "PATCH", {
          groupPermissions: { sendMessages: "everyone" },
        }),
        { params: Promise.resolve({ id: groupId }) }
      );
      expect(charliePermRes.status).toBe(403);

      const charlieRoleRes = await patchConversation(
        makeJsonReq(`http://localhost/api/comm/conversations/${groupId}`, "PATCH", {
          updateMemberRole: { userId: charlie._id.toString(), role: "admin" },
        }),
        { params: Promise.resolve({ id: groupId }) }
      );
      expect(charlieRoleRes.status).toBe(403);

      // 5) Admin promotes Bob to admin -> Bob can now send messages despite admins_only (201)
      setSessionUser(alice);
      const promoteBobRes = await patchConversation(
        makeJsonReq(`http://localhost/api/comm/conversations/${groupId}`, "PATCH", {
          updateMemberRole: { userId: bob._id.toString(), role: "admin" },
        }),
        { params: Promise.resolve({ id: groupId }) }
      );
      expect(promoteBobRes.status).toBe(200);

      setSessionUser(bob);
      const bobAllowedMsg = await sendMessage(
        makeJsonReq(`http://localhost/api/comm/conversations/${groupId}/messages`, "POST", {
          content: "Promoted admin speaking now",
        }),
        { params: Promise.resolve({ id: groupId }) }
      );
      expect(bobAllowedMsg.status).toBe(201);

      // 6) Demote Bob back to member (200), then attempting to demote the last admin (Alice) returns 400
      setSessionUser(alice);
      const demoteBobRes = await patchConversation(
        makeJsonReq(`http://localhost/api/comm/conversations/${groupId}`, "PATCH", {
          updateMemberRole: { userId: bob._id.toString(), role: "member" },
        }),
        { params: Promise.resolve({ id: groupId }) }
      );
      expect(demoteBobRes.status).toBe(200);

      const demoteLastAdminRes = await patchConversation(
        makeJsonReq(`http://localhost/api/comm/conversations/${groupId}`, "PATCH", {
          updateMemberRole: { userId: alice._id.toString(), role: "member" },
        }),
        { params: Promise.resolve({ id: groupId }) }
      );
      expect(demoteLastAdminRes.status).toBe(400);
    });
  });

  describe("6. Illustrated Character Avatars & Zero AI Sparkles Check", () => {
    it("normalizes all 8 AVATAR_PRESET_IDS and all legacy aliases, and resolves avatars deterministically", () => {
      expect(AVATAR_PRESET_IDS).toHaveLength(8);

      for (const presetId of AVATAR_PRESET_IDS) {
        expect(normalizeAvatarPresetId(presetId)).toBe(presetId);
        expect(normalizeAvatarPresetId(`preset:${presetId}`)).toBe(presetId);
        const cfg = getAvatarPresetConfig(`preset:${presetId}`);
        expect(cfg).toEqual(AVATAR_PRESETS[presetId]);
        expect(cfg.character).toBe(presetId);

        const html = renderToString(
          React.createElement(CommAvatar, {
            name: cfg.label,
            avatarUrl: `preset:${presetId}`,
            size: "md",
          })
        );
        expect(html).toContain("<svg");
        expect(html).toContain(`bg-${presetId}`);
      }

      const legacyKeys = Object.keys(LEGACY_PRESET_MAP) as LegacyAvatarPresetId[];
      expect(legacyKeys).toEqual([
        "aurora",
        "cyber",
        "emerald",
        "sunset",
        "nebula",
        "indigo",
        "minimal",
        "prism",
      ]);

      for (const legacyKey of legacyKeys) {
        const mapped = normalizeAvatarPresetId(legacyKey);
        expect(mapped).toBe(LEGACY_PRESET_MAP[legacyKey]);
        expect(AVATAR_PRESET_IDS).toContain(mapped);
        expect(normalizeAvatarPresetId(`preset:${legacyKey}`)).toBe(mapped);
        const cfg = getAvatarPresetConfig(`preset:${legacyKey}`);
        expect(cfg.id).toBe(mapped);
      }

      expect(normalizeAvatarPresetId("unknown-preset")).toBeNull();
      expect(normalizeAvatarPresetId("")).toBeNull();

      // Deterministic fallback when user has no custom avatar
      const first = resolveUserAvatarUrl({ id: "user-seed-42", name: "Alice" });
      const second = resolveUserAvatarUrl({ id: "user-seed-42", name: "Alice" });
      expect(first).toBe(second);
      expect(first.startsWith("preset:")).toBe(true);
      expect(AVATAR_PRESET_IDS).toContain(normalizeAvatarPresetId(first));

      // Normalizes legacy preset avatarUrl and prioritizes avatarPublicId
      expect(
        resolveUserAvatarUrl({ id: "u1", avatarUrl: "preset:aurora" })
      ).toBe("preset:dev_coder");
      expect(
        resolveUserAvatarUrl({
          id: "u1",
          avatarUrl: "preset:aurora",
          avatarPublicId: "manageo/avatars/u1",
        })
      ).toBe("/api/assets/manageo/avatars/u1?resourceType=image");
    });

    it("contains ZERO Sparkles references across src/components/comm/ and AiIncidentWatchdogCard.tsx", () => {
      const rootDir = process.cwd();
      const commDir = path.join(rootDir, "src", "components", "comm");
      const tsxFiles: string[] = [];

      const walk = (dir: string) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            walk(full);
          } else if (entry.isFile() && entry.name.endsWith(".tsx")) {
            tsxFiles.push(full);
          }
        }
      };
      walk(commDir);
      tsxFiles.push(path.join(rootDir, "src", "components", "admin", "AiIncidentWatchdogCard.tsx"));

      expect(tsxFiles.length).toBeGreaterThan(0);

      for (const filePath of tsxFiles) {
        const content = fs.readFileSync(filePath, "utf8");
        expect(content).not.toContain("Sparkles");
      }
    });
  });

  describe("7. Search-First Users, Pinning + Selected Members, View-Once Media, Draft Cleanup, Lightbox & Upgrade Tracker", () => {
    it("enforces search-first privacy on GET /api/comm/users (empty or 1-char query returns requiresQuery: true)", async () => {
      setSessionUser(alice);

      const emptyRes = await getUsers(new NextRequest("http://localhost/api/comm/users"));
      expect(emptyRes.status).toBe(200);
      expect(await emptyRes.json()).toEqual({ users: [], requiresQuery: true });

      const oneCharRes = await getUsers(
        new NextRequest("http://localhost/api/comm/users?q=b")
      );
      expect(oneCharRes.status).toBe(200);
      expect(await oneCharRes.json()).toEqual({ users: [], requiresQuery: true });

      const twoCharRes = await getUsers(
        new NextRequest("http://localhost/api/comm/users?q=bo")
      );
      expect(twoCharRes.status).toBe(200);
      const twoCharJson = await twoCharRes.json();
      expect(twoCharJson.requiresQuery).toBeUndefined();
      expect(twoCharJson.users).toHaveLength(1);
      expect(twoCharJson.users[0].name).toBe("Bob Karim");
    });

    it("supports Pin/Unpin (?pinnedOnly=1), selected_members pinMessages allowlist, and pruning on member removal", async () => {
      setSessionUser(alice);
      const grpRes = await createConversation(
        makeJsonReq("http://localhost/api/comm/conversations", "POST", {
          type: "group",
          name: "Release Crew",
          memberIds: [bob._id.toString(), charlie._id.toString()],
        })
      );
      const { conversation } = await grpRes.json();
      const groupId = conversation.id as string;

      // Grant pinMessages ONLY to Bob via selected_members
      const permRes = await patchConversation(
        makeJsonReq(`http://localhost/api/comm/conversations/${groupId}`, "PATCH", {
          groupPermissions: {
            pinMessages: "selected_members",
            allowedMessagePinners: [bob._id.toString(), alice._id.toString()],
          },
        }),
        { params: Promise.resolve({ id: groupId }) }
      );
      expect(permRes.status).toBe(200);
      const permJson = await permRes.json();
      expect(permJson.conversation.groupPermissions.pinMessages).toBe("selected_members");
      expect(permJson.conversation.groupPermissions.allowedMessagePinners).toContain(
        bob._id.toString()
      );

      // Post a message as Alice
      const mRes = await sendMessage(
        makeJsonReq(`http://localhost/api/comm/conversations/${groupId}/messages`, "POST", {
          content: "Launch checklist v1",
        }),
        { params: Promise.resolve({ id: groupId }) }
      );
      const msgId = (await mRes.json()).message.id as string;

      // Charlie (not in allowlist) gets 403 when trying to pin
      setSessionUser(charlie);
      const charliePin = await patchMessage(
        makeJsonReq(`http://localhost/api/comm/conversations/${groupId}/messages/${msgId}`, "PATCH", {
          pinned: true,
        }),
        { params: Promise.resolve({ id: groupId, messageId: msgId }) }
      );
      expect(charliePin.status).toBe(403);

      // Bob (in allowlist) pins successfully (200)
      setSessionUser(bob);
      const bobPin = await patchMessage(
        makeJsonReq(`http://localhost/api/comm/conversations/${groupId}/messages/${msgId}`, "PATCH", {
          pinned: true,
        }),
        { params: Promise.resolve({ id: groupId, messageId: msgId }) }
      );
      expect(bobPin.status).toBe(200);
      const bobPinJson = await bobPin.json();
      expect(bobPinJson.message.pinnedAt).toBeTruthy();

      // GET ?pinnedOnly=1 returns the pinned message
      const pinnedRes = await getMessages(
        new NextRequest(
          `http://localhost/api/comm/conversations/${groupId}/messages?pinnedOnly=1`
        ),
        { params: Promise.resolve({ id: groupId }) }
      );
      expect(pinnedRes.status).toBe(200);
      const pinnedJson = await pinnedRes.json();
      expect(pinnedJson.messages).toHaveLength(1);
      expect(pinnedJson.messages[0].id).toBe(msgId);

      // Unpin as Bob -> ?pinnedOnly=1 is empty
      const bobUnpin = await patchMessage(
        makeJsonReq(`http://localhost/api/comm/conversations/${groupId}/messages/${msgId}`, "PATCH", {
          pinned: false,
        }),
        { params: Promise.resolve({ id: groupId, messageId: msgId }) }
      );
      expect(bobUnpin.status).toBe(200);
      const pinnedAfter = await getMessages(
        new NextRequest(
          `http://localhost/api/comm/conversations/${groupId}/messages?pinnedOnly=1`
        ),
        { params: Promise.resolve({ id: groupId }) }
      );
      expect((await pinnedAfter.json()).messages).toHaveLength(0);

      // Removing Bob from group prunes Bob from allowedMessagePinners
      setSessionUser(alice);
      const removeBobRes = await patchConversation(
        makeJsonReq(`http://localhost/api/comm/conversations/${groupId}`, "PATCH", {
          removeMemberId: bob._id.toString(),
        }),
        { params: Promise.resolve({ id: groupId }) }
      );
      expect(removeBobRes.status).toBe(200);
      const removeBobJson = await removeBobRes.json();
      expect(
        removeBobJson.conversation.groupPermissions.allowedMessagePinners
      ).not.toContain(bob._id.toString());
    });

    it("enforces View-Once photo redaction, sender 403, single recipient open (200 -> 410), and Cloudinary delete/draft cleanup", async () => {
      const ws = await Workspace.create({ name: "Media Lab", type: "team", ownerId: alice._id });
      await WorkspaceMembership.create([
        { workspaceId: ws._id, userId: alice._id, role: "owner", status: "active" },
        { workspaceId: ws._id, userId: bob._id, role: "member", status: "active" },
      ]);

      setSessionUser(alice);
      const dmRes = await createConversation(
        makeJsonReq("http://localhost/api/comm/conversations", "POST", {
          type: "direct",
          targetUserId: bob._id.toString(),
        })
      );
      const convId = (await dmRes.json()).conversation.id as string;

      // 1) Send a view-once image
      const voSend = await sendMessage(
        makeJsonReq(`http://localhost/api/comm/conversations/${convId}/messages`, "POST", {
          attachments: [
            {
              url: "https://res.cloudinary.com/demo/image/upload/secret-shot.png",
              publicId: `manageo/chat/${alice._id}/secret-shot`,
              resourceType: "image",
              originalFilename: "secret-shot.png",
            },
          ],
          viewOnce: true,
        }),
        { params: Promise.resolve({ id: convId }) }
      );
      expect(voSend.status).toBe(201);
      const voMsgId = (await voSend.json()).message.id as string;

      // GET /messages redacts attachments for view-once messages
      setSessionUser(bob);
      const threadRes = await getMessages(
        new NextRequest(`http://localhost/api/comm/conversations/${convId}/messages`),
        { params: Promise.resolve({ id: convId }) }
      );
      const threadJson = await threadRes.json();
      const redacted = threadJson.messages.find((m: { id: string }) => m.id === voMsgId);
      expect(redacted.viewOnce).toBe(true);
      expect(redacted.viewOnceOpened).toBe(false);
      expect(redacted.viewOnceMediaKind).toBe("image");
      expect(redacted.attachments).toEqual([]);

      // Sender (Alice) cannot open view-once (403)
      setSessionUser(alice);
      const senderOpen = await openViewOnce(
        makeJsonReq(
          `http://localhost/api/comm/conversations/${convId}/messages/${voMsgId}/view-once`,
          "POST"
        ),
        { params: Promise.resolve({ id: convId, messageId: voMsgId }) }
      );
      expect(senderOpen.status).toBe(403);

      // Recipient (Bob) opens once -> 200 with attachments, second attempt -> 410
      setSessionUser(bob);
      const firstOpen = await openViewOnce(
        makeJsonReq(
          `http://localhost/api/comm/conversations/${convId}/messages/${voMsgId}/view-once`,
          "POST"
        ),
        { params: Promise.resolve({ id: convId, messageId: voMsgId }) }
      );
      expect(firstOpen.status).toBe(200);
      const openJson = await firstOpen.json();
      expect(openJson.attachments).toHaveLength(1);
      expect(openJson.attachments[0].publicId).toBe(`manageo/chat/${alice._id}/secret-shot`);
      expect(openJson.message.viewOnceOpened).toBe(true);

      const secondOpen = await openViewOnce(
        makeJsonReq(
          `http://localhost/api/comm/conversations/${convId}/messages/${voMsgId}/view-once`,
          "POST"
        ),
        { params: Promise.resolve({ id: convId, messageId: voMsgId }) }
      );
      expect(secondOpen.status).toBe(410);

      // 2) Delete message for everyone cleans Cloudinary attachment via uploader.destroy
      setSessionUser(alice);
      const delMsgRes = await deleteMessageRoute(
        makeJsonReq(
          `http://localhost/api/comm/conversations/${convId}/messages/${voMsgId}?scope=everyone`,
          "DELETE"
        ),
        { params: Promise.resolve({ id: convId, messageId: voMsgId }) }
      );
      expect(delMsgRes.status).toBe(200);
      expect(mockCloudinaryDestroy).toHaveBeenCalledWith(
        `manageo/chat/${alice._id}/secret-shot`,
        expect.objectContaining({ resource_type: "image", type: "authenticated" })
      );

      // 3) Deleting an unsent draft video cleans Cloudinary draft, and rejects persisted publicIds
      const draftDelRes = await deleteDraftUpload(
        new NextRequest(
          `http://localhost/api/comm/upload?publicId=manageo/chat/${alice._id}/unsent-clip&resourceType=video`,
          { method: "DELETE" }
        )
      );
      expect(draftDelRes.status).toBe(200);
      expect(await draftDelRes.json()).toEqual({
        deleted: true,
        publicId: `manageo/chat/${alice._id}/unsent-clip`,
      });
      expect(mockCloudinaryDestroy).toHaveBeenCalledWith(
        `manageo/chat/${alice._id}/unsent-clip`,
        expect.objectContaining({ resource_type: "video", type: "authenticated" })
      );
    });

    it("tracks subscription Upgrade Requests via GET / POST / duplicate 409 / DELETE and detects lightbox file types", async () => {
      // Lightbox classification including video & extensionless proxy URLs
      expect(isVideoAsset({ originalFilename: "demo.mp4", resourceType: "video" })).toBe(true);
      expect(detectPreviewFileType({ url: "/api/assets/x", title: "pic.png" })).toBe("image");
      expect(detectPreviewFileType({ url: "/api/assets/v", title: "clip.mp4", resourceType: "video" })).toBe("video");
      expect(detectPreviewFileType({ url: "/api/assets/a", title: "voice-note.webm" })).toBe("audio");
      expect(detectPreviewFileType({ url: "/api/assets/d", title: "spec.pdf" })).toBe("pdf");
      expect(detectPreviewFileType({ url: "/api/assets/f", title: "archive.zip" })).toBe("other");

      setSessionUser(alice);
      await Workspace.create({
        name: "Alice Personal",
        type: "personal",
        ownerId: alice._id,
      });

      const emptyList = await getUpgradeRequests();
      expect(emptyList.status).toBe(200);
      expect((await emptyList.json()).requests).toEqual([]);

      const createRes = await submitUpgradeRequest(
        makeJsonReq("http://localhost/api/upgrade-request", "POST", {
          name: alice.name,
          email: alice.email,
          plan: "Pro Workspace",
          billingCycle: "monthly",
        })
      );
      expect(createRes.status).toBe(200);
      const createJson = await createRes.json();
      expect(createJson.request.status).toBe("pending");
      expect(createJson.request.requestedPlan).toBe("Pro Workspace");
      const reqId = createJson.request._id as string;

      // Duplicate pending request is rejected with 409
      const dupRes = await submitUpgradeRequest(
        makeJsonReq("http://localhost/api/upgrade-request", "POST", {
          name: alice.name,
          email: alice.email,
          plan: "Pro Workspace",
        })
      );
      expect(dupRes.status).toBe(409);

      // GET lists the pending request
      const listAfter = await getUpgradeRequests();
      const listJson = await listAfter.json();
      expect(listJson.requests).toHaveLength(1);
      expect(listJson.requests[0]._id).toBe(reqId);

      // Cancel pending request via DELETE
      const cancelRes = await cancelUpgradeRequest(
        new NextRequest(`http://localhost/api/upgrade-request?id=${reqId}`, {
          method: "DELETE",
        })
      );
      expect(cancelRes.status).toBe(200);
      expect(await cancelRes.json()).toEqual({ deleted: true, id: reqId });
    });
  });
});
