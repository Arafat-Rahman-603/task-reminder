import mongoose from "mongoose";
import User from "@/models/User";
import UserBlock from "@/models/UserBlock";
import ChatConversation, { IChatConversation } from "@/models/ChatConversation";
import ChatMessage from "@/models/ChatMessage";
import {
  getActiveCallForConversation,
  getActiveCallRoom,
  isUserOnline,
} from "@/lib/comm/realtime-hub";
import { resolveUserAvatarUrl } from "@/lib/comm/avatars";
import { normalizeGroupPermissions } from "@/lib/comm/permissions";
import { normalizeChatTheme } from "@/lib/comm/chat-themes";
import { isVideoAsset } from "@/lib/media-utils";
import type {
  CommConversationDTO,
  CommMessageDTO,
} from "@/lib/comm/types";

export function isValidObjectId(id: string): boolean {
  return mongoose.Types.ObjectId.isValid(id);
}

export function getParticipantEntry(
  conv: {
    participants: Array<{
      userId: mongoose.Types.ObjectId | string;
      role: string;
      lastReadAt: Date;
      muted?: boolean;
      pinned?: boolean;
      archived?: boolean;
      hiddenAt?: Date | null;
    }>;
  },
  userId: string
) {
  return conv.participants.find((p) => p.userId.toString() === userId);
}

export function getParticipantUserIds(
  conv: { participants: Array<{ userId: mongoose.Types.ObjectId | string }> }
): string[] {
  return conv.participants.map((p) => p.userId.toString());
}

export async function getBlockRelation(
  userIdA: string,
  userIdB: string
): Promise<{ blockedByA: boolean; blockedByB: boolean; anyBlocked: boolean }> {
  if (!isValidObjectId(userIdA) || !isValidObjectId(userIdB) || userIdA === userIdB) {
    return { blockedByA: false, blockedByB: false, anyBlocked: false };
  }
  const objA = new mongoose.Types.ObjectId(userIdA);
  const objB = new mongoose.Types.ObjectId(userIdB);
  const blocks = await UserBlock.find({
    $or: [
      { blockerId: objA, blockedId: objB },
      { blockerId: objB, blockedId: objA },
    ],
  })
    .select("blockerId blockedId")
    .lean();

  let blockedByA = false;
  let blockedByB = false;
  for (const b of blocks) {
    if (b.blockerId.toString() === userIdA) blockedByA = true;
    if (b.blockerId.toString() === userIdB) blockedByB = true;
  }
  return { blockedByA, blockedByB, anyBlocked: blockedByA || blockedByB };
}

export async function hydrateConversationDTOs(
  convs: Array<Record<string, unknown>>,
  currentUserId: string
): Promise<CommConversationDTO[]> {
  if (convs.length === 0) return [];

  const allUserIds = new Set<string>();
  const convIds: mongoose.Types.ObjectId[] = [];
  const workspaceIds = new Set<string>();

  for (const c of convs) {
    convIds.push(new mongoose.Types.ObjectId(String(c._id)));
    if (c.workspaceId) workspaceIds.add(String(c.workspaceId));
    const participants = Array.isArray(c.participants) ? c.participants : [];
    for (const p of participants) {
      if (p?.userId) allUserIds.add(p.userId.toString());
    }
  }

  const myObjId = new mongoose.Types.ObjectId(currentUserId);
  const WorkspaceModel = (await import("@/models/Workspace")).default;
  const canQueryWorkspace =
    mongoose.connection.readyState === 1 ||
    Boolean((WorkspaceModel?.find as unknown as { mock?: unknown })?.mock);

  const [users, unreadRows, blockRows, workspaceRows] = await Promise.all([
    User.find({
      _id: { $in: Array.from(allUserIds).map((id) => new mongoose.Types.ObjectId(id)) },
    })
      .select("name email avatarUrl avatarPublicId e2eePublicKey")
      .lean(),
    ChatMessage.aggregate<{ _id: mongoose.Types.ObjectId; count: number }>([
      {
        $match: {
          conversationId: { $in: convIds },
          isDeleted: { $ne: true },
          deletedForUserIds: { $ne: myObjId },
          senderId: { $ne: myObjId },
          "readBy.userId": { $ne: myObjId },
          $or: [
            { expiresAt: null },
            { expiresAt: { $exists: false } },
            { expiresAt: { $gt: new Date() } },
          ],
        },
      },
      { $group: { _id: "$conversationId", count: { $sum: 1 } } },
    ]),
    UserBlock.find({
      $or: [{ blockerId: myObjId }, { blockedId: myObjId }],
    })
      .select("blockerId blockedId")
      .lean(),
    canQueryWorkspace && workspaceIds.size > 0
      ? WorkspaceModel.find({
          _id: { $in: Array.from(workspaceIds).map((id) => new mongoose.Types.ObjectId(id)) },
        })
          .select("name")
          .lean()
      : Promise.resolve([]),
  ]);

  const workspaceNameMap = new Map<string, string>();
  for (const w of workspaceRows as Array<{ _id: unknown; name?: string }>) {
    workspaceNameMap.set(String(w._id), w.name || "Workspace");
  }

  const userMap = new Map<
    string,
    { id: string; name: string; email: string; avatarUrl: string; e2eePublicKey?: string }
  >();
  for (const u of users) {
    const id = u._id.toString();
    userMap.set(id, {
      id,
      name: u.name || "User",
      email: u.email || "",
      avatarUrl: resolveUserAvatarUrl({
        id,
        name: u.name,
        avatarUrl: u.avatarUrl,
        avatarPublicId: u.avatarPublicId,
      }),
      e2eePublicKey: typeof u.e2eePublicKey === "string" ? u.e2eePublicKey : undefined,
    });
  }

  const unreadMap = new Map<string, number>();
  for (const row of unreadRows) {
    unreadMap.set(row._id.toString(), row.count);
  }

  const blockedByMeSet = new Set<string>();
  const blockedByPeerSet = new Set<string>();
  for (const b of blockRows) {
    const blocker = b.blockerId.toString();
    const blocked = b.blockedId.toString();
    if (blocker === currentUserId) blockedByMeSet.add(blocked);
    if (blocked === currentUserId) blockedByPeerSet.add(blocker);
  }

  return convs.map((raw) => {
    const id = String(raw._id);
    const type = (raw.type as "direct" | "group") || "direct";
    const participantsRaw = Array.isArray(raw.participants)
      ? (raw.participants as Array<{
          userId: mongoose.Types.ObjectId | string;
          role?: string;
          lastReadAt?: Date;
          muted?: boolean;
          pinned?: boolean;
          archived?: boolean;
          hiddenAt?: Date | null;
        }>)
      : [];

    const participants = participantsRaw.map((p) => {
      const uid = p.userId.toString();
      const info = userMap.get(uid);
      const hiddenOnline = blockedByMeSet.has(uid) || blockedByPeerSet.has(uid);
      return {
        userId: uid,
        name: info?.name || "Manageo User",
        email: info?.email || "",
        avatarUrl: info?.avatarUrl || resolveUserAvatarUrl({ id: uid }),
        online: hiddenOnline ? false : isUserOnline(uid),
        role: (p.role === "admin" ? "admin" : "member") as "admin" | "member",
        lastReadAt: p.lastReadAt
          ? new Date(p.lastReadAt).toISOString()
          : new Date().toISOString(),
        muted: Boolean(p.muted),
        pinned: Boolean(p.pinned),
        archived: Boolean(p.archived),
        hiddenAt: p.hiddenAt ? new Date(p.hiddenAt).toISOString() : null,
      };
    });

    const otherParticipant =
      type === "direct"
        ? participants.find((p) => p.userId !== currentUserId) || participants[0]
        : null;

    const displayName =
      type === "direct"
        ? otherParticipant?.name || "Direct Chat"
        : String(raw.name || "Group Chat");

    const lastMsgRaw = raw.lastMessage as
      | {
          messageId?: mongoose.Types.ObjectId | string;
          senderId?: mongoose.Types.ObjectId | string;
          senderName?: string;
          text?: string;
          type?: "text" | "attachment" | "call" | "system";
          createdAt?: Date | string;
        }
      | undefined;

    const isBlockedByMe = otherParticipant
      ? blockedByMeSet.has(otherParticipant.userId)
      : false;
    const isBlockedByPeer = otherParticipant
      ? blockedByPeerSet.has(otherParticipant.userId)
      : false;

    return {
      id,
      type,
      name: displayName,
      description: raw.description ? String(raw.description) : undefined,
      avatarColor: raw.avatarColor ? String(raw.avatarColor) : "#6366f1",
      chatTheme: normalizeChatTheme(raw.chatTheme),
      workspaceId: raw.workspaceId ? String(raw.workspaceId) : undefined,
      workspaceName: raw.workspaceId
        ? workspaceNameMap.get(String(raw.workspaceId))
        : undefined,
      isWorkspaceChannel: Boolean(raw.isWorkspaceChannel),
      groupPermissions:
        type === "group" ? normalizeGroupPermissions(raw.groupPermissions) : undefined,
      createdBy: String(raw.createdBy),
      requestStatus:
        (raw.requestStatus as "pending" | "accepted" | "declined") || "accepted",
      requestedBy: raw.requestedBy ? String(raw.requestedBy) : undefined,
      requestMessageCount:
        typeof raw.requestMessageCount === "number" ? raw.requestMessageCount : 0,
      isBlockedByMe,
      isBlockedByPeer,
      participants,
      lastMessage: lastMsgRaw?.messageId
        ? {
            messageId: String(lastMsgRaw.messageId),
            senderId: String(lastMsgRaw.senderId || ""),
            senderName: String(lastMsgRaw.senderName || "User"),
            text: String(lastMsgRaw.text || ""),
            type: lastMsgRaw.type || "text",
            createdAt: lastMsgRaw.createdAt
              ? new Date(lastMsgRaw.createdAt).toISOString()
              : new Date().toISOString(),
          }
        : undefined,
      lastMessageAt: raw.lastMessageAt
        ? new Date(raw.lastMessageAt as Date).toISOString()
        : new Date().toISOString(),
      unreadCount: unreadMap.get(id) || 0,
      activeCall: getActiveCallForConversation(id),
      disappearingMessagesSeconds:
        typeof raw.disappearingMessagesSeconds === "number"
          ? raw.disappearingMessagesSeconds
          : 0,
      isEncrypted: Boolean(raw.isEncrypted),
      otherUserPublicKey:
        type === "direct" && otherParticipant && !isBlockedByMe && !isBlockedByPeer
          ? userMap.get(otherParticipant.userId)?.e2eePublicKey
          : undefined,
    };
  });
}

export async function serializeMessages(
  docs: Array<Record<string, unknown>>,
  viewerUserId?: string
): Promise<CommMessageDTO[]> {
  if (docs.length === 0) return [];

  const lookupUserIds = Array.from(
    new Set(
      docs
        .flatMap((d) => [d.senderId ? String(d.senderId) : "", d.pinnedBy ? String(d.pinnedBy) : ""])
        .filter(Boolean)
    )
  );
  const users = await User.find({
    _id: { $in: lookupUserIds.map((id) => new mongoose.Types.ObjectId(id)) },
  })
    .select("name email avatarUrl avatarPublicId")
    .lean();
  const userMap = new Map<string, { name: string; email: string; avatarUrl: string }>();
  for (const u of users) {
    const uid = u._id.toString();
    userMap.set(uid, {
      name: u.name || "User",
      email: u.email || "",
      avatarUrl: resolveUserAvatarUrl({
        id: uid,
        name: u.name,
        avatarUrl: u.avatarUrl,
        avatarPublicId: u.avatarPublicId,
      }),
    });
  }

  return docs.map((d) => {
    const senderId = String(d.senderId || "");
    const sender = userMap.get(senderId);
    const isDeleted = Boolean(d.isDeleted);
    const replyRaw = d.replyTo as
      | { messageId?: mongoose.Types.ObjectId | string; senderName?: string; preview?: string }
      | undefined;
    const reactionsRaw = Array.isArray(d.reactions)
      ? (d.reactions as Array<{ emoji: string; userIds: Array<mongoose.Types.ObjectId | string> }>)
      : [];
    const readByRaw = Array.isArray(d.readBy)
      ? (d.readBy as Array<{ userId: mongoose.Types.ObjectId | string; readAt: Date | string }>)
      : [];
    const attsRaw = Array.isArray(d.attachments)
      ? (d.attachments as Array<{
          url: string;
          publicId: string;
          resourceType?: string;
          originalFilename?: string;
        }>)
      : [];
    const callMetaRaw = d.callMetadata as
      | {
          callId: string;
          roomCode?: string;
          mode: "audio" | "video";
          status: "ringing" | "active" | "ended" | "missed" | "declined";
          durationSeconds?: number;
          participantCount?: number;
        }
      | undefined;

    const pinnedByStr = d.pinnedBy ? String(d.pinnedBy) : "";
    const pinnedByUser = pinnedByStr ? userMap.get(pinnedByStr) : undefined;
    const isViewOnce = Boolean(d.viewOnce);
    const openedByIds = Array.isArray(d.viewOnceOpenedBy)
      ? (d.viewOnceOpenedBy as Array<mongoose.Types.ObjectId | string>).map((id) =>
          id.toString()
        )
      : [];
    const viewOnceOpened = viewerUserId
      ? senderId === viewerUserId
        ? openedByIds.length > 0
        : openedByIds.includes(viewerUserId)
      : openedByIds.length > 0;
    const firstAtt = attsRaw[0];
    const viewOnceMediaKind: "image" | "video" | undefined =
      isViewOnce && firstAtt
        ? isVideoAsset(firstAtt)
          ? "video"
          : "image"
        : undefined;

    let reconciledCallMeta = callMetaRaw
      ? {
          callId: callMetaRaw.callId,
          roomCode: callMetaRaw.roomCode,
          mode: callMetaRaw.mode,
          status: callMetaRaw.status,
          durationSeconds: callMetaRaw.durationSeconds,
          participantCount: callMetaRaw.participantCount,
        }
      : undefined;

    if (
      reconciledCallMeta &&
      (reconciledCallMeta.status === "ringing" ||
        reconciledCallMeta.status === "active")
    ) {
      const liveRoom = getActiveCallRoom(reconciledCallMeta.callId);
      if (!liveRoom) {
        const resolvedStatus: "ended" | "missed" =
          (reconciledCallMeta.participantCount || 0) > 1 ? "ended" : "missed";
        reconciledCallMeta = {
          ...reconciledCallMeta,
          status: resolvedStatus,
        };
        if (mongoose.Types.ObjectId.isValid(String(d._id))) {
          void ChatMessage.updateOne(
            {
              _id: d._id,
              "callMetadata.status": { $in: ["ringing", "active"] },
            },
            { $set: { "callMetadata.status": resolvedStatus } }
          ).catch(() => {});
        }
      }
    }

    return {
      id: String(d._id),
      conversationId: String(d.conversationId),
      senderId,
      senderName: sender?.name || "Manageo User",
      senderEmail: sender?.email || undefined,
      senderAvatarUrl: sender?.avatarUrl || resolveUserAvatarUrl({ id: senderId }),
      type: (d.type as CommMessageDTO["type"]) || "text",
      content: isDeleted ? "" : String(d.content || ""),
      attachments:
        isDeleted || isViewOnce
          ? []
          : attsRaw.map((a) => ({
              url: a.url,
              publicId: a.publicId,
              resourceType: a.resourceType,
              originalFilename: a.originalFilename,
            })),
      replyTo: replyRaw?.messageId
        ? {
            messageId: String(replyRaw.messageId),
            senderName: String(replyRaw.senderName || "User"),
            preview: String(replyRaw.preview || ""),
          }
        : undefined,
      reactions: isDeleted
        ? []
        : reactionsRaw.map((r) => ({
            emoji: r.emoji,
            userIds: (r.userIds || []).map((u) => u.toString()),
          })),
      readBy: readByRaw.map((r) => ({
        userId: r.userId.toString(),
        readAt: r.readAt ? new Date(r.readAt).toISOString() : new Date().toISOString(),
      })),
      callMetadata: reconciledCallMeta,
      editedAt: d.editedAt ? new Date(d.editedAt as Date).toISOString() : null,
      pinnedAt:
        !isDeleted && d.pinnedAt ? new Date(d.pinnedAt as Date).toISOString() : null,
      pinnedByName:
        !isDeleted && d.pinnedAt ? pinnedByUser?.name || undefined : undefined,
      viewOnce: isViewOnce && !isDeleted ? true : undefined,
      viewOnceOpened: isViewOnce && !isDeleted ? viewOnceOpened : undefined,
      viewOnceMediaKind: !isDeleted ? viewOnceMediaKind : undefined,
      isDeleted,
      expiresAt: d.expiresAt ? new Date(d.expiresAt as Date).toISOString() : null,
      encryptedContent:
        !isDeleted && typeof d.encryptedContent === "string"
          ? d.encryptedContent
          : undefined,
      encryption:
        !isDeleted &&
        d.encryption &&
        typeof (d.encryption as { iv?: unknown }).iv === "string"
          ? (d.encryption as {
              alg: "ECDH-P256-AES256GCM";
              iv: string;
              senderPublicKey: string;
              keyVersion?: number;
            })
          : undefined,
      createdAt: d.createdAt
        ? new Date(d.createdAt as Date).toISOString()
        : new Date().toISOString(),
    };
  });
}

export async function assertConversationMember(
  conversationId: string,
  userId: string
): Promise<IChatConversation | null> {
  if (!isValidObjectId(conversationId)) return null;
  const conv = await ChatConversation.findOne({
    _id: conversationId,
    "participants.userId": new mongoose.Types.ObjectId(userId),
  });
  return conv;
}
