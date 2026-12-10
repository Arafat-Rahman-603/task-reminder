import mongoose from "mongoose";
import User from "@/models/User";
import ChatConversation, { IChatConversation } from "@/models/ChatConversation";
import ChatMessage from "@/models/ChatMessage";
import { getActiveCallForConversation, isUserOnline } from "@/lib/comm/realtime-hub";
import type {
  CommConversationDTO,
  CommMessageDTO,
} from "@/lib/comm/types";

export function isValidObjectId(id: string): boolean {
  return mongoose.Types.ObjectId.isValid(id);
}

export function getParticipantEntry(
  conv: { participants: Array<{ userId: mongoose.Types.ObjectId | string; role: string; lastReadAt: Date; muted?: boolean; pinned?: boolean }> },
  userId: string
) {
  return conv.participants.find((p) => p.userId.toString() === userId);
}

export function getParticipantUserIds(
  conv: { participants: Array<{ userId: mongoose.Types.ObjectId | string }> }
): string[] {
  return conv.participants.map((p) => p.userId.toString());
}

export async function hydrateConversationDTOs(
  convs: Array<Record<string, unknown>>,
  currentUserId: string
): Promise<CommConversationDTO[]> {
  if (convs.length === 0) return [];

  const allUserIds = new Set<string>();
  const convIds: mongoose.Types.ObjectId[] = [];

  for (const c of convs) {
    convIds.push(new mongoose.Types.ObjectId(String(c._id)));
    const participants = Array.isArray(c.participants) ? c.participants : [];
    for (const p of participants) {
      if (p?.userId) allUserIds.add(p.userId.toString());
    }
  }

  const users = await User.find({
    _id: { $in: Array.from(allUserIds).map((id) => new mongoose.Types.ObjectId(id)) },
  })
    .select("name email avatarUrl")
    .lean();

  const userMap = new Map<
    string,
    { id: string; name: string; email: string; avatarUrl?: string }
  >();
  for (const u of users) {
    const id = u._id.toString();
    userMap.set(id, {
      id,
      name: u.name || "User",
      email: u.email || "",
      avatarUrl: u.avatarUrl || undefined,
    });
  }

  // Single aggregation pipeline computes unread counts for all listed conversations at once
  const myObjId = new mongoose.Types.ObjectId(currentUserId);
  const unreadRows = await ChatMessage.aggregate<{ _id: mongoose.Types.ObjectId; count: number }>([
    {
      $match: {
        conversationId: { $in: convIds },
        isDeleted: { $ne: true },
        senderId: { $ne: myObjId },
        "readBy.userId": { $ne: myObjId },
      },
    },
    { $group: { _id: "$conversationId", count: { $sum: 1 } } },
  ]);
  const unreadMap = new Map<string, number>();
  for (const row of unreadRows) {
    unreadMap.set(row._id.toString(), row.count);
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
        }>)
      : [];

    const participants = participantsRaw.map((p) => {
      const uid = p.userId.toString();
      const info = userMap.get(uid);
      return {
        userId: uid,
        name: info?.name || "Manageo User",
        email: info?.email || "",
        avatarUrl: info?.avatarUrl,
        online: isUserOnline(uid),
        role: (p.role === "admin" ? "admin" : "member") as "admin" | "member",
        lastReadAt: p.lastReadAt
          ? new Date(p.lastReadAt).toISOString()
          : new Date().toISOString(),
        muted: Boolean(p.muted),
        pinned: Boolean(p.pinned),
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

    return {
      id,
      type,
      name: displayName,
      description: raw.description ? String(raw.description) : undefined,
      avatarColor: raw.avatarColor ? String(raw.avatarColor) : "#6366f1",
      workspaceId: raw.workspaceId ? String(raw.workspaceId) : undefined,
      createdBy: String(raw.createdBy),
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
    };
  });
}

export async function serializeMessages(
  docs: Array<Record<string, unknown>>
): Promise<CommMessageDTO[]> {
  if (docs.length === 0) return [];

  const senderIds = Array.from(
    new Set(docs.map((d) => String(d.senderId || "")).filter(Boolean))
  );
  const users = await User.find({
    _id: { $in: senderIds.map((id) => new mongoose.Types.ObjectId(id)) },
  })
    .select("name avatarUrl")
    .lean();
  const userMap = new Map<string, { name: string; avatarUrl?: string }>();
  for (const u of users) {
    userMap.set(u._id.toString(), {
      name: u.name || "User",
      avatarUrl: u.avatarUrl || undefined,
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

    return {
      id: String(d._id),
      conversationId: String(d.conversationId),
      senderId,
      senderName: sender?.name || "Manageo User",
      senderAvatarUrl: sender?.avatarUrl,
      type: (d.type as CommMessageDTO["type"]) || "text",
      content: isDeleted ? "" : String(d.content || ""),
      attachments: isDeleted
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
      callMetadata: callMetaRaw
        ? {
            callId: callMetaRaw.callId,
            roomCode: callMetaRaw.roomCode,
            mode: callMetaRaw.mode,
            status: callMetaRaw.status,
            durationSeconds: callMetaRaw.durationSeconds,
            participantCount: callMetaRaw.participantCount,
          }
        : undefined,
      editedAt: d.editedAt ? new Date(d.editedAt as Date).toISOString() : null,
      isDeleted,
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
