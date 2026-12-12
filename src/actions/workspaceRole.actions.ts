"use server";

import dbConnect from "@/lib/db";
import WorkspaceRole from "@/models/WorkspaceRole";
import WorkspaceMembership from "@/models/WorkspaceMembership";
import AuditLog from "@/models/AuditLog";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { Types } from "mongoose";
import { IWorkspacePermissions, getDefaultPermissions } from "@/lib/workspacePermissions";
import { verifyWorkspaceAccess } from "@/lib/workspace";
import { escapeRegex } from "@/lib/security-utils";
import { z } from "zod";

const baseRoleSchema = z.enum(["admin", "member", "viewer"]);

export async function getWorkspaceRoles(workspaceId: string) {
  await verifyWorkspaceAccess(workspaceId, "viewer");
  await dbConnect();

  const roles = await WorkspaceRole.find({ workspaceId })
    .populate("createdBy", "name email")
    .sort({ createdAt: 1 })
    .lean();

  // Get member counts for each role
  const rolesWithCount = await Promise.all(
    roles.map(async (r) => {
      const memberCount = await WorkspaceMembership.countDocuments({
        workspaceId,
        customRoleId: r._id,
        status: { $ne: "suspended" }
      });
      return {
        ...r,
        _id: r._id.toString(),
        workspaceId: r.workspaceId.toString(),
        memberCount,
      };
    })
  );

  return JSON.parse(JSON.stringify(rolesWithCount));
}

export async function createWorkspaceRole(data: {
  workspaceId: string;
  name: string;
  description?: string;
  color?: string;
  baseRole: "admin" | "member" | "viewer";
  permissions: IWorkspacePermissions;
}) {
  const { membership, user, workspace } = await verifyWorkspaceAccess(
    data.workspaceId,
    "admin",
    "members",
    "manage"
  );
  const currentUserId = user.id;

  if (workspace.isArchived) {
    throw new Error("Cannot modify roles in an archived workspace");
  }

  const parsedBaseRole = baseRoleSchema.safeParse(data.baseRole || "member");
  if (!parsedBaseRole.success) {
    throw new Error("Invalid base role");
  }

  if (membership.role !== "owner" && data.permissions?.settings?.manage === true) {
    throw new Error("Only the workspace owner can grant settings.manage permission");
  }
  if (membership.role !== "owner" && parsedBaseRole.data === "admin") {
    throw new Error("Only the workspace owner can create admin-tier custom roles");
  }

  const trimmedName = data.name.trim();
  if (!trimmedName || trimmedName.length > 50) {
    throw new Error("Role name must be between 1 and 50 characters");
  }

  // Check name uniqueness in this workspace
  const existing = await WorkspaceRole.findOne({
    workspaceId: data.workspaceId,
    name: { $regex: new RegExp(`^${escapeRegex(trimmedName)}$`, "i") }
  });
  if (existing) {
    throw new Error(`A role named "${trimmedName}" already exists in this workspace`);
  }

  const role = await WorkspaceRole.create({
    workspaceId: data.workspaceId,
    name: trimmedName,
    description: (data.description || "").trim(),
    color: data.color || "emerald",
    baseRole: data.baseRole || "member",
    permissions: data.permissions || getDefaultPermissions(data.baseRole || "member"),
    createdBy: currentUserId,
  });

  try {
    await AuditLog.create({
      userId: currentUserId,
      workspaceId: new Types.ObjectId(data.workspaceId),
      action: "ROLE_CREATE",
      entityType: "WorkspaceRole",
      entityId: role._id,
      details: {
        roleName: trimmedName,
        baseRole: data.baseRole,
        color: data.color,
      }
    });
  } catch {
    // Audit log should not block role creation
  }

  return { success: true, role: JSON.parse(JSON.stringify(role)) };
}

export async function updateWorkspaceRole(data: {
  workspaceId: string;
  roleId: string;
  name: string;
  description?: string;
  color?: string;
  permissions: IWorkspacePermissions;
}) {
  if (!Types.ObjectId.isValid(data.roleId)) {
    throw new Error("Invalid role ID");
  }
  const { membership, user, workspace } = await verifyWorkspaceAccess(
    data.workspaceId,
    "admin",
    "members",
    "manage"
  );
  const currentUserId = user.id;

  if (workspace.isArchived) {
    throw new Error("Cannot modify roles in an archived workspace");
  }

  const role = await WorkspaceRole.findOne({ _id: data.roleId, workspaceId: data.workspaceId });
  if (!role) {
    throw new Error("Custom role not found");
  }

  if (membership.role !== "owner") {
    if (data.permissions?.settings?.manage === true) {
      throw new Error("Only the workspace owner can grant settings.manage permission");
    }
    if (membership.customRoleId?.equals(role._id)) {
      throw new Error("You cannot modify the custom role currently assigned to yourself");
    }
    if (membership.role === "admin" && role.baseRole === "admin") {
      throw new Error("Only the workspace owner can modify admin-level custom roles");
    }
  }

  const trimmedName = data.name.trim();
  if (!trimmedName || trimmedName.length > 50) {
    throw new Error("Role name must be between 1 and 50 characters");
  }

  // Check unique name if changed
  if (role.name.toLowerCase() !== trimmedName.toLowerCase()) {
    const existing = await WorkspaceRole.findOne({
      workspaceId: data.workspaceId,
      name: { $regex: new RegExp(`^${escapeRegex(trimmedName)}$`, "i") },
      _id: { $ne: role._id }
    });
    if (existing) {
      throw new Error(`A role named "${trimmedName}" already exists`);
    }
  }

  role.name = trimmedName;
  role.description = (data.description || "").trim();
  if (data.color) role.color = data.color;
  role.permissions = data.permissions;
  await role.save();

  // Synchronize all active members assigned to this custom role
  await WorkspaceMembership.updateMany(
    { workspaceId: data.workspaceId, customRoleId: role._id },
    {
      $set: {
        customRoleName: role.name,
        permissions: role.permissions,
      }
    }
  );

  try {
    await AuditLog.create({
      userId: currentUserId,
      workspaceId: new Types.ObjectId(data.workspaceId),
      action: "ROLE_UPDATE",
      entityType: "WorkspaceRole",
      entityId: role._id,
      details: {
        roleName: trimmedName,
      }
    });
  } catch {
    // Ignore audit log error
  }

  return { success: true, role: JSON.parse(JSON.stringify(role)) };
}

export async function deleteWorkspaceRole(workspaceId: string, roleId: string) {
  if (!Types.ObjectId.isValid(roleId)) {
    throw new Error("Invalid role ID");
  }
  const { membership, user, workspace } = await verifyWorkspaceAccess(
    workspaceId,
    "admin",
    "members",
    "manage"
  );
  const currentUserId = user.id;

  if (workspace.isArchived) {
    throw new Error("Cannot delete roles in an archived workspace");
  }

  const role = await WorkspaceRole.findOne({ _id: roleId, workspaceId });
  if (!role) {
    throw new Error("Custom role not found");
  }

  if (membership.role !== "owner") {
    if (membership.customRoleId?.equals(role._id)) {
      throw new Error("You cannot delete the custom role currently assigned to yourself");
    }
    if (membership.role === "admin" && role.baseRole === "admin") {
      throw new Error("Only the workspace owner can delete admin-level custom roles");
    }
  }

  // Reassign all members of this custom role back to base role defaults safely
  const fallbackPermissions = getDefaultPermissions(role.baseRole);
  await WorkspaceMembership.updateMany(
    { workspaceId, customRoleId: role._id },
    {
      $set: {
        role: role.baseRole,
        permissions: fallbackPermissions,
      },
      $unset: {
        customRoleId: 1,
        customRoleName: 1,
      }
    }
  );

  await WorkspaceRole.deleteOne({ _id: role._id });

  try {
    await AuditLog.create({
      userId: currentUserId,
      workspaceId: new Types.ObjectId(workspaceId),
      action: "ROLE_DELETE",
      entityType: "WorkspaceRole",
      entityId: role._id,
      details: {
        deletedRoleName: role.name,
        fallbackRole: role.baseRole,
      }
    });
  } catch {
    // Ignore audit log error
  }

  return { success: true };
}
