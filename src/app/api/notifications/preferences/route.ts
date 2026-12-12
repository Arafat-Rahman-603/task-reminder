import { NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import dbConnect from "@/lib/db";
import { NotificationPreference } from "@/models/NotificationPreference";
import User from "@/models/User";
import mongoose from "mongoose";
import { z } from "zod";

const timeHhMm = z.string().regex(/^([01]\d|2[0-3]):([0-5]\d)$/, "Invalid HH:mm time");

const notificationPreferencesSchema = z
  .object({
    pushEnabled: z.boolean().optional(),
    taskReminders: z.boolean().optional(),
    routineReminders: z.boolean().optional(),
    dailyOverview: z
      .object({
        enabled: z.boolean().optional(),
        time: timeHhMm.optional(),
      })
      .optional(),
    morningSummary: z
      .object({
        enabled: z.boolean().optional(),
        time: timeHhMm.optional(),
      })
      .optional(),
    quietHours: z
      .object({
        enabled: z.boolean().optional(),
        start: timeHhMm.optional(),
        end: timeHhMm.optional(),
      })
      .optional(),
    timezone: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .refine((tz) => {
        try {
          new Intl.DateTimeFormat("en-US", { timeZone: tz });
          return true;
        } catch {
          return false;
        }
      }, "Invalid IANA timezone")
      .optional(),
  })
  .strict();

export async function GET(req: Request) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    await dbConnect();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const userId = new mongoose.Types.ObjectId((session.user as any).id);

    let pref = await NotificationPreference.findOne({ userId });

    if (!pref) {
      // Prioritize existing customized user.preferences.timezone if set, otherwise use client query timezone
      const url = new URL(req.url);
      const clientTimezone = url.searchParams.get('timezone');
      const userDoc = await User.findById(userId).select("preferences.timezone").lean();
      const existingUserTz = (userDoc as { preferences?: { timezone?: string } } | null)?.preferences?.timezone;
      const initialTz = (existingUserTz && existingUserTz !== "UTC") ? existingUserTz : (clientTimezone || existingUserTz || "UTC");

      pref = await NotificationPreference.create({
        userId,
        pushEnabled: false,
        taskReminders: true,
        routineReminders: true,
        dailyOverview: {
          enabled: true,
          time: "00:00",
        },
        morningSummary: {
          enabled: true,
          time: "07:00",
        },
        quietHours: {
          enabled: false,
          start: "22:00",
          end: "07:00",
        },
        timezone: initialTz,
      });
    } else {
      let needsSave = false;
      if (!pref.dailyOverview) {
        pref.dailyOverview = { enabled: true, time: "00:00" };
        needsSave = true;
      }
      if (!pref.morningSummary) {
        pref.morningSummary = { enabled: true, time: "07:00" };
        needsSave = true;
      }
      // If user profile has a customized timezone (e.g. Asia/Dhaka) and pref is out of sync or default UTC, sync it
      const userDoc = await User.findById(userId).select("preferences.timezone").lean();
      const existingUserTz = (userDoc as { preferences?: { timezone?: string } } | null)?.preferences?.timezone;
      if (existingUserTz && existingUserTz !== "UTC" && pref.timezone !== existingUserTz) {
        pref.timezone = existingUserTz;
        needsSave = true;
      }
      if (needsSave) {
        await pref.save();
      }
    }

    return NextResponse.json({ preferences: pref });
  } catch (error) {
    console.error("Failed to fetch notification preferences:", error);
    return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
  }
}

export async function PUT(req: Request) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    let rawBody: unknown;
    try {
      rawBody = await req.json();
    } catch {
      return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
    }

    const parsed = notificationPreferencesSchema.safeParse(rawBody);
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0]?.message || "Invalid notification preferences" },
        { status: 400 }
      );
    }
    const body = parsed.data;

    await dbConnect();
    const userId = new mongoose.Types.ObjectId(session.user.id);

    const updated = await NotificationPreference.findOneAndUpdate(
      { userId },
      { $set: body },
      { returnDocument: 'after', upsert: true }
    );

    // Sync timezone to User model if it was changed
    if (body.timezone) {
      await User.findByIdAndUpdate(userId, {
        $set: { "preferences.timezone": body.timezone }
      });
    }

    return NextResponse.json({ preferences: updated });
  } catch (error) {
    console.error("Failed to update notification preferences:", error);
    return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
  }
}
