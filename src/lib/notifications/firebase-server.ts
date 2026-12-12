import { z } from "zod";
import { getAdminMessaging } from "@/lib/firebaseAdmin";
import dbConnect from "@/lib/db";
import { PushRegistration } from "@/models/PushRegistration";
import { sendPushNotification as sendOneSignalPush } from "@/lib/notifications/onesignal-server";
import mongoose from "mongoose";

const SendPushSchema = z.object({
  userId: z.string().or(z.array(z.string())),
  title: z.string(),
  body: z.string(),
  url: z.string().optional(),
  type: z.string().optional(),
  entityId: z.string().optional(),
  collapseId: z.string().optional(),
  metadata: z.record(z.any()).optional(),
});

export type SendPushInput = z.infer<typeof SendPushSchema>;

const PERMANENT_INVALID_TOKEN_CODES = new Set([
  "messaging/registration-token-not-registered",
  "messaging/invalid-registration-token",
  "messaging/mismatched-credential",
  "messaging/invalid-argument",
]);

async function trySendOneSignalFallback(input: SendPushInput) {
  try {
    return await sendOneSignalPush(input);
  } catch (fallbackErr) {
    console.warn(
      "[Firebase Server] OneSignal fallback failed or not configured:",
      fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr)
    );
    return null;
  }
}

export async function sendPushNotification(input: SendPushInput) {
  const parsed = SendPushSchema.safeParse(input);
  if (!parsed.success) {
    console.error("Invalid push notification payload:", parsed.error);
    throw new Error("Invalid push notification payload");
  }

  const { userId, title, body, url, type, entityId, collapseId, metadata } = parsed.data;

  const messaging = getAdminMessaging();
  if (!messaging) {
    console.warn("Firebase Admin messaging is not configured. Trying OneSignal fallback.");
    return trySendOneSignalFallback(parsed.data);
  }

  const targetUserIds = Array.isArray(userId) ? userId : [userId];

  let finalUrl = url;
  if (finalUrl && finalUrl.startsWith("/")) {
    const baseUrl = process.env.NEXT_PUBLIC_APP_URL || "https://manageo.axiomixs.com";
    finalUrl = `${baseUrl}${finalUrl}`;
  }

  try {
    await dbConnect();

    const objectIds = targetUserIds
      .filter((id) => mongoose.Types.ObjectId.isValid(id))
      .map((id) => new mongoose.Types.ObjectId(id));
    if (objectIds.length === 0) {
      return trySendOneSignalFallback(parsed.data);
    }

    const registrations = await PushRegistration.find({
      userId: { $in: objectIds },
      isActive: true,
    });

    if (!registrations.length) {
      console.log("[Firebase Server] No active FCM registrations found for users:", targetUserIds);
      return trySendOneSignalFallback(parsed.data);
    }

    const tokens = registrations.map((reg) => reg.fcmToken);

    console.log("[Firebase Server] Sending notification to", tokens.length, "devices:", {
      targetUserIds,
      type,
      entityId,
      collapseId,
    });

    const baseUrl = process.env.NEXT_PUBLIC_APP_URL || "https://manageo.axiomixs.com";
    const iconUrl = `${baseUrl}/icon-192x192.png`;
    const badgeUrl = `${baseUrl}/monochrome-icon.png`;

    function getTTLForType(pushType?: string): string {
      switch (pushType) {
        case "comm_call":
          return "120"; // 2 minutes for calls
        case "comm_message":
          return "3600"; // 1 hour for chat messages
        case "task_reminder":
        case "routine_reminder":
        case "TASK_REMINDER":
        case "ROUTINE_REMINDER":
          return "14400"; // 4 hours
        case "morning_summary":
        case "MORNING_SUMMARY":
          return "21600"; // 6 hours
        case "daily_overview":
        case "DAILY_SUMMARY":
          return "43200"; // 12 hours
        default:
          return "86400"; // 24 hours
      }
    }

    const isCall = type === "comm_call";
    const message = {
      tokens,
      notification: {
        title,
        body,
      },
      webpush: {
        headers: {
          Urgency: "high",
          TTL: getTTLForType(type),
        },
        notification: {
          title,
          body,
          icon: iconUrl,
          badge: badgeUrl,
          tag: collapseId || entityId || type || "manageo-notification",
          renotify: true,
          requireInteraction: isCall,
          data: {
            url: finalUrl || `${baseUrl}/dashboard`,
          },
        },
        fcmOptions: {
          link: finalUrl || `${baseUrl}/dashboard`,
        },
      },
      android: {
        priority: "high" as const,
        ttl: parseInt(getTTLForType(type), 10) * 1000,
        notification: {
          title,
          body,
          priority: "high" as const,
          defaultSound: true,
          channelId: isCall ? "manageo-calls" : "manageo-reminders",
        },
      },
      data: {
        title,
        body,
        icon: iconUrl,
        badge: badgeUrl,
        type: type || "",
        entityId: entityId || "",
        notificationId: collapseId || "",
        url: finalUrl || `${baseUrl}/dashboard`,
        ...(metadata
          ? Object.fromEntries(
            Object.entries(metadata).map(([k, v]) => [k, String(v)])
          )
          : {}),
      },
    };

    const response = await messaging.sendEachForMulticast(message);

    console.log("[Firebase Server] Notification sent:", {
      successCount: response.successCount,
      failureCount: response.failureCount,
    });

    if (response.failureCount > 0) {
      const permanentlyInvalidTokens: string[] = [];
      response.responses.forEach(
        (resp: { success: boolean; error?: { code?: string; message?: string } }, idx: number) => {
          if (!resp.success) {
            const errCode = resp.error?.code || "";
            console.error("[Firebase Server] Error for token", tokens[idx], errCode, resp.error);
            if (PERMANENT_INVALID_TOKEN_CODES.has(errCode)) {
              permanentlyInvalidTokens.push(tokens[idx]);
            }
          }
        }
      );

      if (permanentlyInvalidTokens.length > 0) {
        console.log(
          "[Firebase Server] Deactivating",
          permanentlyInvalidTokens.length,
          "permanently invalid tokens"
        );
        await PushRegistration.updateMany(
          { fcmToken: { $in: permanentlyInvalidTokens } },
          { $set: { isActive: false } }
        );
      }
    }

    if (response.successCount === 0) {
      await trySendOneSignalFallback(parsed.data);
    }

    return response;
  } catch (error) {
    console.error("[Firebase Server] Failed to send push notification:", error);
    return trySendOneSignalFallback(parsed.data);
  }
}
