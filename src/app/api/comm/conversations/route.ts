import { NextRequest, NextResponse } from "next/server";
import mongoose from "mongoose";
import { z } from "zod";
import { getCommAuthSession } from "@/lib/comm/auth-helper";
import dbConnect from "@/lib/db";
import User from "@/models/User";
import UserBlock from "@/models/UserBlock";
import WorkspaceMembership from "@/models/WorkspaceMembership";
import ChatConversation, { buildDirectConversationKey } from "@/models/ChatConversation";
import { HEX_COLOR_RE } from "@/lib/comm/chat-themes";
import ChatMessage from "@/models/ChatMessage";
import {
  getBlockRelation,
  hydrateConversationDTOs,
  isValidObjectId,
  serializeMessages,
} from "@/lib/comm/server-helpers";
import { areWorkspaceTeammates, ensureWorkspaceTeamChannels } from "@/lib/comm/team-sync";
import { publishCommEventToMany } from "@/lib/notifications/sse-service";

export const dynamic = "force-dynamic";

const ScopeEnum = z.enum(["everyone", "admins_only", "selected_members"]);

const GroupPermissionsSchema = z
  .object({
    sendMessages: ScopeEnum.optional(),
    editGroupInfo: ScopeEnum.optional(),
    addMembers: ScopeEnum.optional(),
    startCalls: ScopeEnum.optional(),
    pinMessages: ScopeEnum.optional(),
    allowedSenders: z.array(z.string()).max(100).optional(),
    allowedInfoEditors: z.array(z.string()).max(100).optional(),
    allowedMemberAdders: z.array(z.string()).max(100).optional(),
    allowedCallStarters: z.array(z.string()).max(100).optional(),
    allowedMessagePinners: z.array(z.string()).max(100).optional(),
  })
  .optional();

const CreateConversationSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("direct"),
    targetUserId: z.string().min(1),
    workspaceId: z.string().optional(),
    introMessage: z.string().trim().max(1000).optional(),
  }),
  z.object({
    type: z.literal("group"),
    name: z.string().trim().min(1).max(100),
    description: z.string().trim().max(300).optional(),
    memberIds: z.array(z.string().min(1)).min(1).max(30),
    workspaceId: z.string().optional(),
    avatarColor: z.string().regex(HEX_COLOR_RE).optional(),
    groupPermissions: GroupPermissionsSchema,
  }),
]);

export async function GET(req: NextRequest) {
  try {
    const session = await getCommAuthSession(req);
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    await dbConnect();
    try {
      await ensureWorkspaceTeamChannels(session.user.id);
    } catch {
      // Non-fatal in case workspace collections are empty or unmocked in isolated tests
    }
    const myObjId = new mongoose.Types.ObjectId(session.user.id);
    const convs = await ChatConversation.find({ "participants.userId": myObjId })
      .sort({ lastMessageAt: -1 })
      .limit(80)
      .lean();

    const hydrated = await hydrateConversationDTOs(
      convs as unknown as Array<Record<string, unknown>>,
      session.user.id
    );

    // Exclude conversations explicitly removed/hidden unless new activity occurred after hiddenAt
    const visibleConvs = hydrated.filter((c) => {
      const me = c.participants.find((p) => p.userId === session.user.id);
      if (!me?.hiddenAt) return true;
      return new Date(c.lastMessageAt).getTime() > new Date(me.hiddenAt).getTime();
    });

    // Pinned chats first while preserving recency order
    const myIdStr = session.user.id;
    visibleConvs.sort((a, b) => {
      const aPinned = Boolean(a.participants.find((p) => p.userId === myIdStr)?.pinned);
      const bPinned = Boolean(b.participants.find((p) => p.userId === myIdStr)?.pinned);
      if (aPinned !== bPinned) return aPinned ? -1 : 1;
      return new Date(b.lastMessageAt).getTime() - new Date(a.lastMessageAt).getTime();
    });

    return NextResponse.json({ conversations: visibleConvs });
  } catch (err) {
    console.error("[Comm Conversations GET] Error:", err);
    return NextResponse.json({ error: "Failed to load conversations" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const session = await getCommAuthSession(req);
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const body = await req.json().catch(() => null);
    const parsed = CreateConversationSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: "Invalid conversation payload", details: parsed.error.flatten() },
        { status: 400 }
      );
    }

    await dbConnect();
    const myId = session.user.id;
    const myObjId = new mongoose.Types.ObjectId(myId);
    const data = parsed.data;

    if (data.type === "direct") {
      if (!isValidObjectId(data.targetUserId) || data.targetUserId === myId) {
        return NextResponse.json({ error: "Invalid target user" }, { status: 400 });
      }

      const targetUser = await User.findById(data.targetUserId).select("_id name").lean();
      if (!targetUser) {
        return NextResponse.json({ error: "Target user not found" }, { status: 404 });
      }

      const block = await getBlockRelation(myId, data.targetUserId);
      if (block.anyBlocked) {
        return NextResponse.json(
          { error: "Messaging is unavailable because a user block is active." },
          { status: 403 }
        );
      }

      const directKey = buildDirectConversationKey(myId, data.targetUserId);
      let conv = await ChatConversation.findOne({ directKey });
      const now = new Date();
      let introMsgDto = null;

      if (!conv) {
        let teammateInfo: { isTeammate: boolean; sharedWorkspaceId?: string } = {
          isTeammate: false,
        };
        try {
          teammateInfo = await areWorkspaceTeammates(myId, data.targetUserId);
        } catch {
          teammateInfo = { isTeammate: false };
        }
        let verifiedWorkspaceId: string | undefined = teammateInfo.sharedWorkspaceId;
        if (data.workspaceId && isValidObjectId(data.workspaceId)) {
          const isMember = await WorkspaceMembership.exists({
            workspaceId: data.workspaceId,
            userId: myObjId,
            status: { $ne: "suspended" },
          });
          if (!isMember) {
            return NextResponse.json({ error: "Not an active member of workspace" }, { status: 403 });
          }
          verifiedWorkspaceId = data.workspaceId;
        }

        conv = await ChatConversation.create({
          type: "direct",
          directKey,
          workspaceId:
            verifiedWorkspaceId && isValidObjectId(verifiedWorkspaceId)
              ? new mongoose.Types.ObjectId(verifiedWorkspaceId)
              : undefined,
          createdBy: myObjId,
          requestStatus: teammateInfo.isTeammate ? "accepted" : "pending",
          requestedBy: teammateInfo.isTeammate ? undefined : myObjId,
          requestMessageCount: 0,
          participants: [
            { userId: myObjId, role: "admin", joinedAt: now, lastReadAt: now },
            {
              userId: new mongoose.Types.ObjectId(data.targetUserId),
              role: "admin",
              joinedAt: now,
              lastReadAt: now,
            },
          ],
          lastMessageAt: now,
        });
      } else {
        const meInExisting = (conv.participants || []).find(
          (p: { userId: mongoose.Types.ObjectId }) => p.userId.toString() === myId
        );
        if (meInExisting?.hiddenAt) {
          meInExisting.hiddenAt = null;
          conv.lastMessageAt = now;
          await conv.save();
        }
      }

      const introText = (data.introMessage || "").trim();
      if (
        introText &&
        (conv.requestStatus === "accepted" ||
          (conv.requestStatus === "pending" &&
            conv.requestedBy?.toString() === myId &&
            (conv.requestMessageCount || 0) < 1))
      ) {
        const senderName = session.user.name || "User";
        const msg = await ChatMessage.create({
          conversationId: conv._id,
          senderId: myObjId,
          type: "text",
          content: introText,
          attachments: [],
          readBy: [{ userId: myObjId, readAt: now }],
        });
        if (conv.requestStatus === "pending") {
          conv.requestMessageCount = (conv.requestMessageCount || 0) + 1;
        }
        conv.lastMessage = {
          messageId: msg._id,
          senderId: myObjId,
          senderName,
          text: introText.slice(0, 160),
          type: "text",
          createdAt: now,
        };
        conv.lastMessageAt = now;
        await conv.save();

        const serialized = await serializeMessages([
          msg.toObject() as unknown as Record<string, unknown>,
        ]);
        introMsgDto = serialized[0] || null;
      }

      const [hydrated] = await hydrateConversationDTOs(
        [conv.toObject() as unknown as Record<string, unknown>],
        myId
      );
      publishCommEventToMany([myId, data.targetUserId], {
        type: "chat:conversation_updated",
        conversationId: hydrated.id,
      });
      if (introMsgDto) {
        publishCommEventToMany([myId, data.targetUserId], {
          type: "chat:message",
          conversationId: hydrated.id,
          message: introMsgDto,
        });
      }

      return NextResponse.json(
        { conversation: hydrated, ...(introMsgDto ? { message: introMsgDto } : {}) },
        { status: 201 }
      );
    }

    // Group creation
    const validMemberIds = Array.from(
      new Set(data.memberIds.filter((id) => isValidObjectId(id) && id !== myId))
    );
    if (validMemberIds.length === 0) {
      return NextResponse.json(
        { error: "Select at least one valid member to create a group" },
        { status: 400 }
      );
    }

    const memberObjIds = validMemberIds.map((id) => new mongoose.Types.ObjectId(id));
    const [foundUsers, blocks] = await Promise.all([
      User.find({ _id: { $in: memberObjIds } }).select("_id").lean(),
      UserBlock.find({
        $or: [
          { blockerId: myObjId, blockedId: { $in: memberObjIds } },
          { blockerId: { $in: memberObjIds }, blockedId: myObjId },
        ],
      })
        .select("blockerId blockedId")
        .lean(),
    ]);
    const blockedPeers = new Set<string>();
    for (const b of blocks) {
      if (b.blockerId.toString() === myId) blockedPeers.add(b.blockedId.toString());
      if (b.blockedId.toString() === myId) blockedPeers.add(b.blockerId.toString());
    }
    const verifiedIds = foundUsers
      .map((u) => u._id.toString())
      .filter((id) => !blockedPeers.has(id));
    if (verifiedIds.length === 0) {
      return NextResponse.json({ error: "No valid unblocked users found" }, { status: 400 });
    }

    const allGroupMemberIds = new Set([myId, ...verifiedIds]);
    const sanitizeObjIdList = (ids?: string[]) =>
      Array.from(
        new Set((ids || []).filter((uid) => isValidObjectId(uid) && allGroupMemberIds.has(uid)))
      ).map((uid) => new mongoose.Types.ObjectId(uid));

    let verifiedGroupWorkspaceId: mongoose.Types.ObjectId | undefined;
    if (data.workspaceId && isValidObjectId(data.workspaceId)) {
      const isMember = await WorkspaceMembership.exists({
        workspaceId: data.workspaceId,
        userId: myObjId,
        status: { $ne: "suspended" },
      });
      if (!isMember) {
        return NextResponse.json({ error: "Not an active member of workspace" }, { status: 403 });
      }
      verifiedGroupWorkspaceId = new mongoose.Types.ObjectId(data.workspaceId);
    }

    const now = new Date();
    const groupConv = await ChatConversation.create({
      type: "group",
      name: data.name,
      description: data.description || undefined,
      avatarColor: data.avatarColor || "#6366f1",
      workspaceId: verifiedGroupWorkspaceId,
      groupPermissions: {
        sendMessages: data.groupPermissions?.sendMessages || "everyone",
        editGroupInfo: data.groupPermissions?.editGroupInfo || "admins_only",
        addMembers: data.groupPermissions?.addMembers || "admins_only",
        startCalls: data.groupPermissions?.startCalls || "everyone",
        pinMessages: data.groupPermissions?.pinMessages || "admins_only",
        allowedSenders: sanitizeObjIdList(data.groupPermissions?.allowedSenders),
        allowedInfoEditors: sanitizeObjIdList(data.groupPermissions?.allowedInfoEditors),
        allowedMemberAdders: sanitizeObjIdList(data.groupPermissions?.allowedMemberAdders),
        allowedCallStarters: sanitizeObjIdList(data.groupPermissions?.allowedCallStarters),
        allowedMessagePinners: sanitizeObjIdList(data.groupPermissions?.allowedMessagePinners),
      },
      createdBy: myObjId,
      participants: [
        { userId: myObjId, role: "admin", joinedAt: now, lastReadAt: now },
        ...verifiedIds.map((uid) => ({
          userId: new mongoose.Types.ObjectId(uid),
          role: "member" as const,
          joinedAt: now,
          lastReadAt: now,
        })),
      ],
      lastMessageAt: now,
    });

    const senderName = session.user.name || "Member";
    const sysMsg = await ChatMessage.create({
      conversationId: groupConv._id,
      senderId: myObjId,
      type: "system",
      content: `${senderName} created group "${data.name}"`,
      readBy: [{ userId: myObjId, readAt: now }],
    });

    groupConv.lastMessage = {
      messageId: sysMsg._id,
      senderId: myObjId,
      senderName,
      text: sysMsg.content,
      type: "system",
      createdAt: now,
    };
    await groupConv.save();

    const [hydrated] = await hydrateConversationDTOs(
      [groupConv.toObject() as unknown as Record<string, unknown>],
      myId
    );
    publishCommEventToMany([myId, ...verifiedIds], {
      type: "chat:conversation_updated",
      conversationId: hydrated.id,
    });

    return NextResponse.json({ conversation: hydrated }, { status: 201 });
  } catch (err) {
    console.error("[Comm Conversations POST] Error:", err);
    return NextResponse.json({ error: "Failed to create conversation" }, { status: 500 });
  }
}
