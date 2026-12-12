"use server";

import dbConnect from "@/lib/db";
import WorkspaceMembership from "@/models/WorkspaceMembership";
import Workspace from "@/models/Workspace";
import User from "@/models/User";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { Role, IWorkspacePermissions, getDefaultPermissions, verifyWorkspaceAccess } from "@/lib/workspace";
import { executeInTransaction } from "@/lib/db-transaction";
import { z } from "zod";
import AuditLog from "@/models/AuditLog";
import { Types } from "mongoose";

const roleMutationSchema = z.enum(["admin", "member", "viewer"]);
const memberStatusSchema = z.enum(["active", "suspended"]);
const permBool = z.boolean().optional();
const customPermissionsSchema = z
  .object({
    tasks: z.object({ view: permBool, create: permBool, edit: permBool, delete: permBool }).optional(),
    projects: z.object({ view: permBool, create: permBool, edit: permBool, delete: permBool }).optional(),
    routines: z.object({ view: permBool, manage: permBool }).optional(),
    notes: z.object({ view: permBool, create: permBool, edit: permBool, delete: permBool }).optional(),
    ideas: z.object({ view: permBool, create: permBool, edit: permBool, delete: permBool }).optional(),
    customSections: z.object({ view: permBool, manage: permBool }).optional(),
    members: z.object({ view: permBool, invite: permBool, manage: permBool }).optional(),
    settings: z.object({ view: permBool, manage: permBool }).optional(),
  })
  .strict();

export async function getWorkspaceMembers(workspaceId: string) {
  await verifyWorkspaceAccess(workspaceId, "viewer");
  const session = await getServerSession(authOptions);
  if (!session || !session.user) throw new Error("Unauthorized");
  await dbConnect();

  // Ensure User model is loaded for populate
  void User;

  const members = await WorkspaceMembership.find({ workspaceId })
    .populate("userId", "name email image avatarUrl avatarPublicId")
    .sort({ role: 1, joinedAt: 1 })
    .lean();

  interface PopulatedUser {
    _id?: { toString(): string };
    name?: string;
    email?: string;
    image?: string;
    avatarUrl?: string;
    avatarPublicId?: string;
  }
  const flattened = (members as Array<Record<string, unknown> & { userId?: PopulatedUser; role?: string; status?: string }>).map((m) => {
    const user = m.userId;
    const resolvedAvatar = (user?.avatarPublicId ? `/api/assets/${user.avatarPublicId}?resourceType=image` : null) || user?.avatarUrl || user?.image || null;
    return {
      ...m,
      name: user?.name,
      email: user?.email,
      image: resolvedAvatar,
      avatarUrl: user?.avatarUrl || null,
      avatarPublicId: user?.avatarPublicId || null,
      status: m.status || "active",
      userId: user ? {
        ...user,
        image: resolvedAvatar,
        avatarUrl: user.avatarUrl || null,
        avatarPublicId: user.avatarPublicId || null,
      } : m.userId,
    };
  });

  return JSON.parse(JSON.stringify(flattened));
}

export async function updateMemberRole(
  workspaceId: string, 
  targetUserId: string, 
  newRole: Role, 
  customPermissions?: IWorkspacePermissions,
  customRoleId?: string | null
) {
  if (!Types.ObjectId.isValid(targetUserId)) {
    throw new Error("Invalid target user ID");
  }
  const { membership: callerMembership, user, workspace } = await verifyWorkspaceAccess(
    workspaceId,
    "admin",
    "members",
    "manage"
  );
  const currentUserId = user.id;

  if (currentUserId === targetUserId) {
    throw new Error("You cannot change your own role");
  }

  const parsedRole = roleMutationSchema.safeParse(newRole);
  if (!parsedRole.success) {
    throw new Error("Invalid role: ownership transfer must use transferWorkspaceOwnership");
  }
  const validatedRole = parsedRole.data;

  if (workspace.isArchived || workspace.type === "personal") {
    throw new Error("Cannot modify member roles in a personal or archived workspace");
  }

  // Invariant: Workspace owner's role cannot be modified by anyone
  if (workspace.ownerId.toString() === targetUserId) {
    throw new Error("The workspace owner's role cannot be modified");
  }

  const targetMembership = await WorkspaceMembership.findOne({ workspaceId, userId: targetUserId });
  if (!targetMembership) {
    throw new Error("Member not found in this workspace");
  }

  // Admin cannot modify another admin or owner
  if (callerMembership.role === "admin" && ["owner", "admin"].includes(targetMembership.role)) {
    throw new Error("Admins cannot modify the role of other admins or the workspace owner");
  }

  const prevRole = targetMembership.role;

  if (customRoleId) {
    if (!Types.ObjectId.isValid(customRoleId)) {
      throw new Error("Invalid custom role ID");
    }
    const WorkspaceRole = (await import("@/models/WorkspaceRole")).default;
    const roleDoc = await WorkspaceRole.findOne({ _id: customRoleId, workspaceId });
    if (!roleDoc) {
      throw new Error("Custom role not found");
    }
    if (callerMembership.role !== "owner" && (roleDoc.baseRole === "admin" || roleDoc.permissions?.settings?.manage === true)) {
      throw new Error("Only the workspace owner can assign an admin-tier role or settings.manage permission");
    }
    targetMembership.role = roleDoc.baseRole;
    targetMembership.customRoleId = roleDoc._id;
    targetMembership.customRoleName = roleDoc.name;
    targetMembership.permissions = roleDoc.permissions;
  } else {
    if (callerMembership.role !== "owner" && validatedRole === "admin") {
      throw new Error("Only the workspace owner can promote members to admin");
    }
    const validatedCustomPerms = customPermissions
      ? customPermissionsSchema.parse(customPermissions)
      : undefined;
    if (callerMembership.role !== "owner" && validatedCustomPerms?.settings?.manage === true) {
      throw new Error("Only the workspace owner can grant settings.manage permission");
    }
    targetMembership.role = validatedRole;
    targetMembership.customRoleId = null;
    targetMembership.customRoleName = null;
    const defaults = getDefaultPermissions(validatedRole);
    targetMembership.permissions = validatedCustomPerms
      ? { ...defaults, ...validatedCustomPerms } as IWorkspacePermissions
      : defaults;
  }

  await targetMembership.save();

  // Audit Log
  try {
    await AuditLog.create({
      userId: currentUserId,
      workspaceId: new Types.ObjectId(workspaceId),
      action: "MEMBER_ROLE_UPDATE",
      entityType: "WorkspaceMembership",
      entityId: targetMembership._id,
      details: {
        targetUserId,
        previousRole: prevRole,
        newRole: targetMembership.role,
        customRoleId: targetMembership.customRoleId,
        customRoleName: targetMembership.customRoleName,
        hasCustomPermissions: !!customPermissions,
      }
    });
  } catch {
    // Ignore audit log error
  }

  return { success: true };
}

export async function removeWorkspaceMember(workspaceId: string, targetUserId: string) {
  if (!Types.ObjectId.isValid(targetUserId)) {
    throw new Error("Invalid target user ID");
  }
  const session = await getServerSession(authOptions);
  if (!session || !session.user) throw new Error("Unauthorized");
  const isSelfLeaving = session.user.id === targetUserId;

  const { membership: callerMembership, user, workspace } = await verifyWorkspaceAccess(
    workspaceId,
    isSelfLeaving ? "viewer" : "admin",
    isSelfLeaving ? undefined : "members",
    isSelfLeaving ? undefined : "manage"
  );
  const currentUserId = user.id;

  if (workspace.isArchived || workspace.type === "personal") {
    throw new Error("Workspace not found, personal, or archived");
  }

  // Invariant: Workspace OWNER cannot be removed!
  if (workspace.ownerId.toString() === targetUserId) {
    throw new Error("The workspace owner cannot be removed from their workspace");
  }

  const targetMembership = await WorkspaceMembership.findOne({ workspaceId, userId: targetUserId });
  if (!targetMembership) {
    throw new Error("Member not found in this workspace");
  }

  // Admin cannot remove another admin
  if (!isSelfLeaving && callerMembership.role === "admin" && ["owner", "admin"].includes(targetMembership.role)) {
    throw new Error("Admins cannot remove other admins");
  }

  await WorkspaceMembership.findByIdAndDelete(targetMembership._id);

  // Audit Log
  try {
    await AuditLog.create({
      userId: currentUserId,
      workspaceId: new Types.ObjectId(workspaceId),
      action: "MEMBER_REMOVE",
      entityType: "WorkspaceMembership",
      details: {
        targetUserId,
        isSelfLeaving,
      }
    });
  } catch {
    // Ignore audit log error
  }

  return { success: true };
}

export async function toggleMemberStatus(
  workspaceId: string,
  targetUserId: string,
  newStatus: "active" | "suspended"
) {
  if (!Types.ObjectId.isValid(targetUserId)) {
    throw new Error("Invalid target user ID");
  }
  const parsedStatus = memberStatusSchema.safeParse(newStatus);
  if (!parsedStatus.success) {
    throw new Error("Invalid membership status");
  }
  const validatedStatus = parsedStatus.data;

  const { membership: callerMembership, user, workspace } = await verifyWorkspaceAccess(
    workspaceId,
    "admin",
    "members",
    "manage"
  );
  const currentUserId = user.id;

  if (currentUserId === targetUserId) {
    throw new Error("You cannot change your own membership status");
  }

  if (workspace.isArchived || workspace.type === "personal") {
    throw new Error("Workspace not found, personal, or archived");
  }

  // Workspace owner cannot be suspended
  if (workspace.ownerId.toString() === targetUserId) {
    throw new Error("The workspace owner cannot be suspended");
  }

  const targetMembership = await WorkspaceMembership.findOne({ workspaceId, userId: targetUserId });
  if (!targetMembership) {
    throw new Error("Member not found in this workspace");
  }

  if (callerMembership.role === "admin" && ["owner", "admin"].includes(targetMembership.role)) {
    throw new Error("Admins cannot change the status of other admins or the workspace owner");
  }

  targetMembership.status = validatedStatus;
  await targetMembership.save();

  try {
    await AuditLog.create({
      userId: currentUserId,
      workspaceId: new Types.ObjectId(workspaceId),
      action: "UPDATE",
      entityType: "WorkspaceMembership",
      entityId: targetMembership._id,
      details: {
        action: "MEMBER_STATUS_CHANGE",
        targetUserId,
        newStatus,
      },
    });
  } catch {
    // Ignore audit log error
  }

  return { success: true, status: newStatus };
}

export async function transferWorkspaceOwnership(
  workspaceId: string,
  newOwnerUserId: string
) {
  if (!Types.ObjectId.isValid(newOwnerUserId)) {
    throw new Error("Invalid new owner user ID");
  }
  const { user, workspace } = await verifyWorkspaceAccess(workspaceId, "owner");
  const currentUserId = user.id;

  if (currentUserId === newOwnerUserId) {
    throw new Error("You are already the owner of this workspace");
  }

  if (workspace.isArchived || workspace.type === "personal") {
    throw new Error("Workspace not found, personal, or archived");
  }

  if (workspace.ownerId.toString() !== currentUserId) {
    throw new Error("Only the current workspace owner can transfer ownership");
  }

  const targetMembership = await WorkspaceMembership.findOne({
    workspaceId,
    userId: newOwnerUserId,
  });

  if (!targetMembership) {
    throw new Error("Target user is not a member of this workspace");
  }

  if (targetMembership.status === "suspended") {
    throw new Error("Cannot transfer ownership to a suspended member");
  }

  const currentOwnerMembership = await WorkspaceMembership.findOne({
    workspaceId,
    userId: currentUserId,
  });

  await executeInTransaction(
    async (dbSession) => {
      const saveOpts = dbSession ? { session: dbSession } : undefined;
      // 1. Update workspace ownerId
      workspace.ownerId = new Types.ObjectId(newOwnerUserId);
      await workspace.save(saveOpts);

      // 2. Demote current owner to admin
      if (currentOwnerMembership) {
        currentOwnerMembership.role = "admin";
        currentOwnerMembership.permissions = getDefaultPermissions("admin");
        await currentOwnerMembership.save(saveOpts);
      }

      // 3. Promote target user to owner
      targetMembership.role = "owner";
      targetMembership.permissions = getDefaultPermissions("owner");
      await targetMembership.save(saveOpts);
    },
    { requireTransactions: false }
  );

  // 4. Record Audit Log
  try {
    await AuditLog.create({
      userId: currentUserId,
      workspaceId: new Types.ObjectId(workspaceId),
      action: "SETTINGS_CHANGE",
      entityType: "Workspace",
      entityId: workspace._id,
      details: {
        action: "WORKSPACE_OWNERSHIP_TRANSFERRED",
        previousOwnerId: currentUserId,
        newOwnerId: newOwnerUserId,
      },
    });
  } catch {
    // Ignore audit log error
  }

  // 5. Notify the new owner
  try {
    const { Notification } = await import("@/models/Notification");
    await Notification.create({
      userId: newOwnerUserId,
      type: "SYSTEM_ALERT",
      title: "Workspace Ownership Transferred",
      body: `You are now the Owner of "${workspace.name}".`,
      message: `You are now the Owner of "${workspace.name}".`,
      url: "/dashboard/settings",
      link: "/dashboard/settings",
      status: "SENT",
      sentAt: new Date(),
    });
  } catch {
    // Ignore notification error
  }

  return { success: true };
}
