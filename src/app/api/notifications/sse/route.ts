export const dynamic = "force-dynamic";

import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import {
  getConnectedSSEUserIds,
  isUserConnectedSSE,
  publishCommEvent,
  publishCommEventToMany,
  registerSSEClient,
} from "@/lib/notifications/sse-service";
import {
  getActiveCallsForUser,
  getBufferedRtcSignalsForUser,
  markUserOffline,
  touchUserPresence,
} from "@/lib/comm/realtime-hub";

const KEEPALIVE_BYTES = new TextEncoder().encode(": keepalive\n\n");

export async function GET(req: Request) {
  const session = await getServerSession(authOptions);
  if (!session || !session.user) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), {
      status: 401,
      headers: { "Content-Type": "application/json" },
    });
  }

  const userId = session.user.id || "";
  if (!userId) {
    return new Response(JSON.stringify({ error: "Invalid user session" }), {
      status: 401,
      headers: { "Content-Type": "application/json" },
    });
  }

  let unregister: (() => void) | null = null;
  let heartbeatTimer: NodeJS.Timeout | null = null;
  let cleanedUp = false;

  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (unregister) {
      unregister();
      unregister = null;
    }
    if (!isUserConnectedSSE(userId)) {
      markUserOffline(userId);
      publishCommEventToMany(
        getConnectedSSEUserIds(),
        { type: "presence:update", userId, online: false },
        userId
      );
    }
  };

  const stream = new ReadableStream({
    start(controller) {
      const wasOnline = isUserConnectedSSE(userId);
      unregister = registerSSEClient(userId, controller);
      touchUserPresence(userId);

      if (!wasOnline) {
        publishCommEventToMany(
          getConnectedSSEUserIds(),
          { type: "presence:update", userId, online: true },
          userId
        );
      }

      // Deliver any currently ringing call invites immediately upon connecting
      for (const call of getActiveCallsForUser(userId)) {
        if (
          call.status === "ringing" &&
          call.hostId !== userId &&
          !call.participants.some((p) => p.userId === userId)
        ) {
          publishCommEvent(userId, { type: "call:incoming", call });
        }
      }

      // Replay any recently buffered WebRTC signals if the user reconnected mid-handshake
      for (const sig of getBufferedRtcSignalsForUser(userId)) {
        publishCommEvent(userId, {
          type: "rtc:signal",
          signalId: sig.signalId,
          callId: sig.callId,
          fromUserId: sig.fromUserId,
          targetUserId: sig.targetUserId,
          signalType: sig.signalType,
          payload: sig.payload,
        });
      }

      heartbeatTimer = setInterval(() => {
        try {
          controller.enqueue(KEEPALIVE_BYTES);
          touchUserPresence(userId);
        } catch {
          cleanup();
        }
      }, 25_000);
    },
    cancel() {
      cleanup();
    },
  });

  req.signal.addEventListener("abort", cleanup);

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
