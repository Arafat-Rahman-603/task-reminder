"use server";

import { cookies } from "next/headers";
import dbConnect from "@/lib/db";
import WorkspaceMembership from "@/models/WorkspaceMembership";
import Workspace from "@/models/Workspace";
import { verifyWorkspaceAccess } from "@/lib/workspace";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { z } from "zod";

export async function setActiveWorkspace(workspaceId: string) {
  const session = await getServerSession(authOptions);
  if (!session || !session.user) throw new Error("Unauthorized");
  const userId = session.user.id;

  await dbConnect();
  
  // Verify active (non-suspended) membership
  const membership = await WorkspaceMembership.findOne({
    workspaceId,
    userId,
    status: { $ne: "suspended" },
  });
  if (!membership) {
    throw new Error("Not an active member of this workspace");
  }

  (await cookies()).set("activeWorkspaceId", workspaceId, { path: "/", httpOnly: true, sameSite: "lax" });
  return { success: true };
}

export async function getActiveWorkspaceInfo() {
  const session = await getServerSession(authOptions);
  if (!session || !session.user) return null;
  const userId = session.user.id;

  await dbConnect();

  // Get all active (non-suspended) memberships
  let memberships = await WorkspaceMembership.find({
    userId,
    status: { $ne: "suspended" },
  })
    .populate("workspaceId")
    .lean();

  if (!memberships.some((m: { workspaceId?: { _id: { toString(): string }; name: string; type: string; isArchived?: boolean; subscription?: Record<string, unknown> } | null; role: string }) => m.workspaceId?.type === "personal")) {
    const { ensurePersonalWorkspace } = await import('@/lib/workspace');
    await ensurePersonalWorkspace(userId);
    memberships = await WorkspaceMembership.find({
      userId,
      status: { $ne: "suspended" },
    })
      .populate("workspaceId")
      .lean();
  }
  
  interface WsDoc {
    _id: { toString(): string };
    name: string;
    type: string;
    isArchived?: boolean;
    subscription?: Record<string, unknown>;
  }
  interface WsMemberItem {
    workspaceId?: WsDoc | null;
    role: string;
  }
  const workspaces = (memberships as unknown as WsMemberItem[])
    .filter((m): m is WsMemberItem & { workspaceId: WsDoc } => m.workspaceId != null && !m.workspaceId.isArchived)
    .map((m) => ({
      _id: m.workspaceId._id.toString(),
      name: m.workspaceId.name,
      type: m.workspaceId.type,
      role: m.role,
      subscription: m.workspaceId.subscription || { plan: "free" },
    }));

  let activeId = (await cookies()).get("activeWorkspaceId")?.value;
  
  // Validate activeId is in the user's workspaces
  if (!activeId || !workspaces.find(w => w._id === activeId)) {
    // Default to personal workspace
    const personal = workspaces.find(w => w.type === "personal");
    activeId = personal ? personal._id : (workspaces[0]?._id || undefined);
  }

  const activeWorkspace = workspaces.find(w => w._id === activeId);

  return { workspaces, activeWorkspace };
}

export async function createWorkspace(data: { name: string; description?: string }) {
  const session = await getServerSession(authOptions);
  if (!session || !session.user) throw new Error("Unauthorized");
  const userId = session.user.id;

  if (!data.name || data.name.trim().length === 0) {
    throw new Error("Workspace name is required");
  }

  await dbConnect();

  // Create Workspace
  const workspace = await Workspace.create({
    name: data.name.trim(),
    description: data.description?.trim(),
    ownerId: userId,
    type: "team",
  });

  // Create Membership
  await WorkspaceMembership.create({
    workspaceId: workspace._id,
    userId: userId,
    role: "owner",
  });

  // Automatically switch to it
  (await cookies()).set("activeWorkspaceId", workspace._id.toString(), { path: "/", httpOnly: true, sameSite: "lax" });

  return { success: true, workspaceId: workspace._id.toString() };
}

export async function renameWorkspace(workspaceId: string, newName: string) {
  const trimmed = newName?.trim();
  if (!trimmed || trimmed.length < 2 || trimmed.length > 60) {
    throw new Error("Workspace name must be between 2 and 60 characters.");
  }

  const { workspace } = await verifyWorkspaceAccess(workspaceId, "owner");
  if (workspace.isArchived) {
    throw new Error("Archived workspace cannot be renamed.");
  }

  workspace.name = trimmed;
  await workspace.save();

  return { success: true, name: trimmed };
}

export async function archiveWorkspace(workspaceId: string) {
  const session = await getServerSession(authOptions);
  if (!session || !session.user) throw new Error("Unauthorized");
  const userId = session.user.id;

  await dbConnect();
  const workspace = await Workspace.findById(workspaceId);
  if (!workspace) throw new Error("Workspace not found.");

  if (workspace.type === "personal") {
    throw new Error("Personal Workspace cannot be archived or deleted.");
  }

  if (workspace.ownerId.toString() !== userId.toString()) {
    throw new Error("Only the workspace owner can archive this workspace.");
  }

  workspace.isArchived = true;
  workspace.archivedAt = new Date();
  await workspace.save();

  // Find personal workspace to switch to
  const personalWorkspace = await Workspace.findOne({ ownerId: userId, type: "personal" });
  const fallbackId = personalWorkspace ? personalWorkspace._id.toString() : null;

  if (fallbackId) {
    (await cookies()).set("activeWorkspaceId", fallbackId, { path: "/", httpOnly: true, sameSite: "lax" });
  }

  return { success: true, switchedToWorkspaceId: fallbackId };
}

export async function deleteWorkspace(workspaceId: string) {
  const session = await getServerSession(authOptions);
  if (!session || !session.user) throw new Error("Unauthorized");
  const userId = session.user.id;

  await dbConnect();
  const workspace = await Workspace.findById(workspaceId);
  if (!workspace) throw new Error("Workspace not found.");

  if (workspace.type === "personal") {
    throw new Error("Personal Workspace cannot be archived or deleted.");
  }

  if (workspace.ownerId.toString() !== userId.toString()) {
    throw new Error("Only the workspace owner can delete this workspace.");
  }

  // Delete memberships, invitations, custom roles, and collaborative workspace data + Cloudinary assets
  const [
    WorkspaceInvitation,
    WorkspaceRole,
    Task,
    Note,
    NoteGroup,
    Idea,
    Routine,
    CustomSection,
    CustomField,
    CustomRecord,
    AuditLog,
    TaskHistory,
    RoutineHistory,
    TaskComment,
    DashboardBlock,
  ] = await Promise.all([
    import("@/models/WorkspaceInvitation").then((m) => m.default),
    import("@/models/WorkspaceRole").then((m) => m.default),
    import("@/models/Task").then((m) => m.default),
    import("@/models/Note").then((m) => m.default),
    import("@/models/NoteGroup").then((m) => m.default),
    import("@/models/Idea").then((m) => m.default),
    import("@/models/Routine").then((m) => m.default),
    import("@/models/custom/CustomSection").then((m) => m.default),
    import("@/models/custom/CustomField").then((m) => m.default),
    import("@/models/custom/CustomRecord").then((m) => m.default),
    import("@/models/AuditLog").then((m) => m.default),
    import("@/models/TaskHistory").then((m) => m.default),
    import("@/models/RoutineHistory").then((m) => m.default),
    import("@/models/TaskComment").then((m) => m.default),
    import("@/models/custom/DashboardBlock").then((m) => m.default),
  ]);

  const { deleteAttachments } = await import("@/lib/cloudinary-server");
  const allAttachments: { publicId: string; resourceType?: string }[] = [];
  const collectFromDocs = (docs: Array<{ attachments?: Array<{ publicId?: string; resourceType?: string }> }>) => {
    for (const d of docs) {
      if (Array.isArray(d.attachments)) {
        for (const att of d.attachments) {
          if (att?.publicId) {
            allAttachments.push({ publicId: att.publicId, resourceType: att.resourceType });
          }
        }
      }
    }
  };

  const [wsTasks, wsNotes, wsIdeas] = await Promise.all([
    Task.find({ workspaceId }).setOptions({ includeDeleted: true }).select("_id attachments").lean(),
    Note.find({ workspaceId }).setOptions({ includeDeleted: true }).select("attachments").lean(),
    Idea.find({ workspaceId }).setOptions({ includeDeleted: true }).select("attachments").lean(),
  ]);
  collectFromDocs(wsTasks as Array<{ attachments?: Array<{ publicId?: string; resourceType?: string }> }>);
  collectFromDocs(wsNotes as Array<{ attachments?: Array<{ publicId?: string; resourceType?: string }> }>);
  collectFromDocs(wsIdeas as Array<{ attachments?: Array<{ publicId?: string; resourceType?: string }> }>);
  const taskIds = (wsTasks as Array<{ _id: unknown }>).map((t) => t._id);

  await Promise.all([
    WorkspaceMembership.deleteMany({ workspaceId }),
    WorkspaceInvitation.deleteMany({ workspaceId }),
    WorkspaceRole.deleteMany({ workspaceId }),
    Task.deleteMany({ workspaceId }).setOptions({ includeDeleted: true }),
    Note.deleteMany({ workspaceId }).setOptions({ includeDeleted: true }),
    NoteGroup.deleteMany({ workspaceId }).setOptions({ includeDeleted: true }),
    Idea.deleteMany({ workspaceId }).setOptions({ includeDeleted: true }),
    Routine.deleteMany({ workspaceId }).setOptions({ includeDeleted: true }),
    CustomSection.deleteMany({ workspaceId }).setOptions({ includeDeleted: true }),
    CustomField.deleteMany({ workspaceId }).setOptions({ includeDeleted: true }),
    CustomRecord.deleteMany({ workspaceId }).setOptions({ includeDeleted: true }),
    DashboardBlock.deleteMany({ workspaceId }),
    AuditLog.deleteMany({ workspaceId }),
    TaskHistory.deleteMany({ workspaceId }),
    RoutineHistory.deleteMany({ workspaceId }),
    taskIds.length > 0 ? TaskComment.deleteMany({ taskId: { $in: taskIds } }) : Promise.resolve(),
  ]);

  if (allAttachments.length > 0) {
    deleteAttachments(allAttachments).catch(console.error);
  }

  // Delete workspace
  await Workspace.findByIdAndDelete(workspaceId);

  // Switch to personal workspace
  const personalWorkspace = await Workspace.findOne({ ownerId: userId, type: "personal" });
  const fallbackId = personalWorkspace ? personalWorkspace._id.toString() : null;

  if (fallbackId) {
    (await cookies()).set("activeWorkspaceId", fallbackId, { path: "/", httpOnly: true, sameSite: "lax" });
  }

  return { success: true, switchedToWorkspaceId: fallbackId };
}

export async function requestUpgrade(workspaceId: string, plan: string) {
  const parsedPlan = z.string().trim().min(1, "Plan is required").max(40).safeParse(plan);
  if (!parsedPlan.success) {
    throw new Error("Invalid plan requested");
  }
  const { user, workspace } = await verifyWorkspaceAccess(workspaceId, "owner");
  if (workspace.isArchived) {
    throw new Error("Archived workspace cannot request an upgrade");
  }

  const UpgradeRequest = (await import("@/models/UpgradeRequest")).default;
  const existing = await UpgradeRequest.findOne({ workspaceId, status: "pending" });
  if (existing) {
    throw new Error("An upgrade request is already pending");
  }

  await UpgradeRequest.create({
    workspaceId,
    requestedBy: user.id,
    requestedPlan: parsedPlan.data,
  });

  return { success: true };
}
