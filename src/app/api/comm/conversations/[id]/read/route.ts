import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import mongoose from "mongoose";
import { authOptions } from "@/lib/auth";
import dbConnect from "@/lib/db";
import ChatMessage from "@/models/ChatMessage";
import {
  assertConversationMember,
  getParticipantEntry,
  getParticipantUserIds,
} from "@/lib/comm/server-helpers";
import { publishCommEventToMany } from "@/lib/notifications/sse-service";

export const dynamic = "force-dynamic";

export async function POST(
  _req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { id } = await context.params;
    await dbConnect();
    const myId = session.user.id;
    const conv = await assertConversationMember(id, myId);
    if (!conv) {
      return NextResponse.json({ error: "Conversation not found" }, { status: 404 });
    }

    const now = new Date();
    const myObjId = new mongoose.Types.ObjectId(myId);
    const participant = getParticipantEntry(conv, myId);
    if (participant) {
      participant.lastReadAt = now;
      await conv.save();
    }

    await ChatMessage.updateMany(
      {
        conversationId: conv._id,
        senderId: { $ne: myObjId },
        "readBy.userId": { $ne: myObjId },
      },
      { $push: { readBy: { userId: myObjId, readAt: now } } }
    );

    publishCommEventToMany(
      getParticipantUserIds(conv),
      {
        type: "chat:read",
        conversationId: id,
        userId: myId,
        readAt: now.toISOString(),
      },
      myId
    );

    return NextResponse.json({ success: true, readAt: now.toISOString() });
  } catch (err) {
    console.error("[Comm Read POST] Error:", err);
    return NextResponse.json({ error: "Failed to mark conversation read" }, { status: 500 });
  }
}
