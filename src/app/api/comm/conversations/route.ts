import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import mongoose from "mongoose";
import { z } from "zod";
import { authOptions } from "@/lib/auth";
import dbConnect from "@/lib/db";
import User from "@/models/User";
import ChatConversation, { buildDirectConversationKey } from "@/models/ChatConversation";
import ChatMessage from "@/models/ChatMessage";
import { hydrateConversationDTOs, isValidObjectId } from "@/lib/comm/server-helpers";
import { publishCommEventToMany } from "@/lib/notifications/sse-service";

export const dynamic = "force-dynamic";

const CreateConversationSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("direct"),
    targetUserId: z.string().min(1),
    workspaceId: z.string().optional(),
  }),
  z.object({
    type: z.literal("group"),
    name: z.string().trim().min(1).max(100),
    description: z.string().trim().max(300).optional(),
    memberIds: z.array(z.string().min(1)).min(1).max(30),
    workspaceId: z.string().optional(),
    avatarColor: z.string().max(24).optional(),
  }),
]);

export async function GET() {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    await dbConnect();
    const myObjId = new mongoose.Types.ObjectId(session.user.id);
    const convs = await ChatConversation.find({ "participants.userId": myObjId })
      .sort({ lastMessageAt: -1 })
      .limit(80)
      .lean();

    const hydrated = await hydrateConversationDTOs(
      convs as unknown as Array<Record<string, unknown>>,
      session.user.id
    );

    // Pinned chats first while preserving recency order
    const myIdStr = session.user.id;
    hydrated.sort((a, b) => {
      const aPinned = Boolean(a.participants.find((p) => p.userId === myIdStr)?.pinned);
      const bPinned = Boolean(b.participants.find((p) => p.userId === myIdStr)?.pinned);
      if (aPinned !== bPinned) return aPinned ? -1 : 1;
      return new Date(b.lastMessageAt).getTime() - new Date(a.lastMessageAt).getTime();
    });

    return NextResponse.json({ conversations: hydrated });
  } catch (err) {
    console.error("[Comm Conversations GET] Error:", err);
    return NextResponse.json({ error: "Failed to load conversations" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const session = await getServerSession(authOptions);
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

      const directKey = buildDirectConversationKey(myId, data.targetUserId);
      let conv = await ChatConversation.findOne({ directKey }).lean();

      if (!conv) {
        const now = new Date();
        const created = await ChatConversation.create({
          type: "direct",
          directKey,
          workspaceId:
            data.workspaceId && isValidObjectId(data.workspaceId)
              ? new mongoose.Types.ObjectId(data.workspaceId)
              : undefined,
          createdBy: myObjId,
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
        conv = created.toObject();
      }

      const [hydrated] = await hydrateConversationDTOs(
        [conv as unknown as Record<string, unknown>],
        myId
      );
      publishCommEventToMany([myId, data.targetUserId], {
        type: "chat:conversation_updated",
        conversationId: hydrated.id,
      });

      return NextResponse.json({ conversation: hydrated }, { status: 201 });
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

    const foundUsers = await User.find({
      _id: { $in: validMemberIds.map((id) => new mongoose.Types.ObjectId(id)) },
    })
      .select("_id")
      .lean();
    const verifiedIds = foundUsers.map((u) => u._id.toString());
    if (verifiedIds.length === 0) {
      return NextResponse.json({ error: "No valid users found" }, { status: 404 });
    }

    const now = new Date();
    const groupConv = await ChatConversation.create({
      type: "group",
      name: data.name,
      description: data.description || undefined,
      avatarColor: data.avatarColor || "#6366f1",
      workspaceId:
        data.workspaceId && isValidObjectId(data.workspaceId)
          ? new mongoose.Types.ObjectId(data.workspaceId)
          : undefined,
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
