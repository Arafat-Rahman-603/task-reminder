import { NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import dbConnect from "@/lib/db";
import { PushRegistration } from "@/models/PushRegistration";
import { NotificationPreference } from "@/models/NotificationPreference";
import mongoose from "mongoose";
import { z } from "zod";

const syncSubscriptionSchema = z.object({
  fcmToken: z.string().trim().min(10).max(4096).optional(),
  subscriptionId: z.string().trim().min(10).max(4096).optional(),
  userAgent: z.string().max(500).optional(),
  platform: z.string().max(100).optional(),
});

export async function POST(req: Request) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    let rawBody: unknown;
    try {
      rawBody = await req.json();
    } catch {
      return NextResponse.json({ error: "Missing or invalid JSON body" }, { status: 400 });
    }

    const parsed = syncSubscriptionSchema.safeParse(rawBody);
    if (!parsed.success) {
      return NextResponse.json({ error: "Invalid subscription payload" }, { status: 400 });
    }

    const fcmToken = parsed.data.fcmToken || parsed.data.subscriptionId;
    const { userAgent, platform } = parsed.data;

    if (!fcmToken) {
      return NextResponse.json({ error: "Missing fcmToken" }, { status: 400 });
    }

    await dbConnect();
    const userId = new mongoose.Types.ObjectId(session.user.id);

    // Update or create the push registration for this token
    await PushRegistration.findOneAndUpdate(
      { fcmToken },
      {
        $set: {
          userId,
          userAgent,
          platform,
          isActive: true,
          lastSeenAt: new Date()
        }
      },
      { upsert: true, returnDocument: "after" }
    );

    // Also update notification preference to ensure push is enabled
    const pref = await NotificationPreference.findOneAndUpdate(
      { userId },
      {
        $set: {
          pushEnabled: true,
        },
      },
      { upsert: true, returnDocument: "after" }
    );

    console.log('[Notification] FCM Token synced for user:', userId.toString());

    return NextResponse.json({ success: true, pref });
  } catch (error) {
    console.error("Failed to sync FCM subscription:", error);
    return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
  }
}
