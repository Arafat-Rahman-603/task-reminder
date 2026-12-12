import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getCommAuthSession } from "@/lib/comm/auth-helper";
import dbConnect from "@/lib/db";
import {
  assertConversationMember,
  getBlockRelation,
  getParticipantUserIds,
} from "@/lib/comm/server-helpers";
import { checkCommRateLimit } from "@/lib/comm/rate-limit";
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
    const session = await getCommAuthSession(req);
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const rate = checkCommRateLimit(`typing:${session.user.id}`, 60, 60_000);
    if (!rate.allowed) {
      return NextResponse.json({ error: "Too many typing events" }, { status: 429 });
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

    if (conv.type === "direct") {
      const peerId = getParticipantUserIds(conv).find((uid) => uid !== session.user.id);
      if (peerId) {
        const block = await getBlockRelation(session.user.id, peerId);
        if (block.anyBlocked) {
          return NextResponse.json({ error: "Blocked" }, { status: 403 });
        }
      }
      if (conv.requestStatus === "declined") {
        return NextResponse.json({ error: "Request declined" }, { status: 403 });
      }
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
