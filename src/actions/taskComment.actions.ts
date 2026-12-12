"use server";

import dbConnect from "@/lib/db";
import Task from "@/models/Task";
import TaskComment from "@/models/TaskComment";
import User from "@/models/User";
import TaskHistory from "@/models/TaskHistory";
import WorkspaceMembership from "@/models/WorkspaceMembership";
import { Notification } from "@/models/Notification";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { revalidatePath } from "next/cache";
import { Types } from "mongoose";
import { notifyUserViaSSE } from "@/lib/notifications/sse-service";
import { sendPushNotification as sendFirebasePush } from "@/lib/notifications/firebase-server";
import { deleteAttachments, verifyPublicIdOwnership } from "@/lib/cloudinary-server";
import { verifyWorkspaceAccess } from "@/lib/workspace";
import { z } from "zod";

const addCommentSchema = z.object({
  taskId: z.string().min(1),
  content: z.string().trim().min(1, "Comment content cannot be empty").max(10000),
  attachments: z
    .array(
      z.object({
        url: z.string(),
        publicId: z.string(),
        resourceType: z.string().optional(),
        originalFilename: z.string().optional(),
      })
    )
    .max(20)
    .optional(),
});

export async function getTaskComments(taskId: string) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) {
      return { success: false, error: "Unauthorized", comments: [] };
    }

    if (!Types.ObjectId.isValid(taskId)) {
      return { success: false, error: "Invalid task ID", comments: [] };
    }

    await dbConnect();
    void User;

    const task = await Task.findById(taskId).lean();
    if (!task) {
      return { success: false, error: "Task not found", comments: [] };
    }

        const currentUserId = session.user.id;

    // Verify workspace access if task is workspace-scoped
    if (task.workspaceId) {
      await verifyWorkspaceAccess(task.workspaceId.toString(), "viewer", "tasks", "view");
    } else if (task.userId.toString() !== currentUserId) {
      return { success: false, error: "Access denied", comments: [] };
    }

    const comments = await TaskComment.find({ taskId: new Types.ObjectId(taskId) })
      .populate("userId", "name email image avatarUrl avatarPublicId")
      .sort({ createdAt: 1 })
      .lean();

    interface PopulatedComment {
      _id: { toString(): string };
      taskId: { toString(): string };
      content: string;
      attachments?: unknown[];
      createdAt?: Date | string;
      userId?: {
        _id?: { toString(): string };
        name?: string;
        email?: string;
        image?: string;
        avatarUrl?: string;
        avatarPublicId?: string;
      } | null;
    }
    const formatted = (comments as unknown as PopulatedComment[]).map((c) => {
      const u = c.userId;
      const resolvedAvatar = (u?.avatarPublicId ? `/api/assets/${u.avatarPublicId}?resourceType=image` : null) || u?.avatarUrl || u?.image || "";
      return {
        _id: c._id.toString(),
        taskId: c.taskId.toString(),
        content: c.content,
        attachments: c.attachments || [],
        createdAt: c.createdAt ? new Date(c.createdAt).toISOString() : new Date().toISOString(),
        user: {
          _id: u?._id ? u._id.toString() : "",
          name: u?.name || "Team Member",
          email: u?.email || "",
          image: resolvedAvatar,
          avatarUrl: u?.avatarUrl || null,
          avatarPublicId: u?.avatarPublicId || null,
        },
      };
    });

    return { success: true, comments: formatted };
  } catch (err: unknown) {
    const error = err as Error;
    return { success: false, error: error.message || "Failed to load comments", comments: [] };
  }
}

export async function addTaskComment(data: {
  taskId: string;
  content: string;
  attachments?: { url: string; publicId: string; resourceType?: string; originalFilename?: string }[];
}) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) {
      return { success: false, error: "Unauthorized" };
    }

    const parsed = addCommentSchema.safeParse(data);
    if (!parsed.success) {
      return { success: false, error: parsed.error.issues[0]?.message || "Invalid comment data" };
    }
    const validated = parsed.data;

    if (!Types.ObjectId.isValid(validated.taskId)) {
      return { success: false, error: "Invalid task ID" };
    }

    await dbConnect();
    const currentUserId = session.user.id;
    const currentUserName = session.user.name || session.user.email || "A teammate";

    const task = await Task.findById(validated.taskId);
    if (!task) {
      return { success: false, error: "Task not found" };
    }

    // Verify membership if workspace task, otherwise strict owner check
    if (task.workspaceId) {
      const { workspace } = await verifyWorkspaceAccess(task.workspaceId.toString(), "member", "tasks", "edit");
      if (workspace.isArchived) {
        return { success: false, error: "Workspace is archived" };
      }
    } else if (task.userId.toString() !== currentUserId) {
      return { success: false, error: "Access denied" };
    }

    if (validated.attachments && validated.attachments.length > 0) {
      for (const att of validated.attachments) {
        const owned = await verifyPublicIdOwnership(currentUserId, att.publicId);
        if (!owned) {
          return { success: false, error: "Unauthorized attachment reference" };
        }
      }
    }

    const comment = await TaskComment.create({
      taskId: task._id,
      workspaceId: task.workspaceId || new Types.ObjectId(),
      userId: currentUserId,
      content: validated.content,
      attachments: validated.attachments || [],
    });

    // Record in Task History
    await TaskHistory.create({
      userId: currentUserId,
      taskId: task._id,
      taskTitle: task.title,
      action: "Commented on task",
    });

    // Notify task creator and assignee (if not commenter)
    const recipientsToNotify = new Set<string>();
    if (task.userId && task.userId.toString() !== currentUserId) {
      recipientsToNotify.add(task.userId.toString());
    }
    if (task.assigneeId && task.assigneeId.toString() !== currentUserId) {
      recipientsToNotify.add(task.assigneeId.toString());
    }

    for (const recipientId of recipientsToNotify) {
      try {
        const notif = await Notification.create({
          userId: recipientId,
          type: "TASK_COMMENT",
          title: `New Comment on "${task.title}"`,
          body: `${currentUserName}: "${data.content.trim().substring(0, 80)}"`,
          message: `${currentUserName}: "${data.content.trim().substring(0, 80)}"`,
          url: `/dashboard/tasks/${task.slug}`,
          link: `/dashboard/tasks/${task.slug}`,
          status: "SENT",
          sentAt: new Date(),
          isRead: false,
        });

        // Real-time SSE
        notifyUserViaSSE(recipientId, {
          type: "task_comment",
          notificationId: notif._id.toString(),
          title: `Comment on "${task.title}"`,
          message: `${currentUserName}: "${data.content.trim().substring(0, 80)}"`,
          link: `/dashboard/tasks/${task.slug}`,
        });

        // Firebase Push
        await sendFirebasePush({
          userId: recipientId,
          title: `Comment on "${task.title}"`,
          body: `${currentUserName}: "${data.content.trim().substring(0, 100)}"`,
          url: `/dashboard/tasks/${task.slug}`,
          type: "task_comment",
          entityId: task._id.toString(),
        });
      } catch {
        // Continue even if one notification fails
      }
    }

    revalidatePath(`/dashboard/tasks/${task.slug}`);

    // Return populated comment
    const populated = await TaskComment.findById(comment._id)
      .populate("userId", "name email image avatarUrl avatarPublicId")
      .lean();

    interface PopulatedCommentItem {
      _id: { toString(): string };
      taskId: { toString(): string };
      content: string;
      attachments?: unknown[];
      createdAt: Date;
      userId?: {
        _id?: { toString(): string };
        name?: string;
        email?: string;
        image?: string;
        avatarUrl?: string;
        avatarPublicId?: string;
      } | null;
    }
    const popDoc = populated as unknown as PopulatedCommentItem;
    const u = popDoc.userId;
    const resolvedAvatar = u?.avatarUrl || (u?.avatarPublicId ? `/api/assets/${u.avatarPublicId}?resourceType=image` : u?.image) || "";

    const formatted = {
      _id: popDoc._id.toString(),
      taskId: popDoc.taskId.toString(),
      content: popDoc.content,
      attachments: popDoc.attachments || [],
      createdAt: popDoc.createdAt.toISOString(),
      user: {
        _id: u?._id ? u._id.toString() : currentUserId,
        name: u?.name || currentUserName,
        email: u?.email || "",
        image: resolvedAvatar,
        avatarUrl: u?.avatarUrl || null,
        avatarPublicId: u?.avatarPublicId || null,
      },
    };

    return { success: true, comment: formatted };
  } catch (err: unknown) {
    const error = err as Error;
    return { success: false, error: error.message || "Failed to add comment" };
  }
}

export async function deleteTaskComment(commentId: string) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) {
      return { success: false, error: "Unauthorized" };
    }

    if (!Types.ObjectId.isValid(commentId)) {
      return { success: false, error: "Invalid comment ID" };
    }

    await dbConnect();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const currentUserId = (session.user as any).id;

    const comment = await TaskComment.findById(commentId);
    if (!comment) {
      return { success: false, error: "Comment not found" };
    }

    const task = await Task.findById(comment.taskId);
    if (!task) {
      return { success: false, error: "Task not found" };
    }

    // Permission: Comment author, or Task creator, or Workspace owner/admin
    const isAuthor = comment.userId.toString() === currentUserId;
    const isTaskOwner = task.userId.toString() === currentUserId;
    let isWsManager = false;

    if (task.workspaceId) {
      const membership = await WorkspaceMembership.findOne({
        workspaceId: task.workspaceId,
        userId: currentUserId,
        status: { $ne: "suspended" },
      });
      if (!membership) {
        return { success: false, error: "Access denied" };
      }
      if (["owner", "admin"].includes(membership.role)) {
        isWsManager = true;
      }
    }

    if (!isAuthor && !isTaskOwner && !isWsManager) {
      return { success: false, error: "You do not have permission to delete this comment" };
    }

    if (comment.attachments && comment.attachments.length > 0) {
      deleteAttachments(comment.attachments).catch(console.error);
    }

    await TaskComment.findByIdAndDelete(commentId);

    revalidatePath(`/dashboard/tasks/${task.slug}`);
    return { success: true };
  } catch (err: unknown) {
    const error = err as Error;
    return { success: false, error: error.message || "Failed to delete comment" };
  }
}
