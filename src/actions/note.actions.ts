"use server";

import dbConnect from "@/lib/db";
import NoteGroup from "@/models/NoteGroup";
import Note, { INote } from "@/models/Note";
import WorkspaceMembership from "@/models/WorkspaceMembership";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { revalidatePath } from "next/cache";
import { deleteAttachments, verifyPublicIdOwnership } from "@/lib/cloudinary-server";
import { verifyWorkspaceAccess } from "@/lib/workspace";
import { Types } from "mongoose";
import { z } from "zod";
import { canUserViewItem, canUserEditItem, canUserManageItemPermissions, buildVisibilityMongoFilter } from "@/lib/itemPermissions";

const noteGroupCreateSchema = z.object({
  name: z.string().trim().min(1, "Name is required").max(120),
  description: z.string().max(1000).optional(),
  icon: z.string().max(60).optional(),
});

const noteGroupUpdateSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  description: z.string().max(1000).nullable().optional(),
  icon: z.string().max(60).nullable().optional(),
});

const attachmentSchema = z.object({
  url: z.string(),
  publicId: z.string(),
  resourceType: z.string().optional(),
  originalFilename: z.string().optional(),
});

const noteCreateSchema = z.object({
  title: z.string().trim().min(1, "Title is required").max(500),
  date: z.string().optional(),
  content: z.string().max(50000).optional(),
  visibility: z.enum(["workspace", "private", "restricted"]).optional(),
  visibleToMembers: z.array(z.string()).optional(),
  editableBy: z.enum(["workspace", "creator_only", "restricted"]).optional(),
  editableByMembers: z.array(z.string()).optional(),
  customFields: z.array(z.record(z.string(), z.unknown())).optional(),
  attachments: z.array(attachmentSchema).optional(),
});

const noteUpdateSchema = z.object({
  title: z.string().trim().min(1).max(500).optional(),
  date: z.string().nullable().optional(),
  content: z.string().max(50000).nullable().optional(),
  visibility: z.enum(["workspace", "private", "restricted"]).optional(),
  visibleToMembers: z.array(z.string()).optional(),
  editableBy: z.enum(["workspace", "creator_only", "restricted"]).optional(),
  editableByMembers: z.array(z.string()).optional(),
  customFields: z.array(z.record(z.string(), z.unknown())).optional(),
  attachments: z.array(attachmentSchema).optional(),
});

// --- Groups ---

export async function getNoteGroups() {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) return { groups: [] };

    await dbConnect();
    const userId = session.user.id;
    const { getActiveWorkspaceInfo } = await import('@/actions/workspace.actions');
    const workspaceInfo = await getActiveWorkspaceInfo();
    const activeWorkspace = workspaceInfo?.activeWorkspace;
    if (!activeWorkspace) return { groups: [] };

    const { membership } = await verifyWorkspaceAccess(activeWorkspace._id.toString(), "viewer", "notes", "view");
    const visFilter = buildVisibilityMongoFilter(userId, membership.role);

    const groups = await NoteGroup.find({ workspaceId: activeWorkspace._id }).sort({ createdAt: -1 }).lean();
    
    const wsObjId = new Types.ObjectId(activeWorkspace._id.toString());
    const userObjId = new Types.ObjectId(userId);
    const counts = await Note.aggregate([
      { 
        $match: { 
          $and: [
            {
              $or: [
                { workspaceId: wsObjId },
                { userId: userObjId, workspaceId: { $exists: false } }
              ]
            },
            visFilter,
          ]
        } 
      },
      { $group: { _id: "$groupId", count: { $sum: 1 } } }
    ]);
    
    const countMap = new Map(counts.map(c => [c._id.toString(), c.count]));
    
    const groupsWithCounts = groups.map(g => ({
      ...g,
      noteCount: countMap.get(g._id.toString()) || 0
    }));

    return { groups: JSON.parse(JSON.stringify(groupsWithCounts)) };
  } catch {
    return { groups: [] };
  }
}

export async function getNoteGroup(slug: string) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) return { group: null };

    await dbConnect();
    const _userId = session.user.id;
    const { getActiveWorkspaceInfo } = await import('@/actions/workspace.actions');
    const workspaceInfo = await getActiveWorkspaceInfo();
    const activeWorkspace = workspaceInfo?.activeWorkspace;
    if (!activeWorkspace) return { group: null };

    await verifyWorkspaceAccess(activeWorkspace._id.toString(), "viewer", "notes", "view");

    const group = await NoteGroup.findOne({ workspaceId: activeWorkspace._id, slug }).lean();
    return { group: JSON.parse(JSON.stringify(group)) };
  } catch {
    return { group: null };
  }
}

export async function createNoteGroup(data: { name: string; description?: string; icon?: string }) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) throw new Error("Unauthorized");
    const validated = noteGroupCreateSchema.parse(data);

    await dbConnect();
    const userId = session.user.id;
    const { getActiveWorkspaceInfo } = await import('@/actions/workspace.actions');
    const workspaceInfo = await getActiveWorkspaceInfo();
    const activeWorkspace = workspaceInfo?.activeWorkspace;
    if (!activeWorkspace) throw new Error("No active workspace");

    await verifyWorkspaceAccess(activeWorkspace._id.toString(), "member");

    const baseSlug = validated.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '') || 'untitled';
    let slug = baseSlug;
    let counter = 1;
    while (await NoteGroup.findOne({ workspaceId: activeWorkspace._id, slug })) {
      slug = `${baseSlug}-${counter}`;
      counter++;
    }

    const group = await NoteGroup.create({
      name: validated.name,
      description: validated.description,
      icon: validated.icon,
      slug,
      userId,
      workspaceId: activeWorkspace._id,
    });
    revalidatePath("/dashboard/notes");
    return { success: true, group: JSON.parse(JSON.stringify(group)) };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } catch (error: any) {
    return { success: false, error: error.message };
  }
}

export async function updateNoteGroup(groupId: string, data: { name?: string; description?: string; icon?: string }) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) throw new Error("Unauthorized");
    if (!Types.ObjectId.isValid(groupId)) throw new Error("Invalid group ID");
    const validated = noteGroupUpdateSchema.parse(data);

    await dbConnect();
    const { getActiveWorkspaceInfo } = await import('@/actions/workspace.actions');
    const workspaceInfo = await getActiveWorkspaceInfo();
    const activeWorkspace = workspaceInfo?.activeWorkspace;
    if (!activeWorkspace) throw new Error("No active workspace");

    await verifyWorkspaceAccess(activeWorkspace._id.toString(), "member");

    const group = await NoteGroup.findOneAndUpdate(
      { _id: groupId, workspaceId: activeWorkspace._id },
      { $set: validated },
      { returnDocument: 'after' }
    );
    if (!group) throw new Error("Not found");
    revalidatePath("/dashboard/notes");
    return { success: true, group: JSON.parse(JSON.stringify(group)) };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } catch (error: any) {
    return { success: false, error: error.message };
  }
}

export async function deleteNoteGroup(groupId: string) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) throw new Error("Unauthorized");
    if (!Types.ObjectId.isValid(groupId)) throw new Error("Invalid group ID");
    await dbConnect();
    const { getActiveWorkspaceInfo } = await import('@/actions/workspace.actions');
    const workspaceInfo = await getActiveWorkspaceInfo();
    const activeWorkspace = workspaceInfo?.activeWorkspace;
    if (!activeWorkspace) throw new Error("No active workspace");

    await verifyWorkspaceAccess(activeWorkspace._id.toString(), "member");

    const { moveToTrash } = await import("@/actions/trash.actions");
    await moveToTrash("NoteGroup", groupId);

    revalidatePath("/dashboard/notes");
    return { success: true };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } catch (error: any) {
    return { success: false, error: error.message };
  }
}

// --- Notes ---

export async function getNotes(groupId: string) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) return { notes: [] };

    await dbConnect();
    const userId = session.user.id;
    const { getActiveWorkspaceInfo } = await import('@/actions/workspace.actions');
    const workspaceInfo = await getActiveWorkspaceInfo();
    const activeWorkspace = workspaceInfo?.activeWorkspace;
    if (!activeWorkspace) return { notes: [] };

    const membership = await WorkspaceMembership.findOne({
      workspaceId: activeWorkspace._id,
      userId,
      status: { $ne: "suspended" },
    });
    if (!membership) return { notes: [] };
    const userRole = membership.role;

    const visibilityFilter = buildVisibilityMongoFilter(userId, userRole);
    const notes = await Note.find({
      groupId,
      workspaceId: activeWorkspace._id,
      ...visibilityFilter,
    })
      .populate('userId', 'name email avatarUrl avatarPublicId image')
      .sort({ createdAt: -1 })
      .lean();

    const formatted = notes.map((n) => ({
      ...n,
      canEdit: canUserEditItem({ item: n, userId, userRole }),
      canManagePermissions: canUserManageItemPermissions({ item: n, userId, userRole }),
    }));

    return { notes: JSON.parse(JSON.stringify(formatted)) };
  } catch {
    return { notes: [] };
  }
}

export async function getNote(groupId: string, slug: string) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) return { note: null };

    await dbConnect();
    const userId = session.user.id;
    const { getActiveWorkspaceInfo } = await import('@/actions/workspace.actions');
    const workspaceInfo = await getActiveWorkspaceInfo();
    const activeWorkspace = workspaceInfo?.activeWorkspace;
    if (!activeWorkspace) return { note: null };

    const membership = await WorkspaceMembership.findOne({
      workspaceId: activeWorkspace._id,
      userId,
      status: { $ne: "suspended" },
    });
    if (!membership) return { note: null };
    const userRole = membership.role;

    const note = await Note.findOne({ groupId, slug, workspaceId: activeWorkspace._id })
      .populate('userId', 'name email avatarUrl avatarPublicId image')
      .lean() as (INote & { canEdit?: boolean; canManagePermissions?: boolean }) | null;
    if (!note) return { note: null };

    const canView = canUserViewItem({ item: note, userId, userRole });
    if (!canView) {
      return { note: null, error: "Access denied" };
    }

    note.canEdit = canUserEditItem({ item: note, userId, userRole });
    note.canManagePermissions = canUserManageItemPermissions({ item: note, userId, userRole });

    return { note: JSON.parse(JSON.stringify(note)) };
  } catch {
    return { note: null };
  }
}

export async function createNote(groupId: string, data: {
  title: string;
  date?: string;
  content?: string;
  visibility?: 'workspace' | 'private' | 'restricted';
  visibleToMembers?: string[];
  editableBy?: 'workspace' | 'creator_only' | 'restricted';
  editableByMembers?: string[];
  customFields?: Array<Record<string, unknown>>;
  attachments?: { url: string; publicId: string; resourceType?: string; originalFilename?: string; }[];
}) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) throw new Error("Unauthorized");
    if (!Types.ObjectId.isValid(groupId)) throw new Error("Invalid group ID");

    const validated = noteCreateSchema.parse(data);

    await dbConnect();
    const userId = session.user.id;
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

    const group = await NoteGroup.findOne({ _id: groupId, workspaceId: activeWorkspace._id });
    if (!group) throw new Error("Unauthorized or Group not found");

    const baseSlug = validated.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '') || 'untitled';
    let slug = baseSlug;
    let counter = 1;
    while (await Note.findOne({ groupId, workspaceId: activeWorkspace._id, slug })) {
      slug = `${baseSlug}-${counter}`;
      counter++;
    }

    const visibility = validated.visibility || "workspace";
    const editableBy =
      validated.editableBy || (visibility === "private" ? "creator_only" : "workspace");

    const note = await Note.create({
      title: validated.title,
      date: validated.date,
      content: validated.content,
      visibility,
      visibleToMembers: validated.visibleToMembers || [],
      editableBy,
      editableByMembers: validated.editableByMembers || [],
      customFields: validated.customFields,
      attachments: validated.attachments,
      slug,
      groupId,
      userId,
      workspaceId: activeWorkspace._id
    });

    revalidatePath(`/dashboard/notes/${group.slug}`);
    return { success: true, note: JSON.parse(JSON.stringify({ ...note.toObject(), canEdit: true })) };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } catch (error: any) {
    return { success: false, error: error.message };
  }
}

export async function updateNote(noteId: string, data: {
  title?: string;
  date?: string;
  content?: string;
  visibility?: 'workspace' | 'private' | 'restricted';
  visibleToMembers?: string[];
  editableBy?: 'workspace' | 'creator_only' | 'restricted';
  editableByMembers?: string[];
  customFields?: Array<Record<string, unknown>>;
  attachments?: { url: string; publicId: string; resourceType?: string; originalFilename?: string; }[];
}) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) throw new Error("Unauthorized");
    if (!Types.ObjectId.isValid(noteId)) throw new Error("Invalid note ID");

    const validated = noteUpdateSchema.parse(data);

    await dbConnect();
    const userId = session.user.id;
    const { getActiveWorkspaceInfo } = await import('@/actions/workspace.actions');
    const workspaceInfo = await getActiveWorkspaceInfo();
    const activeWorkspace = workspaceInfo?.activeWorkspace;
    if (!activeWorkspace) throw new Error("No active workspace");

    const { membership } = await verifyWorkspaceAccess(activeWorkspace._id.toString(), "member");

    const oldNote = await Note.findOne({ _id: noteId, workspaceId: activeWorkspace._id });
    if (!oldNote) throw new Error("Record not found or unauthorized");

    const userRole = membership.role;

    const canEdit = canUserEditItem({ item: oldNote, userId, userRole });
    if (!canEdit) {
      return { success: false, error: "You do not have permission to edit this note" };
    }

    if (validated.attachments && validated.attachments.length > 0) {
      for (const att of validated.attachments) {
        const owned = await verifyPublicIdOwnership(userId, att.publicId);
        if (!owned) {
          return { success: false, error: "Unauthorized attachment reference" };
        }
      }
    }

    const canManagePermissions = canUserManageItemPermissions({ item: oldNote, userId, userRole });
    const updateData: Record<string, unknown> = {};
    if (validated.title !== undefined) updateData.title = validated.title;
    if (validated.date !== undefined) updateData.date = validated.date;
    if (validated.content !== undefined) updateData.content = validated.content;
    if (validated.customFields !== undefined) updateData.customFields = validated.customFields;
    if (validated.attachments !== undefined) updateData.attachments = validated.attachments;
    if (canManagePermissions) {
      if (validated.visibility !== undefined) updateData.visibility = validated.visibility;
      if (validated.visibleToMembers !== undefined) updateData.visibleToMembers = validated.visibleToMembers;
      if (validated.editableBy !== undefined) updateData.editableBy = validated.editableBy;
      if (validated.editableByMembers !== undefined) updateData.editableByMembers = validated.editableByMembers;
    }

    const note = await Note.findOneAndUpdate(
      { _id: noteId, workspaceId: activeWorkspace._id },
      { $set: updateData },
      { returnDocument: 'after' }
    ).populate('groupId');

    if (!note) throw new Error("Record not found or unauthorized");

    if (oldNote && note && oldNote.attachments) {
      interface AttachmentItem { publicId: string; url?: string; resourceType?: string; originalFilename?: string; }
      const newAttIds = new Set((note.attachments as AttachmentItem[])?.map((a) => a.publicId) || []);
      const removedAtts = (oldNote.attachments as AttachmentItem[]).filter((a) => !newAttIds.has(a.publicId));
      if (removedAtts.length > 0) deleteAttachments(removedAtts).catch(console.error);
    }

    revalidatePath(`/dashboard/notes`);
    return {
      success: true,
      note: JSON.parse(
        JSON.stringify({
          ...note.toObject(),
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

export async function deleteNote(noteId: string) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) throw new Error("Unauthorized");
    if (!Types.ObjectId.isValid(noteId)) throw new Error("Invalid note ID");

    await dbConnect();
    const userId = session.user.id;
    const { getActiveWorkspaceInfo } = await import('@/actions/workspace.actions');
    const workspaceInfo = await getActiveWorkspaceInfo();
    const activeWorkspace = workspaceInfo?.activeWorkspace;
    if (!activeWorkspace) throw new Error("No active workspace");

    const { membership } = await verifyWorkspaceAccess(activeWorkspace._id.toString(), "member");

    const note = await Note.findOne({ _id: noteId, workspaceId: activeWorkspace._id });
    if (!note) throw new Error("Record not found or unauthorized");

    const userRole = membership.role;

    const canEdit = canUserEditItem({ item: note, userId, userRole });
    if (!canEdit) {
      return { success: false, error: "You do not have permission to delete this note" };
    }

    const { moveToTrash } = await import("@/actions/trash.actions");
    await moveToTrash("Note", noteId);

    revalidatePath(`/dashboard/notes`);
    return { success: true };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } catch (error: any) {
    return { success: false, error: error.message };
  }
}


