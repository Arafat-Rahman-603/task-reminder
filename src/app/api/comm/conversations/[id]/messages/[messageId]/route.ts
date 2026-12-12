import { NextRequest, NextResponse } from "next/server";
import mongoose from "mongoose";
import { z } from "zod";
import { getCommAuthSession } from "@/lib/comm/auth-helper";
import dbConnect from "@/lib/db";
import ChatMessage from "@/models/ChatMessage";
import { destroyCloudinaryAttachments } from "@/lib/comm/cloudinary-cleanup";
import {
  assertConversationMember,
  getBlockRelation,
  getParticipantEntry,
  getParticipantUserIds,
  isValidObjectId,
  serializeMessages,
} from "@/lib/comm/server-helpers";
import { hasGroupPermission } from "@/lib/comm/permissions";
import { publishCommEventToMany } from "@/lib/notifications/sse-service";

export const dynamic = "force-dynamic";

const PatchMessageSchema = z.object({
  content: z.string().trim().min(1).max(5000).optional(),
  encryptedContent: z.string().max(16000).optional(),
  encryption: z
    .object({
      alg: z.literal("ECDH-P256-AES256GCM"),
      iv: z.string().min(8).max(128),
      senderPublicKey: z.string().min(20).max(1024),
      keyVersion: z.number().int().min(1).max(10).optional().default(1),
    })
    .optional(),
  emoji: z.string().trim().min(1).max(16).optional(),
  pinned: z.boolean().optional(),
});

export async function PATCH(
  req: NextRequest,
  context: { params: Promise<{ id: string; messageId: string }> }
) {
  try {
    const session = await getCommAuthSession(req);
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { id, messageId } = await context.params;
    if (!isValidObjectId(messageId)) {
      return NextResponse.json({ error: "Invalid message ID" }, { status: 400 });
    }

    const body = await req.json().catch(() => null);
    const parsed = PatchMessageSchema.safeParse(body);
    if (
      !parsed.success ||
      (parsed.data.content === undefined &&
        !(parsed.data.encryptedContent && parsed.data.encryption) &&
        parsed.data.emoji === undefined &&
        parsed.data.pinned === undefined)
    ) {
      return NextResponse.json({ error: "Provide content, emoji, or pinned" }, { status: 400 });
    }

    await dbConnect();
    const myId = session.user.id;
    const conv = await assertConversationMember(id, myId);
    if (!conv) {
      return NextResponse.json({ error: "Conversation not found" }, { status: 404 });
    }

    if (conv.type === "direct") {
      const peerId = getParticipantUserIds(conv).find((uid) => uid !== myId);
      if (peerId) {
        const block = await getBlockRelation(myId, peerId);
        if (block.anyBlocked) {
          return NextResponse.json(
            { error: "Action unavailable while a user block is active." },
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
    }

    const msg = await ChatMessage.findOne({
      _id: messageId,
      conversationId: conv._id,
      isDeleted: { $ne: true },
    });
    if (!msg) {
      return NextResponse.json({ error: "Message not found" }, { status: 404 });
    }

    const audience = getParticipantUserIds(conv);

    if (
      parsed.data.content !== undefined ||
      (parsed.data.encryptedContent && parsed.data.encryption)
    ) {
      if (msg.senderId.toString() !== myId) {
        return NextResponse.json({ error: "Only the sender can edit a message" }, { status: 403 });
      }
      const isEncryptedEdit = Boolean(parsed.data.encryptedContent && parsed.data.encryption);
      if (isEncryptedEdit) {
        msg.content = "";
        msg.encryptedContent = parsed.data.encryptedContent;
        msg.encryption = parsed.data.encryption;
      } else {
        msg.content = parsed.data.content || "";
        msg.encryptedContent = undefined;
        msg.encryption = undefined;
      }
      msg.editedAt = new Date();
      await msg.save();

      if (conv.lastMessage && conv.lastMessage.messageId?.toString() === msg._id.toString()) {
        conv.lastMessage.text = isEncryptedEdit
          ? "🔒 Encrypted message"
          : (parsed.data.content || "").slice(0, 160);
        await conv.save();
      }

      const [dto] = await serializeMessages([msg.toObject() as unknown as Record<string, unknown>]);
      publishCommEventToMany(audience, {
        type: "chat:message_updated",
        conversationId: id,
        message: dto,
      });

      return NextResponse.json({ message: dto });
    }

    if (parsed.data.pinned !== undefined) {
      if (conv.type === "group" && !hasGroupPermission(conv, myId, "pinMessages")) {
        return NextResponse.json(
          { error: "You do not have permission to pin messages in this group" },
          { status: 403 }
        );
      }

      msg.pinnedAt = parsed.data.pinned ? new Date() : null;
      msg.pinnedBy = parsed.data.pinned ? new mongoose.Types.ObjectId(myId) : null;
      await msg.save();

      const [dto] = await serializeMessages([msg.toObject() as unknown as Record<string, unknown>]);
      publishCommEventToMany(audience, {
        type: "chat:message_updated",
        conversationId: id,
        message: dto,
      });

      return NextResponse.json({ message: dto });
    }

    // Emoji reaction toggle
    const emoji = parsed.data.emoji!;
    const reactions = msg.reactions || [];
    const existingIdx = reactions.findIndex((r: { emoji: string }) => r.emoji === emoji);

    if (existingIdx === -1) {
      if (reactions.length >= 25) {
        return NextResponse.json(
          { error: "Maximum reaction limit reached for this message" },
          { status: 400 }
        );
      }
      reactions.push({
        emoji,
        userIds: [new mongoose.Types.ObjectId(myId)],
      });
    } else {
      const currentUsers: mongoose.Types.ObjectId[] = reactions[existingIdx].userIds || [];
      const hasReacted = currentUsers.some((u) => u.toString() === myId);
      if (hasReacted) {
        const remaining = currentUsers.filter((u) => u.toString() !== myId);
        if (remaining.length === 0) {
          reactions.splice(existingIdx, 1);
        } else {
          reactions[existingIdx].userIds = remaining;
        }
      } else {
        currentUsers.push(new mongoose.Types.ObjectId(myId));
        reactions[existingIdx].userIds = currentUsers;
      }
    }

    msg.reactions = reactions;
    await msg.save();

    const [dto] = await serializeMessages([msg.toObject() as unknown as Record<string, unknown>]);
    publishCommEventToMany(audience, {
      type: "chat:reaction",
      conversationId: id,
      messageId: dto.id,
      reactions: dto.reactions,
    });

    return NextResponse.json({ message: dto });
  } catch (err) {
    console.error("[Comm Message PATCH] Error:", err);
    return NextResponse.json({ error: "Failed to update message" }, { status: 500 });
  }
}

export async function DELETE(
  req: NextRequest,
  context: { params: Promise<{ id: string; messageId: string }> }
) {
  try {
    const session = await getCommAuthSession(req);
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { id, messageId } = await context.params;
    if (!isValidObjectId(messageId)) {
      return NextResponse.json({ error: "Invalid message ID" }, { status: 400 });
    }

    let scope: "me" | "everyone" =
      req.nextUrl.searchParams.get("scope") === "me" ? "me" : "everyone";
    if (req.nextUrl.searchParams.get("scope") === null) {
      const body = await req.json().catch(() => null);
      if (body && body.scope === "me") scope = "me";
    }

    await dbConnect();
    const myId = session.user.id;
    const conv = await assertConversationMember(id, myId);
    if (!conv) {
      return NextResponse.json({ error: "Conversation not found" }, { status: 404 });
    }

    if (conv.type === "direct") {
      const peerId = getParticipantUserIds(conv).find((uid) => uid !== myId);
      if (peerId) {
        const block = await getBlockRelation(myId, peerId);
        if (block.anyBlocked) {
          return NextResponse.json(
            { error: "Action unavailable while a user block is active." },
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
    }

    const msg = await ChatMessage.findOne({ _id: messageId, conversationId: conv._id });
    if (!msg) {
      return NextResponse.json({ error: "Message not found" }, { status: 404 });
    }

    if (scope === "me") {
      await ChatMessage.updateOne(
        { _id: msg._id },
        { $addToSet: { deletedForUserIds: new mongoose.Types.ObjectId(myId) } }
      );
      return NextResponse.json({ success: true, scope: "me" });
    }

    const myEntry = getParticipantEntry(conv, myId);
    const isGroupAdmin = conv.type === "group" && myEntry?.role === "admin";
    if (msg.senderId.toString() !== myId && !isGroupAdmin) {
      return NextResponse.json(
        { error: "Only the sender or group admin can delete this message for everyone" },
        { status: 403 }
      );
    }

    if (msg.isDeleted) {
      return NextResponse.json({ success: true, scope: "everyone" });
    }

    if (msg.attachments?.length > 0) {
      await destroyCloudinaryAttachments(msg.attachments).catch((err) =>
        console.warn("[Comm Message DELETE] Cloudinary cleanup warning:", err)
      );
    }

    msg.isDeleted = true;
    msg.deletedAt = new Date();
    msg.content = "";
    msg.attachments = [];
    msg.reactions = [];
    await msg.save();

    if (conv.lastMessage && conv.lastMessage.messageId?.toString() === msg._id.toString()) {
      conv.lastMessage.text = "Message deleted";
      await conv.save();
    }

    publishCommEventToMany(getParticipantUserIds(conv), {
      type: "chat:message_deleted",
      conversationId: id,
      messageId,
    });

    return NextResponse.json({ success: true, scope: "everyone" });
  } catch (err) {
    console.error("[Comm Message DELETE] Error:", err);
    return NextResponse.json({ error: "Failed to delete message" }, { status: 500 });
  }
}
