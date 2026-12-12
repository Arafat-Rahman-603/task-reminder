"use server";

import dbConnect from "@/lib/db";
import Idea, { IIdea } from "@/models/Idea";
import WorkspaceMembership from "@/models/WorkspaceMembership";
import { canUserViewItem, canUserEditItem, canUserManageItemPermissions, buildVisibilityMongoFilter } from "@/lib/itemPermissions";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { revalidatePath } from "next/cache";
import { deleteAttachments, verifyPublicIdOwnership } from "@/lib/cloudinary-server";
import { verifyWorkspaceAccess } from "@/lib/workspace";
import { Types } from "mongoose";
import { z } from "zod";
import Reminder from "@/models/Reminder";

const ideaStatusEnum = z.enum(["Inbox", "Exploring", "Planned", "In Progress", "Archived"]);

const createIdeaSchema = z.object({
  title: z.string().min(1, "Title is required").max(500),
  description: z.string().max(5000).optional(),
  status: ideaStatusEnum.optional(),
  priority: z.enum(["Low", "Medium", "High"]).optional(),
  visibility: z.enum(["workspace", "private", "restricted"]).optional(),
  visibleToMembers: z.array(z.string()).optional(),
  editableBy: z.enum(["workspace", "creator_only", "restricted"]).optional(),
  editableByMembers: z.array(z.string()).optional(),
  attachments: z.array(z.object({
    url: z.string(),
    publicId: z.string(),
    resourceType: z.string().optional(),
    originalFilename: z.string().optional()
  })).optional(),
});

const updateIdeaSchema = z.object({
  title: z.string().min(1).max(500).optional(),
  description: z.string().max(5000).nullable().optional(),
  status: ideaStatusEnum.optional(),
  priority: z.enum(["Low", "Medium", "High"]).optional(),
  visibility: z.enum(["workspace", "private", "restricted"]).optional(),
  visibleToMembers: z.array(z.string()).optional(),
  editableBy: z.enum(["workspace", "creator_only", "restricted"]).optional(),
  editableByMembers: z.array(z.string()).optional(),
  attachments: z.array(z.object({
    url: z.string(),
    publicId: z.string(),
    resourceType: z.string().optional(),
    originalFilename: z.string().optional()
  })).optional(),
});

export async function createIdea(data: {
  title: string;
  description?: string;
  content?: string;
  priority?: "Low" | "Medium" | "High";
  status?: string;
  visibility?: "workspace" | "private" | "restricted";
  visibleToMembers?: string[];
  editableBy?: "workspace" | "creator_only" | "restricted";
  editableByMembers?: string[];
  attachments?: { url: string; publicId: string; resourceType?: string; originalFilename?: string; }[];
}) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) {
      throw new Error("Unauthorized");
    }

    const validated = createIdeaSchema.parse(data);

    await dbConnect();
    const userId = session.user.id;

    // Get active workspace
    const { getActiveWorkspaceInfo } = await import('@/actions/workspace.actions');
    const workspaceInfo = await getActiveWorkspaceInfo();
    const activeWorkspace = workspaceInfo?.activeWorkspace;
    if (!activeWorkspace) throw new Error("No active workspace");

    await verifyWorkspaceAccess(activeWorkspace._id.toString(), "member");

    if (validated.attachments && validated.attachments.length > 0) {
      for (const att of validated.attachments) {
        const owned = await verifyPublicIdOwnership(userId, att.publicId);
        if (!owned) {
          throw new Error("Unauthorized attachment reference");
        }
      }
    }

    // Generate unique slug scoped to workspace
    let baseSlug = validated.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)+/g, '');
    if (!baseSlug) baseSlug = 'idea';
    let slug = baseSlug;
    let counter = 1;
    while (await Idea.findOne({ workspaceId: activeWorkspace._id, slug })) {
      slug = `${baseSlug}-${counter}`;
      counter++;
    }

    const visibility = validated.visibility || "workspace";
    const editableBy =
      validated.editableBy || (visibility === "private" ? "creator_only" : "workspace");

    const idea = await Idea.create({
      ...validated,
      userId,
      workspaceId: activeWorkspace._id,
      slug,
      status: validated.status || "Inbox",
      visibility,
      visibleToMembers: validated.visibleToMembers || [],
      editableBy,
      editableByMembers: validated.editableByMembers || [],
    });

    const today = new Date();
    const eod = new Date(today.getFullYear(), today.getMonth(), today.getDate(), 23, 50, 0);
    if (today.getTime() < eod.getTime()) {
      const existing = await Reminder.findOne({
        userId,
        entityType: 'Idea',
        'metadata.isDailySummary': true,
        remindAt: eod
      });
      if (!existing) {
        await Reminder.create({
          userId,
          entityType: 'Idea',
          entityId: idea._id,
          remindAt: eod,
          notificationType: 'push',
          metadata: { isDailySummary: true }
        });
      }
    }

    revalidatePath("/dashboard/ideas");
    revalidatePath("/dashboard");
    return { success: true, idea: JSON.parse(JSON.stringify(idea)) };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } catch (error: any) {
    return { success: false, error: error.message || "Failed to create idea" };
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function getIdeas(filters?: any) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) return { ideas: [] };

    await dbConnect();
    const userId = session.user.id;
    const { getActiveWorkspaceInfo } = await import('@/actions/workspace.actions');
    const workspaceInfo = await getActiveWorkspaceInfo();
    const activeWorkspace = workspaceInfo?.activeWorkspace;
    if (!activeWorkspace) return { ideas: [] };

    const membership = await WorkspaceMembership.findOne({
      workspaceId: activeWorkspace._id,
      userId,
      status: { $ne: "suspended" },
    });
    if (!membership) return { ideas: [] };
    const userRole = membership.role;

    const visibilityFilter = buildVisibilityMongoFilter(userId, userRole);

    let query: Record<string, unknown> = { workspaceId: activeWorkspace._id, ...visibilityFilter };
    
    // If filters are provided, translate them securely using the filterTranslator
    if (filters && Object.keys(filters).length > 0) {
      const { ideaFilterFromDashboardFilters } = await import('@/lib/filterTranslators');
      query = { ...ideaFilterFromDashboardFilters(userId, filters), workspaceId: activeWorkspace._id, ...visibilityFilter };
      delete query.userId;
    }

    const ideas = await Idea.find(query)
      .populate('userId', 'name email avatarUrl avatarPublicId image')
      .sort({ createdAt: -1 })
      .lean();

    const formatted = ideas.map((item) => ({
      ...item,
      canEdit: canUserEditItem({ item, userId, userRole }),
      canManagePermissions: canUserManageItemPermissions({ item, userId, userRole }),
    }));

    return { ideas: JSON.parse(JSON.stringify(formatted)) };
  } catch {
    return { ideas: [] };
  }
}

export async function getIdeaBySlug(slug: string) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) return null;

    await dbConnect();
    const userId = session.user.id;
    const { getActiveWorkspaceInfo } = await import('@/actions/workspace.actions');
    const workspaceInfo = await getActiveWorkspaceInfo();
    const activeWorkspace = workspaceInfo?.activeWorkspace;
    if (!activeWorkspace) return null;

    const membership = await WorkspaceMembership.findOne({
      workspaceId: activeWorkspace._id,
      userId,
      status: { $ne: "suspended" },
    });
    if (!membership) return null;
    const userRole = membership.role;

    const idea = await Idea.findOne({ workspaceId: activeWorkspace._id, slug })
      .populate('userId', 'name email avatarUrl avatarPublicId image')
      .lean() as (IIdea & { canEdit?: boolean; canManagePermissions?: boolean }) | null;
    if (!idea) return null;

    const canView = canUserViewItem({ item: idea, userId, userRole });
    if (!canView) return null;

    idea.canEdit = canUserEditItem({ item: idea, userId, userRole });
    idea.canManagePermissions = canUserManageItemPermissions({ item: idea, userId, userRole });

    return JSON.parse(JSON.stringify(idea));
  } catch {
    return null;
  }
}

export async function updateIdeaStatus(ideaId: string, status: string) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) throw new Error("Unauthorized");
    if (!Types.ObjectId.isValid(ideaId)) throw new Error("Invalid idea ID");

    const parsedStatus = ideaStatusEnum.parse(status);

    await dbConnect();
    const userId = session.user.id;
    const { getActiveWorkspaceInfo } = await import('@/actions/workspace.actions');
    const workspaceInfo = await getActiveWorkspaceInfo();
    const activeWorkspace = workspaceInfo?.activeWorkspace;
    if (!activeWorkspace) throw new Error("No active workspace");

    const { membership } = await verifyWorkspaceAccess(activeWorkspace._id.toString(), "member");
    const userRole = membership.role;

    const idea = await Idea.findOne({ _id: ideaId, workspaceId: activeWorkspace._id });
    if (!idea) throw new Error("Idea not found");

    if (!canUserEditItem({ item: idea, userId, userRole })) {
      throw new Error("Permission denied: You do not have permission to edit this idea");
    }

    idea.status = parsedStatus;
    await idea.save();
    
    revalidatePath("/dashboard/ideas");
    return { success: true };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } catch (error: any) {
    return { success: false, error: error.message };
  }
}

export async function updateIdea(ideaId: string, data: {
  title?: string;
  description?: string;
  status?: string;
  priority?: "Low" | "Medium" | "High";
  visibility?: 'workspace' | 'private' | 'restricted';
  visibleToMembers?: string[];
  editableBy?: 'workspace' | 'creator_only' | 'restricted';
  editableByMembers?: string[];
  attachments?: { url: string; publicId: string; resourceType?: string; originalFilename?: string; }[];
}) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) throw new Error("Unauthorized");
    if (!Types.ObjectId.isValid(ideaId)) throw new Error("Invalid idea ID");

    const validated = updateIdeaSchema.parse(data);

    await dbConnect();
    const userId = session.user.id;
    const { getActiveWorkspaceInfo } = await import('@/actions/workspace.actions');
    const workspaceInfo = await getActiveWorkspaceInfo();
    const activeWorkspace = workspaceInfo?.activeWorkspace;
    if (!activeWorkspace) throw new Error("No active workspace");

    const { membership } = await verifyWorkspaceAccess(activeWorkspace._id.toString(), "member");
    const userRole = membership.role;

    const oldIdea = await Idea.findOne({ _id: ideaId, workspaceId: activeWorkspace._id });
    if (!oldIdea) throw new Error("Idea not found or access denied");

    if (!canUserEditItem({ item: oldIdea, userId, userRole })) {
      throw new Error("Permission denied: You do not have permission to edit this idea");
    }

    if (validated.attachments && validated.attachments.length > 0) {
      for (const att of validated.attachments) {
        const owned = await verifyPublicIdOwnership(userId, att.publicId);
        if (!owned) {
          throw new Error("Unauthorized attachment reference");
        }
      }
    }

    const canManagePermissions = canUserManageItemPermissions({ item: oldIdea, userId, userRole });
    const updateData: Record<string, unknown> = {};
    if (validated.title !== undefined) updateData.title = validated.title;
    if (validated.description !== undefined) updateData.description = validated.description;
    if (validated.status !== undefined) updateData.status = validated.status;
    if (validated.priority !== undefined) updateData.priority = validated.priority;
    if (validated.attachments !== undefined) updateData.attachments = validated.attachments;
    if (canManagePermissions) {
      if (validated.visibility !== undefined) updateData.visibility = validated.visibility;
      if (validated.visibleToMembers !== undefined) updateData.visibleToMembers = validated.visibleToMembers;
      if (validated.editableBy !== undefined) updateData.editableBy = validated.editableBy;
      if (validated.editableByMembers !== undefined) updateData.editableByMembers = validated.editableByMembers;
    }

    const idea = await Idea.findOneAndUpdate(
      { _id: ideaId, workspaceId: activeWorkspace._id },
      { $set: updateData },
      { returnDocument: 'after' }
    );

    if (oldIdea && idea && oldIdea.attachments) {
      interface AttachmentItem { publicId: string; url?: string; resourceType?: string; originalFilename?: string; }
      const newAttIds = new Set((idea.attachments as AttachmentItem[])?.map((a) => a.publicId) || []);
      const removedAtts = (oldIdea.attachments as AttachmentItem[]).filter((a) => !newAttIds.has(a.publicId));
      if (removedAtts.length > 0) deleteAttachments(removedAtts).catch(console.error);
    }

    if (!idea) throw new Error("Idea not found or access denied");

    revalidatePath("/dashboard/ideas");
    return {
      success: true,
      idea: JSON.parse(
        JSON.stringify({
          ...idea.toObject(),
          canEdit: true,
          canManagePermissions,
        })
      ),
    };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } catch (error: any) {
    return { success: false, error: error.message };
  }
}

export async function deleteIdea(ideaId: string) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) throw new Error("Unauthorized");
    if (!Types.ObjectId.isValid(ideaId)) throw new Error("Invalid idea ID");

    await dbConnect();
    const userId = session.user.id;
    const { getActiveWorkspaceInfo } = await import('@/actions/workspace.actions');
    const workspaceInfo = await getActiveWorkspaceInfo();
    const activeWorkspace = workspaceInfo?.activeWorkspace;
    if (!activeWorkspace) throw new Error("No active workspace");

    const { membership } = await verifyWorkspaceAccess(activeWorkspace._id.toString(), "member");
    const userRole = membership.role;

    const idea = await Idea.findOne({ _id: ideaId, workspaceId: activeWorkspace._id });
    if (!idea) throw new Error("Idea not found or access denied");

    if (!canUserEditItem({ item: idea, userId, userRole })) {
      throw new Error("Permission denied: You do not have permission to delete this idea");
    }

    const { moveToTrash } = await import("@/actions/trash.actions");
    await moveToTrash("Idea", ideaId);

    revalidatePath("/dashboard/ideas");
    revalidatePath("/dashboard");
    return { success: true };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } catch (error: any) {
    return { success: false, error: error.message };
  }
}
