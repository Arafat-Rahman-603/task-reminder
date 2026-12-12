import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getCommAuthSession } from "@/lib/comm/auth-helper";
import { checkCommRateLimit } from "@/lib/comm/rate-limit";
import {
  bufferRtcSignal,
  getActiveCallRoom,
  getBufferedRtcSignals,
  isUserParticipantInCall,
} from "@/lib/comm/realtime-hub";
import { publishCommEvent } from "@/lib/notifications/sse-service";

export const dynamic = "force-dynamic";

const SignalSchema = z.object({
  targetUserId: z.string().min(1),
  signalType: z.enum(["offer", "answer", "ice"]),
  payload: z.unknown(),
});

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ callId: string }> }
) {
  try {
    const session = await getCommAuthSession(req);
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { callId } = await context.params;
    const room = getActiveCallRoom(callId);
    if (!room) {
      return NextResponse.json({ error: "Active call not found" }, { status: 404 });
    }

    const userId = session.user.id;
    if (!isUserParticipantInCall(room.callId, userId)) {
      return NextResponse.json(
        { error: "Must be an active call participant" },
        { status: 403 }
      );
    }

    const signals = getBufferedRtcSignals(room.callId, userId);
    return NextResponse.json({ signals });
  } catch (error) {
    console.error("GET /api/comm/calls/[callId]/signal error:", error);
    return NextResponse.json({ error: "Failed to fetch buffered signals" }, { status: 500 });
  }
}

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ callId: string }> }
) {
  try {
    const session = await getCommAuthSession(req);
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const body = await req.json().catch(() => null);
    const parsed = SignalSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0]?.message || "Invalid signaling payload" },
        { status: 400 }
      );
    }

    const senderId = session.user.id;
    const rate = checkCommRateLimit(`rtc:${senderId}`, 240, 60_000);
    if (!rate.allowed) {
      return NextResponse.json(
        { error: "Too many signaling packets" },
        { status: 429 }
      );
    }

    const serializedSize = JSON.stringify(parsed.data.payload ?? null).length;
    if (serializedSize > 32_768) {
      return NextResponse.json(
        { error: "Signaling payload too large" },
        { status: 413 }
      );
    }

    const { callId } = await context.params;
    const room = getActiveCallRoom(callId);
    if (!room) {
      return NextResponse.json({ error: "Active call not found" }, { status: 404 });
    }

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

    const buffered = bufferRtcSignal({
      callId: room.callId,
      fromUserId: senderId,
      targetUserId,
      signalType,
      payload,
    });

    const delivered = publishCommEvent(targetUserId, {
      type: "rtc:signal",
      signalId: buffered.signalId,
      callId: room.callId,
      fromUserId: senderId,
      targetUserId,
      signalType,
      payload,
    });

    return NextResponse.json({
      ok: true,
      signalId: buffered.signalId,
      delivered,
    });
  } catch (error) {
    console.error("POST /api/comm/calls/[callId]/signal error:", error);
    return NextResponse.json({ error: "Signaling relay failed" }, { status: 500 });
  }
}
