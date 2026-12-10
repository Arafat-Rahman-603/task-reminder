import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { z } from "zod";
import { authOptions } from "@/lib/auth";
import { getActiveCallRoom, isUserParticipantInCall } from "@/lib/comm/realtime-hub";
import { publishCommEvent } from "@/lib/notifications/sse-service";

export const dynamic = "force-dynamic";

const SignalSchema = z.object({
  targetUserId: z.string().min(1),
  signalType: z.enum(["offer", "answer", "ice"]),
  payload: z.unknown(),
});

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ callId: string }> }
) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const body = await req.json();
    const parsed = SignalSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0]?.message || "Invalid signaling payload" },
        { status: 400 }
      );
    }

    const { callId } = await context.params;
    const room = getActiveCallRoom(callId);
    if (!room) {
      return NextResponse.json({ error: "Active call not found" }, { status: 404 });
    }

    const senderId = session.user.id;
    const { targetUserId, signalType, payload } = parsed.data;

    if (targetUserId === senderId) {
      return NextResponse.json({ error: "Cannot signal self" }, { status: 400 });
    }

    if (
      !isUserParticipantInCall(room.callId, senderId) ||
      !isUserParticipantInCall(room.callId, targetUserId)
    ) {
      return NextResponse.json(
        { error: "Both peers must be active call participants" },
        { status: 403 }
      );
    }

    await publishCommEvent(targetUserId, {
      type: "rtc:signal",
      callId: room.callId,
      fromUserId: senderId,
      targetUserId,
      signalType,
      payload,
    });

    return NextResponse.json({ ok: true });
  } catch (error) {
    console.error("POST /api/comm/calls/[callId]/signal error:", error);
    return NextResponse.json({ error: "Signaling relay failed" }, { status: 500 });
  }
}
