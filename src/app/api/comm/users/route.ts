import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import mongoose from "mongoose";
import { authOptions } from "@/lib/auth";
import dbConnect from "@/lib/db";
import User from "@/models/User";
import WorkspaceMembership from "@/models/WorkspaceMembership";
import { isUserOnline } from "@/lib/comm/realtime-hub";
import type { CommUserSummary } from "@/lib/comm/types";

export const dynamic = "force-dynamic";

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export async function GET(req: NextRequest) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    await dbConnect();
    const myId = session.user.id;
    const myObjId = new mongoose.Types.ObjectId(myId);
    const q = (req.nextUrl.searchParams.get("q") || "").trim();

    // Discover workspace teammates first so users in a team see teammates right away
    const myMemberships = await WorkspaceMembership.find({
      userId: myObjId,
      status: { $ne: "suspended" },
    })
      .select("workspaceId")
      .lean();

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

    const query: Record<string, unknown> = {
      _id: { $ne: myObjId },
      isSuspended: { $ne: true },
      status: { $ne: "suspended" },
    };

    if (q) {
      const rx = new RegExp(escapeRegex(q), "i");
      query.$or = [{ name: rx }, { email: rx }];
    }

    const users = await User.find(query)
      .select("name email avatarUrl")
      .sort({ name: 1 })
      .limit(30)
      .lean();

    const list: CommUserSummary[] = users
      .map((u) => {
        const id = u._id.toString();
        return {
          id,
          name: u.name || "Manageo User",
          email: u.email || "",
          avatarUrl: u.avatarUrl || undefined,
          online: isUserOnline(id),
          isTeammate: teammateIdSet.has(id),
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
