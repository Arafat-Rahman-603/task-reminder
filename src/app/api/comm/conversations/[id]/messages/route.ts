import { NextRequest, NextResponse } from "next/server";
import mongoose from "mongoose";
import { z } from "zod";
import { getCommAuthSession } from "@/lib/comm/auth-helper";
import dbConnect from "@/lib/db";
import ChatConversation from "@/models/ChatConversation";
import ChatMessage from "@/models/ChatMessage";
import { verifyPublicIdOwnership } from "@/lib/cloudinary-server";
import {
  assertConversationMember,
  getBlockRelation,
  getParticipantEntry,
  getParticipantUserIds,
  isValidObjectId,
  serializeMessages,
} from "@/lib/comm/server-helpers";
import { checkCommRateLimit } from "@/lib/comm/rate-limit";
import { hasGroupPermission } from "@/lib/comm/permissions";
import { publishCommEventToMany } from "@/lib/notifications/sse-service";
import { sendPushNotification } from "@/lib/notifications/firebase-server";

export const dynamic = "force-dynamic";

function escapeSearchRegex(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const AttachmentSchema = z.object({
  url: z.string().min(1),
  publicId: z.string().min(1),
  resourceType: z.string().optional(),
  originalFilename: z.string().optional(),
});

const EncryptionPayloadSchema = z.object({
  alg: z.literal("ECDH-P256-AES256GCM"),
  iv: z.string().min(8).max(128),
  senderPublicKey: z.string().min(20).max(1024),
  keyVersion: z.number().int().min(1).max(10).optional().default(1),
});

const SendMessageSchema = z.object({
  content: z.string().max(5000).optional().default(""),
  encryptedContent: z.string().max(16000).optional(),
  encryption: EncryptionPayloadSchema.optional(),
  attachments: z.array(AttachmentSchema).max(10).optional().default([]),
  replyToMessageId: z.string().optional(),
  viewOnce: z.boolean().optional().default(false),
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

    const limitParam = Number(req.nextUrl.searchParams.get("limit") || "40");
    const limit = Number.isFinite(limitParam) ? Math.min(Math.max(limitParam, 1), 80) : 40;
    const cursor = req.nextUrl.searchParams.get("cursor");
    const q = (req.nextUrl.searchParams.get("q") || "").trim();
    const mediaOnly = req.nextUrl.searchParams.get("mediaOnly") === "1";
    const pinnedOnly = req.nextUrl.searchParams.get("pinnedOnly") === "1";

    const now = new Date();
    const myEntry = getParticipantEntry(conv, session.user.id);
    const andFilters: Array<Record<string, unknown>> = [
      {
        $or: [
          { expiresAt: null },
          { expiresAt: { $exists: false } },
          { expiresAt: { $gt: now } },
        ],
      },
    ];
    if (myEntry?.hiddenAt) {
      andFilters.push({ createdAt: { $gt: myEntry.hiddenAt } });
    }

    const query: Record<string, unknown> = {
      conversationId: conv._id,
      deletedForUserIds: { $ne: new mongoose.Types.ObjectId(session.user.id) },
      $and: andFilters,
    };
    if (q) {
      const regex = new RegExp(escapeSearchRegex(q), "i");
      query.isDeleted = { $ne: true };
      andFilters.push({
        $or: [
          { content: { $regex: regex } },
          { "attachments.originalFilename": { $regex: regex } },
        ],
      });
    }
    if (mediaOnly) {
      query.isDeleted = { $ne: true };
      query["attachments.0"] = { $exists: true };
    }
    if (pinnedOnly) {
      query.isDeleted = { $ne: true };
      query.pinnedAt = { $ne: null };
    }
    if (cursor) {
      if (isValidObjectId(cursor)) {
        query._id = { $lt: new mongoose.Types.ObjectId(cursor) };
      } else {
        const cursorDate = new Date(cursor);
        if (!Number.isNaN(cursorDate.getTime())) {
          query.createdAt = { $lt: cursorDate };
        }
      }
    }

    const rawDesc = await ChatMessage.find(query)
      .sort(pinnedOnly ? { pinnedAt: -1 } : { _id: -1 })
      .limit(limit + 1)
      .lean();

    const hasMore = rawDesc.length > limit;
    const sliced = hasMore ? rawDesc.slice(0, limit) : rawDesc;
    const chronological = pinnedOnly ? sliced : sliced.reverse();
    const messages = await serializeMessages(
      chronological as unknown as Array<Record<string, unknown>>,
      session.user.id
    );
    const nextCursor = hasMore && messages.length > 0 ? messages[0].id : null;

    return NextResponse.json({
      messages,
      hasMore,
      nextCursor,
    });
  } catch (err) {
    console.error("[Comm Messages GET] Error:", err);
    return NextResponse.json({ error: "Failed to load messages" }, { status: 500 });
  }
}

export async function POST(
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
    const parsed = SendMessageSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ error: "Invalid message payload" }, { status: 400 });
    }

    const text = parsed.data.content.trim();
    const rawEnc = parsed.data.encryptedContent?.trim() || "";
    const encryption = parsed.data.encryption;
    const isEncryptedMsg = Boolean(rawEnc && encryption);
    const encryptedContent = isEncryptedMsg ? rawEnc : "";
    const attachments = parsed.data.attachments;
    if (!text && !isEncryptedMsg && attachments.length === 0) {
      return NextResponse.json(
        { error: "Message text, encrypted payload, or attachment is required" },
        { status: 400 }
      );
    }

    await dbConnect();
    const myId = session.user.id;
    const rate = checkCommRateLimit(`msg:${myId}`, 45, 60_000);
    if (!rate.allowed) {
      return NextResponse.json(
        { error: `Sending too quickly. Wait ${rate.retryAfterSeconds}s.` },
        { status: 429 }
      );
    }

    const conv = await assertConversationMember(id, myId);
    if (!conv) {
      return NextResponse.json({ error: "Conversation not found" }, { status: 404 });
    }

    if (conv.type === "group" && !hasGroupPermission(conv, myId, "sendMessages")) {
      return NextResponse.json(
        { error: "You do not have permission to send messages in this group" },
        { status: 403 }
      );
    }

    if (conv.isEncrypted && conv.type === "direct" && text && !(encryptedContent && encryption)) {
      return NextResponse.json(
        { error: "This conversation has End-to-End Encryption enabled. Please refresh keys and send encrypted ciphertext." },
        { status: 400 }
      );
    }

    if (attachments.length > 0) {
      for (const att of attachments) {
        if (!att.publicId.startsWith(`manageo/chat/${myId}/`)) {
          const owned = await verifyPublicIdOwnership(myId, att.publicId);
          if (!owned) {
            return NextResponse.json(
              { error: "Unauthorized attachment reference" },
              { status: 403 }
            );
          }
        }
      }
    }

    if (conv.type === "direct") {
      const peerId = getParticipantUserIds(conv).find((uid) => uid !== myId);
      if (peerId) {
        const block = await getBlockRelation(myId, peerId);
        if (block.anyBlocked) {
          return NextResponse.json(
            { error: "Cannot send messages while a user block is active." },
            { status: 403 }
          );
        }
      }

      if (conv.requestStatus === "declined") {
        return NextResponse.json(
          { error: "This message request was declined." },
          { status: 403 }
        );
      }

      if (conv.requestStatus === "pending") {
        if (conv.requestedBy?.toString() !== myId) {
          return NextResponse.json(
            { error: "Accept the message request first to reply." },
            { status: 403 }
          );
        }
        const claimed = await ChatConversation.findOneAndUpdate(
          {
            _id: conv._id,
            requestStatus: "pending",
            $or: [{ requestMessageCount: { $lt: 1 } }, { requestMessageCount: { $exists: false } }],
          },
          { $inc: { requestMessageCount: 1 } },
          { returnDocument: "after" }
        );
        if (!claimed) {
          return NextResponse.json(
            {
              error:
                "Message request already sent. Wait for the recipient to accept before sending more.",
            },
            { status: 403 }
          );
        }
        conv.requestMessageCount = claimed.requestMessageCount || 1;
      }
    }

    let replyTo:
      | { messageId: mongoose.Types.ObjectId; senderName: string; preview: string }
      | undefined;

    if (parsed.data.replyToMessageId && isValidObjectId(parsed.data.replyToMessageId)) {
      const targetMsg = await ChatMessage.findOne({
        _id: parsed.data.replyToMessageId,
        conversationId: conv._id,
        isDeleted: { $ne: true },
      }).lean();
      if (targetMsg) {
        const [serializedTarget] = await serializeMessages([
          targetMsg as unknown as Record<string, unknown>,
        ]);
        const previewText =
          serializedTarget.content ||
          (serializedTarget.encryptedContent ? "🔒 Encrypted message" : "") ||
          serializedTarget.attachments[0]?.originalFilename ||
          "Attachment";
        replyTo = {
          messageId: targetMsg._id,
          senderName: serializedTarget.senderName,
          preview: previewText.slice(0, 120),
        };
      }
    }

    const now = new Date();
    const myObjId = new mongoose.Types.ObjectId(myId);
    const msgType = attachments.length > 0 && !text && !encryptedContent ? "attachment" : "text";
    const senderName = session.user.name || "User";
    const isViewOnce = Boolean(parsed.data.viewOnce && attachments.length > 0);
    const disappearingSecs =
      typeof conv.disappearingMessagesSeconds === "number" && conv.disappearingMessagesSeconds > 0
        ? conv.disappearingMessagesSeconds
        : 0;
    const expiresAt = disappearingSecs > 0 ? new Date(now.getTime() + disappearingSecs * 1000) : null;

    const created = await ChatMessage.create({
      conversationId: conv._id,
      senderId: myObjId,
      type: msgType,
      content: isEncryptedMsg ? "" : text,
      ...(isEncryptedMsg ? { encryptedContent, encryption } : {}),
      expiresAt,
      attachments,
      viewOnce: isViewOnce,
      viewOnceOpenedBy: [],
      replyTo,
      readBy: [{ userId: myObjId, readAt: now }],
    });

    const summaryText =
      (encryptedContent && encryption
        ? "🔒 Encrypted message"
        : text) ||
      (isViewOnce
        ? "View-once media"
        : attachments.length === 1
          ? `Sent ${attachments[0].originalFilename || "an attachment"}`
          : `Sent ${attachments.length} attachments`);

    conv.lastMessage = {
      messageId: created._id,
      senderId: myObjId,
      senderName,
      text: summaryText.slice(0, 160),
      type: msgType,
      createdAt: now,
    };
    conv.lastMessageAt = now;
    if (Array.isArray(conv.participants)) {
      for (const participant of conv.participants) {
        participant.hiddenAt = null;
      }
    }
    const myParticipant = getParticipantEntry(conv, myId);
    if (myParticipant) {
      myParticipant.lastReadAt = now;
    }
    await conv.save();

    const [messageDto] = await serializeMessages(
      [created.toObject() as unknown as Record<string, unknown>],
      myId
    );

    const audience = getParticipantUserIds(conv);
    publishCommEventToMany(audience, {
      type: "chat:message",
      conversationId: id,
      message: messageDto,
    });

    const pushRecipients = (conv.participants || [])
      .filter((p) => {
        const uid = p.userId?.toString?.() || "";
        return uid && uid !== myId && !p.muted;
      })
      .map((p) => p.userId.toString());

    if (pushRecipients.length > 0) {
      await Promise.race([
        sendPushNotification({
          userId: pushRecipients,
          title: senderName,
          body: summaryText.slice(0, 140),
          url: `/dashboard/messages?chat=${encodeURIComponent(id)}`,
          type: "comm_message",
          entityId: id,
          collapseId: `comm-msg-${id}`,
        }).catch(() => {}),
        new Promise<void>((resolve) => setTimeout(resolve, 3000)),
      ]);
    }

    return NextResponse.json({ message: messageDto }, { status: 201 });
  } catch (err) {
    console.error("[Comm Messages POST] Error:", err);
    return NextResponse.json({ error: "Failed to send message" }, { status: 500 });
  }
}
