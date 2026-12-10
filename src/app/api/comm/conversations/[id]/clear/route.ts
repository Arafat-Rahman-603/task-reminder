import { NextRequest, NextResponse } from "next/server";
import mongoose from "mongoose";
import { getCommAuthSession } from "@/lib/comm/auth-helper";
import dbConnect from "@/lib/db";
import ChatMessage from "@/models/ChatMessage";
import { assertConversationMember } from "@/lib/comm/server-helpers";
import { publishCommEvent } from "@/lib/notifications/sse-service";

export const dynamic = "force-dynamic";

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
    await dbConnect();
    const myId = session.user.id;
    const conv = await assertConversationMember(id, myId);
    if (!conv) {
      return NextResponse.json({ error: "Conversation not found" }, { status: 404 });
    }

    const myObjId = new mongoose.Types.ObjectId(myId);
    const result = await ChatMessage.updateMany(
      {
        conversationId: conv._id,
        deletedForUserIds: { $ne: myObjId },
      },
      { $addToSet: { deletedForUserIds: myObjId } }
    );

    await publishCommEvent(myId, {
      type: "chat:cleared",
      conversationId: id,
      userId: myId,
    });

    return NextResponse.json({
      cleared: true,
      modifiedCount: result.modifiedCount ?? 0,
    });
  } catch (err) {
    console.error("[Comm Clear POST] Error:", err);
    return NextResponse.json({ error: "Failed to clear chat" }, { status: 500 });
  }
}
