import { NextRequest, NextResponse } from "next/server";
import mongoose from "mongoose";
import { z } from "zod";
import { getCommAuthSession } from "@/lib/comm/auth-helper";
import dbConnect from "@/lib/db";
import User from "@/models/User";
import UserBlock from "@/models/UserBlock";
import ChatConversation from "@/models/ChatConversation";
import ChatMessage from "@/models/ChatMessage";
import { destroyCloudinaryAttachments } from "@/lib/comm/cloudinary-cleanup";
import {
  assertConversationMember,
  getBlockRelation,
  getParticipantEntry,
  getParticipantUserIds,
  hydrateConversationDTOs,
  isValidObjectId,
} from "@/lib/comm/server-helpers";
import { publishCommEventToMany } from "@/lib/notifications/sse-service";
import {
  ALL_ALLOWLIST_KEYS,
  hasGroupPermission,
  normalizeGroupPermissions,
} from "@/lib/comm/permissions";
import { HEX_COLOR_RE, normalizeChatTheme } from "@/lib/comm/chat-themes";

export const dynamic = "force-dynamic";

const ScopeEnum = z.enum(["everyone", "admins_only", "selected_members"]);
const ThemePresetEnum = z.enum([
  "default",
  "ocean",
  "emerald",
  "sunset",
  "rose",
  "violet",
  "amber",
  "midnight",
  "custom",
]);
const ThemePatternEnum = z.enum(["dots", "grid", "waves", "none"]);

const ChatThemeUpdateSchema = z.object({
  preset: ThemePresetEnum,
  outgoingBg: z.string().regex(HEX_COLOR_RE).optional(),
  outgoingBgEnd: z.string().regex(HEX_COLOR_RE).optional(),
  outgoingText: z.string().regex(HEX_COLOR_RE).optional(),
  wallpaper: z.string().regex(HEX_COLOR_RE).optional(),
  wallpaperSecondary: z.string().regex(HEX_COLOR_RE).optional(),
  pattern: ThemePatternEnum.optional(),
  accent: z.string().regex(HEX_COLOR_RE).optional(),
});

const UpdateConversationSchema = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  description: z.string().trim().max(300).optional(),
  addMemberIds: z.array(z.string().min(1)).max(20).optional(),
  removeMemberId: z.string().optional(),
  leaveGroup: z.boolean().optional(),
  muted: z.boolean().optional(),
  pinned: z.boolean().optional(),
  archived: z.boolean().optional(),
  removeFromList: z.boolean().optional(),
  disappearingMessagesSeconds: z.union([z.literal(0), z.literal(86400)]).optional(),
  isEncrypted: z.boolean().optional(),
  requestAction: z.enum(["accept", "decline", "restore"]).optional(),
  groupPermissions: z
    .object({
      sendMessages: ScopeEnum.optional(),
      editGroupInfo: ScopeEnum.optional(),
      addMembers: ScopeEnum.optional(),
      startCalls: ScopeEnum.optional(),
      pinMessages: ScopeEnum.optional(),
      allowedSenders: z.array(z.string()).max(100).optional(),
      allowedInfoEditors: z.array(z.string()).max(100).optional(),
      allowedMemberAdders: z.array(z.string()).max(100).optional(),
      allowedCallStarters: z.array(z.string()).max(100).optional(),
      allowedMessagePinners: z.array(z.string()).max(100).optional(),
    })
    .optional(),
  updateMemberRole: z
    .object({
      userId: z.string().min(1),
      role: z.enum(["admin", "member"]),
    })
    .optional(),
  chatTheme: ChatThemeUpdateSchema.optional(),
});

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const session = await getCommAuthSession(req);
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { id } = await context.params;
    await dbConnect();
    const conv = await assertConversationMember(id, session.user.id);
    if (!conv) {
      return NextResponse.json({ error: "Conversation not found" }, { status: 404 });
    }

    const [hydrated] = await hydrateConversationDTOs(
      [conv.toObject() as unknown as Record<string, unknown>],
      session.user.id
    );
    return NextResponse.json({ conversation: hydrated });
  } catch (err) {
    console.error("[Comm Conversation GET] Error:", err);
    return NextResponse.json({ error: "Failed to load conversation" }, { status: 500 });
  }
}

export async function PATCH(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const session = await getCommAuthSession(req);
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { id } = await context.params;
    const body = await req.json().catch(() => null);
    const parsed = UpdateConversationSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ error: "Invalid update payload" }, { status: 400 });
    }

    await dbConnect();
    const myId = session.user.id;
    const conv = await assertConversationMember(id, myId);
    if (!conv) {
      return NextResponse.json({ error: "Conversation not found" }, { status: 404 });
    }

    const myEntry = getParticipantEntry(conv, myId);
    if (!myEntry) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    const data = parsed.data;
    const audienceBefore = getParticipantUserIds(conv);
    let systemNote: string | null = null;
    let removedUserId: string | undefined;
    const pendingEvents: Array<{ targets: string[]; event: Record<string, unknown> }> = [];

    if (typeof data.muted === "boolean") {
      myEntry.muted = data.muted;
    }
    if (typeof data.pinned === "boolean") {
      myEntry.pinned = data.pinned;
    }
    if (typeof data.archived === "boolean") {
      myEntry.archived = data.archived;
      if (data.archived) myEntry.pinned = false;
    }
    if (data.removeFromList) {
      myEntry.hiddenAt = new Date();
      myEntry.pinned = false;
      myEntry.archived = false;
    }
    if (typeof data.disappearingMessagesSeconds === "number") {
      if (conv.type === "group" && !hasGroupPermission(conv, myId, "editGroupInfo")) {
        return NextResponse.json(
          { error: "You do not have permission to change disappearing messages in this group" },
          { status: 403 }
        );
      }
      if (conv.type === "direct") {
        const peerId = getParticipantUserIds(conv).find((uid) => uid !== myId);
        if (peerId) {
          const block = await getBlockRelation(myId, peerId);
          if (block.anyBlocked) {
            return NextResponse.json(
              { error: "Cannot change disappearing messages while a user block is active." },
              { status: 403 }
            );
          }
        }
        if (
          conv.requestStatus === "declined" ||
          (conv.requestStatus === "pending" && conv.requestedBy?.toString() === myId)
        ) {
          return NextResponse.json(
            { error: "Wait until the message request is accepted to enable disappearing messages." },
            { status: 403 }
          );
        }
      }
      conv.disappearingMessagesSeconds = data.disappearingMessagesSeconds;
      systemNote =
        data.disappearingMessagesSeconds > 0
          ? `${session.user.name || "User"} turned on 24-hour disappearing messages.`
          : `${session.user.name || "User"} turned off disappearing messages.`;
    }
    if (typeof data.isEncrypted === "boolean") {
      if (conv.type !== "direct") {
        return NextResponse.json(
          { error: "End-to-end encryption is available for direct conversations" },
          { status: 400 }
        );
      }
      const peerId = getParticipantUserIds(conv).find((uid) => uid !== myId);
      if (peerId) {
        const block = await getBlockRelation(myId, peerId);
        if (block.anyBlocked) {
          return NextResponse.json(
            { error: "Cannot toggle encryption while a user block is active." },
            { status: 403 }
          );
        }
      }
      if (
        conv.requestStatus === "declined" ||
        (conv.requestStatus === "pending" && conv.requestedBy?.toString() === myId)
      ) {
        return NextResponse.json(
          { error: "Wait until the message request is accepted to toggle End-to-End Encryption." },
          { status: 403 }
        );
      }
      conv.isEncrypted = data.isEncrypted;
      systemNote = data.isEncrypted
        ? `${session.user.name || "User"} enabled End-to-End Encryption (ECDH P-256 + AES-GCM).`
        : `${session.user.name || "User"} switched off End-to-End Encryption.`;
    }
    if (data.chatTheme !== undefined) {
      if (conv.type === "group" && !hasGroupPermission(conv, myId, "editGroupInfo")) {
        return NextResponse.json(
          { error: "You do not have permission to change this group's theme" },
          { status: 403 }
        );
      }
      if (conv.type === "direct") {
        if (conv.requestStatus === "declined") {
          return NextResponse.json(
            { error: "Cannot change theme of a declined conversation" },
            { status: 403 }
          );
        }
        if (conv.requestStatus === "pending" && conv.requestedBy?.toString() === myId) {
          return NextResponse.json(
            { error: "Wait for recipient to accept the message request before changing theme" },
            { status: 403 }
          );
        }
      }
      const normalizedTheme = normalizeChatTheme(data.chatTheme);
      conv.set("chatTheme", normalizedTheme);
      pendingEvents.push({
        targets: audienceBefore,
        event: {
          type: "chat:theme_updated",
          conversationId: id,
          chatTheme: normalizedTheme,
          updatedByName: session.user.name || "User",
        },
      });
    }

    if (data.requestAction) {
      if (conv.type !== "direct") {
        return NextResponse.json(
          { error: "Message requests apply only to direct conversations" },
          { status: 400 }
        );
      }
      if (data.requestAction === "accept") {
        const peerId = getParticipantUserIds(conv).find((uid) => uid !== myId);
        if (peerId) {
          const block = await getBlockRelation(myId, peerId);
          if (block.anyBlocked) {
            return NextResponse.json(
              { error: "Unblock this user before accepting their message request." },
              { status: 403 }
            );
          }
        }
        if (conv.requestedBy && conv.requestedBy.toString() === myId) {
          return NextResponse.json(
            { error: "Only the recipient can accept a message request" },
            { status: 403 }
          );
        }
        if (conv.requestStatus === "accepted") {
          return NextResponse.json(
            { error: "Message request is already accepted" },
            { status: 400 }
          );
        }
        conv.requestStatus = "accepted";
        systemNote = `${session.user.name || "User"} accepted the message request — you can now chat and call freely.`;
        pendingEvents.push({
          targets: audienceBefore,
          event: {
            type: "chat:request_updated",
            conversationId: id,
            requestStatus: "accepted",
          },
        });
      } else if (data.requestAction === "decline") {
        if (conv.requestedBy && conv.requestedBy.toString() === myId) {
          return NextResponse.json(
            { error: "Only the recipient can decline a message request" },
            { status: 403 }
          );
        }
        if (conv.requestStatus !== "pending") {
          return NextResponse.json(
            { error: "Only pending message requests can be declined" },
            { status: 400 }
          );
        }
        conv.requestStatus = "declined";
        pendingEvents.push({
          targets: audienceBefore,
          event: {
            type: "chat:request_updated",
            conversationId: id,
            requestStatus: "declined",
          },
        });
      } else if (data.requestAction === "restore") {
        const peerId = getParticipantUserIds(conv).find((uid) => uid !== myId);
        if (peerId) {
          const block = await getBlockRelation(myId, peerId);
          if (block.anyBlocked) {
            return NextResponse.json(
              { error: "Unblock this user before restoring their message request." },
              { status: 403 }
            );
          }
        }
        if (conv.requestedBy && conv.requestedBy.toString() === myId) {
          return NextResponse.json(
            { error: "Only the recipient can restore a declined message request" },
            { status: 403 }
          );
        }
        if (conv.requestStatus !== "declined") {
          return NextResponse.json(
            { error: "Only declined requests can be restored" },
            { status: 400 }
          );
        }
        conv.requestStatus = "accepted";
        myEntry.hiddenAt = null;
        systemNote = `${session.user.name || "User"} accepted the previously declined message request.`;
        pendingEvents.push({
          targets: audienceBefore,
          event: {
            type: "chat:request_updated",
            conversationId: id,
            requestStatus: "accepted",
          },
        });
      }
    }

    if (data.leaveGroup) {
      if (conv.type !== "group") {
        return NextResponse.json({ error: "Cannot leave a direct chat" }, { status: 400 });
      }
      conv.participants = conv.participants.filter((p) => p.userId.toString() !== myId);
      removedUserId = myId;
      if (conv.groupPermissions) {
        const currentPerms = normalizeGroupPermissions(conv.groupPermissions);
        for (const key of ALL_ALLOWLIST_KEYS) {
          currentPerms[key] = currentPerms[key].filter((id) => id !== myId);
        }
        conv.set("groupPermissions", {
          ...currentPerms,
          allowedSenders: currentPerms.allowedSenders.map((id) => new mongoose.Types.ObjectId(id)),
          allowedInfoEditors: currentPerms.allowedInfoEditors.map((id) => new mongoose.Types.ObjectId(id)),
          allowedMemberAdders: currentPerms.allowedMemberAdders.map((id) => new mongoose.Types.ObjectId(id)),
          allowedCallStarters: currentPerms.allowedCallStarters.map((id) => new mongoose.Types.ObjectId(id)),
          allowedMessagePinners: currentPerms.allowedMessagePinners.map((id) => new mongoose.Types.ObjectId(id)),
        });
      }
      systemNote = `${session.user.name || "A member"} left the group`;
      if (
        conv.participants.length > 0 &&
        !conv.participants.some((p) => p.role === "admin")
      ) {
        conv.participants[0].role = "admin";
      }
    }

    const wantsInfoEdit = data.name !== undefined || data.description !== undefined;
    const wantsAddMembers = Boolean(data.addMemberIds && data.addMemberIds.length > 0);
    const wantsAdminOnlyChange =
      Boolean(data.removeMemberId) ||
      Boolean(data.groupPermissions) ||
      Boolean(data.updateMemberRole);

    if (wantsInfoEdit || wantsAddMembers || wantsAdminOnlyChange) {
      if (conv.type !== "group") {
        return NextResponse.json(
          { error: "Only group conversations support renaming, permissions, or member edits" },
          { status: 400 }
        );
      }

      const isAdmin = myEntry.role === "admin";
      const currentPerms = normalizeGroupPermissions(conv.groupPermissions);

      if (wantsAdminOnlyChange && !isAdmin) {
        return NextResponse.json(
          { error: "Only group admins can update group permissions, roles, or remove members" },
          { status: 403 }
        );
      }
      if (wantsInfoEdit && !hasGroupPermission(conv, myId, "editGroupInfo")) {
        return NextResponse.json(
          { error: "You do not have permission to edit group info" },
          { status: 403 }
        );
      }
      if (wantsAddMembers && !hasGroupPermission(conv, myId, "addMembers")) {
        return NextResponse.json(
          { error: "You do not have permission to add members to this group" },
          { status: 403 }
        );
      }

      if (data.name !== undefined) {
        conv.name = data.name;
        systemNote = `${session.user.name || "Admin"} renamed the group to "${data.name}"`;
      }
      if (data.description !== undefined) {
        conv.description = data.description;
      }

      if (data.groupPermissions) {
        const participantSet = new Set(getParticipantUserIds(conv));
        const cleanIds = (rawIds: string[] | undefined, fallback: string[]) =>
          Array.from(
            new Set(
              (rawIds ?? fallback).filter((uid) => isValidObjectId(uid) && participantSet.has(uid))
            )
          ).map((uid) => new mongoose.Types.ObjectId(uid));

        conv.set("groupPermissions", {
          sendMessages: data.groupPermissions.sendMessages ?? currentPerms.sendMessages,
          editGroupInfo: data.groupPermissions.editGroupInfo ?? currentPerms.editGroupInfo,
          addMembers: data.groupPermissions.addMembers ?? currentPerms.addMembers,
          startCalls: data.groupPermissions.startCalls ?? currentPerms.startCalls,
          pinMessages: data.groupPermissions.pinMessages ?? currentPerms.pinMessages,
          allowedSenders: cleanIds(data.groupPermissions.allowedSenders, currentPerms.allowedSenders),
          allowedInfoEditors: cleanIds(data.groupPermissions.allowedInfoEditors, currentPerms.allowedInfoEditors),
          allowedMemberAdders: cleanIds(data.groupPermissions.allowedMemberAdders, currentPerms.allowedMemberAdders),
          allowedCallStarters: cleanIds(data.groupPermissions.allowedCallStarters, currentPerms.allowedCallStarters),
          allowedMessagePinners: cleanIds(data.groupPermissions.allowedMessagePinners, currentPerms.allowedMessagePinners),
        });
        systemNote = `${session.user.name || "Admin"} updated group permissions`;
      }

      if (data.updateMemberRole) {
        const targetUid = data.updateMemberRole.userId;
        const targetParticipant = conv.participants.find(
          (p) => p.userId.toString() === targetUid
        );
        if (!targetParticipant) {
          return NextResponse.json({ error: "Member not found in group" }, { status: 404 });
        }
        const adminCount = conv.participants.filter((p) => p.role === "admin").length;
        if (
          targetParticipant.role === "admin" &&
          data.updateMemberRole.role === "member" &&
          adminCount <= 1
        ) {
          return NextResponse.json(
            { error: "Cannot demote the last remaining group admin" },
            { status: 400 }
          );
        }
        targetParticipant.role = data.updateMemberRole.role;
        systemNote = `${session.user.name || "Admin"} updated a member role to ${data.updateMemberRole.role}`;
      }

      if (data.addMemberIds && data.addMemberIds.length > 0) {
        const existingIds = new Set(getParticipantUserIds(conv));
        const candidateIds = data.addMemberIds.filter(
          (uid) => isValidObjectId(uid) && !existingIds.has(uid)
        );
        if (candidateIds.length > 0) {
          const myObjId = new mongoose.Types.ObjectId(myId);
          const candidateObjIds = candidateIds.map((uid) => new mongoose.Types.ObjectId(uid));
          const [users, blocks] = await Promise.all([
            User.find({
              _id: { $in: candidateObjIds },
              isSuspended: { $ne: true },
              status: { $ne: "suspended" },
            })
              .select("_id name")
              .lean(),
            UserBlock.find({
              $or: [
                { blockerId: myObjId, blockedId: { $in: candidateObjIds } },
                { blockerId: { $in: candidateObjIds }, blockedId: myObjId },
              ],
            })
              .select("blockerId blockedId")
              .lean(),
          ]);
          const blockedPeers = new Set<string>();
          for (const b of blocks) {
            if (b.blockerId.toString() === myId) blockedPeers.add(b.blockedId.toString());
            if (b.blockedId.toString() === myId) blockedPeers.add(b.blockerId.toString());
          }
          const allowedUsers = users.filter((u) => !blockedPeers.has(u._id.toString()));
          const now = new Date();
          for (const u of allowedUsers) {
            conv.participants.push({
              userId: u._id,
              role: "member",
              joinedAt: now,
              lastReadAt: now,
              muted: false,
              pinned: false,
            });
          }
          if (allowedUsers.length > 0) {
            systemNote = `${session.user.name || "Admin"} added ${allowedUsers
              .map((u) => u.name || "user")
              .join(", ")}`;
          }
        }
      }

      if (data.removeMemberId && isValidObjectId(data.removeMemberId)) {
        const targetUid = data.removeMemberId;
        if (targetUid !== myId && getParticipantUserIds(conv).includes(targetUid)) {
          conv.participants = conv.participants.filter(
            (p) => p.userId.toString() !== targetUid
          );
          if (conv.groupPermissions) {
            const updatedPerms = normalizeGroupPermissions(conv.groupPermissions);
            for (const key of ALL_ALLOWLIST_KEYS) {
              updatedPerms[key] = updatedPerms[key].filter((id) => id !== targetUid);
            }
            conv.set("groupPermissions", {
              ...updatedPerms,
              allowedSenders: updatedPerms.allowedSenders.map((id) => new mongoose.Types.ObjectId(id)),
              allowedInfoEditors: updatedPerms.allowedInfoEditors.map((id) => new mongoose.Types.ObjectId(id)),
              allowedMemberAdders: updatedPerms.allowedMemberAdders.map((id) => new mongoose.Types.ObjectId(id)),
              allowedCallStarters: updatedPerms.allowedCallStarters.map((id) => new mongoose.Types.ObjectId(id)),
              allowedMessagePinners: updatedPerms.allowedMessagePinners.map((id) => new mongoose.Types.ObjectId(id)),
            });
          }
          removedUserId = targetUid;
          systemNote = `${session.user.name || "Admin"} removed a member`;
        }
      }
    }

    if (systemNote && conv.participants.length > 0) {
      const now = new Date();
      const myObjId = new mongoose.Types.ObjectId(myId);
      const sysMsg = await ChatMessage.create({
        conversationId: conv._id,
        senderId: myObjId,
        type: "system",
        content: systemNote,
        readBy: [{ userId: myObjId, readAt: now }],
      });
      conv.lastMessage = {
        messageId: sysMsg._id,
        senderId: myObjId,
        senderName: session.user.name || "System",
        text: systemNote,
        type: "system",
        createdAt: now,
      };
      conv.lastMessageAt = now;
    }

    if (conv.participants.length === 0) {
      const msgsWithAtts = await ChatMessage.find({
        conversationId: conv._id,
        "attachments.0": { $exists: true },
      })
        .select("attachments")
        .lean();
      const allAtts = msgsWithAtts.flatMap((m) => m.attachments || []);
      if (allAtts.length > 0) {
        await destroyCloudinaryAttachments(allAtts).catch((err) =>
          console.warn("[Comm Conversation PATCH] Cloudinary cleanup warning:", err)
        );
      }

      await ChatMessage.deleteMany({ conversationId: conv._id });
      await ChatConversation.deleteOne({ _id: conv._id });
      publishCommEventToMany(audienceBefore, {
        type: "chat:conversation_updated",
        conversationId: id,
        deleted: true,
      });
      return NextResponse.json({ deleted: true });
    }

    await conv.save();
    for (const item of pendingEvents) {
      publishCommEventToMany(item.targets, item.event as Parameters<typeof publishCommEventToMany>[1]);
    }
    const audienceAll = Array.from(
      new Set([...audienceBefore, ...getParticipantUserIds(conv)])
    );
    publishCommEventToMany(audienceAll, {
      type: "chat:conversation_updated",
      conversationId: id,
      ...(removedUserId ? { removedUserId } : {}),
    });

    const [hydrated] = await hydrateConversationDTOs(
      [conv.toObject() as unknown as Record<string, unknown>],
      myId
    );
    return NextResponse.json({ conversation: hydrated });
  } catch (err) {
    console.error("[Comm Conversation PATCH] Error:", err);
    return NextResponse.json({ error: "Failed to update conversation" }, { status: 500 });
  }
}

export async function DELETE(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const session = await getCommAuthSession(req);
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { id } = await context.params;
    await dbConnect();
    const conv = await assertConversationMember(id, session.user.id);
    if (!conv) {
      return NextResponse.json({ error: "Conversation not found" }, { status: 404 });
    }

    if (conv.isWorkspaceChannel) {
      return NextResponse.json(
        { error: "Built-in Team Workspace channels cannot be deleted directly" },
        { status: 403 }
      );
    }

    if (conv.type === "direct") {
      const myObjId = new mongoose.Types.ObjectId(session.user.id);
      await ChatMessage.updateMany(
        { conversationId: conv._id },
        { $addToSet: { deletedForUserIds: myObjId } }
      );
      return NextResponse.json({ success: true, cleared: true });
    }

    const myEntry = getParticipantEntry(conv, session.user.id);
    if (conv.type === "group" && myEntry?.role !== "admin") {
      return NextResponse.json(
        { error: "Only a group admin can delete this group" },
        { status: 403 }
      );
    }

    const audience = getParticipantUserIds(conv);
    const msgsWithAtts = await ChatMessage.find({
      conversationId: conv._id,
      "attachments.0": { $exists: true },
    })
      .select("attachments")
      .lean();

    const allAtts = msgsWithAtts.flatMap((m) => m.attachments || []);
    if (allAtts.length > 0) {
      await destroyCloudinaryAttachments(allAtts).catch((err) =>
        console.warn("[Comm Conversation DELETE] Cloudinary cleanup warning:", err)
      );
    }

    await Promise.all([
      ChatMessage.deleteMany({ conversationId: conv._id }),
      ChatConversation.deleteOne({ _id: conv._id }),
    ]);

    publishCommEventToMany(audience, {
      type: "chat:conversation_updated",
      conversationId: id,
      deleted: true,
    });

    return NextResponse.json({ success: true });
  } catch (err) {
    console.error("[Comm Conversation DELETE] Error:", err);
    return NextResponse.json({ error: "Failed to delete conversation" }, { status: 500 });
  }
}
