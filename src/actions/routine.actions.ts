"use server";

import dbConnect from "@/lib/db";
import Routine from "@/models/Routine";
import RoutineHistory from "@/models/RoutineHistory";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import Reminder from "@/models/Reminder";
import { revalidatePath } from "next/cache";
import { deleteRemindersByEntity } from "./reminder.actions";
import { verifyWorkspaceAccess } from "@/lib/workspace";
import { Types } from "mongoose";
import { z } from "zod";

const routineStepSchema = z.object({
  title: z.string().trim().min(1).max(200),
  durationMinutes: z.number().finite().min(0).max(1440).optional(),
  startTime: z.string().max(20).optional(),
  endTime: z.string().max(20).optional(),
  isCompleted: z.boolean().optional(),
  remindAtStart: z.boolean().optional(),
  remindAtEnd: z.boolean().optional(),
});

const createRoutineSchema = z.object({
  name: z.string().trim().min(1, "Name is required").max(200),
  description: z.string().max(2000).optional(),
  startDate: z.union([z.string(), z.date()]).optional(),
  startTime: z.string().max(20).optional(),
  endTime: z.string().max(20).optional(),
  reminderTime: z.union([z.string(), z.date()]).nullable().optional(),
  recurrence: z.string().max(50).optional(),
  schedule: z.array(z.string().max(50)).optional(),
  items: z.array(routineStepSchema).max(100).optional(),
});

const updateRoutineSchema = createRoutineSchema.partial();

export async function getRoutines() {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) return { routines: [] };

    await dbConnect();
    const { getActiveWorkspaceInfo } = await import('@/actions/workspace.actions');
    const workspaceInfo = await getActiveWorkspaceInfo();
    const activeWorkspace = workspaceInfo?.activeWorkspace;
    if (!activeWorkspace) return { routines: [] };

    await verifyWorkspaceAccess(activeWorkspace._id.toString(), "viewer", "routines", "view");

    const routines = await Routine.find({ workspaceId: activeWorkspace._id }).sort({ createdAt: -1 }).lean();

    const routineIds = routines.map((r) => r._id);
    const reminders = await Reminder.find({ entityType: 'Routine', entityId: { $in: routineIds }, status: 'pending' }).lean();
    const reminderMap = new Map();
    reminders.forEach((r: { entityId: { toString(): string } }) => reminderMap.set(r.entityId.toString(), r));
    routines.forEach((r: { _id: { toString(): string }; reminder?: unknown }) => {
      r.reminder = reminderMap.get(r._id.toString()) || null;
    });

    return { routines: JSON.parse(JSON.stringify(routines)) };
  } catch {
    return { routines: [] };
  }
}

export interface RoutineStepItem {
  title: string;
  durationMinutes?: number;
  startTime?: string;
  endTime?: string;
  isCompleted?: boolean;
  remindAtStart?: boolean;
  remindAtEnd?: boolean;
}

export interface RoutineInput {
  name: string;
  description?: string;
  startDate?: string | Date;
  startTime?: string;
  endTime?: string;
  reminderTime?: string | Date | null;
  recurrence?: string;
  schedule?: string[];
  items?: RoutineStepItem[];
  [key: string]: unknown;
}

export async function createRoutine(data: RoutineInput) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) throw new Error("Unauthorized");
    const validated = createRoutineSchema.parse(data);

    await dbConnect();
    const userId = session.user.id;
    const { getActiveWorkspaceInfo } = await import('@/actions/workspace.actions');
    const workspaceInfo = await getActiveWorkspaceInfo();
    const activeWorkspace = workspaceInfo?.activeWorkspace;
    if (!activeWorkspace) throw new Error("No active workspace");

    await verifyWorkspaceAccess(activeWorkspace._id.toString(), "member", "routines", "manage");

    const parsedStartDate = validated.startDate ? new Date(validated.startDate) : undefined;
    if (parsedStartDate && Number.isNaN(parsedStartDate.getTime())) {
      throw new Error("Invalid start date");
    }

    const routine = await Routine.create({
      name: validated.name,
      description: validated.description,
      startDate: parsedStartDate,
      startTime: validated.startTime,
      endTime: validated.endTime,
      recurrence: validated.recurrence,
      schedule: validated.schedule,
      items: validated.items,
      userId,
      workspaceId: activeWorkspace._id,
    });

    const now = new Date();
    const baseDate = parsedStartDate || now;
    let tickTime;
    
    if (validated.reminderTime) {
      tickTime = new Date(validated.reminderTime);
      if (Number.isNaN(tickTime.getTime())) throw new Error("Invalid reminder time");
    } else if (validated.startTime) {
      const [h, m] = validated.startTime.split(':').map(Number);
      tickTime = new Date(baseDate);
      tickTime.setHours(h, m, 0, 0);
      if (tickTime < now) tickTime.setDate(tickTime.getDate() + 1);
    } else {
      tickTime = new Date(baseDate);
      tickTime.setHours(0, 0, 0, 0);
      if (tickTime < now) tickTime.setDate(tickTime.getDate() + 1);
    }

    await Reminder.create({
      userId,
      entityType: 'Routine',
      entityId: routine._id.toString(),
      remindAt: tickTime,
      notificationType: 'in-app',
      metadata: { isMainReminder: true, skipNotification: !validated.reminderTime }
    });

    // Schedule step reminders
    if (parsedStartDate && validated.items) {
      const baseDateStr = parsedStartDate.toISOString().split('T')[0];
      for (let i = 0; i < validated.items.length; i++) {
        const item = validated.items[i];
        if (item.remindAtStart && item.startTime) {
          const dt = new Date(`${baseDateStr}T${item.startTime}:00`);
          if (!isNaN(dt.getTime())) {
            await Reminder.create({
              userId,
              entityType: 'Routine',
              entityId: routine._id.toString(),
              remindAt: dt,
              notificationType: 'in-app',
              metadata: { isStepReminder: true, stepIndex: i, type: 'start', title: item.title }
            });
          }
        }
        if (item.remindAtEnd && item.endTime) {
          const dt = new Date(`${baseDateStr}T${item.endTime}:00`);
          if (!isNaN(dt.getTime())) {
            await Reminder.create({
              userId,
              entityType: 'Routine',
              entityId: routine._id.toString(),
              remindAt: dt,
              notificationType: 'in-app',
              metadata: { isStepReminder: true, stepIndex: i, type: 'end', title: item.title }
            });
          }
        }
      }
    }
    
    const routineObj = routine.toObject();
    const reminder = await Reminder.findOne({ entityType: 'Routine', entityId: routine._id.toString(), status: 'pending', 'metadata.isMainReminder': true }).lean();
    routineObj.reminder = reminder || null;

    revalidatePath("/dashboard/routines");
    revalidatePath("/dashboard/today");
    return { success: true, routine: JSON.parse(JSON.stringify(routineObj)) };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } catch (error: any) {
    return { success: false, error: error.message };
  }
}

export async function updateRoutine(id: string, data: Partial<RoutineInput>) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) throw new Error("Unauthorized");
    if (!Types.ObjectId.isValid(id)) throw new Error("Invalid routine ID");

    const validated = updateRoutineSchema.parse(data);

    await dbConnect();
    const userId = session.user.id;
    const { getActiveWorkspaceInfo } = await import('@/actions/workspace.actions');
    const workspaceInfo = await getActiveWorkspaceInfo();
    const activeWorkspace = workspaceInfo?.activeWorkspace;
    if (!activeWorkspace) throw new Error("No active workspace");

    await verifyWorkspaceAccess(activeWorkspace._id.toString(), "member", "routines", "manage");

    const updateData: Record<string, unknown> = {};
    if (validated.name !== undefined) updateData.name = validated.name;
    if (validated.description !== undefined) updateData.description = validated.description;
    if (validated.startTime !== undefined) updateData.startTime = validated.startTime;
    if (validated.endTime !== undefined) updateData.endTime = validated.endTime;
    if (validated.recurrence !== undefined) updateData.recurrence = validated.recurrence;
    if (validated.schedule !== undefined) updateData.schedule = validated.schedule;
    if (validated.items !== undefined) updateData.items = validated.items;

    let parsedStartDate: Date | undefined;
    if (validated.startDate) {
      parsedStartDate = new Date(validated.startDate);
      if (Number.isNaN(parsedStartDate.getTime())) throw new Error("Invalid start date");
      updateData.startDate = parsedStartDate;
    }

    const routine = await Routine.findOneAndUpdate(
      { _id: id, workspaceId: activeWorkspace._id },
      { $set: updateData },
      { returnDocument: 'after' }
    );
    if (!routine) throw new Error("Routine not found or access denied");
    
    await Reminder.deleteMany({ entityType: 'Routine', entityId: routine._id.toString(), status: 'pending' });

    const now = new Date();
    const baseDate = parsedStartDate || now;
    let tickTime;
    
    if (validated.reminderTime) {
      tickTime = new Date(validated.reminderTime);
      if (Number.isNaN(tickTime.getTime())) throw new Error("Invalid reminder time");
    } else if (validated.startTime) {
      const [h, m] = validated.startTime.split(':').map(Number);
      tickTime = new Date(baseDate);
      tickTime.setHours(h, m, 0, 0);
      if (tickTime < now) tickTime.setDate(tickTime.getDate() + 1);
    } else {
      tickTime = new Date(baseDate);
      tickTime.setHours(0, 0, 0, 0);
      if (tickTime < now) tickTime.setDate(tickTime.getDate() + 1);
    }

    await Reminder.create({
      userId,
      entityType: 'Routine',
      entityId: routine._id.toString(),
      remindAt: tickTime,
      notificationType: 'in-app',
      metadata: { isMainReminder: true, skipNotification: !validated.reminderTime }
    });
    
    if (parsedStartDate && validated.items) {
      const baseDateStr = parsedStartDate.toISOString().split('T')[0];
      for (let i = 0; i < validated.items.length; i++) {
        const item = validated.items[i];
        if (item.remindAtStart && item.startTime) {
          const dt = new Date(`${baseDateStr}T${item.startTime}:00`);
          if (!isNaN(dt.getTime())) {
            await Reminder.create({
              userId,
              entityType: 'Routine',
              entityId: routine._id.toString(),
              remindAt: dt,
              notificationType: 'in-app',
              metadata: { isStepReminder: true, stepIndex: i, type: 'start', title: item.title }
            });
          }
        }
        if (item.remindAtEnd && item.endTime) {
          const dt = new Date(`${baseDateStr}T${item.endTime}:00`);
          if (!isNaN(dt.getTime())) {
            await Reminder.create({
              userId,
              entityType: 'Routine',
              entityId: routine._id.toString(),
              remindAt: dt,
              notificationType: 'in-app',
              metadata: { isStepReminder: true, stepIndex: i, type: 'end', title: item.title }
            });
          }
        }
      }
    }

    const routineObj = routine.toObject();
    const reminder = await Reminder.findOne({ entityType: 'Routine', entityId: routine._id.toString(), status: 'pending', 'metadata.isMainReminder': true }).lean();
    routineObj.reminder = reminder || null;
    
    revalidatePath("/dashboard/routines");
    revalidatePath("/dashboard/today");
    return { success: true, routine: JSON.parse(JSON.stringify(routineObj)) };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } catch (error: any) {
    return { success: false, error: error.message };
  }
}

export async function toggleRoutineItem(routineId: string, itemIndex: number, isCompleted: boolean) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) throw new Error("Unauthorized");
    if (!Types.ObjectId.isValid(routineId)) throw new Error("Invalid routine ID");

    await dbConnect();
    const userId = session.user.id;
    const { getActiveWorkspaceInfo } = await import('@/actions/workspace.actions');
    const workspaceInfo = await getActiveWorkspaceInfo();
    const activeWorkspace = workspaceInfo?.activeWorkspace;
    if (!activeWorkspace) throw new Error("No active workspace");

    await verifyWorkspaceAccess(activeWorkspace._id.toString(), "member", "routines", "manage");

    const routine = await Routine.findOne({ _id: routineId, workspaceId: activeWorkspace._id });
    if (!routine) throw new Error("Routine not found");

    if (routine.items && routine.items[itemIndex]) {
      routine.items[itemIndex].isCompleted = Boolean(isCompleted);
      await routine.save();
      await _syncRoutineHistory(routine, userId);
    }
    const routineObj = routine.toObject();
    const reminder = await Reminder.findOne({ entityType: 'Routine', entityId: routine._id.toString(), status: 'pending', 'metadata.isMainReminder': true }).lean();
    routineObj.reminder = reminder || null;
    
    revalidatePath("/dashboard/routines");
    revalidatePath("/dashboard/today");
    return { success: true, routine: JSON.parse(JSON.stringify(routineObj)) };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } catch (error: any) {
    return { success: false, error: error.message };
  }
}

export async function deleteRoutine(id: string) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) throw new Error("Unauthorized");
    if (!Types.ObjectId.isValid(id)) throw new Error("Invalid routine ID");

    await dbConnect();
    const { getActiveWorkspaceInfo } = await import('@/actions/workspace.actions');
    const workspaceInfo = await getActiveWorkspaceInfo();
    const activeWorkspace = workspaceInfo?.activeWorkspace;
    if (!activeWorkspace) throw new Error("No active workspace");

    await verifyWorkspaceAccess(activeWorkspace._id.toString(), "member", "routines", "manage");

    const { moveToTrash } = await import("@/actions/trash.actions");
    await moveToTrash("Routine", id);
    
    // Delete associated reminders
    await deleteRemindersByEntity('Routine', id);
    
    revalidatePath("/dashboard/routines");
    revalidatePath("/dashboard/today");
    return { success: true };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } catch (error: any) {
    return { success: false, error: error.message };
  }
}

export async function getRoutineHistory(routineId: string) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) return { history: [] };
    if (!Types.ObjectId.isValid(routineId)) return { history: [] };
    await dbConnect();
    const { getActiveWorkspaceInfo } = await import('@/actions/workspace.actions');
    const workspaceInfo = await getActiveWorkspaceInfo();
    const activeWorkspace = workspaceInfo?.activeWorkspace;
    if (!activeWorkspace) return { history: [] };

    await verifyWorkspaceAccess(activeWorkspace._id.toString(), "viewer", "routines", "view");

    // Verify routine belongs to the active workspace
    const routine = await Routine.findOne({ _id: routineId, workspaceId: activeWorkspace._id });
    if (!routine) return { history: [] };

    // Fetch history for the routine, disregarding the actor's userId
    const history = await RoutineHistory.find({ routineId }).sort({ occurrenceDate: -1 }).lean();
    return { history: JSON.parse(JSON.stringify(history)) };
  } catch {
    return { history: [] };
  }
}





async function _syncRoutineHistory(
  routine: {
    _id: unknown;
    workspaceId?: unknown;
    name: string;
    startTime?: string | null;
    items?: Array<{ title: string; isCompleted?: boolean }>;
  },
  userId: string
) {
  try {
    const startOfDay = new Date();
    startOfDay.setUTCHours(0, 0, 0, 0);

    const allCompleted =
      routine.items &&
      routine.items.length > 0 &&
      routine.items.every((i: { isCompleted?: boolean }) => i.isCompleted);
    const status = allCompleted ? "Completed" : "Scheduled";

    await RoutineHistory.findOneAndUpdate(
      { routineId: routine._id, occurrenceDate: startOfDay },
      {
        $set: {
          userId,
          workspaceId: routine.workspaceId || null,
          routineName: routine.name,
          scheduledTime: routine.startTime || null,
          status,
          completedAt: allCompleted ? new Date() : null,
          items: routine.items
            ? routine.items.map((i: { title: string; isCompleted?: boolean }) => ({
                title: i.title,
                isCompleted: i.isCompleted,
              }))
            : [],
          timestamp: new Date(),
        },
      },
      { upsert: true }
    );
  } catch (error) {
    console.error("Failed to sync routine history:", error);
  }
}


export async function getRoutineById(id: string) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) return null;
    if (!Types.ObjectId.isValid(id)) return null;
    await dbConnect();
    const { getActiveWorkspaceInfo } = await import('@/actions/workspace.actions');
    const workspaceInfo = await getActiveWorkspaceInfo();
    const activeWorkspace = workspaceInfo?.activeWorkspace;
    if (!activeWorkspace) return null;

    await verifyWorkspaceAccess(activeWorkspace._id.toString(), "viewer", "routines", "view");

    const routine = await Routine.findOne({ _id: id, workspaceId: activeWorkspace._id }).lean();
    if (!routine) return null;
    return JSON.parse(JSON.stringify(routine));
  } catch {
    return null;
  }
}
export async function getRoutineStats(routineId: string) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) return null;
    if (!Types.ObjectId.isValid(routineId)) return null;
    await dbConnect();
    const { getActiveWorkspaceInfo } = await import('@/actions/workspace.actions');
    const workspaceInfo = await getActiveWorkspaceInfo();
    const activeWorkspace = workspaceInfo?.activeWorkspace;
    if (!activeWorkspace) return null;

    await verifyWorkspaceAccess(activeWorkspace._id.toString(), "viewer", "routines", "view");

    // Verify routine belongs to active workspace first
    const routine = await Routine.findOne({ _id: routineId, workspaceId: activeWorkspace._id });
    if (!routine) return null;

    // Fetch history regardless of userId as per Phase 1.1 docs
    const history = await RoutineHistory.find({ routineId }).sort({ occurrenceDate: 1 }).lean();
    
    interface RoutineHistoryDoc { status: string; occurrenceDate: Date | string; [key: string]: unknown; }
    const dedupMap = new Map<string, RoutineHistoryDoc>();
    for (const h of history as unknown as RoutineHistoryDoc[]) {
      const dayKey = new Date(h.occurrenceDate).toISOString().slice(0, 10);
      dedupMap.set(dayKey, h);
    }
    const typedHistory = Array.from(dedupMap.values());
    const total = typedHistory.length;
    const completed = typedHistory.filter((h) => h.status === "Completed").length;
    const missed = typedHistory.filter((h) => h.status === "Missed").length;
    const pending = typedHistory.filter((h) => h.status === "Scheduled").length;
    const completionRate = total > 0 ? Math.round((completed / total) * 100) : 0;

    let currentStreak = 0;
    let bestStreak = 0;
    let tempStreak = 0;
    const sortedCompleted = typedHistory.filter((h) => h.status === "Completed").sort((a, b) => new Date(a.occurrenceDate).getTime() - new Date(b.occurrenceDate).getTime());
    
    for (let i = 0; i < sortedCompleted.length; i++) {
      if (i === 0) {
        tempStreak = 1;
      } else {
        const prev = new Date(sortedCompleted[i - 1].occurrenceDate);
        const curr = new Date(sortedCompleted[i].occurrenceDate);
        const diffDays = Math.round((curr.getTime() - prev.getTime()) / (1000 * 60 * 60 * 24));
        if (diffDays <= 1) {
          tempStreak++;
        } else {
          tempStreak = 1;
        }
      }
      if (tempStreak > bestStreak) bestStreak = tempStreak;
    }
    
    if (sortedCompleted.length > 0) {
      const lastDate = new Date(sortedCompleted[sortedCompleted.length - 1].occurrenceDate);
      const today = new Date();
      today.setUTCHours(0, 0, 0, 0);
      const yesterday = new Date(today);
      yesterday.setDate(yesterday.getDate() - 1);
      const lastDateNorm = new Date(lastDate);
      lastDateNorm.setUTCHours(0, 0, 0, 0);
      
      if (lastDateNorm.getTime() >= yesterday.getTime()) {
        currentStreak = tempStreak;
      }
    }

    const lastCompleted = typedHistory.filter((h) => h.status === "Completed").slice(-1)[0] || null;
    const nextScheduled = typedHistory.find((h) => h.status === "Scheduled") || null;

    return {
      total,
      completed,
      missed,
      pending,
      completionRate,
      currentStreak,
      bestStreak,
      lastCompleted: lastCompleted ? JSON.parse(JSON.stringify(lastCompleted)) : null,
      nextScheduled: nextScheduled ? JSON.parse(JSON.stringify(nextScheduled)) : null,
    };
  } catch {
    return null;
  }
}


