import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import dbConnect from "@/lib/db";
import User from "@/models/User";
import { NotificationPreference } from "@/models/NotificationPreference";
import bcrypt from "bcryptjs";
import { z } from "zod";

import { isAvatarPreset } from "@/lib/comm/avatars";

const profileSchema = z.object({
  name: z.string().min(1).max(200).optional(),
  currency: z.string().length(3).optional(),
  timezone: z.string().min(1).max(100).optional(),
  avatarUrl: z
    .string()
    .refine(
      (v) =>
        isAvatarPreset(v) ||
        v.startsWith("/api/") ||
        /^https?:\/\/.+/i.test(v),
      "Invalid avatar URL or preset"
    )
    .optional()
    .nullable(),
  avatarPublicId: z.string().optional().nullable(),
});

const passwordSchema = z.object({
  currentPassword: z.string().min(1),
  newPassword: z.string().min(6),
});

export async function GET() {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    await dbConnect();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const userId = (session.user as any).id;
    const user = await User.findById(userId).select("name email createdAt preferences.currency preferences.timezone emailVerified avatarUrl avatarPublicId subscription accountType").lean();

    if (!user) {
      return NextResponse.json({ error: "User not found" }, { status: 404 });
    }

    return NextResponse.json({ user: JSON.parse(JSON.stringify(user)) });
  } catch (error) {
    console.error("Profile GET error:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const body = await req.json();
    await dbConnect();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const userId = (session.user as any).id;
    const user = await User.findById(userId);

    if (!user) {
      return NextResponse.json({ error: "User not found" }, { status: 404 });
    }

    // Handle profile info update
    if (body.name !== undefined || body.currency !== undefined || body.timezone !== undefined || body.avatarUrl !== undefined || body.avatarPublicId !== undefined) {
      const validated = profileSchema.parse(body);
      if (validated.name !== undefined) user.name = validated.name;
      if (validated.currency !== undefined) user.preferences.currency = validated.currency;
      if (validated.timezone !== undefined) {
        user.preferences.timezone = validated.timezone;
        // Sync to NotificationPreference to keep notifications and reminders in sync
        await NotificationPreference.findOneAndUpdate(
          { userId: user._id },
          { $set: { timezone: validated.timezone } },
          { upsert: true }
        );
      }
      if (validated.avatarUrl !== undefined) {
        user.avatarUrl = validated.avatarUrl || undefined;
        if (validated.avatarUrl && isAvatarPreset(validated.avatarUrl)) {
          user.avatarPublicId = undefined;
        }
      }
      if (validated.avatarPublicId !== undefined && !isAvatarPreset(validated.avatarUrl)) {
        user.avatarPublicId = validated.avatarPublicId || undefined;
      }
      
      // If it's explicitly null, remove them
      if (validated.avatarUrl === null) user.avatarUrl = undefined;
      if (validated.avatarPublicId === null) user.avatarPublicId = undefined;

      await user.save();
      return NextResponse.json({ success: true, message: "Profile updated" });
    }

    // Handle password change
    if (body.currentPassword !== undefined) {
      const validated = passwordSchema.parse(body);
      const isValid = await bcrypt.compare(validated.currentPassword, user.passwordHash);
      if (!isValid) {
        return NextResponse.json({ error: "Current password is incorrect" }, { status: 400 });
      }
      user.passwordHash = await bcrypt.hash(validated.newPassword, 12);
      await user.save();
      return NextResponse.json({ success: true, message: "Password changed successfully" });
    }

    return NextResponse.json({ error: "No valid update fields provided" }, { status: 400 });
  } catch (error: unknown) {
    if (error instanceof z.ZodError) {
      return NextResponse.json({ error: error.errors[0].message }, { status: 400 });
    }
    console.error("Profile PATCH error:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
