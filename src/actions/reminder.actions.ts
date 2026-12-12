"use server";

import dbConnect from "@/lib/db";
import Reminder from "@/models/Reminder";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { revalidatePath } from "next/cache";
import { Types } from "mongoose";
import { z } from "zod";
import { verifyWorkspaceAccess } from "@/lib/workspace";
import { canUserEditItem, canUserViewItem } from "@/lib/itemPermissions";
import WorkspaceMembership from "@/models/WorkspaceMembership";

const reminderEntityEnum = z.enum([
  "Task",
  "Event",
  "Habit",
  "Goal",
  "Subscription",
  "Document",
  "CustomRecord",
  "Routine",
  "Idea",
]);

const createReminderSchema = z.object({
  entityType: reminderEntityEnum,
  entityId: z.string().min(1),
  remindAt: z.string().min(1),
  notificationType: z.enum(["email", "push", "in-app"]).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

async function verifyReminderEntityAccess(
  entityType: string,
  entityId: string,
  userId: string,
  mode: "view" | "edit" = "edit"
): Promise<boolean> {
  if (!Types.ObjectId.isValid(entityId)) return false;

  const checkWorkspaceEntity = async (
    doc: { userId?: unknown; workspaceId?: unknown; visibility?: string; visibleToMembers?: unknown[]; editableBy?: string; editableByMembers?: unknown[] } | null,
    module?: "tasks" | "routines" | "ideas" | "customSections",
    itemRestricted = false
  ) => {
    if (!doc) return false;
    if (doc.workspaceId) {
      try {
        const minRole = mode === "edit" ? "member" : "viewer";
        const permAction = mode === "edit" ? (module === "routines" || module === "customSections" ? "manage" : "edit") : "view";
        const { membership } = await verifyWorkspaceAccess(
          String(doc.workspaceId),
          minRole,
          module,
          module ? permAction : undefined
        );
        if (itemRestricted) {
          return mode === "edit"
            ? canUserEditItem({ item: doc, userId, userRole: membership.role })
            : canUserViewItem({ item: doc, userId, userRole: membership.role });
        }
        return true;
      } catch {
        return false;
      }
    }
    return String(doc.userId || "") === userId;
  };

  if (entityType === "Task") {
    const Task = (await import("@/models/Task")).default;
    const doc = await Task.findById(entityId).setOptions({ includeDeleted: true }).select("userId workspaceId").lean() as { userId?: unknown; workspaceId?: unknown } | null;
    return checkWorkspaceEntity(doc, "tasks");
  }
  if (entityType === "Routine") {
    const Routine = (await import("@/models/Routine")).default;
    const doc = await Routine.findById(entityId).setOptions({ includeDeleted: true }).select("userId workspaceId").lean() as { userId?: unknown; workspaceId?: unknown } | null;
    return checkWorkspaceEntity(doc, "routines");
  }
  if (entityType === "Idea") {
    const Idea = (await import("@/models/Idea")).default;
    const doc = await Idea.findById(entityId).setOptions({ includeDeleted: true }).select("userId workspaceId visibility visibleToMembers editableBy editableByMembers").lean() as { userId?: unknown; workspaceId?: unknown; visibility?: string; visibleToMembers?: unknown[]; editableBy?: string; editableByMembers?: unknown[] } | null;
    return checkWorkspaceEntity(doc, "ideas", true);
  }
  if (entityType === "CustomRecord") {
    const CustomRecord = (await import("@/models/custom/CustomRecord")).default;
    const doc = await CustomRecord.findById(entityId).setOptions({ includeDeleted: true }).select("userId workspaceId").lean() as { userId?: unknown; workspaceId?: unknown } | null;
    return checkWorkspaceEntity(doc, "customSections");
  }
  if (entityType === "Document") {
    const Document = (await import("@/models/Document")).default;
    const doc = await Document.findOne({ _id: entityId, userId }).setOptions({ includeDeleted: true }).select("_id").lean();
    return Boolean(doc);
  }
  return false;
}

export async function createReminder(data: {
  entityType: 'Task' | 'Event' | 'Habit' | 'Goal' | 'Subscription' | 'Document' | 'CustomRecord' | 'Routine' | 'Idea';
  entityId: string;
  remindAt: string;
  notificationType?: 'email' | 'push' | 'in-app';
  metadata?: Record<string, unknown>;
}) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) throw new Error("Unauthorized");
    const validated = createReminderSchema.parse(data);
    const remindAtDate = new Date(validated.remindAt);
    if (Number.isNaN(remindAtDate.getTime())) {
      throw new Error("Invalid reminder date");
    }

    await dbConnect();
    const userId = session.user.id;

    const hasAccess = await verifyReminderEntityAccess(validated.entityType, validated.entityId, userId);
    if (!hasAccess) {
      throw new Error("Entity not found or access denied");
    }

    const reminder = await Reminder.create({
      userId,
      entityType: validated.entityType,
      entityId: validated.entityId,
      remindAt: remindAtDate,
      notificationType: validated.notificationType || 'in-app',
      metadata: validated.metadata
    });

    revalidatePath("/dashboard");
    return { success: true, reminder: JSON.parse(JSON.stringify(reminder)) };
  } catch (error: unknown) {
    const err = error as Error;
    return { success: false, error: err.message };
  }
}

export async function getPendingReminders() {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) return { reminders: [] };

    await dbConnect();
    const userId = session.user.id;

    // Get all pending reminders up to now + 24 hours
    const next24Hours = new Date(Date.now() + 24 * 60 * 60 * 1000);
    const reminders = await Reminder.find({
      userId,
      status: 'pending',
      remindAt: { $lte: next24Hours }
    }).sort({ remindAt: 1 }).lean();

    return { reminders: JSON.parse(JSON.stringify(reminders)) };
  } catch {
    return { reminders: [] };
  }
}

export async function dismissReminder(reminderId: string) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) throw new Error("Unauthorized");
    if (!Types.ObjectId.isValid(reminderId)) throw new Error("Invalid reminder ID");

    await dbConnect();
    const userId = session.user.id;

    await Reminder.findOneAndUpdate({ _id: reminderId, userId }, { status: 'dismissed' });
    
    revalidatePath("/dashboard");
    return { success: true };
  } catch (error: unknown) {
    const err = error as Error;
    return { success: false, error: err.message };
  }
}

export async function deleteRemindersByEntity(entityType: string, entityId: string) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) throw new Error("Unauthorized");
    const parsedType = reminderEntityEnum.parse(entityType);

    await dbConnect();
    const userId = session.user.id;

    const hasAccess = await verifyReminderEntityAccess(parsedType, entityId, userId);
    if (!hasAccess) {
      throw new Error("Entity not found or access denied");
    }

    await Reminder.deleteMany({ entityType: parsedType, entityId });
    return { success: true };
  } catch (error: unknown) {
    const err = error as Error;
    return { success: false, error: err.message };
  }
}

export async function updateReminderTime(entityType: string, entityId: string, remindAt: string) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) throw new Error("Unauthorized");
    const parsedType = reminderEntityEnum.parse(entityType);
    const remindAtDate = new Date(remindAt);
    if (Number.isNaN(remindAtDate.getTime())) {
      throw new Error("Invalid reminder date");
    }

    await dbConnect();
    const userId = session.user.id;

    const hasAccess = await verifyReminderEntityAccess(parsedType, entityId, userId);
    if (!hasAccess) {
      throw new Error("Entity not found or access denied");
    }

    const existing = await Reminder.findOne({ entityType: parsedType, entityId, status: 'pending' });
    if (existing) {
      existing.remindAt = remindAtDate;
      await existing.save();
    } else {
      await Reminder.create({
        userId,
        entityType: parsedType,
        entityId,
        remindAt: remindAtDate,
        notificationType: 'in-app'
      });
    }

    return { success: true };
  } catch (error: unknown) {
    const err = error as Error;
    return { success: false, error: err.message };
  }
}
