"use server";

import dbConnect from "@/lib/db";
import Task from "@/models/Task";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { revalidatePath } from "next/cache";
import Reminder from "@/models/Reminder";
import TaskHistory from "@/models/TaskHistory";
import { z } from "zod";
import { createReminder, updateReminderTime, deleteRemindersByEntity } from "./reminder.actions";
import { deleteAttachments, verifyPublicIdOwnership } from "@/lib/cloudinary-server";
import { verifyWorkspaceAccess } from "@/lib/workspace";
import { Types } from "mongoose";
import { Notification } from "@/models/Notification";
import User from "@/models/User";

const taskStatusEnum = z.enum(["Inbox", "Planned", "In Progress", "Completed", "Cancelled", "Backlog", "To Do", "In Review", "Done", "Blocked", "Problem/Error"]);

const createTaskSchema = z.object({
  title: z.string().min(1, "Title is required").max(500),
  description: z.string().max(5000).optional(),
  notes: z.string().max(10000).optional(),
  status: taskStatusEnum.optional(),
  priority: z.enum(["Low", "Medium", "High", "Urgent"]).optional(),
  dueDate: z.string().optional(),
  dueTime: z.string().optional(),
  startDate: z.string().optional(),
  startTime: z.string().optional(),
  recurringSchedule: z.string().optional(),
  tags: z.array(z.string()).optional(),
  reminderTime: z.string().optional(),
  assigneeId: z.string().optional(),
  attachments: z.array(z.object({
    url: z.string(),
    publicId: z.string(),
    resourceType: z.string().optional(),
    originalFilename: z.string().optional()
  })).optional(),
});

const updateTaskSchema = z.object({
  title: z.string().min(1).max(500).optional(),
  description: z.string().max(5000).nullable().optional(),
  notes: z.string().max(10000).nullable().optional(),
  status: taskStatusEnum.optional(),
  priority: z.enum(["Low", "Medium", "High", "Urgent"]).optional(),
  dueDate: z.string().nullable().optional(),
  dueTime: z.string().nullable().optional(),
  startDate: z.string().nullable().optional(),
  startTime: z.string().nullable().optional(),
  recurringSchedule: z.string().nullable().optional(),
  tags: z.array(z.string()).optional(),
  reminderTime: z.string().nullable().optional(),
  assigneeId: z.string().nullable().optional(),
  attachments: z.array(z.object({
    url: z.string(),
    publicId: z.string(),
    resourceType: z.string().optional(),
    originalFilename: z.string().optional()
  })).optional(),
});

export async function createTask(data: z.infer<typeof createTaskSchema>) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) {
      throw new Error("Unauthorized");
    }

    const validated = createTaskSchema.parse(data);
    await dbConnect();
    const userId = session.user.id;

    // Get active workspace
    const { getActiveWorkspaceInfo } = await import('@/actions/workspace.actions');
    const workspaceInfo = await getActiveWorkspaceInfo();
    const activeWorkspace = workspaceInfo?.activeWorkspace;
    if (!activeWorkspace) throw new Error("No active workspace");

    await verifyWorkspaceAccess(activeWorkspace._id.toString(), "member", "tasks", "create");

    if (validated.attachments && validated.attachments.length > 0) {
      for (const att of validated.attachments) {
        const owned = await verifyPublicIdOwnership(userId, att.publicId);
        if (!owned) {
          throw new Error("Unauthorized attachment reference");
        }
      }
    }

    if (validated.assigneeId) {
      if (!Types.ObjectId.isValid(validated.assigneeId)) {
        throw new Error("Invalid assignee ID");
      }
      if (validated.assigneeId !== userId) {
        if (activeWorkspace.type !== "team") {
          throw new Error("Cannot assign personal workspace tasks to another user");
        }
        await verifyWorkspaceAccess(activeWorkspace._id.toString(), "member", "tasks", "assign");
        const WorkspaceMembership = (await import("@/models/WorkspaceMembership")).default;
        const isMember = await WorkspaceMembership.exists({
          workspaceId: activeWorkspace._id,
          userId: validated.assigneeId,
          status: { $ne: "suspended" }
        });
        if (!isMember) {
          throw new Error("Assignee is not an active member of this workspace");
        }
      }
    }

    const parsedDueDate = validated.dueDate ? new Date(validated.dueDate) : undefined;
    if (parsedDueDate && Number.isNaN(parsedDueDate.getTime())) {
      throw new Error("Invalid due date");
    }
    const parsedStartDate = validated.startDate ? new Date(validated.startDate) : undefined;
    if (parsedStartDate && Number.isNaN(parsedStartDate.getTime())) {
      throw new Error("Invalid start date");
    }

    // Generate unique slug scoped to workspace
    let baseSlug = validated.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)+/g, '');
    if (!baseSlug) baseSlug = 'task';
    let slug = baseSlug;
    let counter = 1;
    while (await Task.findOne({ workspaceId: activeWorkspace._id, slug })) {
      if (counter > 20) {
        slug = `${baseSlug}-${Date.now().toString(36)}-${Math.random().toString(36).substring(2, 6)}`;
        break;
      }
      slug = `${baseSlug}-${counter}`;
      counter++;
    }

    let task;
    try {
      task = await Task.create({
        ...validated,
        userId,
        workspaceId: activeWorkspace._id,
        assigneeId: validated.assigneeId,
        slug,
        dueDate: validated.dueDate ? new Date(validated.dueDate) : undefined,
        startDate: validated.startDate ? new Date(validated.startDate) : undefined,
      });
    } catch (err: unknown) {
      if ((err as { code?: number }).code === 11000) {
        slug = `${baseSlug}-${Date.now().toString(36)}-${Math.random().toString(36).substring(2, 6)}`;
        task = await Task.create({
          ...validated,
          userId,
          workspaceId: activeWorkspace._id,
          assigneeId: validated.assigneeId,
          slug,
          dueDate: validated.dueDate ? new Date(validated.dueDate) : undefined,
          startDate: validated.startDate ? new Date(validated.startDate) : undefined,
        });
      } else {
        throw err;
      }
    }

    await TaskHistory.create({
      userId,
      taskId: task._id,
      taskTitle: task.title,
      action: "Created task",
    });

    if (validated.assigneeId && validated.assigneeId !== userId) {
      await Notification.create({
        userId: validated.assigneeId,
        type: "TASK_ASSIGNED",
        title: "New Task Assigned",
        body: `You have been assigned to task: ${task.title}`,
        message: `You have been assigned to task: ${task.title}`,
        entityType: "TASK",
        entityId: task._id.toString(),
        url: `/dashboard/tasks/${task.slug}`,
        link: `/dashboard/tasks/${task.slug}`,
        status: "SENT",
      });
    }

    if (validated.reminderTime) {
      await createReminder({
        entityType: 'Task',
        entityId: task._id.toString(),
        remindAt: validated.reminderTime
      });
    }
    const taskObj = task.toObject();
    const reminder = await Reminder.findOne({ entityType: 'Task', entityId: task._id.toString(), status: 'pending' }).lean();
    taskObj.reminder = reminder || null;

    revalidatePath("/dashboard/tasks");
    revalidatePath("/dashboard/today");
    revalidatePath("/dashboard");
    return { success: true, task: JSON.parse(JSON.stringify(taskObj)) };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } catch (error: any) {
    return { success: false, error: error.message || "Failed to create task" };
  }
}

  export async function getTasks(filters?: Record<string, unknown>) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) return { tasks: [] };

    await dbConnect();
    const userId = session.user.id;
    const { getActiveWorkspaceInfo } = await import('@/actions/workspace.actions');
    const workspaceInfo = await getActiveWorkspaceInfo();
    const activeWorkspace = workspaceInfo?.activeWorkspace;
    if (!activeWorkspace) return { tasks: [] };

    await verifyWorkspaceAccess(activeWorkspace._id.toString(), "viewer", "tasks", "view");

    let query: Record<string, unknown> = { workspaceId: activeWorkspace._id };
    
    // If filters are provided, translate them securely using the filterTranslator
    if (filters && Object.keys(filters).length > 0) {
      const { taskFilterFromDashboardFilters } = await import('@/lib/filterTranslators');
      // We pass workspaceId instead of userId to filter translator, or we just mix it in
      query = { ...taskFilterFromDashboardFilters(userId, filters), workspaceId: activeWorkspace._id };
      delete query.userId; // ensure we override legacy userId filter
    }

    void User;
    const tasks = await Task.find(query).populate('assigneeId', 'name email image avatarUrl avatarPublicId').sort({ createdAt: -1 }).lean();

    const taskIds = tasks.map((t) => t._id);
    const reminders = await Reminder.find({ entityType: 'Task', entityId: { $in: taskIds }, status: 'pending' }).lean();
    interface PopulatedAssignee {
      _id?: { toString(): string };
      name?: string;
      email?: string;
      image?: string;
      avatarUrl?: string;
      avatarPublicId?: string;
    }
    interface TaskWithReminder {
      _id: { toString(): string };
      reminder?: unknown;
      assigneeId?: PopulatedAssignee | string | null;
    }
    const reminderMap = new Map();
    reminders.forEach((r: { entityId: { toString(): string } }) => reminderMap.set(r.entityId.toString(), r));
    (tasks as unknown as TaskWithReminder[]).forEach((t) => {
      t.reminder = reminderMap.get(t._id.toString()) || null;
      if (t.assigneeId && typeof t.assigneeId === 'object') {
        const u = t.assigneeId;
        u.image = (u.avatarPublicId ? `/api/assets/${u.avatarPublicId}?resourceType=image` : null) || u.avatarUrl || u.image || "";
      }
    });

    return { tasks: JSON.parse(JSON.stringify(tasks)) };
  } catch {
    return { tasks: [] };
  }
}

export async function updateTaskStatus(taskId: string, status: string) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) throw new Error("Unauthorized");
    if (!Types.ObjectId.isValid(taskId)) throw new Error("Invalid task ID");

    const parsedStatus = taskStatusEnum.parse(status);

    await dbConnect();
    const userId = session.user.id;
    const { getActiveWorkspaceInfo } = await import('@/actions/workspace.actions');
    const workspaceInfo = await getActiveWorkspaceInfo();
    const activeWorkspace = workspaceInfo?.activeWorkspace;
    if (!activeWorkspace) throw new Error("No active workspace");

    await verifyWorkspaceAccess(activeWorkspace._id.toString(), "member", "tasks", "edit");

    const isDoneOrCompleted = parsedStatus === "Completed" || parsedStatus === "Done";
    const oldTask = await Task.findOne({ _id: taskId, workspaceId: activeWorkspace._id });
    if (!oldTask) throw new Error("Task not found or access denied");
    await Task.findOneAndUpdate(
      { _id: taskId, workspaceId: activeWorkspace._id },
      { status: parsedStatus, completedAt: isDoneOrCompleted ? new Date() : null }
    );
    
    if (oldTask && oldTask.status !== parsedStatus) {
      await TaskHistory.create({
        userId,
        taskId,
        taskTitle: oldTask.title,
        action: `Status changed to ${parsedStatus}`,
        field: "status",
        previousValue: oldTask.status,
        newValue: parsedStatus
      });

      const notifyUserId = oldTask.assigneeId?.toString() === userId ? oldTask.userId : oldTask.assigneeId;
      if (notifyUserId && notifyUserId.toString() !== userId) {
        await Notification.create({
          userId: notifyUserId,
          type: "TASK_STATUS_CHANGED",
          title: "Task Status Updated",
          body: `Task "${oldTask.title}" is now ${parsedStatus}`,
          entityType: "TASK",
          entityId: taskId,
          url: `/dashboard/tasks/${oldTask.slug || ""}`,
        });
      }
    }
    
    if (isDoneOrCompleted) {
      await deleteRemindersByEntity('Task', taskId);
      const today = new Date();
      const eod = new Date(today.getFullYear(), today.getMonth(), today.getDate(), 23, 50, 0);
      if (today.getTime() > eod.getTime()) {
        eod.setMinutes(today.getMinutes() + 10);
      }
      await Reminder.create({
        userId,
        entityType: 'Task',
        entityId: taskId,
        remindAt: eod,
        notificationType: 'in-app',
        metadata: { isCompletionCongrats: true }
      });
    }

    revalidatePath("/dashboard/tasks");
    revalidatePath("/dashboard/today");
    revalidatePath("/dashboard");
    return { success: true };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } catch (error: any) {
    return { success: false, error: error.message };
  }
}

export async function getTaskBySlug(slug: string) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) return null;

    await dbConnect();
    const _userId = session.user.id;
    const { getActiveWorkspaceInfo } = await import('@/actions/workspace.actions');
    const workspaceInfo = await getActiveWorkspaceInfo();
    const activeWorkspace = workspaceInfo?.activeWorkspace;
    if (!activeWorkspace) return null;

    await verifyWorkspaceAccess(activeWorkspace._id.toString(), "viewer", "tasks", "view");

    void User;
    interface PopulatedTaskLean {
      assigneeId?: { image?: string; avatarUrl?: string; avatarPublicId?: string; [key: string]: unknown } | null;
      reminder?: unknown;
      [key: string]: unknown;
    }
    const task = await Task.findOne({ workspaceId: activeWorkspace._id, slug })
      .populate('assigneeId', 'name email image avatarUrl avatarPublicId')
      .lean() as PopulatedTaskLean | null;
    if (!task) return null;

    if (task.assigneeId && typeof task.assigneeId === 'object') {
      const u = task.assigneeId;
      task.assigneeId.image = (u.avatarPublicId ? `/api/assets/${u.avatarPublicId}?resourceType=image` : null) || u.avatarUrl || u.image || "";
    }

    const reminder = await Reminder.findOne({ entityType: 'Task', entityId: task._id, status: 'pending' }).lean();
    task.reminder = reminder || null;

    return JSON.parse(JSON.stringify(task));
  } catch {
    return null;
  }
}

export async function updateTask(taskId: string, data: Partial<z.infer<typeof createTaskSchema>> & { status?: string }) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) throw new Error("Unauthorized");
    if (!Types.ObjectId.isValid(taskId)) throw new Error("Invalid task ID");

    const validated = updateTaskSchema.parse(data);

    await dbConnect();
    const userId = session.user.id;
    const { getActiveWorkspaceInfo } = await import('@/actions/workspace.actions');
    const workspaceInfo = await getActiveWorkspaceInfo();
    const activeWorkspace = workspaceInfo?.activeWorkspace;
    if (!activeWorkspace) throw new Error("No active workspace");

    await verifyWorkspaceAccess(activeWorkspace._id.toString(), "member", "tasks", "edit");

    if (validated.attachments && validated.attachments.length > 0) {
      for (const att of validated.attachments) {
        const owned = await verifyPublicIdOwnership(userId, att.publicId);
        if (!owned) {
          throw new Error("Unauthorized attachment reference");
        }
      }
    }

    const updateData: Record<string, unknown> = {};
    if (validated.title !== undefined) updateData.title = validated.title;
    if (validated.description !== undefined) updateData.description = validated.description;
    if (validated.notes !== undefined) updateData.notes = validated.notes;
    if (validated.status !== undefined) updateData.status = validated.status;
    if (validated.priority !== undefined) updateData.priority = validated.priority;
    if (validated.dueTime !== undefined) updateData.dueTime = validated.dueTime;
    if (validated.startTime !== undefined) updateData.startTime = validated.startTime;
    if (validated.recurringSchedule !== undefined) updateData.recurringSchedule = validated.recurringSchedule;
    if (validated.tags !== undefined) updateData.tags = validated.tags;
    if (validated.attachments !== undefined) updateData.attachments = validated.attachments;

    if (validated.dueDate !== undefined) {
      if (validated.dueDate) {
        const d = new Date(validated.dueDate);
        if (Number.isNaN(d.getTime())) throw new Error("Invalid due date");
        updateData.dueDate = d;
      } else {
        updateData.dueDate = null;
      }
    }
    if (validated.startDate !== undefined) {
      if (validated.startDate) {
        const d = new Date(validated.startDate);
        if (Number.isNaN(d.getTime())) throw new Error("Invalid start date");
        updateData.startDate = d;
      } else {
        updateData.startDate = null;
      }
    }
    if (validated.assigneeId !== undefined) {
      if (validated.assigneeId) {
        if (!Types.ObjectId.isValid(validated.assigneeId)) {
          throw new Error("Invalid assignee ID");
        }
        if (validated.assigneeId !== userId) {
          if (activeWorkspace.type !== "team") {
            throw new Error("Cannot assign personal workspace tasks to another user");
          }
          await verifyWorkspaceAccess(activeWorkspace._id.toString(), "member", "tasks", "assign");
          const WorkspaceMembership = (await import("@/models/WorkspaceMembership")).default;
          const isMember = await WorkspaceMembership.exists({
            workspaceId: activeWorkspace._id,
            userId: validated.assigneeId,
            status: { $ne: "suspended" }
          });
          if (!isMember) {
            throw new Error("Assignee is not an active member of this workspace");
          }
        }
      }
      updateData.assigneeId = validated.assigneeId || null;
    }
    
    // Automatically set completedAt
    if (validated.status === "Completed" || validated.status === "Done") {
      updateData.completedAt = new Date();
    } else if (validated.status) {
      updateData.completedAt = null;
    }

    const oldTask = await Task.findOne({ _id: taskId, workspaceId: activeWorkspace._id });
    if (!oldTask) throw new Error("Task not found or access denied");

    const task = await Task.findOneAndUpdate(
      { _id: taskId, workspaceId: activeWorkspace._id },
      { $set: updateData },
      { returnDocument: 'after' }
    );

    // Clean up removed attachments
    if (oldTask && task && oldTask.attachments) {
      interface AttachmentItem { publicId: string; url?: string; resourceType?: string; originalFilename?: string; }
      const newAttIds = new Set((task.attachments as AttachmentItem[])?.map((a) => a.publicId) || []);
      const removedAtts = (oldTask.attachments as AttachmentItem[]).filter((a) => !newAttIds.has(a.publicId));
      if (removedAtts.length > 0) {
        // Do not await, let it run in background
        deleteAttachments(removedAtts).catch(console.error);
      }
    }

    if (oldTask && task) {
      if (oldTask.title !== task.title) await TaskHistory.create({ userId, taskId, taskTitle: task.title, action: "Title changed", field: "title", previousValue: oldTask.title, newValue: task.title });
      if (oldTask.priority !== task.priority) await TaskHistory.create({ userId, taskId, taskTitle: task.title, action: `Priority changed to ${task.priority}`, field: "priority", previousValue: oldTask.priority, newValue: task.priority });
      if (oldTask.status !== task.status) await TaskHistory.create({ userId, taskId, taskTitle: task.title, action: `Status changed to ${task.status}`, field: "status", previousValue: oldTask.status, newValue: task.status });
      if (data.assigneeId !== undefined && oldTask.assigneeId?.toString() !== (data.assigneeId || null)) {
        await TaskHistory.create({
          userId,
          taskId,
          taskTitle: task.title,
          action: data.assigneeId ? "Task reassigned" : "Task unassigned",
        });
        if (data.assigneeId && data.assigneeId !== userId) {
          await Notification.create({
            userId: data.assigneeId,
            type: "TASK_ASSIGNED",
            title: "Task Assigned to You",
            body: `You have been assigned to task "${task.title}"`,
            message: `You have been assigned to task "${task.title}"`,
            entityType: "TASK",
            entityId: task._id.toString(),
            url: `/dashboard/tasks/${task.slug || ""}`,
            link: `/dashboard/tasks/${task.slug || ""}`,
            status: "SENT",
          });
        }
      }
    }

    if (!task) throw new Error("Task not found or access denied");

    // Sync reminders
    if (data.status === "Completed" || data.status === "Done" || data.status === "Cancelled") {
      await deleteRemindersByEntity('Task', taskId);
      
      if (data.status === "Completed" || data.status === "Done") {
        const today = new Date();
        const eod = new Date(today.getFullYear(), today.getMonth(), today.getDate(), 23, 50, 0);
        if (today.getTime() > eod.getTime()) {
          eod.setMinutes(today.getMinutes() + 10);
        }
        await Reminder.create({
          userId,
          entityType: 'Task',
          entityId: taskId,
          remindAt: eod,
          notificationType: 'in-app',
          metadata: { isCompletionCongrats: true }
        });
      }
    } else if (data.reminderTime !== undefined) {
      if (data.reminderTime === null || data.reminderTime === "") {
        await deleteRemindersByEntity('Task', taskId);
      } else {
        await updateReminderTime('Task', taskId, data.reminderTime);
      }
    }
    const taskObj = task.toObject();
    const reminder = await Reminder.findOne({ entityType: 'Task', entityId: task._id.toString(), status: 'pending' }).lean();
    taskObj.reminder = reminder || null;

    revalidatePath("/dashboard/tasks");
    revalidatePath("/dashboard/today");
    revalidatePath("/dashboard");
    return { success: true, task: JSON.parse(JSON.stringify(taskObj)) };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } catch (error: any) {
    return { success: false, error: error.message };
  }
}

export async function deleteTask(taskId: string) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) throw new Error("Unauthorized");
    if (!Types.ObjectId.isValid(taskId)) throw new Error("Invalid task ID");

    await dbConnect();
    const userId = session.user.id;
    const { getActiveWorkspaceInfo } = await import('@/actions/workspace.actions');
    const workspaceInfo = await getActiveWorkspaceInfo();
    const activeWorkspace = workspaceInfo?.activeWorkspace;
    if (!activeWorkspace) throw new Error("No active workspace");

    await verifyWorkspaceAccess(activeWorkspace._id.toString(), "member");

    const task = await Task.findOne({ _id: taskId, workspaceId: activeWorkspace._id });
    if (!task) throw new Error("Task not found or access denied");

    // Check workspace permission: either the creator or user with tasks delete permission
    if (activeWorkspace.type === "team" && task.userId.toString() !== userId.toString()) {
      await verifyWorkspaceAccess(activeWorkspace._id.toString(), "member", "tasks", "delete");
    }

    const { moveToTrash } = await import("@/actions/trash.actions");
    await moveToTrash("Task", taskId);

    // Delete associated reminders
    await deleteRemindersByEntity('Task', taskId);

    revalidatePath("/dashboard/tasks");
    revalidatePath("/dashboard/today");
    revalidatePath("/dashboard");
    return { success: true };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } catch (error: any) {
    return { success: false, error: error.message };
  }
}


export async function getTaskHistory(taskId: string) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) return { history: [] };
    await dbConnect();
    const _userId = session.user.id;
    const { getActiveWorkspaceInfo } = await import('@/actions/workspace.actions');
    const workspaceInfo = await getActiveWorkspaceInfo();
    const activeWorkspace = workspaceInfo?.activeWorkspace;
    if (!activeWorkspace) return { history: [] };
    if (!Types.ObjectId.isValid(taskId)) return { history: [] };

    await verifyWorkspaceAccess(activeWorkspace._id.toString(), "viewer", "tasks", "view");

    const task = await Task.findOne({ _id: taskId, workspaceId: activeWorkspace._id });
    if (!task) return { history: [] };

    const history = await TaskHistory.find({ taskId }).sort({ timestamp: -1 }).lean();
    return { history: JSON.parse(JSON.stringify(history)) };
  } catch {
    return { history: [] };
  }
}






