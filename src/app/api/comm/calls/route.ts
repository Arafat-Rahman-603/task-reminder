import { NextRequest, NextResponse } from "next/server";
import mongoose from "mongoose";
import { z } from "zod";
import { getCommAuthSession } from "@/lib/comm/auth-helper";
import dbConnect from "@/lib/db";
import CallSession from "@/models/CallSession";
import ChatConversation from "@/models/ChatConversation";
import ChatMessage from "@/models/ChatMessage";
import User from "@/models/User";
import UserBlock from "@/models/UserBlock";
import WorkspaceMembership from "@/models/WorkspaceMembership";
import {
  assertConversationMember,
  getBlockRelation,
  getParticipantUserIds,
  isValidObjectId,
  serializeMessages,
} from "@/lib/comm/server-helpers";
import { hasGroupPermission } from "@/lib/comm/permissions";
import { resolveUserAvatarUrl } from "@/lib/comm/avatars";
import { checkCommRateLimit } from "@/lib/comm/rate-limit";
import {
  createCallRoom,
  generateRoomCode,
  getActiveCallForConversation,
  getActiveCallsForUser,
  joinCallRoom,
} from "@/lib/comm/realtime-hub";
import { publishCommEventToMany } from "@/lib/notifications/sse-service";
import { sendPushNotification } from "@/lib/notifications/firebase-server";
import type { CallHistoryDTO } from "@/lib/comm/types";

export const dynamic = "force-dynamic";

const CreateCallSchema = z.object({
  conversationId: z.string().optional(),
  workspaceId: z.string().optional(),
  mode: z.enum(["audio", "video"]).optional().default("video"),
  callCategory: z.enum(["direct", "professional"]).optional().default("direct"),
  agenda: z.string().trim().max(280).optional(),
  title: z.string().trim().max(120).optional(),
  invitedUserIds: z.array(z.string()).max(20).optional().default([]),
  isInstantMeet: z.boolean().optional().default(false),
  isLocked: z.boolean().optional().default(false),
  createLinkOnly: z.boolean().optional().default(false),
});

export async function GET(req: NextRequest) {
  try {
    const session = await getCommAuthSession(req);
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    await dbConnect();
    const userId = session.user.id;
    const userObjId = new mongoose.Types.ObjectId(userId);

    const historyDocs = await CallSession.find({
      $or: [
        { hostId: userObjId },
        { invitedUserIds: userObjId },
        { "participantLogs.userId": userObjId },
      ],
    })
      .sort({ createdAt: -1 })
      .limit(30)
      .lean();

    const activeCalls = getActiveCallsForUser(userId);
    const history: CallHistoryDTO[] = historyDocs.map((doc) => ({
      id: String(doc._id),
      roomCode: doc.roomCode,
      conversationId: doc.conversationId ? String(doc.conversationId) : undefined,
      workspaceId: doc.workspaceId ? String(doc.workspaceId) : undefined,
      title: doc.title || "Manageo Meet",
      callCategory: (doc.callCategory as "direct" | "professional") || "direct",
      agenda: doc.agenda || undefined,
      mode: doc.mode,
      isGroup: Boolean(doc.isGroup),
      hostId: String(doc.hostId),
      status: doc.status,
      startedAt: doc.startedAt
        ? new Date(doc.startedAt).toISOString()
        : new Date(doc.createdAt).toISOString(),
      endedAt: doc.endedAt ? new Date(doc.endedAt).toISOString() : null,
      durationSeconds: doc.durationSeconds || 0,
      participantCount: Array.isArray(doc.participantLogs) ? doc.participantLogs.length : 0,
    }));

    return NextResponse.json({ activeCalls, history });
  } catch (error) {
    console.error("GET /api/comm/calls error:", error);
    return NextResponse.json({ error: "Failed to load calls" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const session = await getCommAuthSession(req);
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const body = await req.json().catch(() => null);
    if (!body) {
      return NextResponse.json({ error: "Invalid JSON payload" }, { status: 400 });
    }
    const parsed = CreateCallSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0]?.message || "Invalid request" },
        { status: 400 }
      );
    }

    await dbConnect();
    const userId = session.user.id;
    const rate = checkCommRateLimit(`call:${userId}`, 15, 60_000);
    if (!rate.allowed) {
      return NextResponse.json(
        { error: `Too many call attempts. Try again in ${rate.retryAfterSeconds}s.` },
        { status: 429 }
      );
    }

    const userObjId = new mongoose.Types.ObjectId(userId);
    const currentUser = await User.findById(userId)
      .select("name avatarUrl avatarPublicId")
      .lean();
    const hostName = currentUser?.name || session.user.name || "Manageo User";
    const hostAvatarUrl = resolveUserAvatarUrl({
      id: userId,
      name: hostName,
      avatarUrl: currentUser?.avatarUrl,
      avatarPublicId: currentUser?.avatarPublicId,
    });

    const {
      conversationId,
      workspaceId,
      mode,
      callCategory,
      agenda,
      title,
      invitedUserIds,
      isInstantMeet,
      isLocked,
      createLinkOnly,
    } = parsed.data;

    let conv = null;
    let participantIds: string[] = [];
    let isGroup = Boolean(isInstantMeet);
    let peerUserId: string | undefined;
    let peerAvatarUrl: string | undefined;
    let resolvedTitle =
      title || (callCategory === "professional" ? "Professional Meeting" : "Instant Meet");

    if (conversationId) {
      conv = await assertConversationMember(conversationId, userId);
      if (!conv) {
        return NextResponse.json({ error: "Conversation not found" }, { status: 404 });
      }

      if (conv.type === "group" && !hasGroupPermission(conv, userId, "startCalls")) {
        return NextResponse.json(
          { error: "You do not have permission to start calls in this group." },
          { status: 403 }
        );
      }

      if (conv.type === "direct") {
        const peerId = getParticipantUserIds(conv).find((id) => id !== userId);
        if (peerId) {
          const block = await getBlockRelation(userId, peerId);
          if (block.anyBlocked) {
            return NextResponse.json(
              { error: "Cannot call while a user block is active." },
              { status: 403 }
            );
          }
        }
        if (conv.requestStatus && conv.requestStatus !== "accepted") {
          return NextResponse.json(
            { error: "Calls are enabled once the message request is accepted." },
            { status: 403 }
          );
        }
      }

      // If an active call is already live for this conversation, join it instead of spawning a duplicate
      const existingRoom = getActiveCallForConversation(conversationId);
      if (existingRoom) {
        if (existingRoom.isLocked && existingRoom.hostId !== userId) {
          return NextResponse.json(
            { error: "This call room is currently locked by the host." },
            { status: 403 }
          );
        }
        const joined = joinCallRoom({
          callId: existingRoom.callId,
          userId,
          name: hostName,
          avatarUrl: hostAvatarUrl,
          media: {
            audioEnabled: true,
            videoEnabled: existingRoom.mode === "video",
          },
        });
        if (!joined.ok) {
          return NextResponse.json({ error: joined.error }, { status: 409 });
        }

        await CallSession.updateOne(
          { _id: existingRoom.callId },
          {
            $set: {
              status: "active",
              ...(joined.call.answeredAt
                ? { answeredAt: new Date(joined.call.answeredAt) }
                : {}),
            },
            $push: { participantLogs: { userId: userObjId, joinedAt: new Date() } },
          }
        );

        await publishCommEventToMany(
          getParticipantUserIds(conv),
          {
            type: "call:participant_joined",
            callId: existingRoom.callId,
            participant: joined.participant,
            call: joined.call,
          },
          userId
        );

        return NextResponse.json({
          call: joined.call,
          reused: true,
          meetPath: `/dashboard/messages/meet/${joined.call.roomCode}`,
        });
      }

      participantIds = getParticipantUserIds(conv);
      isGroup = conv.type === "group";

      if (conv.type === "group") {
        resolvedTitle = title || conv.name || "Group Call";
      } else {
        const peerId = participantIds.find((id) => id !== userId);
        const peer = peerId
          ? await User.findById(peerId)
              .select("name avatarUrl avatarPublicId")
              .lean()
          : null;
        if (peerId) {
          peerUserId = peerId;
          peerAvatarUrl = resolveUserAvatarUrl({
            id: peerId,
            name: peer?.name,
            avatarUrl: peer?.avatarUrl,
            avatarPublicId: peer?.avatarPublicId,
          });
        }
        resolvedTitle = title || peer?.name || "Direct Call";
      }
    } else {
      const validInvited = invitedUserIds.filter((id) => isValidObjectId(id) && id !== userId);
      participantIds = Array.from(new Set([userId, ...validInvited]));
      isGroup = true;
      resolvedTitle = title || `${hostName}'s Meet`;
    }

    const rawOthers = participantIds.filter((id) => id !== userId);
    const blockRows =
      rawOthers.length > 0
        ? await UserBlock.find({
            $or: [{ blockerId: userObjId }, { blockedId: userObjId }],
          })
            .select("blockerId blockedId")
            .lean()
        : [];
    const blockedSet = new Set<string>();
    for (const b of blockRows) {
      if (b.blockerId.toString() === userId) blockedSet.add(b.blockedId.toString());
      if (b.blockedId.toString() === userId) blockedSet.add(b.blockerId.toString());
    }
    const otherParticipants = rawOthers.filter((id) => !blockedSet.has(id));
    const roomCode = generateRoomCode();
    const initialStatus =
      otherParticipants.length > 0 && conversationId && !createLinkOnly ? "ringing" : "active";

    let resolvedWorkspaceId = conv?.workspaceId;
    if (workspaceId && isValidObjectId(workspaceId)) {
      const isWsMember = await WorkspaceMembership.exists({
        workspaceId,
        userId: userObjId,
        status: { $ne: "suspended" },
      });
      if (!isWsMember) {
        return NextResponse.json({ error: "Not an active member of workspace" }, { status: 403 });
      }
      resolvedWorkspaceId = new mongoose.Types.ObjectId(workspaceId);
    }

    const callSession = await CallSession.create({
      roomCode,
      conversationId: conv ? conv._id : undefined,
      workspaceId: resolvedWorkspaceId,
      title: resolvedTitle,
      callCategory: callCategory || (isInstantMeet ? "professional" : "direct"),
      agenda: agenda || undefined,
      mode,
      isGroup,
      hostId: userObjId,
      invitedUserIds: otherParticipants.map((id) => new mongoose.Types.ObjectId(id)),
      participantLogs: createLinkOnly
        ? []
        : [{ userId: userObjId, joinedAt: new Date(), leftAt: null }],
      status: initialStatus,
      isLocked: Boolean(isLocked),
      startedAt: new Date(),
    });

    const callId = callSession._id.toString();
    const activeCall = createCallRoom({
      callId,
      roomCode,
      conversationId: conv ? conv._id.toString() : undefined,
      workspaceId: resolvedWorkspaceId ? resolvedWorkspaceId.toString() : undefined,
      title: resolvedTitle,
      callCategory: callSession.callCategory,
      agenda: callSession.agenda,
      mode,
      isGroup,
      hostId: userId,
      hostName,
      hostAvatarUrl,
      peerUserId,
      peerAvatarUrl,
      invitedUserIds: otherParticipants,
      isLocked: Boolean(isLocked),
      emptyHost: Boolean(createLinkOnly),
    });

    let createdMessageDto = null;
    if (conv) {
      const callMsg = await ChatMessage.create({
        conversationId: conv._id,
        senderId: userObjId,
        type: "call",
        content: mode === "video" ? "Started a video call" : "Started an audio call",
        attachments: [],
        reactions: [],
        readBy: [{ userId: userObjId, readAt: new Date() }],
        callMetadata: {
          callId,
          roomCode,
          mode,
          status: initialStatus,
          durationSeconds: 0,
          participantCount: 1,
        },
      });

      await ChatConversation.updateOne(
        { _id: conv._id },
        {
          $set: {
            lastMessageAt: callMsg.createdAt,
            lastMessage: {
              messageId: callMsg._id,
              senderId: userObjId,
              senderName: hostName,
              text: mode === "video" ? "📹 Video call" : "📞 Audio call",
              type: "call",
              createdAt: callMsg.createdAt,
            },
          },
        }
      );

      const serialized = await serializeMessages([callMsg.toObject()]);
      createdMessageDto = serialized[0] || null;
      if (createdMessageDto) {
        await publishCommEventToMany(participantIds, {
          type: "chat:message",
          conversationId: conv._id.toString(),
          message: createdMessageDto,
        });
      }
    }

    if (otherParticipants.length > 0 && !createLinkOnly) {
      await publishCommEventToMany(otherParticipants, {
        type: "call:incoming",
        call: activeCall,
      });

      await Promise.race([
        sendPushNotification({
          userId: otherParticipants,
          title: `Incoming ${mode === "video" ? "Video" : "Audio"} Call`,
          body: `${hostName} is calling you on Manageo`,
          url: `/dashboard/messages/meet/${roomCode}`,
          type: "comm_call",
          entityId: callId,
          collapseId: `comm-call-${callId}`,
        }).catch(() => {}),
        new Promise<void>((resolve) => setTimeout(resolve, 3000)),
      ]);
    }

    return NextResponse.json(
      {
        call: activeCall,
        message: createdMessageDto,
        meetPath: `/dashboard/messages/meet/${roomCode}`,
      },
      { status: 201 }
    );
  } catch (error) {
    console.error("POST /api/comm/calls error:", error);
    return NextResponse.json({ error: "Failed to start call" }, { status: 500 });
  }
}
