import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { z } from "zod";
import { authOptions } from "@/lib/auth";
import dbConnect from "@/lib/db";
import {
  assertConversationMember,
  getParticipantUserIds,
} from "@/lib/comm/server-helpers";
import { publishCommEventToMany } from "@/lib/notifications/sse-service";

export const dynamic = "force-dynamic";

const TypingSchema = z.object({
  isTyping: z.boolean(),
});

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { id } = await context.params;
    const body = await req.json().catch(() => null);
    const parsed = TypingSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ error: "Invalid typing payload" }, { status: 400 });
    }

    await dbConnect();
    const conv = await assertConversationMember(id, session.user.id);
    if (!conv) {
      return NextResponse.json({ error: "Conversation not found" }, { status: 404 });
    }

    publishCommEventToMany(
      getParticipantUserIds(conv),
      {
        type: "chat:typing",
        conversationId: id,
        userId: session.user.id,
        userName: session.user.name || "User",
        isTyping: parsed.data.isTyping,
      },
      session.user.id
    );

    return NextResponse.json({ success: true });
  } catch (err) {
    console.error("[Comm Typing POST] Error:", err);
    return NextResponse.json({ error: "Failed to send typing status" }, { status: 500 });
  }
}
