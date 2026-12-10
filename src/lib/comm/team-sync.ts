import mongoose from "mongoose";
import Workspace from "@/models/Workspace";
import WorkspaceMembership from "@/models/WorkspaceMembership";
import ChatConversation from "@/models/ChatConversation";
import ChatMessage from "@/models/ChatMessage";

/**
 * Checks if two users share at least one active Workspace membership.
 * Prefers sharing a "team" workspace when picking sharedWorkspaceId.
 */
export async function areWorkspaceTeammates(
  userIdA: string,
  userIdB: string
): Promise<{ isTeammate: boolean; sharedWorkspaceId?: string }> {
  if (
    !mongoose.Types.ObjectId.isValid(userIdA) ||
    !mongoose.Types.ObjectId.isValid(userIdB) ||
    userIdA === userIdB
  ) {
    return { isTeammate: false };
  }

  const objA = new mongoose.Types.ObjectId(userIdA);
  const objB = new mongoose.Types.ObjectId(userIdB);

  const [membershipsA, membershipsB] = await Promise.all([
    WorkspaceMembership.find({ userId: objA, status: { $ne: "suspended" } })
      .select("workspaceId")
      .lean(),
    WorkspaceMembership.find({ userId: objB, status: { $ne: "suspended" } })
      .select("workspaceId")
      .lean(),
  ]);

  const setA = new Set(membershipsA.map((m) => m.workspaceId.toString()));
  const sharedIds = membershipsB
    .map((m) => m.workspaceId.toString())
    .filter((wid) => setA.has(wid));

  if (sharedIds.length === 0) {
    return { isTeammate: false };
  }

  const teamWorkspace = await Workspace.findOne({
    _id: { $in: sharedIds.map((id) => new mongoose.Types.ObjectId(id)) },
    type: "team",
    isArchived: { $ne: true },
  })
    .select("_id")
    .lean();

  return {
    isTeammate: true,
    sharedWorkspaceId: teamWorkspace ? teamWorkspace._id.toString() : sharedIds[0],
  };
}

/**
 * Ensures every active Team Workspace a user belongs to has a built-in Workspace Team Channel
 * synced with active WorkspaceMembership participants and roles.
 */
export async function ensureWorkspaceTeamChannels(userId: string): Promise<void> {
  if (!mongoose.Types.ObjectId.isValid(userId)) return;
  const userObjId = new mongoose.Types.ObjectId(userId);

  const myMemberships = await WorkspaceMembership.find({
    userId: userObjId,
    status: { $ne: "suspended" },
  })
    .select("workspaceId")
    .lean();

  const workspaceIds = myMemberships.map((m) => m.workspaceId);
  if (workspaceIds.length === 0) return;

  const teamWorkspaces = await Workspace.find({
    _id: { $in: workspaceIds },
    type: "team",
    isArchived: { $ne: true },
  })
    .select("_id name ownerId")
    .lean();

  if (teamWorkspaces.length === 0) return;

  for (const ws of teamWorkspaces) {
    const wsMembers = await WorkspaceMembership.find({
      workspaceId: ws._id,
      status: { $ne: "suspended" },
    })
      .select("userId role joinedAt")
      .lean();

    if (wsMembers.length === 0) continue;

    let channel = await ChatConversation.findOne({
      workspaceId: ws._id,
      isWorkspaceChannel: true,
      type: "group",
    });

    const desiredName = `${ws.name} · Team`;
    const now = new Date();

    if (!channel) {
      const participants = wsMembers.map((m) => ({
        userId: m.userId,
        role: m.role === "owner" || m.role === "admin" ? ("admin" as const) : ("member" as const),
        joinedAt: m.joinedAt || now,
        lastReadAt: now,
        muted: false,
        pinned: false,
      }));

      channel = await ChatConversation.create({
        type: "group",
        name: desiredName,
        description: `Built-in Team Workspace channel for ${ws.name}`,
        avatarColor: "#0ea5e9",
        workspaceId: ws._id,
        isWorkspaceChannel: true,
        groupPermissions: {
          sendMessages: "everyone",
          editGroupInfo: "admins_only",
          addMembers: "admins_only",
          startCalls: "everyone",
        },
        createdBy: ws.ownerId || userObjId,
        requestStatus: "accepted",
        participants,
        lastMessageAt: now,
      });

      const welcomeMsg = await ChatMessage.create({
        conversationId: channel._id,
        senderId: ws.ownerId || userObjId,
        type: "system",
        content: `Team workspace channel "${desiredName}" created and synced with workspace members.`,
        readBy: [{ userId: userObjId, readAt: now }],
      });
      channel.lastMessage = {
        messageId: welcomeMsg._id,
        senderId: ws.ownerId || userObjId,
        senderName: "Workspace Sync",
        text: welcomeMsg.content,
        type: "system",
        createdAt: now,
      };
      await channel.save();
    } else {
      const existingByUid = new Map<
        string,
        {
          userId: mongoose.Types.ObjectId;
          role: "admin" | "member";
          joinedAt: Date;
          lastReadAt: Date;
          muted: boolean;
          pinned: boolean;
        }
      >();
      for (const p of channel.participants) {
        existingByUid.set(p.userId.toString(), p);
      }

      let changed = false;
      const syncedParticipants = wsMembers.map((m) => {
        const uid = m.userId.toString();
        const existing = existingByUid.get(uid);
        const wsAdmin = m.role === "owner" || m.role === "admin";
        if (existing) {
          if (m.role === "owner" && existing.role !== "admin") {
            existing.role = "admin";
            changed = true;
          }
          return existing;
        }
        changed = true;
        return {
          userId: m.userId,
          role: wsAdmin ? ("admin" as const) : ("member" as const),
          joinedAt: m.joinedAt || now,
          lastReadAt: now,
          muted: false,
          pinned: false,
        };
      });

      if (syncedParticipants.length !== channel.participants.length) {
        changed = true;
      }

      if (changed) {
        channel.participants = syncedParticipants;
        await channel.save();
      }
    }
  }
}
