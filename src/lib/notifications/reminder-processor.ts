import dbConnect from "@/lib/db";
import Reminder from "@/models/Reminder";
import Task from "@/models/Task";
import Routine from "@/models/Routine";
import CustomRecord from "@/models/custom/CustomRecord";
import CalendarEvent from "@/models/CalendarEvent";
import Habit from "@/models/Habit";
import Goal from "@/models/Goal";
import Idea from "@/models/Idea";
import Subscription from "@/models/Subscription";
import DocumentModel from "@/models/Document";
import { NotificationPreference } from "@/models/NotificationPreference";
import { PushRegistration } from "@/models/PushRegistration";
import { Notification, INotification } from "@/models/Notification";
import User from "@/models/User";
import { sendPushNotification } from "@/lib/notifications/firebase-server";
import { notifyUserViaSSE } from "@/lib/notifications/sse-service";
import mongoose from "mongoose";

export function formatListGrammar(items: string[]): string {
  if (!items || items.length === 0) return "";
  if (items.length === 1) return items[0];
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(", ")}, and ${items[items.length - 1]}`;
}

export function formatTimeDisplay(timeStr?: string): string {
  if (!timeStr) return "";
  const parts = timeStr.split(":");
  if (parts.length < 2) return timeStr;
  const hours = parseInt(parts[0], 10);
  const minutes = parseInt(parts[1], 10);
  if (isNaN(hours) || isNaN(minutes)) return timeStr;
  const period = hours >= 12 ? "PM" : "AM";
  const displayHours = hours % 12 || 12;
  const displayMinutes = String(minutes).padStart(2, "0");
  return `${displayHours}:${displayMinutes} ${period}`;
}

export function formatDateInTz(date: Date, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: timeZone || "UTC",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(date);
  } catch {
    return date.toISOString().split("T")[0];
  }
}

export interface ProcessRemindersOptions {
  userId?: string;
  limit?: number;
}

export interface ProcessRemindersResult {
  success: boolean;
  processedCount: number;
  sentCount: number;
  errors: string[];
}

/**
 * Core reminder processing logic shared between background cron workers,
 * scheduler runs, and opportunistic client revalidation.
 *
 * Guarantees idempotency: 1 reminder occurrence = 1 persistent Notification record.
 */
export async function processDueReminders(
  options: ProcessRemindersOptions = {}
): Promise<ProcessRemindersResult> {
  const { userId: filterUserId, limit = 50 } = options;
  const errors: string[] = [];
  let sentCount = 0;
  let processedCount = 0;

  try {
    await dbConnect();
    const now = new Date();
    const fiveMinsAgo = new Date(now.getTime() - 5 * 60 * 1000);

    // 1. Recover stale processing records (stuck for > 5 minutes)
    const staleQuery: Record<string, unknown> = {
      status: "processing",
      updatedAt: { $lt: fiveMinsAgo },
    };
    if (filterUserId) {
      const userObjId = mongoose.Types.ObjectId.isValid(filterUserId)
        ? new mongoose.Types.ObjectId(filterUserId)
        : filterUserId;
      staleQuery.$or = [{ userId: userObjId }, { userId: filterUserId.toString() }];
    }
    await Reminder.updateMany(staleQuery, { $set: { status: "pending" } });

    // 2. Find pending reminders that are due
    const findQuery: Record<string, unknown> = {
      status: "pending",
      remindAt: { $lte: now },
    };
    if (filterUserId) {
      const userObjId = mongoose.Types.ObjectId.isValid(filterUserId)
        ? new mongoose.Types.ObjectId(filterUserId)
        : filterUserId;
      findQuery.$or = [{ userId: userObjId }, { userId: filterUserId.toString() }];
    }

    const rawReminders = await Reminder.find(findQuery)
      .sort({ remindAt: 1 })
      .limit(limit)
      .lean();

    for (const raw of rawReminders) {
      try {
        // Atomic lock to prevent duplicate concurrent processing across workers / requests
        const reminder = await Reminder.findOneAndUpdate(
          { _id: raw._id, status: "pending" },
          { $set: { status: "processing" } },
          { returnDocument: "after" }
        );

        if (!reminder) continue; // Already picked up by another worker/request
        processedCount++;

        const userIdStr = reminder.userId.toString();
        const userObjId = mongoose.Types.ObjectId.isValid(userIdStr)
          ? new mongoose.Types.ObjectId(userIdStr)
          : reminder.userId;

        let pref = await NotificationPreference.findOne({
          $or: [{ userId: userObjId }, { userId: userIdStr }],
        });
        if (!pref) {
          const [userDoc, activePush] = await Promise.all([
            User.findById(userObjId).select("preferences.timezone").lean(),
            PushRegistration.exists({ userId: userObjId, isActive: true }),
          ]);
          const userTz = (userDoc as { preferences?: { timezone?: string } })?.preferences?.timezone || "UTC";
          pref = {
            pushEnabled: Boolean(activePush),
            taskReminders: true,
            routineReminders: true,
            quietHours: { enabled: false },
            timezone: userTz,
          };
        } else if (!pref.timezone || pref.timezone === "UTC") {
          interface UserWithTz { preferences?: { timezone?: string } }
          const userDoc = await User.findById(userObjId).select("preferences.timezone").lean() as UserWithTz | null;
          if (userDoc?.preferences?.timezone && userDoc.preferences.timezone !== "UTC") {
            pref.timezone = userDoc.preferences.timezone;
          }
        }

        const taskRemindersEnabled = pref.taskReminders !== false;
        const routineRemindersEnabled = pref.routineReminders !== false;

        // Check quiet hours
        if (pref.quietHours?.enabled && pref.quietHours.start && pref.quietHours.end) {
          let userTime: Date;
          try {
            userTime = new Date(
              new Date().toLocaleString("en-US", { timeZone: pref.timezone || "UTC" })
            );
            if (Number.isNaN(userTime.getTime())) {
              userTime = new Date(new Date().toLocaleString("en-US", { timeZone: "UTC" }));
            }
          } catch {
            userTime = new Date(new Date().toLocaleString("en-US", { timeZone: "UTC" }));
          }
          const currentHour = userTime.getHours();
          const currentMinute = userTime.getMinutes();
          const currentTimeNum = currentHour * 60 + currentMinute;

          const [startH, startM] = pref.quietHours.start.split(":").map(Number);
          const [endH, endM] = pref.quietHours.end.split(":").map(Number);

          const startNum = startH * 60 + startM;
          const endNum = endH * 60 + endM;

          let isQuiet = false;
          if (startNum <= endNum) {
            isQuiet = currentTimeNum >= startNum && currentTimeNum <= endNum;
          } else {
            isQuiet = currentTimeNum >= startNum || currentTimeNum <= endNum; // crosses midnight
          }

          if (isQuiet) {
            // Delay reminder by 15 mins to be picked up after quiet hours
            await Reminder.updateOne(
              { _id: reminder._id },
              { $set: { status: "pending", remindAt: new Date(now.getTime() + 15 * 60000) } }
            );
            continue;
          }
        }

        // Determine title, body, url, notifType
        let title = "Manageo Reminder";
        let body = "You have a scheduled reminder.";
        let url = "/dashboard";
        let shouldSend = false;
        let notifType: string = "SYSTEM";
        let priority = "medium";

        if (reminder.entityType === "Task" && taskRemindersEnabled) {
          const task = await Task.findById(reminder.entityId);
          if (task) {
            if (task.priority === "High" || task.priority === "Urgent") {
              priority = "high";
            }
            if (reminder.metadata?.isCompletionCongrats) {
              title = "Task Completed ✅";
              body = `Great job! You completed “${task.title}”.`;
              url = task.slug ? `/dashboard/tasks/${task.slug}` : `/dashboard/tasks`;
              shouldSend = true;
              notifType = "TASK_REMINDER";
            } else if (reminder.metadata?.isTaskMissed) {
              title = "Task Overdue ⚠️";
              const timeDisplay = task.dueTime
                ? formatTimeDisplay(task.dueTime)
                : (task.dueDate ? "today" : "");
              body = timeDisplay
                ? `“${task.title}” was due at ${timeDisplay} and has been missed.`
                : `“${task.title}” is past due.`;
              url = task.slug ? `/dashboard/tasks/${task.slug}` : `/dashboard/tasks`;
              shouldSend = true;
              notifType = "TASK_REMINDER";
            } else if (task.status !== "Completed" && task.status !== "Cancelled") {
              title = "Task Reminder ⏰";
              const timeDisplay = task.dueTime
                ? formatTimeDisplay(task.dueTime)
                : (task.dueDate ? "today" : "");
              body = timeDisplay
                ? `“${task.title}” is due at ${timeDisplay}.`
                : `“${task.title}” is due today.`;
              url = task.slug ? `/dashboard/tasks/${task.slug}` : `/dashboard/tasks`;
              shouldSend = true;
              notifType = "TASK_REMINDER";
            }
          }
        } else if (reminder.entityType === "Routine" && routineRemindersEnabled) {
          const routine = await Routine.findById(reminder.entityId);
          if (routine && routine.isActive) {
            if (reminder.metadata?.isRoutineCompleted) {
              title = "Routine Completed 🎉";
              body = `Great job! You finished your “${routine.name}” routine.`;
              url = `/dashboard/routines`;
              shouldSend = true;
              notifType = "ROUTINE_REMINDER";
            } else if (reminder.metadata?.isStepReminder) {
              const stepIndex = reminder.metadata.stepIndex;
              const stepType = reminder.metadata.type;
              const stepTitle = reminder.metadata.title;
              const isCompleted = routine.items && routine.items[stepIndex]?.isCompleted;

              if (stepType === "start") {
                title = "Step Starting ⏱️";
                body = `Time to start “${stepTitle}” in your routine “${routine.name}”.`;
                shouldSend = true;
              } else if (stepType === "end") {
                if (isCompleted) {
                  title = "Great Job! 🎉";
                  body = `You completed “${stepTitle}” in “${routine.name}”.`;
                } else {
                  title = "Step Time Up ⌛";
                  body = `Did you finish “${stepTitle}”? Don’t forget to mark it as complete.`;
                }
                shouldSend = true;
              }
              url = `/dashboard/routines`;
              notifType = "ROUTINE_REMINDER";
            } else if (reminder.metadata?.isMissedRoutine) {
              title = "Routine Missed";
              const routineTime = reminder.metadata?.scheduledTime
                ? formatTimeDisplay(reminder.metadata.scheduledTime)
                : (routine.startTime ? formatTimeDisplay(routine.startTime) : "");
              body = routineTime
                ? `Your “${routine.name}” routine was scheduled for ${routineTime} and wasn’t completed.`
                : `Your “${routine.name}” routine was missed today.`;
              url = `/dashboard/routines`;
              shouldSend = true;
              notifType = "ROUTINE_REMINDER";
            } else if (!reminder.metadata?.skipNotification) {
              title = "Routine Time 🔁";
              body = `It’s time for your “${routine.name}” routine.`;
              url = `/dashboard/routines`;
              shouldSend = true;
              notifType = "ROUTINE_REMINDER";

              // Reset routine items for the new occurrence
              if (routine.items && routine.items.length > 0) {
                let updated = false;
                routine.items.forEach((item: { isCompleted?: boolean }) => {
                  if (item.isCompleted) {
                    item.isCompleted = false;
                    updated = true;
                  }
                });
                if (updated) {
                  routine.markModified("items");
                  await routine.save();
                }
              }
            }
          }
        } else if (reminder.entityType === "Idea") {
          if (reminder.metadata?.isDailySummary) {
            const today = new Date();
            today.setHours(0, 0, 0, 0);

            const ideasToday = await Idea.find({
              userId: userObjId,
              createdAt: { $gte: today },
            });

            if (ideasToday.length > 0) {
              const statusCounts = ideasToday.reduce((acc: Record<string, number>, idea: { status?: string }) => {
                const st = idea.status || "unknown";
                acc[st] = (acc[st] || 0) + 1;
                return acc;
              }, {});

              const statusStr = Object.entries(statusCounts)
                .map(([status, count]) => `${count} ${status}`)
                .join(", ");

              title = "Daily Idea Summary 💡";
              body = `You captured ${ideasToday.length} ideas today! (${statusStr})`;
              url = `/dashboard/ideas`;
              shouldSend = true;
              notifType = "IDEA_REMINDER";
            }
          }
        } else if (reminder.entityType === "CustomRecord") {
          const record = await CustomRecord.findById(reminder.entityId).populate("sectionId");
          if (record && record.sectionId) {
            title = `Custom Reminder: ${record.sectionId.name}`;
            body = "You have a scheduled reminder for a custom item.";
            url = `/dashboard/custom/${record.sectionId.slug}`;
            shouldSend = true;
            notifType = "CUSTOM_REMINDER";
          }
        } else if (reminder.entityType === "Event") {
          const event = await CalendarEvent.findById(reminder.entityId);
          if (event) {
            title = `Event Reminder: ${event.title}`;
            body = `Event starts at ${new Date(event.startAt).toLocaleTimeString()}`;
            url = `/dashboard/calendar`;
            shouldSend = true;
            notifType = "EVENT_REMINDER";
          }
        } else if (reminder.entityType === "Habit") {
          const habit = await Habit.findById(reminder.entityId);
          if (habit) {
            title = `Habit Reminder: ${habit.name}`;
            body = "Don't forget to complete your habit today!";
            url = `/dashboard/habits`;
            shouldSend = true;
            notifType = "HABIT_REMINDER";
          }
        } else if (reminder.entityType === "Goal") {
          const goal = await Goal.findById(reminder.entityId);
          if (goal && goal.status !== "Completed") {
            title = `Goal Reminder: ${goal.title}`;
            body = "Keep working towards your goal!";
            url = `/dashboard/goals`;
            shouldSend = true;
            notifType = "GOAL_REMINDER";
          }
        } else if (reminder.entityType === "Subscription") {
          const sub = await Subscription.findById(reminder.entityId);
          if (sub && sub.status === "active") {
            title = `Subscription Reminder: ${sub.name}`;
            body = `Your subscription is renewing soon.`;
            url = `/dashboard/finances/subscriptions`;
            shouldSend = true;
            notifType = "SUBSCRIPTION_REMINDER";
          }
        } else if (reminder.entityType === "Document") {
          const doc = await DocumentModel.findById(reminder.entityId);
          if (doc) {
            title = `Document Reminder: ${doc.title}`;
            body = "You have a reminder for this document.";
            url = `/dashboard/documents`;
            shouldSend = true;
            notifType = "DOCUMENT_REMINDER";
          }
        } else if (reminder.entityType === "FinancialReminder") {
          const finPrefEnabled = pref.financialReminders !== false;
          if (finPrefEnabled) {
            const FinancialReminder = (await import("@/models/FinancialReminder")).default;
            const finItem = await FinancialReminder.findById(reminder.entityId);
            if (finItem && finItem.status === "active") {
              const daysBefore = reminder.metadata?.daysBefore ?? 0;
              const isAdvance = daysBefore > 0;
              const amountStr = finItem.amount != null
                ? `${finItem.currency || "BDT"} ${typeof finItem.amount === "object" && (finItem.amount as { $numberDecimal?: string }).$numberDecimal ? (finItem.amount as { $numberDecimal?: string }).$numberDecimal : finItem.amount}`
                : "";

              url = "/dashboard/money/reminders";
              shouldSend = true;

              switch (finItem.category) {
                case "investment_contribution":
                  title = isAdvance ? `Upcoming Investment Contribution 📈` : `Planned Contribution Today 📈`;
                  body = amountStr 
                    ? `Time to review your planned contribution of ${amountStr} for “${finItem.title}”.`
                    : `Time to review your planned contribution for “${finItem.title}”.`;
                  notifType = "INVESTMENT_REMINDER";
                  priority = "high";
                  break;

                case "investment_maturity":
                  title = isAdvance ? `Investment Maturity in ${daysBefore}d ⏳` : `Investment Matures Today 🎯`;
                  body = amountStr
                    ? `“${finItem.title}” (${amountStr}) matures ${isAdvance ? `in ${daysBefore} days` : "today"}. Review renewal or payout options.`
                    : `“${finItem.title}” matures ${isAdvance ? `in ${daysBefore} days` : "today"}. Review renewal or payout options.`;
                  notifType = "INVESTMENT_REMINDER";
                  priority = "high";
                  break;

                case "dividend":
                  title = isAdvance ? `Expected Distribution Soon 💵` : `Expected Distribution Today 💵`;
                  body = amountStr 
                    ? `Expected distribution of ${amountStr} from “${finItem.title}”. Remember to verify receipt.`
                    : `Expected distribution from “${finItem.title}”.`;
                  notifType = "INVESTMENT_REMINDER";
                  break;

                case "portfolio_review":
                  title = `Portfolio Review Time 📊`;
                  body = `Time for your scheduled review: “${finItem.title}”. Check your asset allocations and performance.`;
                  notifType = "INVESTMENT_REMINDER";
                  break;

                case "watchlist_review":
                  title = `Watchlist Review 🔍`;
                  body = `Time to review your watchlist items for “${finItem.title}”.`;
                  notifType = "INVESTMENT_REMINDER";
                  break;

                case "loan":
                  title = isAdvance ? `Loan Installment Due in ${daysBefore}d 📑` : `Loan Installment Due Today 📑`;
                  body = amountStr 
                    ? `Payment of ${amountStr} for “${finItem.title}” is due ${isAdvance ? `in ${daysBefore} days` : "today"}.`
                    : `Loan payment for “${finItem.title}” is due ${isAdvance ? `in ${daysBefore} days` : "today"}.`;
                  notifType = "BUDGET_ALERT";
                  priority = "high";
                  break;

                case "bill":
                  title = isAdvance ? `Upcoming Bill Reminder 💳` : `Bill Due Today ⚠️`;
                  body = amountStr 
                    ? `“${finItem.title}” (${amountStr}) is due ${isAdvance ? `in ${daysBefore} days` : "today"}.`
                    : `“${finItem.title}” is due ${isAdvance ? `in ${daysBefore} days` : "today"}.`;
                  notifType = "BUDGET_ALERT";
                  priority = "high";
                  break;

                case "subscription":
                  title = isAdvance ? `Subscription Renewal in ${daysBefore}d 🔁` : `Subscription Renews Today 🔁`;
                  body = amountStr 
                    ? `“${finItem.title}” (${amountStr}) renews ${isAdvance ? `in ${daysBefore} days` : "today"}.`
                    : `“${finItem.title}” renews ${isAdvance ? `in ${daysBefore} days` : "today"}.`;
                  notifType = "SUBSCRIPTION_REMINDER";
                  break;

                case "savings_goal":
                  title = isAdvance ? `Upcoming Savings Transfer 🎯` : `Savings Goal Deposit Today 🎯`;
                  body = amountStr 
                    ? `Planned savings transfer of ${amountStr} for “${finItem.title}”.`
                    : `Planned savings transfer for “${finItem.title}”.`;
                  notifType = "BUDGET_ALERT";
                  break;

                case "income":
                  title = isAdvance ? `Expected Income in ${daysBefore}d 💰` : `Expected Income Today 💰`;
                  body = amountStr 
                    ? `“${finItem.title}” (${amountStr}) expected ${isAdvance ? `in ${daysBefore} days` : "today"}.`
                    : `“${finItem.title}” expected today.`;
                  notifType = "BUDGET_ALERT";
                  break;

                case "tax":
                  title = isAdvance ? `Tax Deadline Approaching 📅` : `Tax Deadline Today 📅`;
                  body = `“${finItem.title}” deadline is ${isAdvance ? `in ${daysBefore} days` : "today"}.`;
                  notifType = "BUDGET_ALERT";
                  break;

                default:
                  title = isAdvance ? `Financial Reminder: ${finItem.title}` : `Financial Due Today: ${finItem.title}`;
                  body = amountStr 
                    ? `“${finItem.title}” (${amountStr}) is scheduled for ${isAdvance ? `in ${daysBefore} days` : "today"}.`
                    : `“${finItem.title}” is scheduled for ${isAdvance ? `in ${daysBefore} days` : "today"}.`;
                  notifType = "FINANCIAL_REMINDER";
                  break;
              }
            }
          }
        }

        if (shouldSend) {
          const reminderIdStr = reminder._id.toString();
          const mappedEntityType = reminder.entityType === "FinancialReminder"
            ? "FINANCIAL_REMINDER"
            : reminder.entityType.toUpperCase();

          // Idempotency check: strictly ensure 1 reminder occurrence = 1 notification record
          const existingNotif = await Notification.findOne({
            $or: [
              { "metadata.reminderId": reminderIdStr },
              {
                $or: [{ userId: userObjId }, { userId: userIdStr }],
                entityType: mappedEntityType,
                entityId: reminder.entityId.toString(),
                scheduledAt: reminder.remindAt,
              },
            ],
          });

          let notifRecord = existingNotif;

          if (!existingNotif) {
            // Persist the exactly ONE notification record
            notifRecord = await Notification.create({
              userId: userObjId,
              type: notifType,
              title,
              body,
              url,
              entityType: mappedEntityType as INotification["entityType"],
              entityId: reminder.entityId.toString(),
              scheduledAt: reminder.remindAt,
              sentAt: new Date(),
              status: pref.pushEnabled ? "SENDING" : "SENT",
              metadata: {
                reminderId: reminderIdStr,
                priority,
                ...(reminder.metadata || {}),
              },
            });
            sentCount++;

            // Broadcast real-time SSE update to connected client tabs
            notifyUserViaSSE(userIdStr, {
              type: "NOTIFICATION_CREATED",
              notificationId: notifRecord._id.toString(),
              entityType: reminder.entityType,
              entityId: reminder.entityId.toString(),
            });
          }

          // If push notification is enabled and we have a record to deliver
          if (pref.pushEnabled && notifRecord) {
            try {
              console.log("[Reminder Processor] Sending push notification:", {
                reminderId: reminderIdStr,
                notificationId: notifRecord._id.toString(),
                userId: userIdStr,
                notifType,
              });

              await sendPushNotification({
                userId: userIdStr,
                title,
                body,
                url,
                type: notifType,
                entityId: reminder.entityId.toString(),
                collapseId: notifRecord._id.toString(), // Allows deduplication and notification identification
                metadata: {
                  reminderId: reminderIdStr,
                  notificationId: notifRecord._id.toString(),
                },
              });

              notifRecord.status = "SENT";
              notifRecord.sentAt = new Date();
              await notifRecord.save();
            } catch (pushErr: unknown) {
              console.error("[Reminder Processor] Push notification error:", {
                reminderId: reminderIdStr,
                userId: userIdStr,
                error: pushErr instanceof Error ? pushErr.message : String(pushErr),
              });

              const pushMsg = pushErr instanceof Error ? pushErr.message : String(pushErr);
              const isSubscriptionError = pushMsg.includes("All included players are not subscribed");
              if (isSubscriptionError) {
                notifRecord.status = "SENT";
                notifRecord.sentAt = new Date();
                notifRecord.metadata = {
                  ...(notifRecord.metadata || {}),
                  deliveryError: "NO_ACTIVE_SUBSCRIPTION",
                };
                notifRecord.markModified("metadata");
                await notifRecord.save();
              } else {
                // Keep record as SENT for in-app panel even if push delivery had issues
                notifRecord.status = "SENT";
                notifRecord.metadata = {
                  ...(notifRecord.metadata || {}),
                  pushDeliveryError: pushErr instanceof Error ? pushErr.message : String(pushErr),
                };
                notifRecord.markModified("metadata");
                await notifRecord.save();
              }
            }
          }
        }

        // Mark reminder as sent in database
        await Reminder.updateOne({ _id: reminder._id }, { status: "sent" });

        // Generate next occurrence for recurring routines
        if (reminder.entityType === "Routine" && reminder.metadata?.isMainReminder) {
          const routine = await Routine.findById(reminder.entityId);
          if (routine && routine.schedule && routine.schedule.length > 0) {
            const existingPending = await Reminder.findOne({
              userId: reminder.userId,
              entityType: "Routine",
              entityId: reminder.entityId,
              status: "pending",
              "metadata.isMainReminder": true,
            });

            if (!existingPending) {
              const nextDate = new Date(reminder.remindAt.getTime());
              if (routine.schedule.includes("Daily")) {
                nextDate.setDate(nextDate.getDate() + 1);
              } else {
                const daysOfWeek = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
                let daysToAdd = 1;
                while (daysToAdd <= 7) {
                  nextDate.setDate(nextDate.getDate() + 1);
                  const dayName = daysOfWeek[nextDate.getDay()];
                  if (routine.schedule.includes(dayName)) {
                    break;
                  }
                  daysToAdd++;
                }
              }

              if (nextDate.getTime() > reminder.remindAt.getTime()) {
                await Reminder.create({
                  userId: reminder.userId,
                  entityType: "Routine",
                  entityId: reminder.entityId,
                  remindAt: nextDate,
                  notificationType: reminder.notificationType,
                  metadata: { ...reminder.metadata, isMainReminder: true },
                });

                if (routine.startDate && routine.items) {
                  const baseDateStr = nextDate.toISOString().split("T")[0];
                  for (let i = 0; i < routine.items.length; i++) {
                    const item = routine.items[i] as { isCompleted?: boolean; title?: string; remindAtStart?: boolean; startTime?: string; remindAtEnd?: boolean; endTime?: string };
                    if (item.remindAtStart && item.startTime) {
                      const dt = new Date(`${baseDateStr}T${item.startTime}:00`);
                      if (!isNaN(dt.getTime())) {
                        await Reminder.create({
                          userId: reminder.userId,
                          entityType: "Routine",
                          entityId: routine._id.toString(),
                          remindAt: dt,
                          notificationType: "in-app",
                          metadata: { isStepReminder: true, stepIndex: i, type: "start", title: item.title },
                        });
                      }
                    }
                    if (item.remindAtEnd && item.endTime) {
                      const dt = new Date(`${baseDateStr}T${item.endTime}:00`);
                      if (!isNaN(dt.getTime())) {
                        await Reminder.create({
                          userId: reminder.userId,
                          entityType: "Routine",
                          entityId: routine._id.toString(),
                          remindAt: dt,
                          notificationType: "in-app",
                          metadata: { isStepReminder: true, stepIndex: i, type: "end", title: item.title },
                        });
                      }
                    }
                  }
                }
              }
            }
          }
        }
      } catch (err: unknown) {
        console.error(`Error processing reminder ${raw._id}:`, err);
        errors.push(err instanceof Error ? err.message : String(err));
        // Release lock on error so it can be safely retried
        await Reminder.updateOne({ _id: raw._id }, { status: "pending" });
      }
    }

    // Process daily summaries (Midnight overview & Morning summary based on user timezone)
    try {
      const summaryResult = await processDailySummaries({ userId: filterUserId });
      sentCount += (summaryResult.midnightSent + summaryResult.morningSent);
      if (summaryResult.errors.length > 0) {
        errors.push(...summaryResult.errors);
      }
    } catch (summaryErr: unknown) {
      console.error("[Reminder Processor] Error in daily summaries check:", summaryErr);
      errors.push((summaryErr instanceof Error ? summaryErr.message : String(summaryErr)) || String(summaryErr));
    }

    return { success: true, processedCount, sentCount, errors };
  } catch (error: unknown) {
    console.error("[Reminder Processor] Fatal error:", error);
    return { success: false, processedCount, sentCount, errors: [error instanceof Error ? error.message : String(error)] };
  }
}

export interface UserDayOverviewData {
  tasksToday: Array<{ title?: string; dueTime?: string; priority?: string }>;
  routinesToday: Array<{ title?: string }>;
  remindersToday: Array<{ entityType?: string }>;
  highPriorityTasks: Array<{ title?: string; dueTime?: string; priority?: string }>;
  firstTaskTime: string | null;
  firstName: string;
}

export async function gatherUserDayOverview(
  userId: mongoose.Types.ObjectId,
  timeZone: string,
  todayDateStr: string
): Promise<UserDayOverviewData> {
  const [activeTasks, activeRoutines, pendingReminders, userRecord] = await Promise.all([
    Task.find({
      userId,
      status: { $nin: ["Completed", "Cancelled"] },
    }).lean(),
    Routine.find({
      userId,
      isActive: true,
    }).lean(),
    Reminder.find({
      userId,
      status: "pending",
    }).lean(),
    User.findById(userId).select("name").lean(),
  ]);

  const tasksToday = (activeTasks || []).filter((t: { dueDate?: Date | string | null; status?: string }) => {
    if (!t.dueDate) return false;
    return formatDateInTz(new Date(t.dueDate), timeZone) === todayDateStr;
  });

  const highPriorityTasks = tasksToday.filter(
    (t: { priority?: string }) => t.priority === "High" || t.priority === "Urgent"
  );

  const tasksWithTimes = tasksToday
    .filter((t: { dueTime?: string }) => !!t.dueTime)
    .sort((a: { dueTime?: string }, b: { dueTime?: string }) => (a.dueTime || "").localeCompare(b.dueTime || ""));
  const firstTaskTime = tasksWithTimes.length > 0 ? formatTimeDisplay(tasksWithTimes[0].dueTime) : null;

  let weekdayName = "Monday";
  try {
    weekdayName = new Intl.DateTimeFormat("en-US", { timeZone, weekday: "long" }).format(new Date());
  } catch {}

  const routinesToday = (activeRoutines || []).filter((r: { frequency?: string; schedule?: string[] }) => {
    if (!r.schedule || r.schedule.length === 0) return true;
    return r.schedule.includes("Daily") || r.schedule.includes(weekdayName);
  });

  const remindersToday = (pendingReminders || []).filter((r: { remindAt?: Date | string }) => {
    if (!r.remindAt) return false;
    return formatDateInTz(new Date(r.remindAt), timeZone) === todayDateStr;
  });

  const firstName = userRecord?.name ? userRecord.name.split(" ")[0] : "";

  return {
    tasksToday,
    routinesToday,
    remindersToday,
    highPriorityTasks,
    firstTaskTime,
    firstName,
  };
}

export interface ProcessDailySummariesOptions {
  userId?: string;
  forceType?: "MIDNIGHT_OVERVIEW" | "MORNING_SUMMARY" | "DAILY_OVERVIEW";
}

export interface ProcessDailySummariesResult {
  midnightSent: number;
  morningSent: number;
  errors: string[];
}

export async function processDailySummaries(
  options: ProcessDailySummariesOptions = {}
): Promise<ProcessDailySummariesResult> {
  const errors: string[] = [];
  let midnightSent = 0;
  let morningSent = 0;

  try {
    await dbConnect();
    const now = new Date();

    const prefQuery: Record<string, unknown> = {};
    if (options.userId) {
      const userObjId = mongoose.Types.ObjectId.isValid(options.userId)
        ? new mongoose.Types.ObjectId(options.userId)
        : options.userId;
      prefQuery.userId = userObjId;
    }

    const preferences = await NotificationPreference.find(prefQuery).lean();

    // If options.userId specified and no pref found yet, create default
    if (options.userId && preferences.length === 0) {
      const uId = mongoose.Types.ObjectId.isValid(options.userId)
        ? new mongoose.Types.ObjectId(options.userId)
        : options.userId;
      const [userDoc, activePush] = await Promise.all([
        User.findById(uId).select("preferences.timezone").lean(),
        PushRegistration.exists({ userId: uId, isActive: true }),
      ]);
      const userTz = (userDoc as { preferences?: { timezone?: string } })?.preferences?.timezone || "UTC";
      const createdPref = await NotificationPreference.create({
        userId: uId,
        pushEnabled: Boolean(activePush),
        taskReminders: true,
        routineReminders: true,
        dailyOverview: { enabled: true, time: "00:00" },
        morningSummary: { enabled: true, time: "07:00" },
        timezone: userTz,
      });
      preferences.push(createdPref.toObject());
    }

    for (const pref of preferences) {
      try {
        const userIdStr = pref.userId.toString();
        const userObjId = new mongoose.Types.ObjectId(userIdStr);
        let tz = pref.timezone || "UTC";
        if (!tz || tz === "UTC") {
          const uDoc = await User.findById(userObjId).select("preferences.timezone").lean() as { preferences?: { timezone?: string } } | null;
          if (uDoc?.preferences?.timezone && uDoc.preferences.timezone !== "UTC") {
            tz = uDoc.preferences.timezone;
          }
        }

        let localHour = 0;
        let localMinute = 0;
        try {
          const timeParts = new Intl.DateTimeFormat("en-GB", {
            timeZone: tz,
            hour: "2-digit",
            minute: "2-digit",
            hour12: false,
          }).format(now).split(":");
          localHour = parseInt(timeParts[0], 10);
          localMinute = parseInt(timeParts[1], 10);
        } catch {
          console.warn(`[Daily Summaries] Invalid timezone ${tz} for user ${userIdStr}, fallback to UTC`);
          localHour = now.getUTCHours();
          localMinute = now.getUTCMinutes();
        }

        const todayDateStr = formatDateInTz(now, tz);
        const localMinutesNow = localHour * 60 + localMinute;

        // 1. Daily Overview (User-configured scheduled time, default 00:00 / 12:00 AM user-local time)
        const isDailyOverviewEnabled = pref.dailyOverview?.enabled !== false;
        const targetOverviewTime = pref.dailyOverview?.time || "00:00";
        const [targetOverviewH, targetOverviewM] = targetOverviewTime.split(":").map(Number);
        const targetOverviewMinutes =
          (isNaN(targetOverviewH) ? 0 : targetOverviewH) * 60 + (isNaN(targetOverviewM) ? 0 : targetOverviewM);
        const isDailyOverviewWindow =
          (localMinutesNow >= targetOverviewMinutes && localMinutesNow < targetOverviewMinutes + 300) ||
          options.forceType === "MIDNIGHT_OVERVIEW" ||
          options.forceType === "DAILY_OVERVIEW";

        if (isDailyOverviewEnabled && isDailyOverviewWindow) {
          const midnightKey = `daily_overview_${userIdStr}_${todayDateStr}`;
          const existingMidnight = await Notification.findOne({
            userId: userObjId,
            $or: [
              { "metadata.idempotencyKey": midnightKey },
              {
                type: "DAILY_SUMMARY",
                "metadata.summaryType": "MIDNIGHT_OVERVIEW",
                "metadata.summaryDate": todayDateStr,
              },
            ],
          });

          if (!existingMidnight) {
            const data = await gatherUserDayOverview(userObjId, tz, todayDateStr);
            const summaryParts: string[] = [];
            if (data.tasksToday.length > 0) {
              summaryParts.push(`${data.tasksToday.length} task${data.tasksToday.length > 1 ? "s" : ""}`);
            }
            if (data.routinesToday.length > 0) {
              summaryParts.push(`${data.routinesToday.length} routine${data.routinesToday.length > 1 ? "s" : ""}`);
            }
            if (data.remindersToday.length > 0) {
              summaryParts.push(`${data.remindersToday.length} reminder${data.remindersToday.length > 1 ? "s" : ""}`);
            }

            let body = "Today you have a clear schedule planned. Take time to plan ahead or focus on your goals.";
            if (summaryParts.length > 0) {
              const joined = formatListGrammar(summaryParts);
              body = `Today you have ${joined} planned.`;
              if (data.highPriorityTasks.length > 0) {
                body += ` (${data.highPriorityTasks.length} high priority)`;
              }
            }

            const title = "Your Day Overview is Ready 🌙";

            const notifRecord = await Notification.create({
              userId: userObjId,
              type: "DAILY_SUMMARY",
              title,
              body,
              url: "/dashboard",
              entityType: "SYSTEM",
              scheduledAt: now,
              sentAt: now,
              status: pref.pushEnabled ? "SENDING" : "SENT",
              metadata: {
                idempotencyKey: midnightKey,
                summaryType: "MIDNIGHT_OVERVIEW",
                summaryDate: todayDateStr,
                timezone: tz,
                priority: "medium",
                taskCount: data.tasksToday.length,
                routineCount: data.routinesToday.length,
                reminderCount: data.remindersToday.length,
              },
            });

            midnightSent++;

            // Real-time SSE dispatch
            notifyUserViaSSE(userIdStr, {
              type: "DAILY_SUMMARY_CREATED",
              notificationId: notifRecord._id.toString(),
            });

            if (pref.pushEnabled) {
              try {
                await sendPushNotification({
                  userId: userIdStr,
                  title,
                  body,
                  url: "/dashboard",
                  type: "DAILY_SUMMARY",
                  collapseId: notifRecord._id.toString(),
                  metadata: {
                    notificationId: notifRecord._id.toString(),
                    idempotencyKey: midnightKey,
                  },
                });
                notifRecord.status = "SENT";
                await notifRecord.save();
              } catch (pushErr: unknown) {
                console.error("[Daily Summaries] Push error for midnight overview:", pushErr);
                notifRecord.status = "SENT";
                notifRecord.metadata = {
                  ...(notifRecord.metadata || {}),
                  pushDeliveryError: pushErr instanceof Error ? pushErr.message : String(pushErr),
                };
                notifRecord.markModified("metadata");
                await notifRecord.save();
              }
            }
          }
        }

        // 2. Morning Summary (User-configured time, default 07:00 AM user-local time)
        const isMorningSummaryEnabled = pref.morningSummary?.enabled !== false;
        const targetMorningTime = pref.morningSummary?.time || "07:00";
        const [targetH, targetM] = targetMorningTime.split(":").map(Number);
        const targetMinutes = (isNaN(targetH) ? 7 : targetH) * 60 + (isNaN(targetM) ? 0 : targetM);
        const isMorningWindow =
          (localMinutesNow >= targetMinutes && localMinutesNow < targetMinutes + 300) ||
          options.forceType === "MORNING_SUMMARY";

        if (isMorningSummaryEnabled && isMorningWindow) {
          const morningKey = `morning_summary_${userIdStr}_${todayDateStr}`;
          const existingMorning = await Notification.findOne({
            userId: userObjId,
            $or: [
              { "metadata.idempotencyKey": morningKey },
              {
                type: "MORNING_SUMMARY",
                "metadata.summaryDate": todayDateStr,
              },
            ],
          });

          if (!existingMorning) {
            const data = await gatherUserDayOverview(userObjId, tz, todayDateStr);
            const title = data.firstName ? `Good morning, ${data.firstName} ☀️` : `Good morning ☀️`;

            let body = "Here is what’s ahead for today.";
            const parts: string[] = [];
            if (data.tasksToday.length > 0) parts.push(`${data.tasksToday.length} task${data.tasksToday.length > 1 ? "s" : ""}`);
            if (data.routinesToday.length > 0) parts.push(`${data.routinesToday.length} routine${data.routinesToday.length > 1 ? "s" : ""}`);
            if (data.remindersToday.length > 0) parts.push(`${data.remindersToday.length} reminder${data.remindersToday.length > 1 ? "s" : ""}`);

            if (parts.length > 0) {
              const joined = formatListGrammar(parts);
              body = `Today: ${joined}.`;
              if (data.firstTaskTime) {
                body += ` Start with your ${data.firstTaskTime} task.`;
              } else if (data.highPriorityTasks.length > 0) {
                body += ` ${data.highPriorityTasks.length} high-priority item${data.highPriorityTasks.length > 1 ? "s" : ""} to tackle.`;
              }
            } else {
              body = "Your agenda is clear today. Have a productive and relaxing day!";
            }

            const notifRecord = await Notification.create({
              userId: userObjId,
              type: "MORNING_SUMMARY",
              title,
              body,
              url: "/dashboard",
              entityType: "SYSTEM",
              scheduledAt: now,
              sentAt: now,
              status: pref.pushEnabled ? "SENDING" : "SENT",
              metadata: {
                idempotencyKey: morningKey,
                summaryType: "MORNING_SUMMARY",
                summaryDate: todayDateStr,
                timezone: tz,
                priority: "medium",
                taskCount: data.tasksToday.length,
                routinesCount: data.routinesToday.length,
                remindersCount: data.remindersToday.length,
              },
            });

            morningSent++;

            // Real-time SSE dispatch
            notifyUserViaSSE(userIdStr, {
              type: "MORNING_SUMMARY_CREATED",
              notificationId: notifRecord._id.toString(),
            });

            if (pref.pushEnabled) {
              try {
                await sendPushNotification({
                  userId: userIdStr,
                  title,
                  body,
                  url: "/dashboard",
                  type: "MORNING_SUMMARY",
                  collapseId: notifRecord._id.toString(),
                  metadata: {
                    notificationId: notifRecord._id.toString(),
                    idempotencyKey: morningKey,
                  },
                });
                notifRecord.status = "SENT";
                await notifRecord.save();
              } catch (pushErr: unknown) {
                console.error("[Daily Summaries] Push error for morning summary:", pushErr);
                notifRecord.status = "SENT";
                notifRecord.metadata = {
                  ...(notifRecord.metadata || {}),
                  pushDeliveryError: pushErr instanceof Error ? pushErr.message : String(pushErr),
                };
                notifRecord.markModified("metadata");
                await notifRecord.save();
              }
            }
          }
        }
      } catch (userErr: unknown) {
        console.error(`[Daily Summaries] Error processing user ${pref.userId}:`, userErr);
        errors.push((userErr instanceof Error ? userErr.message : String(userErr)) || String(userErr));
      }
    }
  } catch (err: unknown) {
    console.error("[Daily Summaries] Fatal error:", err);
    errors.push(err instanceof Error ? err.message : String(err));
  }

  return { midnightSent, morningSent, errors };
}
