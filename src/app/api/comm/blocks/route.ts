import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import mongoose from "mongoose";
import { z } from "zod";
import { authOptions } from "@/lib/auth";
import dbConnect from "@/lib/db";
import User from "@/models/User";
import UserBlock from "@/models/UserBlock";
import ChatConversation, { buildDirectConversationKey } from "@/models/ChatConversation";
import { isValidObjectId } from "@/lib/comm/server-helpers";
import { resolveUserAvatarUrl } from "@/lib/comm/avatars";
import { publishCommEventToMany } from "@/lib/notifications/sse-service";

export const dynamic = "force-dynamic";

const BlockSchema = z.object({
  targetUserId: z.string().min(1),
  reason: z.string().trim().max(240).optional(),
});

export async function GET() {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    await dbConnect();
    const myObjId = new mongoose.Types.ObjectId(session.user.id);
    const blocks = await UserBlock.find({ blockerId: myObjId })
      .sort({ createdAt: -1 })
      .lean();

    if (blocks.length === 0) {
      return NextResponse.json({ blockedUsers: [] });
    }

    const blockedIds = blocks.map((b) => b.blockedId);
    const users = await User.find({ _id: { $in: blockedIds } })
      .select("name email avatarUrl avatarPublicId")
      .lean();
    const userMap = new Map(users.map((u) => [u._id.toString(), u]));

    const blockedUsers = blocks.map((b) => {
      const uid = b.blockedId.toString();
      const u = userMap.get(uid);
      return {
        id: uid,
        name: u?.name || "Manageo User",
        email: u?.email || "",
        avatarUrl: resolveUserAvatarUrl({
          id: uid,
          name: u?.name,
          avatarUrl: u?.avatarUrl,
          avatarPublicId: u?.avatarPublicId,
        }),
        online: false,
        connectionStatus: "blocked" as const,
        reason: b.reason,
        blockedAt: b.createdAt,
      };
    });

    return NextResponse.json({ blockedUsers });
  } catch (err) {
    console.error("GET /api/comm/blocks error:", err);
    return NextResponse.json({ error: "Failed to load blocked users" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const body = await req.json().catch(() => null);
    const parsed = BlockSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ error: "Invalid user ID" }, { status: 400 });
    }

    const myId = session.user.id;
    const { targetUserId, reason } = parsed.data;
    if (!isValidObjectId(targetUserId) || targetUserId === myId) {
      return NextResponse.json({ error: "Invalid target user" }, { status: 400 });
    }

    await dbConnect();
    const myObjId = new mongoose.Types.ObjectId(myId);
    const targetObjId = new mongoose.Types.ObjectId(targetUserId);

    await UserBlock.findOneAndUpdate(
      { blockerId: myObjId, blockedId: targetObjId },
      { $setOnInsert: { blockerId: myObjId, blockedId: targetObjId }, ...(reason ? { $set: { reason } } : {}) },
      { upsert: true, returnDocument: "after" }
    );

    // Automatically decline any still-pending request between these two users
    const directKey = buildDirectConversationKey(myId, targetUserId);
    const conv = await ChatConversation.findOne({ directKey });
    if (conv && conv.requestStatus === "pending") {
      conv.requestStatus = "declined";
      await conv.save();
    }

    publishCommEventToMany([myId, targetUserId], {
      type: "comm:block_updated",
      blockerId: myId,
      blockedId: targetUserId,
      blocked: true,
    });

    return NextResponse.json({ blocked: true, targetUserId }, { status: 201 });
  } catch (err) {
    console.error("POST /api/comm/blocks error:", err);
    return NextResponse.json({ error: "Failed to block user" }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    let targetUserId = req.nextUrl.searchParams.get("targetUserId") || "";
    if (!targetUserId) {
      const body = await req.json().catch(() => null);
      if (body && typeof body.targetUserId === "string") {
        targetUserId = body.targetUserId;
      }
    }

    if (!isValidObjectId(targetUserId)) {
      return NextResponse.json({ error: "Invalid targetUserId" }, { status: 400 });
    }

    await dbConnect();
    const myId = session.user.id;
    await UserBlock.deleteOne({
      blockerId: new mongoose.Types.ObjectId(myId),
      blockedId: new mongoose.Types.ObjectId(targetUserId),
    });

    publishCommEventToMany([myId, targetUserId], {
      type: "comm:block_updated",
      blockerId: myId,
      blockedId: targetUserId,
      blocked: false,
    });

    return NextResponse.json({ unblocked: true, targetUserId });
  } catch (err) {
    console.error("DELETE /api/comm/blocks error:", err);
    return NextResponse.json({ error: "Failed to unblock user" }, { status: 500 });
  }
}
