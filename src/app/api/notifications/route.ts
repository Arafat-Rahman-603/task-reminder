import { NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import dbConnect from "@/lib/db";
import { Notification, INotification } from "@/models/Notification";
import User from "@/models/User";
import { notifyUserViaSSE } from "@/lib/notifications/sse-service";
import mongoose from "mongoose";
import { z } from "zod";
import { sanitizeHref } from "@/lib/security-utils";

// Schema for external/FCM-to-DB notification sync
const FCMNotificationSchema = z.object({
  title: z.string().trim().min(1).max(300),
  body: z.string().trim().min(1).max(2000),
  type: z.string().max(60).optional(),
  entityId: z.string().max(120).optional(),
  notificationId: z.string().max(120).optional(),
  url: z.string().max(1000).optional(),
});

export async function POST(req: Request) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    await dbConnect();
    const userId = new mongoose.Types.ObjectId(session.user.id);
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
    }

    const parsed = FCMNotificationSchema.safeParse(body);
    if (!parsed.success) {
      console.error("[FCM Sync] Invalid notification payload:", parsed.error);
      return NextResponse.json({ error: "Invalid payload" }, { status: 400 });
    }

    const { title, body: message, type, entityId, notificationId, url } = parsed.data;

    // Idempotency check: if notificationId or matching record exists, return it
    if (notificationId) {
      let objectId: mongoose.Types.ObjectId | null = null;
      if (mongoose.Types.ObjectId.isValid(notificationId)) {
        objectId = new mongoose.Types.ObjectId(notificationId);
      }
      const existing = await Notification.findOne({
        userId,
        $or: [
          ...(objectId ? [{ _id: objectId }] : []),
          { "metadata.notificationId": notificationId },
          { "metadata.reminderId": notificationId },
        ],
      });
      if (existing) {
        console.log("[FCM Sync] Notification already exists, skipping:", notificationId);
        return NextResponse.json({ success: true, exists: true, id: existing._id.toString() });
      }
    }

    // Map FCM type to Notification enum
    const typeMap: Record<string, INotification["type"]> = {
      "TASK_REMINDER": "TASK_REMINDER",
      "ROUTINE_REMINDER": "ROUTINE_REMINDER",
      "BUDGET_ALERT": "BUDGET_ALERT",
      "INVESTMENT_REMINDER": "INVESTMENT_REMINDER",
      "DAILY_SUMMARY": "DAILY_SUMMARY",
      "MORNING_SUMMARY": "MORNING_SUMMARY",
      "SYSTEM": "SYSTEM",
      "CUSTOM_REMINDER": "CUSTOM_REMINDER",
      "EVENT_REMINDER": "EVENT_REMINDER",
      "HABIT_REMINDER": "HABIT_REMINDER",
      "GOAL_REMINDER": "GOAL_REMINDER",
      "SUBSCRIPTION_REMINDER": "SUBSCRIPTION_REMINDER",
      "DOCUMENT_REMINDER": "DOCUMENT_REMINDER",
    };

    const entityTypeMap: Record<string, INotification["entityType"]> = {
      "TASK": "TASK",
      "TASK_REMINDER": "TASK",
      "ROUTINE": "ROUTINE",
      "ROUTINE_REMINDER": "ROUTINE",
      "BUDGET": "BUDGET",
      "BUDGET_ALERT": "BUDGET",
      "INVESTMENT": "INVESTMENT",
      "INVESTMENT_REMINDER": "INVESTMENT",
      "FINANCIAL_REMINDER": "FINANCIAL_REMINDER",
      "CUSTOMRECORD": "CUSTOMRECORD",
      "CUSTOM_REMINDER": "CUSTOMRECORD",
      "EVENT": "EVENT",
      "EVENT_REMINDER": "EVENT",
      "HABIT": "HABIT",
      "HABIT_REMINDER": "HABIT",
      "GOAL": "GOAL",
      "GOAL_REMINDER": "GOAL",
      "SUBSCRIPTION": "SUBSCRIPTION",
      "SUBSCRIPTION_REMINDER": "SUBSCRIPTION",
      "DOCUMENT": "DOCUMENT",
      "DOCUMENT_REMINDER": "DOCUMENT",
      "SYSTEM": "SYSTEM",
    };

    const notificationType = type ? typeMap[type.toUpperCase()] || "SYSTEM" : "SYSTEM";
    const mappedEntityType = type ? entityTypeMap[type.toUpperCase()] : undefined;

    // Create notification record
    const notification = await Notification.create({
      userId,
      type: notificationType,
      title,
      body: message,
      url: url ? sanitizeHref(url) || "/dashboard" : undefined,
      entityType: mappedEntityType,
      entityId,
      status: "SENT",
      sentAt: new Date(),
      deliveredAt: new Date(),
      metadata: {
        notificationId,
        source: "FCM",
      },
    });

    console.log("[FCM Sync] Notification created:", notification._id);
    notifyUserViaSSE(userId.toString(), {
      type: "NOTIFICATION_CREATED",
      notificationId: notification._id.toString(),
    });
    return NextResponse.json({ success: true, id: notification._id.toString() });
  } catch (error) {
    console.error("[FCM Sync] Failed to create notification:", error);
    return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
  }
}

export async function GET() {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    await dbConnect();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const userIdStr = (session.user as any).id as string;
    const userId = new mongoose.Types.ObjectId(userIdStr);

    const dbNotifications = await Notification.find({ userId })
      .sort({ createdAt: -1 })
      .limit(50)
      .lean();

    const notifications = (dbNotifications as unknown as Array<{ _id: { toString(): string }; type: string; metadata?: { priority?: string }; title: string; body: string; url?: string; createdAt: Date; readAt?: Date }>).map((n) => ({
      id: n._id.toString(),
      type: n.type.toLowerCase(),
      priority: n.metadata?.priority || 'medium',
      title: n.title,
      message: n.body,
      link: n.url ? sanitizeHref(n.url) || "/dashboard" : null,
      date: n.createdAt,
      read: !!n.readAt
    }));

    const userDoc = await User.findById(userId).select("preferences.timezone").lean();
    const userTimezone = (userDoc as { preferences?: { timezone?: string } } | null)?.preferences?.timezone || "UTC";

    return NextResponse.json({ notifications, timezone: userTimezone });

  } catch (error) {
    console.error("Failed to fetch notifications:", error);
    return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
  }
}

// Mark as read or unread
export async function PATCH(req: Request) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    await dbConnect();
    const userId = new mongoose.Types.ObjectId(session.user.id);
    let body: Record<string, unknown>;
    try {
      body = await req.json();
    } catch {
      return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
    }

    if (body.action === 'markAllRead') {
      await Notification.updateMany(
        { userId, $or: [{ readAt: { $exists: false } }, { readAt: null }] },
        { $set: { readAt: new Date() } }
      );
      notifyUserViaSSE(userId.toString(), { type: 'NOTIFICATIONS_READ', all: true });
      return NextResponse.json({ success: true });
    }

    const { id, read } = body;
    if (typeof id !== "string" || !mongoose.Types.ObjectId.isValid(id)) {
      return NextResponse.json({ error: "Invalid or missing ID" }, { status: 400 });
    }

    await Notification.findOneAndUpdate(
      { _id: new mongoose.Types.ObjectId(id), userId },
      { $set: { readAt: read ? new Date() : null } }
    );

    notifyUserViaSSE(userId.toString(), { type: 'NOTIFICATION_UPDATED', id, read: Boolean(read) });
    return NextResponse.json({ success: true });
  } catch (error) {
    console.error("Failed to update notification:", error);
    return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
  }
}

// Delete notification
export async function DELETE(req: Request) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    await dbConnect();
    const userId = new mongoose.Types.ObjectId(session.user.id);
    const url = new URL(req.url);
    const action = url.searchParams.get("action");
    const id = url.searchParams.get("id");

    if (action === 'deleteAll') {
      await Notification.deleteMany({ userId });
      notifyUserViaSSE(userId.toString(), { type: 'NOTIFICATIONS_DELETED', all: true });
      return NextResponse.json({ success: true });
    }

    if (!id || !mongoose.Types.ObjectId.isValid(id)) {
      return NextResponse.json({ error: "Invalid or missing ID" }, { status: 400 });
    }

    await Notification.findOneAndDelete({ _id: new mongoose.Types.ObjectId(id), userId });
    notifyUserViaSSE(userId.toString(), { type: 'NOTIFICATIONS_DELETED', id });
    return NextResponse.json({ success: true });
  } catch (error) {
    console.error("Failed to delete notification:", error);
    return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
  }
}
