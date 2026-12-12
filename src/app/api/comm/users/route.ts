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
import { checkCommRateLimit } from "@/lib/comm/rate-limit";
import type { CommUserSummary } from "@/lib/comm/types";

export const dynamic = "force-dynamic";

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function editDistanceLevenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  const rows = a.length + 1;
  const cols = b.length + 1;
  const prev = new Array<number>(cols);
  const curr = new Array<number>(cols);
  for (let j = 0; j < cols; j++) prev[j] = j;
  for (let i = 1; i < rows; i++) {
    curr[0] = i;
    for (let j = 1; j < cols; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    for (let j = 0; j < cols; j++) prev[j] = curr[j];
  }
  return prev[cols - 1];
}

function scoreUserSearchMatch(query: string, name: string, email: string): number {
  const qLower = query.toLowerCase().trim();
  const nLower = name.toLowerCase();
  const eLower = email.toLowerCase();
  const emailLocal = eLower.split("@")[0] || "";
  if (!qLower) return 0;

  let score = 0;
  if (nLower === qLower || emailLocal === qLower || eLower === qLower) score += 120;
  else if (nLower.startsWith(qLower) || emailLocal.startsWith(qLower)) score += 90;
  else if (nLower.includes(qLower) || eLower.includes(qLower)) score += 65;

  const qTokens = qLower.split(/\s+/).filter(Boolean);
  const targetTokens = `${nLower} ${emailLocal}`.split(/[\s._-]+/).filter(Boolean);
  for (const qt of qTokens) {
    let bestTokenScore = 0;
    for (const tt of targetTokens) {
      if (tt === qt) bestTokenScore = Math.max(bestTokenScore, 45);
      else if (tt.startsWith(qt)) bestTokenScore = Math.max(bestTokenScore, 35);
      else if (tt.includes(qt)) bestTokenScore = Math.max(bestTokenScore, 22);
      else if (qt.length >= 3 && Math.abs(tt.length - qt.length) <= 2) {
        const dist = editDistanceLevenshtein(qt, tt.slice(0, qt.length + 1));
        if (dist <= 1) bestTokenScore = Math.max(bestTokenScore, 26);
        else if (qt.length >= 5 && dist <= 2) bestTokenScore = Math.max(bestTokenScore, 16);
      }
    }
    score += bestTokenScore;
  }

  return score;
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
    const rate = checkCommRateLimit(`users-search:${myId}`, 60, 60_000);
    if (!rate.allowed) {
      return NextResponse.json({ error: "Too many search requests" }, { status: 429 });
    }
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

    const baseFilter: Record<string, unknown> = {
      _id: { $ne: myObjId, ...(blockedByOtherIds.length > 0 ? { $nin: blockedByOtherIds } : {}) },
      isSuspended: { $ne: true },
      accountStatus: { $ne: "suspended" },
      status: { $ne: "suspended" },
    };

    const rx = new RegExp(escapeRegex(q), "i");
    const fuzzyTokens = q
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean)
      .map((t) => new RegExp(escapeRegex(t.slice(0, Math.min(2, t.length))), "i"));

    const directMatches = await User.find({
      ...baseFilter,
      $or: [{ name: rx }, { email: rx }],
    })
      .select("name email avatarUrl avatarPublicId e2eePublicKey")
      .limit(40)
      .lean();

    let users = directMatches;
    if (directMatches.length < 8 && fuzzyTokens.length > 0) {
      const seenIds = new Set(directMatches.map((u) => u._id.toString()));
      const candidates = await User.find({
        ...baseFilter,
        _id: {
          $ne: myObjId,
          $nin: [
            ...blockedByOtherIds,
            ...directMatches.map((u) => u._id),
          ],
        },
        $or: fuzzyTokens.flatMap((tokRx) => [{ name: tokRx }, { email: tokRx }]),
      })
        .select("name email avatarUrl avatarPublicId e2eePublicKey")
        .limit(60)
        .lean();

      const scoredFuzzy = candidates
        .map((u) => ({
          doc: u,
          score: scoreUserSearchMatch(q, u.name || "", u.email || ""),
        }))
        .filter((item) => item.score >= 16 && !seenIds.has(item.doc._id.toString()))
        .sort((a, b) => b.score - a.score)
        .slice(0, 20)
        .map((item) => item.doc);

      users = [...directMatches, ...scoredFuzzy];
    }

    const scoredList = users
      .map((u) => {
        const id = u._id.toString();
        const isBlockedByMe = blockedByMeSet.has(id);
        const matchScore = scoreUserSearchMatch(q, u.name || "", u.email || "");
        return {
          matchScore,
          user: {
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
            e2eePublicKey:
              !isBlockedByMe && typeof u.e2eePublicKey === "string"
                ? u.e2eePublicKey
                : undefined,
          } satisfies CommUserSummary,
        };
      })
      .sort((a, b) => {
        if (b.matchScore !== a.matchScore) return b.matchScore - a.matchScore;
        if (a.user.isTeammate !== b.user.isTeammate) return a.user.isTeammate ? -1 : 1;
        if (a.user.online !== b.user.online) return a.user.online ? -1 : 1;
        return a.user.name.localeCompare(b.user.name);
      })
      .slice(0, 30)
      .map((item) => item.user);

    return NextResponse.json({ users: scoredList });
  } catch (err) {
    console.error("[Comm Users GET] Error:", err);
    return NextResponse.json({ error: "Failed to load users" }, { status: 500 });
  }
}
