import mongoose from "mongoose";
import Account from "@/models/Account";
import { Notification } from "@/models/Notification";
import { notifyUserViaSSE } from "@/lib/notifications/sse-service";

export async function checkAccountLowBalance(
  userId: mongoose.Types.ObjectId | string,
  accountId: string,
  currentBalance: number
) {
  try {
    const acc = await Account.findOne({ _id: accountId, userId });
    if (!acc || acc.lowBalanceThreshold == null) return;

    const threshold = parseFloat(acc.lowBalanceThreshold.toString());
    if (isNaN(threshold) || threshold <= 0) return;

    if (currentBalance <= threshold) {
      const todayDateStr = new Date().toISOString().split("T")[0];
      const idempotencyKey = `low_balance_${accountId}_${todayDateStr}`;

      const existingAlert = await Notification.findOne({
        userId,
        "metadata.idempotencyKey": idempotencyKey,
      });

      if (!existingAlert) {
        const notif = await Notification.create({
          userId,
          type: "BUDGET_ALERT",
          title: "Low Balance Warning ⚠️",
          body: `Your account “${acc.name}” balance (${acc.currency} ${currentBalance.toLocaleString()}) has fallen below your threshold of ${acc.currency} ${threshold.toLocaleString()}.`,
          url: "/dashboard/money",
          entityType: "BUDGET",
          entityId: accountId,
          status: "SENT",
          sentAt: new Date(),
          metadata: {
            idempotencyKey,
            accountId,
            currentBalance,
            threshold,
          },
        });

        notifyUserViaSSE(userId.toString(), {
          type: "NOTIFICATION_CREATED",
          notificationId: notif._id.toString(),
        });
      }
    }
  } catch (err) {
    console.error("[LowBalanceCheck] Error:", err);
  }
}
