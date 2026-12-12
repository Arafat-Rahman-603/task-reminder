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
import dbConnect from "@/lib/db";
import mongoose from "mongoose";
import WorkspaceMembership from "@/models/WorkspaceMembership";
import ChatConversation from "@/models/ChatConversation";
import UserBlock from "@/models/UserBlock";
import User from "@/models/User";

async function getScopedPresenceAudience(userId: string): Promise<string[]> {
  const connectedIds = getConnectedSSEUserIds().filter((id) => id !== userId);
  if (connectedIds.length === 0 || !mongoose.Types.ObjectId.isValid(userId)) {
    return [];
  }
  await dbConnect();
  const userObjId = new mongoose.Types.ObjectId(userId);
  const myMemberships = await WorkspaceMembership.find({
    userId: userObjId,
    status: { $ne: "suspended" },
  })
    .select("workspaceId")
    .lean();
  const wsIds = myMemberships.map((m) => m.workspaceId).filter(Boolean);

  const [teammateRows, directConvs, blocks] = await Promise.all([
    wsIds.length > 0
      ? WorkspaceMembership.find({
          workspaceId: { $in: wsIds },
          userId: { $ne: userObjId },
          status: { $ne: "suspended" },
        })
          .select("userId")
          .lean()
      : Promise.resolve([]),
    ChatConversation.find({
      "participants.userId": userObjId,
      $or: [{ requestStatus: "accepted" }, { requestStatus: { $exists: false } }],
    })
      .select("participants.userId")
      .lean(),
    UserBlock.find({
      $or: [{ blockerId: userObjId }, { blockedId: userObjId }],
    })
      .select("blockerId blockedId")
      .lean(),
  ]);

  const blockedSet = new Set<string>();
  for (const b of blocks) {
    const b1 = String(b.blockerId);
    const b2 = String(b.blockedId);
    blockedSet.add(b1 === userId ? b2 : b1);
  }

  const allowedSet = new Set<string>();
  for (const t of teammateRows as Array<{ userId?: unknown }>) {
    if (t.userId) allowedSet.add(String(t.userId));
  }
  for (const c of directConvs as Array<{ participants?: Array<{ userId?: unknown }> }>) {
    for (const p of c.participants || []) {
      if (p.userId) allowedSet.add(String(p.userId));
    }
  }

  return connectedIds.filter((id) => allowedSet.has(id) && !blockedSet.has(id));
}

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
  if (!userId || !mongoose.Types.ObjectId.isValid(userId)) {
    return new Response(JSON.stringify({ error: "Invalid user session" }), {
      status: 401,
      headers: { "Content-Type": "application/json" },
    });
  }

  await dbConnect();
  const activeUser = (await User.findById(userId)
    .select("isSuspended accountStatus status")
    .lean()) as { isSuspended?: boolean; accountStatus?: string; status?: string } | null;
  if (
    !activeUser ||
    activeUser.isSuspended ||
    activeUser.accountStatus === "suspended" ||
    activeUser.status === "suspended"
  ) {
    return new Response(JSON.stringify({ error: "Account unavailable or suspended" }), {
      status: 403,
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
      void getScopedPresenceAudience(userId)
        .then((audience) => {
          if (audience.length > 0) {
            publishCommEventToMany(
              audience,
              { type: "presence:update", userId, online: false },
              userId
            );
          }
        })
        .catch(() => {});
    }
  };

  const stream = new ReadableStream({
    start(controller) {
      const wasOnline = isUserConnectedSSE(userId);
      unregister = registerSSEClient(userId, controller);
      touchUserPresence(userId);

      if (!wasOnline) {
        void getScopedPresenceAudience(userId)
          .then((audience) => {
            if (audience.length > 0) {
              publishCommEventToMany(
                audience,
                { type: "presence:update", userId, online: true },
                userId
              );
            }
          })
          .catch(() => {});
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
