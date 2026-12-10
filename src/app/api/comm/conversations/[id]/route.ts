import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import mongoose from "mongoose";
import { z } from "zod";
import { authOptions } from "@/lib/auth";
import dbConnect from "@/lib/db";
import User from "@/models/User";
import ChatConversation from "@/models/ChatConversation";
import ChatMessage from "@/models/ChatMessage";
import { deleteAttachments } from "@/actions/cloudinary.actions";
import {
  assertConversationMember,
  getParticipantEntry,
  getParticipantUserIds,
  hydrateConversationDTOs,
  isValidObjectId,
} from "@/lib/comm/server-helpers";
import { publishCommEventToMany } from "@/lib/notifications/sse-service";

export const dynamic = "force-dynamic";

const UpdateConversationSchema = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  description: z.string().trim().max(300).optional(),
  addMemberIds: z.array(z.string().min(1)).max(20).optional(),
  removeMemberId: z.string().optional(),
  leaveGroup: z.boolean().optional(),
  muted: z.boolean().optional(),
  pinned: z.boolean().optional(),
  requestAction: z.enum(["accept", "decline"]).optional(),
});

export async function GET(
  _req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { id } = await context.params;
    await dbConnect();
    const conv = await assertConversationMember(id, session.user.id);
    if (!conv) {
      return NextResponse.json({ error: "Conversation not found" }, { status: 404 });
    }

    const [hydrated] = await hydrateConversationDTOs(
      [conv.toObject() as unknown as Record<string, unknown>],
      session.user.id
    );
    return NextResponse.json({ conversation: hydrated });
  } catch (err) {
    console.error("[Comm Conversation GET] Error:", err);
    return NextResponse.json({ error: "Failed to load conversation" }, { status: 500 });
  }
}

export async function PATCH(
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
    const parsed = UpdateConversationSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ error: "Invalid update payload" }, { status: 400 });
    }

    await dbConnect();
    const myId = session.user.id;
    const conv = await assertConversationMember(id, myId);
    if (!conv) {
      return NextResponse.json({ error: "Conversation not found" }, { status: 404 });
    }

    const myEntry = getParticipantEntry(conv, myId);
    if (!myEntry) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    const data = parsed.data;
    const audienceBefore = getParticipantUserIds(conv);
    let systemNote: string | null = null;
    let removedUserId: string | undefined;

    if (typeof data.muted === "boolean") {
      myEntry.muted = data.muted;
    }
    if (typeof data.pinned === "boolean") {
      myEntry.pinned = data.pinned;
    }

    if (data.requestAction) {
      if (conv.type !== "direct") {
        return NextResponse.json(
          { error: "Message requests apply only to direct conversations" },
          { status: 400 }
        );
      }
      if (data.requestAction === "accept") {
        if (conv.requestedBy && conv.requestedBy.toString() === myId && conv.requestStatus === "pending") {
          return NextResponse.json(
            { error: "Only the recipient can accept a message request" },
            { status: 403 }
          );
        }
        conv.requestStatus = "accepted";
        systemNote = `${session.user.name || "User"} accepted the message request — you can now chat and call freely.`;
        publishCommEventToMany(audienceBefore, {
          type: "chat:request_updated",
          conversationId: id,
          requestStatus: "accepted",
        });
      } else if (data.requestAction === "decline") {
        conv.requestStatus = "declined";
        publishCommEventToMany(audienceBefore, {
          type: "chat:request_updated",
          conversationId: id,
          requestStatus: "declined",
        });
      }
    }

    if (data.leaveGroup) {
      if (conv.type !== "group") {
        return NextResponse.json({ error: "Cannot leave a direct chat" }, { status: 400 });
      }
      conv.participants = conv.participants.filter((p) => p.userId.toString() !== myId);
      removedUserId = myId;
      systemNote = `${session.user.name || "A member"} left the group`;
      if (
        conv.participants.length > 0 &&
        !conv.participants.some((p) => p.role === "admin")
      ) {
        conv.participants[0].role = "admin";
      }
    }

    const wantsGroupAdminChange =
      data.name !== undefined ||
      data.description !== undefined ||
      (data.addMemberIds && data.addMemberIds.length > 0) ||
      Boolean(data.removeMemberId);

    if (wantsGroupAdminChange) {
      if (conv.type !== "group") {
        return NextResponse.json(
          { error: "Only group conversations support renaming or member edits" },
          { status: 400 }
        );
      }
      if (myEntry.role !== "admin") {
        return NextResponse.json(
          { error: "Only group admins can update group settings or members" },
          { status: 403 }
        );
      }

      if (data.name !== undefined) {
        conv.name = data.name;
        systemNote = `${session.user.name || "Admin"} renamed the group to "${data.name}"`;
      }
      if (data.description !== undefined) {
        conv.description = data.description;
      }

      if (data.addMemberIds && data.addMemberIds.length > 0) {
        const existingIds = new Set(getParticipantUserIds(conv));
        const candidateIds = data.addMemberIds.filter(
          (uid) => isValidObjectId(uid) && !existingIds.has(uid)
        );
        if (candidateIds.length > 0) {
          const users = await User.find({
            _id: { $in: candidateIds.map((uid) => new mongoose.Types.ObjectId(uid)) },
          })
            .select("_id name")
            .lean();
          const now = new Date();
          for (const u of users) {
            conv.participants.push({
              userId: u._id,
              role: "member",
              joinedAt: now,
              lastReadAt: now,
              muted: false,
              pinned: false,
            });
          }
          if (users.length > 0) {
            systemNote = `${session.user.name || "Admin"} added ${users
              .map((u) => u.name || "user")
              .join(", ")}`;
          }
        }
      }

      if (data.removeMemberId && isValidObjectId(data.removeMemberId)) {
        const targetUid = data.removeMemberId;
        if (targetUid !== myId && getParticipantUserIds(conv).includes(targetUid)) {
          conv.participants = conv.participants.filter(
            (p) => p.userId.toString() !== targetUid
          );
          removedUserId = targetUid;
          systemNote = `${session.user.name || "Admin"} removed a member`;
        }
      }
    }

    if (systemNote && conv.participants.length > 0) {
      const now = new Date();
      const myObjId = new mongoose.Types.ObjectId(myId);
      const sysMsg = await ChatMessage.create({
        conversationId: conv._id,
        senderId: myObjId,
        type: "system",
        content: systemNote,
        readBy: [{ userId: myObjId, readAt: now }],
      });
      conv.lastMessage = {
        messageId: sysMsg._id,
        senderId: myObjId,
        senderName: session.user.name || "System",
        text: systemNote,
        type: "system",
        createdAt: now,
      };
      conv.lastMessageAt = now;
    }

    if (conv.participants.length === 0) {
      const msgsWithAtts = await ChatMessage.find({
        conversationId: conv._id,
        "attachments.0": { $exists: true },
      })
        .select("attachments")
        .lean();
      const allAtts = msgsWithAtts.flatMap((m) => m.attachments || []);
      if (allAtts.length > 0) {
        await deleteAttachments(allAtts).catch((err) =>
          console.warn("[Comm Conversation PATCH] Cloudinary cleanup warning:", err)
        );
      }

      await ChatMessage.deleteMany({ conversationId: conv._id });
      await ChatConversation.deleteOne({ _id: conv._id });
      publishCommEventToMany(audienceBefore, {
        type: "chat:conversation_updated",
        conversationId: id,
        deleted: true,
      });
      return NextResponse.json({ deleted: true });
    }

    await conv.save();
    const audienceAll = Array.from(
      new Set([...audienceBefore, ...getParticipantUserIds(conv)])
    );
    publishCommEventToMany(audienceAll, {
      type: "chat:conversation_updated",
      conversationId: id,
      ...(removedUserId ? { removedUserId } : {}),
    });

    const [hydrated] = await hydrateConversationDTOs(
      [conv.toObject() as unknown as Record<string, unknown>],
      myId
    );
    return NextResponse.json({ conversation: hydrated });
  } catch (err) {
    console.error("[Comm Conversation PATCH] Error:", err);
    return NextResponse.json({ error: "Failed to update conversation" }, { status: 500 });
  }
}

export async function DELETE(
  _req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { id } = await context.params;
    await dbConnect();
    const conv = await assertConversationMember(id, session.user.id);
    if (!conv) {
      return NextResponse.json({ error: "Conversation not found" }, { status: 404 });
    }

    const myEntry = getParticipantEntry(conv, session.user.id);
    if (conv.type === "group" && myEntry?.role !== "admin") {
      return NextResponse.json(
        { error: "Only a group admin can delete this group" },
        { status: 403 }
      );
    }

    const audience = getParticipantUserIds(conv);
    const msgsWithAtts = await ChatMessage.find({
      conversationId: conv._id,
      "attachments.0": { $exists: true },
    })
      .select("attachments")
      .lean();

    const allAtts = msgsWithAtts.flatMap((m) => m.attachments || []);
    if (allAtts.length > 0) {
      await deleteAttachments(allAtts).catch((err) =>
        console.warn("[Comm Conversation DELETE] Cloudinary cleanup warning:", err)
      );
    }

    await Promise.all([
      ChatMessage.deleteMany({ conversationId: conv._id }),
      ChatConversation.deleteOne({ _id: conv._id }),
    ]);

    publishCommEventToMany(audience, {
      type: "chat:conversation_updated",
      conversationId: id,
      deleted: true,
    });

    return NextResponse.json({ success: true });
  } catch (err) {
    console.error("[Comm Conversation DELETE] Error:", err);
    return NextResponse.json({ error: "Failed to delete conversation" }, { status: 500 });
  }
}
