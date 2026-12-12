import { NextRequest, NextResponse } from "next/server";
import mongoose from "mongoose";
import { getCommAuthSession } from "@/lib/comm/auth-helper";
import dbConnect from "@/lib/db";
import ChatMessage from "@/models/ChatMessage";
import {
  assertConversationMember,
  getBlockRelation,
  getParticipantUserIds,
  isValidObjectId,
  serializeMessages,
} from "@/lib/comm/server-helpers";
import { publishCommEventToMany } from "@/lib/notifications/sse-service";

export const dynamic = "force-dynamic";

export async function POST(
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
            { error: "Cannot open media while a user block is active." },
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

    const existing = await ChatMessage.findOne({
      _id: messageId,
      conversationId: conv._id,
      isDeleted: { $ne: true },
    });
    if (!existing) {
      return NextResponse.json({ error: "Message not found" }, { status: 404 });
    }

    if (!existing.viewOnce) {
      return NextResponse.json({ error: "Not a view-once message" }, { status: 400 });
    }

    if (existing.senderId.toString() === myId) {
      return NextResponse.json(
        { error: "View-once media can only be opened by the recipient" },
        { status: 403 }
      );
    }

    const myObjId = new mongoose.Types.ObjectId(myId);
    const msg = await ChatMessage.findOneAndUpdate(
      {
        _id: messageId,
        conversationId: conv._id,
        isDeleted: { $ne: true },
        viewOnce: true,
        senderId: { $ne: myObjId },
        viewOnceOpenedBy: { $ne: myObjId },
      },
      { $addToSet: { viewOnceOpenedBy: myObjId } },
      { returnDocument: "after" }
    );
    if (!msg) {
      return NextResponse.json(
        { error: "This view-once media has already been opened" },
        { status: 410 }
      );
    }

    const openedAttachments = (msg.attachments || []).map(
      (a: {
        url: string;
        publicId: string;
        resourceType?: string;
        originalFilename?: string;
      }) => ({
        url: a.url,
        publicId: a.publicId,
        resourceType: a.resourceType,
        originalFilename: a.originalFilename,
      })
    );

    const [dto] = await serializeMessages(
      [msg.toObject() as unknown as Record<string, unknown>],
      myId
    );
    const viewOnceAudience = Array.from(
      new Set([myId, msg.senderId.toString()])
    );
    publishCommEventToMany(viewOnceAudience, {
      type: "chat:message_updated",
      conversationId: id,
      message: dto,
    });

    return NextResponse.json({
      attachments: openedAttachments,
      openedAt: new Date().toISOString(),
      message: dto,
    });
  } catch (err) {
    console.error("[Comm ViewOnce POST] Error:", err);
    return NextResponse.json({ error: "Failed to open view-once media" }, { status: 500 });
  }
}
