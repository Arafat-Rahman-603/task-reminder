import { NextRequest, NextResponse } from "next/server";
import mongoose from "mongoose";
import { getCommAuthSession } from "@/lib/comm/auth-helper";
import dbConnect from "@/lib/db";
import User from "@/models/User";
import UserBlock from "@/models/UserBlock";
import ChatConversation from "@/models/ChatConversation";
import WorkspaceMembership from "@/models/WorkspaceMembership";
import { isUserOnline } from "@/lib/comm/realtime-hub";
import { resolveUserAvatarUrl } from "@/lib/comm/avatars";
import type { CommUserSummary } from "@/lib/comm/types";

export const dynamic = "force-dynamic";

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export async function GET(req: NextRequest) {
  try {
    const session = await getCommAuthSession(req);
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const q = (req.nextUrl.searchParams.get("q") || "").trim();
    if (q.length < 2) {
      return NextResponse.json({ users: [], requiresQuery: true });
    }

    await dbConnect();
    const myId = session.user.id;
    const myObjId = new mongoose.Types.ObjectId(myId);

    const [myMemberships, blockRows, directConvs] = await Promise.all([
      WorkspaceMembership.find({
        userId: myObjId,
        status: { $ne: "suspended" },
      })
        .select("workspaceId")
        .lean(),
      UserBlock.find({
        $or: [{ blockerId: myObjId }, { blockedId: myObjId }],
      })
        .select("blockerId blockedId")
        .lean(),
      ChatConversation.find({
        type: "direct",
        "participants.userId": myObjId,
      })
        .select("participants requestStatus requestedBy")
        .lean(),
    ]);

    const workspaceIds = myMemberships.map((m) => m.workspaceId);
    const teammateMemberships =
      workspaceIds.length > 0
        ? await WorkspaceMembership.find({
            workspaceId: { $in: workspaceIds },
            userId: { $ne: myObjId },
            status: { $ne: "suspended" },
          })
            .select("userId")
            .lean()
        : [];
    const teammateIdSet = new Set(teammateMemberships.map((m) => m.userId.toString()));

    const blockedByMeSet = new Set<string>();
    const blockedByOtherIds: mongoose.Types.ObjectId[] = [];
    for (const b of blockRows) {
      const blocker = b.blockerId.toString();
      const blocked = b.blockedId.toString();
      if (blocker === myId) blockedByMeSet.add(blocked);
      if (blocked === myId) blockedByOtherIds.push(b.blockerId);
    }

    const dmStatusByPeer = new Map<string, CommUserSummary["connectionStatus"]>();
    for (const c of directConvs) {
      const peer = c.participants.find(
        (p: { userId: mongoose.Types.ObjectId }) => p.userId.toString() !== myId
      );
      if (!peer) continue;
      const pid = peer.userId.toString();
      const status = c.requestStatus || "accepted";
      if (status === "accepted") {
        dmStatusByPeer.set(pid, "accepted");
      } else if (status === "pending") {
        dmStatusByPeer.set(
          pid,
          c.requestedBy?.toString() === myId ? "pending_sent" : "pending_received"
        );
      }
    }

    const query: Record<string, unknown> = {
      _id: { $ne: myObjId, ...(blockedByOtherIds.length > 0 ? { $nin: blockedByOtherIds } : {}) },
      isSuspended: { $ne: true },
      status: { $ne: "suspended" },
    };

    if (q) {
      const rx = new RegExp(escapeRegex(q), "i");
      query.$or = [{ name: rx }, { email: rx }];
    }

    const users = await User.find(query)
      .select("name email avatarUrl avatarPublicId")
      .sort({ name: 1 })
      .limit(30)
      .lean();

    const list: CommUserSummary[] = users
      .map((u) => {
        const id = u._id.toString();
        const isBlockedByMe = blockedByMeSet.has(id);
        return {
          id,
          name: u.name || "Manageo User",
          email: u.email || "",
          avatarUrl: resolveUserAvatarUrl({
            id,
            name: u.name,
            avatarUrl: u.avatarUrl,
            avatarPublicId: u.avatarPublicId,
          }),
          online: isBlockedByMe ? false : isUserOnline(id),
          isTeammate: teammateIdSet.has(id),
          connectionStatus: isBlockedByMe
            ? ("blocked" as const)
            : dmStatusByPeer.get(id) || ("none" as const),
        };
      })
      .sort((a, b) => {
        if (a.isTeammate !== b.isTeammate) return a.isTeammate ? -1 : 1;
        if (a.online !== b.online) return a.online ? -1 : 1;
        return a.name.localeCompare(b.name);
      });

    return NextResponse.json({ users: list });
  } catch (err) {
    console.error("[Comm Users GET] Error:", err);
    return NextResponse.json({ error: "Failed to load users" }, { status: 500 });
  }
}
