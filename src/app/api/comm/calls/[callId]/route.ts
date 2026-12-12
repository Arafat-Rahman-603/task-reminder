import { NextRequest, NextResponse } from "next/server";
import mongoose from "mongoose";
import { z } from "zod";
import { getCommAuthSession } from "@/lib/comm/auth-helper";
import dbConnect from "@/lib/db";
import CallSession from "@/models/CallSession";
import ChatConversation from "@/models/ChatConversation";
import ChatMessage from "@/models/ChatMessage";
import User from "@/models/User";
import {
  getBlockRelation,
  getParticipantUserIds,
  isValidObjectId,
  serializeMessages,
} from "@/lib/comm/server-helpers";
import { resolveUserAvatarUrl } from "@/lib/comm/avatars";
import {
  broadcastCallReaction,
  createCallRoom,
  forceMuteAllInCallRoom,
  getActiveCallRoom,
  getRoomAudienceUserIds,
  isUserParticipantInCall,
  joinCallRoom,
  kickCallParticipant,
  leaveCallRoom,
  markCallRoomConnected,
  removeCallRoom,
  setCallRoomLocked,
  updateCallParticipantMedia,
} from "@/lib/comm/realtime-hub";
import { publishCommEvent, publishCommEventToMany } from "@/lib/notifications/sse-service";

export const dynamic = "force-dynamic";

const CallActionSchema = z.object({
  action: z.enum([
    "join",
    "accept",
    "connected",
    "decline",
    "leave",
    "end",
    "media",
    "reaction",
    "lock",
    "kick",
    "mute_all",
  ]),
  media: z
    .object({
      audioEnabled: z.boolean().optional(),
      videoEnabled: z.boolean().optional(),
      screenSharing: z.boolean().optional(),
      handRaised: z.boolean().optional(),
    })
    .optional(),
  emoji: z.string().trim().min(1).max(16).optional(),
  locked: z.boolean().optional(),
  targetUserId: z.string().optional(),
});

async function findCallSessionByIdOrCode(callIdOrCode: string) {
  if (isValidObjectId(callIdOrCode)) {
    const byId = await CallSession.findById(callIdOrCode);
    if (byId) return byId;
  }
  return CallSession.findOne({ roomCode: callIdOrCode.toLowerCase() });
}

async function resolveAuthorizedAudience(
  callSession: {
    _id: mongoose.Types.ObjectId;
    conversationId?: mongoose.Types.ObjectId;
    hostId: mongoose.Types.ObjectId;
    invitedUserIds: mongoose.Types.ObjectId[];
  },
  userId: string
): Promise<{ allowed: boolean; convUserIds: string[] }> {
  if (callSession.conversationId) {
    const conv = await ChatConversation.findById(callSession.conversationId)
      .select("participants")
      .lean();
    if (!conv) return { allowed: false, convUserIds: [] };
    const convUserIds = getParticipantUserIds(conv);
    return { allowed: convUserIds.includes(userId), convUserIds };
  }

  // Standalone / Instant Meet links (no conversationId) are joinable by any signed-in user with the secret roomCode
  return {
    allowed: true,
    convUserIds: [
      callSession.hostId.toString(),
      ...callSession.invitedUserIds.map((id) => id.toString()),
    ],
  };
}

async function syncLinkedCallMessage(
  callId: string,
  updates: {
    status: "ringing" | "active" | "ended" | "missed" | "declined";
    durationSeconds?: number;
    participantCount?: number;
  },
  audienceUserIds: string[]
) {
  const msg = await ChatMessage.findOneAndUpdate(
    { "callMetadata.callId": callId },
    {
      $set: {
        "callMetadata.status": updates.status,
        ...(typeof updates.durationSeconds === "number"
          ? { "callMetadata.durationSeconds": updates.durationSeconds }
          : {}),
        ...(typeof updates.participantCount === "number"
          ? { "callMetadata.participantCount": updates.participantCount }
          : {}),
      },
    },
    { returnDocument: "after" }
  ).lean();

  if (msg && audienceUserIds.length > 0) {
    const [dto] = await serializeMessages([msg]);
    if (dto) {
      await publishCommEventToMany(audienceUserIds, {
        type: "chat:message_updated",
        conversationId: String(msg.conversationId),
        message: dto,
      });
    }
  }
}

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
    await dbConnect();

    const room = getActiveCallRoom(callId);
    const callSession = await findCallSessionByIdOrCode(room?.callId || callId);
    if (!callSession) {
      return NextResponse.json({ error: "Call not found" }, { status: 404 });
    }

    const { allowed } = await resolveAuthorizedAudience(callSession, session.user.id);
    if (!allowed) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }
    const isKicked = (callSession.kickedUserIds || []).some(
      (kid: mongoose.Types.ObjectId) => kid.toString() === session.user.id
    );
    if (isKicked) {
      return NextResponse.json({ error: "Removed from this call" }, { status: 403 });
    }

    return NextResponse.json({
      call: room,
      session: {
        id: callSession._id.toString(),
        roomCode: callSession.roomCode,
        conversationId: callSession.conversationId?.toString(),
        workspaceId: callSession.workspaceId?.toString(),
        title: callSession.title || "Manageo Meet",
        callCategory: callSession.callCategory || "direct",
        agenda: callSession.agenda,
        mode: callSession.mode,
        isGroup: callSession.isGroup,
        hostId: callSession.hostId.toString(),
        status: callSession.status,
        startedAt: callSession.startedAt,
        answeredAt: callSession.answeredAt || null,
        connectedAt: callSession.connectedAt || null,
        endedAt: callSession.endedAt,
        durationSeconds: callSession.durationSeconds || 0,
      },
    });
  } catch (error) {
    console.error("GET /api/comm/calls/[callId] error:", error);
    return NextResponse.json({ error: "Failed to fetch call" }, { status: 500 });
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

    const body = await req.json();
    const parsed = CallActionSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0]?.message || "Invalid action" },
        { status: 400 }
      );
    }

    const { callId: callIdOrCode } = await context.params;
    await dbConnect();
    const userId = session.user.id;
    const userObjId = new mongoose.Types.ObjectId(userId);

    const callSession = await findCallSessionByIdOrCode(callIdOrCode);
    if (!callSession) {
      return NextResponse.json({ error: "Call not found" }, { status: 404 });
    }

    const { allowed, convUserIds } = await resolveAuthorizedAudience(callSession, userId);
    if (!allowed) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    const resolvedCallId = callSession._id.toString();
    let room = getActiveCallRoom(resolvedCallId) || getActiveCallRoom(callSession.roomCode);

    const { action, media, emoji, locked, targetUserId } = parsed.data;

    if (action === "join" || action === "accept") {
      if (["ended", "missed", "declined"].includes(callSession.status) && callSession.conversationId) {
        return NextResponse.json({ error: "This call has already ended" }, { status: 410 });
      }

      const isKicked = (callSession.kickedUserIds || []).some(
        (kid: mongoose.Types.ObjectId) => kid.toString() === userId
      );
      if (isKicked) {
        return NextResponse.json(
          { error: "You were removed from this meeting by the host" },
          { status: 403 }
        );
      }

      const peerIdsToCheck = new Set<string>();
      if (callSession.hostId.toString() !== userId) {
        peerIdsToCheck.add(callSession.hostId.toString());
      }
      if (room?.participants) {
        for (const p of room.participants) {
          if (p.userId && p.userId !== userId) peerIdsToCheck.add(p.userId);
        }
      }
      for (const peerId of peerIdsToCheck) {
        const block = await getBlockRelation(userId, peerId);
        if (block.anyBlocked) {
          return NextResponse.json(
            { error: "Cannot join call due to a user block" },
            { status: 403 }
          );
        }
      }

      const isHostOrInvited =
        callSession.hostId.toString() === userId ||
        callSession.invitedUserIds.some(
          (id: mongoose.Types.ObjectId) => id.toString() === userId
        );
      const effectiveLocked = Boolean(room ? room.isLocked : callSession.isLocked);
      if (effectiveLocked && !isHostOrInvited) {
        return NextResponse.json(
          { error: "This meeting room is currently locked by the host." },
          { status: 403 }
        );
      }

      const userDoc = await User.findById(userId)
        .select("name avatarUrl avatarPublicId")
        .lean();
      const userName = userDoc?.name || session.user.name || "Manageo User";
      const avatarUrl = resolveUserAvatarUrl({
        id: userId,
        name: userName,
        avatarUrl: userDoc?.avatarUrl,
        avatarPublicId: userDoc?.avatarPublicId,
      });

      // Re-open standalone Instant Meet room if previously idle/empty
      if (!room) {
        const hostDoc = await User.findById(callSession.hostId)
          .select("name avatarUrl avatarPublicId")
          .lean();
        const invitedIds = (callSession.invitedUserIds as mongoose.Types.ObjectId[]).map(
          (id) => id.toString()
        );
        let peerUserId: string | undefined;
        let peerAvatarUrl: string | undefined;
        if (!callSession.isGroup && invitedIds.length > 0) {
          const directPeerId = invitedIds.find(
            (id) => id !== callSession.hostId.toString()
          );
          if (directPeerId) {
            const peerDoc = await User.findById(directPeerId)
              .select("name avatarUrl avatarPublicId")
              .lean();
            peerUserId = directPeerId;
            peerAvatarUrl = resolveUserAvatarUrl({
              id: directPeerId,
              name: peerDoc?.name,
              avatarUrl: peerDoc?.avatarUrl,
              avatarPublicId: peerDoc?.avatarPublicId,
            });
          }
        }
        room = createCallRoom({
          callId: resolvedCallId,
          roomCode: callSession.roomCode,
          conversationId: callSession.conversationId?.toString(),
          workspaceId: callSession.workspaceId?.toString(),
          title: callSession.title || "Manageo Meet",
          callCategory: callSession.callCategory || "direct",
          agenda: callSession.agenda,
          mode: callSession.mode,
          isGroup: callSession.isGroup,
          hostId: callSession.hostId.toString(),
          hostName: hostDoc?.name || "Host",
          hostAvatarUrl: resolveUserAvatarUrl({
            id: callSession.hostId.toString(),
            name: hostDoc?.name,
            avatarUrl: hostDoc?.avatarUrl,
            avatarPublicId: hostDoc?.avatarPublicId,
          }),
          peerUserId,
          peerAvatarUrl,
          invitedUserIds: invitedIds,
          isLocked: Boolean(callSession.isLocked),
          emptyHost: true,
        });
      }

      const joined = joinCallRoom({
        callId: resolvedCallId,
        userId,
        name: userName,
        avatarUrl,
        media: {
          audioEnabled: media?.audioEnabled ?? true,
          videoEnabled: media?.videoEnabled ?? room.mode === "video",
          screenSharing: media?.screenSharing ?? false,
          handRaised: media?.handRaised ?? false,
        },
      });

      if (!joined.ok) {
        return NextResponse.json({ error: joined.error }, { status: 409 });
      }

      callSession.status = "active";
      if (joined.call.answeredAt && !callSession.answeredAt) {
        callSession.answeredAt = new Date(joined.call.answeredAt);
      }
      const existingLog = callSession.participantLogs.find(
        (l: { userId: mongoose.Types.ObjectId; leftAt?: Date | null }) =>
          l.userId.toString() === userId && !l.leftAt
      );
      if (!existingLog) {
        callSession.participantLogs.push({
          userId: userObjId,
          joinedAt: new Date(),
          leftAt: null,
        });
      }
      await callSession.save();

      const audience = Array.from(
        new Set([...getRoomAudienceUserIds(joined.call), ...convUserIds])
      );

      if (action === "accept") {
        await publishCommEventToMany(audience, {
          type: "call:accepted",
          callId: resolvedCallId,
          userId,
          call: joined.call,
        });
      }

      await publishCommEventToMany(
        audience,
        {
          type: "call:participant_joined",
          callId: resolvedCallId,
          participant: joined.participant,
          call: joined.call,
        },
        userId
      );

      if (callSession.conversationId) {
        await syncLinkedCallMessage(
          resolvedCallId,
          {
            status: "active",
            participantCount: joined.call.participants.length,
          },
          audience
        );
      }

      return NextResponse.json({ call: joined.call });
    }

    if (action === "connected") {
      const marked = markCallRoomConnected(resolvedCallId, userId);
      if (!marked) {
        return NextResponse.json(
          { error: "Call is not active with peers yet" },
          { status: 409 }
        );
      }

      if (marked.newlyConnected && marked.call.connectedAt) {
        callSession.status = "active";
        if (marked.call.answeredAt && !callSession.answeredAt) {
          callSession.answeredAt = new Date(marked.call.answeredAt);
        }
        callSession.connectedAt = new Date(marked.call.connectedAt);
        await callSession.save();

        const audience = Array.from(new Set([...marked.recipientIds, ...convUserIds]));
        await publishCommEventToMany(audience, {
          type: "call:connected",
          callId: resolvedCallId,
          connectedAt: marked.call.connectedAt,
          call: marked.call,
        });
      }

      return NextResponse.json({
        call: marked.call,
        connectedAt: marked.call.connectedAt,
      });
    }

    if (action === "decline") {
      const audience = Array.from(
        new Set([
          ...(room ? getRoomAudienceUserIds(room) : []),
          ...convUserIds,
        ])
      );

      // For 1-on-1 calls (non-group), declining ends the ringing session immediately
      if (!callSession.isGroup && (!room || room.participants.length <= 1)) {
        callSession.status = "declined";
        callSession.endedAt = new Date();
        callSession.durationSeconds = 0;
        await callSession.save();

        removeCallRoom(resolvedCallId);

        await publishCommEventToMany(audience, {
          type: "call:declined",
          callId: resolvedCallId,
          userId,
          ended: true,
        });
        await publishCommEventToMany(audience, {
          type: "call:ended",
          callId: resolvedCallId,
          conversationId: callSession.conversationId?.toString(),
          reason: "declined",
        });

        if (callSession.conversationId) {
          await syncLinkedCallMessage(
            resolvedCallId,
            { status: "declined", durationSeconds: 0 },
            audience
          );
        }

        return NextResponse.json({ declined: true, ended: true });
      }

      await publishCommEventToMany(
        audience,
        {
          type: "call:declined",
          callId: resolvedCallId,
          userId,
          ended: false,
        },
        userId
      );
      return NextResponse.json({ declined: true, ended: false });
    }

    if (action === "leave") {
      const left = leaveCallRoom(resolvedCallId, userId);
      const now = new Date();

      for (const log of callSession.participantLogs) {
        if (log.userId.toString() === userId && !log.leftAt) {
          log.leftAt = now;
        }
      }

      const dbAudience = [
        callSession.hostId.toString(),
        ...callSession.invitedUserIds.map((id: mongoose.Types.ObjectId) => id.toString()),
        ...callSession.participantLogs.map((l: { userId: mongoose.Types.ObjectId }) =>
          l.userId.toString()
        ),
        ...convUserIds,
      ];
      const audience = Array.from(new Set([...left.recipientIds, ...dbAudience]));

      const remainingActiveDbCount = callSession.participantLogs.filter(
        (l: { leftAt?: Date | null }) => !l.leftAt
      ).length;
      const shouldEnd =
        left.shouldEndRoom ||
        (!callSession.isGroup && remainingActiveDbCount <= 1) ||
        (!left.call && remainingActiveDbCount === 0);

      if (shouldEnd) {
        removeCallRoom(resolvedCallId);
        const hadOtherJoiner = callSession.participantLogs.length > 1;
        const startRef = callSession.connectedAt || callSession.answeredAt;
        const durationSeconds =
          hadOtherJoiner && startRef
            ? Math.max(
                1,
                Math.round((now.getTime() - new Date(startRef).getTime()) / 1000)
              )
            : 0;
        const finalStatus =
          callSession.status === "ringing" && !hadOtherJoiner ? "missed" : "ended";

        callSession.status = finalStatus;
        callSession.endedAt = now;
        callSession.durationSeconds = durationSeconds;
        await callSession.save();

        await publishCommEventToMany(audience, {
          type: "call:ended",
          callId: resolvedCallId,
          conversationId: callSession.conversationId?.toString(),
          reason: finalStatus === "missed" ? "missed" : "ended",
        });

        if (callSession.conversationId) {
          await syncLinkedCallMessage(
            resolvedCallId,
            {
              status: finalStatus,
              durationSeconds,
              participantCount: callSession.participantLogs.length,
            },
            audience
          );
        }
      } else if (left.call) {
        await callSession.save();
        await publishCommEventToMany(audience, {
          type: "call:participant_left",
          callId: resolvedCallId,
          userId,
          call: left.call,
        });
      } else {
        await callSession.save();
      }

      return NextResponse.json({ left: true, ended: shouldEnd });
    }

    if (action === "end") {
      const isHost = callSession.hostId.toString() === userId;
      const inCall =
        isUserParticipantInCall(resolvedCallId, userId) ||
        callSession.participantLogs.some(
          (l: { userId: mongoose.Types.ObjectId }) => l.userId.toString() === userId
        );
      if (!isHost && (!callSession.isGroup && !inCall)) {
        return NextResponse.json({ error: "Only host or participant can end call" }, { status: 403 });
      }
      if (callSession.isGroup && !isHost) {
        return NextResponse.json(
          { error: "Only the meeting host can end the call for everyone" },
          { status: 403 }
        );
      }

      const now = new Date();
      const removed = removeCallRoom(resolvedCallId);
      const dbAudience = [
        callSession.hostId.toString(),
        ...callSession.invitedUserIds.map((id: mongoose.Types.ObjectId) => id.toString()),
        ...callSession.participantLogs.map((l: { userId: mongoose.Types.ObjectId }) =>
          l.userId.toString()
        ),
        ...convUserIds,
      ];
      const audience = Array.from(new Set([...removed.recipientIds, ...dbAudience]));

      for (const log of callSession.participantLogs) {
        if (!log.leftAt) log.leftAt = now;
      }

      const hadOtherJoiner = callSession.participantLogs.length > 1;
      const startRef = callSession.connectedAt || callSession.answeredAt;
      const durationSeconds =
        hadOtherJoiner && startRef
          ? Math.max(
              1,
              Math.round((now.getTime() - new Date(startRef).getTime()) / 1000)
            )
          : 0;
      const finalStatus =
        callSession.status === "ringing" && !hadOtherJoiner ? "missed" : "ended";

      callSession.status = finalStatus;
      callSession.endedAt = now;
      callSession.durationSeconds = durationSeconds;
      await callSession.save();

      await publishCommEventToMany(audience, {
        type: "call:ended",
        callId: resolvedCallId,
        conversationId: callSession.conversationId?.toString(),
        reason: finalStatus === "missed" ? "missed" : "ended",
      });

      if (callSession.conversationId) {
        await syncLinkedCallMessage(
          resolvedCallId,
          {
            status: finalStatus,
            durationSeconds,
            participantCount: callSession.participantLogs.length,
          },
          audience
        );
      }

      return NextResponse.json({ ended: true });
    }

    if (action === "media") {
      if (!isUserParticipantInCall(resolvedCallId, userId)) {
        return NextResponse.json({ error: "Not in active call" }, { status: 403 });
      }
      const updated = updateCallParticipantMedia(resolvedCallId, userId, media || {});
      if (!updated) {
        return NextResponse.json({ error: "Call room inactive" }, { status: 404 });
      }

      const recipients = updated.call.participants
        .map((p) => p.userId)
        .filter((id) => id !== userId);
      await publishCommEventToMany(recipients, {
        type: "call:media_updated",
        callId: resolvedCallId,
        userId,
        media: updated.media,
      });

      return NextResponse.json({ media: updated.media });
    }

    if (action === "reaction") {
      if (!emoji) {
        return NextResponse.json({ error: "Emoji is required" }, { status: 400 });
      }
      if (!isUserParticipantInCall(resolvedCallId, userId) || !room) {
        return NextResponse.json({ error: "Not in active call" }, { status: 403 });
      }
      const userDoc = await User.findById(userId).select("name").lean();
      const burst = {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        userId,
        userName: userDoc?.name || session.user.name || "User",
        emoji,
        timestamp: Date.now(),
      };
      broadcastCallReaction(resolvedCallId, burst);

      return NextResponse.json({ reaction: burst });
    }

    if (action === "lock") {
      if (callSession.hostId.toString() !== userId) {
        return NextResponse.json(
          { error: "Only the meeting host can lock or unlock this room" },
          { status: 403 }
        );
      }
      const nextLocked = Boolean(locked);
      callSession.isLocked = nextLocked;
      await callSession.save();

      const updatedRoom = setCallRoomLocked(resolvedCallId, nextLocked);
      if (updatedRoom) {
        await publishCommEventToMany(getRoomAudienceUserIds(updatedRoom), {
          type: "call:room_locked",
          callId: resolvedCallId,
          isLocked: nextLocked,
        });
      }

      return NextResponse.json({ isLocked: nextLocked, call: updatedRoom });
    }

    if (action === "kick") {
      if (callSession.hostId.toString() !== userId) {
        return NextResponse.json(
          { error: "Only the meeting host can remove participants" },
          { status: 403 }
        );
      }
      if (!targetUserId || !isValidObjectId(targetUserId) || targetUserId === userId) {
        return NextResponse.json({ error: "Invalid target participant" }, { status: 400 });
      }
      const kicked = kickCallParticipant(resolvedCallId, targetUserId);
      const now = new Date();
      const targetObjId = new mongoose.Types.ObjectId(targetUserId);
      if (
        !(callSession.kickedUserIds || []).some(
          (kid: mongoose.Types.ObjectId) => kid.toString() === targetUserId
        )
      ) {
        callSession.kickedUserIds = [...(callSession.kickedUserIds || []), targetObjId];
      }
      for (const log of callSession.participantLogs) {
        if (log.userId.toString() === targetUserId && !log.leftAt) {
          log.leftAt = now;
        }
      }
      await callSession.save();

      await publishCommEvent(targetUserId, {
        type: "call:kicked",
        callId: resolvedCallId,
        reason: "Removed by the meeting host.",
      });
      if (kicked) {
        await publishCommEventToMany(kicked.recipientIds, {
          type: "call:participant_left",
          callId: resolvedCallId,
          userId: targetUserId,
          call: kicked.call,
        });
      }

      return NextResponse.json({ kicked: true, call: kicked?.call || null });
    }

    if (action === "mute_all") {
      if (callSession.hostId.toString() !== userId) {
        return NextResponse.json(
          { error: "Only the meeting host can mute all participants" },
          { status: 403 }
        );
      }
      const muted = forceMuteAllInCallRoom(resolvedCallId, userId);
      if (muted && muted.recipientIds.length > 0) {
        await publishCommEventToMany(muted.recipientIds, {
          type: "call:force_mute",
          callId: resolvedCallId,
          byUserId: userId,
        });
        for (const p of muted.call.participants) {
          if (p.userId !== userId) {
            await publishCommEventToMany(
              muted.call.participants.map((part) => part.userId),
              {
                type: "call:media_updated",
                callId: resolvedCallId,
                userId: p.userId,
                media: p.media,
              }
            );
          }
        }
      }
      return NextResponse.json({ mutedAll: true, call: muted?.call || null });
    }

    return NextResponse.json({ error: "Unsupported action" }, { status: 400 });
  } catch (error) {
    console.error("POST /api/comm/calls/[callId] error:", error);
    return NextResponse.json({ error: "Call action failed" }, { status: 500 });
  }
}
