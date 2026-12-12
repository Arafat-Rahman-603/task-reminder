import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import dbConnect from "@/lib/db";
import User from "@/models/User";
import { OAuthAccessToken } from "@/models/OAuthAccessToken";
import { NotificationPreference } from "@/models/NotificationPreference";
import bcrypt from "bcryptjs";
import { z } from "zod";
import { isAvatarPreset } from "@/lib/comm/avatars";
import { deleteImage, verifyPublicIdOwnership } from "@/lib/cloudinary-server";
import { isValidPublicId, sanitizeHref } from "@/lib/security-utils";

const profileSchema = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  currency: z.string().length(3).optional(),
  timezone: z.string().min(1).max(100).optional(),
  avatarUrl: z
    .string()
    .refine(
      (v) =>
        isAvatarPreset(v) ||
        Boolean(sanitizeHref(v)),
      "Invalid avatar URL or preset"
    )
    .optional()
    .nullable(),
  avatarPublicId: z.string().optional().nullable(),
});

const passwordSchema = z.object({
  currentPassword: z.string().min(1).max(128),
  newPassword: z.string().min(6, "Password must be at least 6 characters").max(128),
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
    const user = (await User.findById(userId)
      .select(
        "name email createdAt preferences.currency preferences.timezone emailVerified avatarUrl avatarPublicId subscription accountType isSuspended accountStatus status"
      )
      .lean()) as { isSuspended?: boolean; accountStatus?: string; status?: string } | null;

    if (
      !user ||
      user.isSuspended ||
      user.accountStatus === "suspended" ||
      user.status === "suspended"
    ) {
      return NextResponse.json({ error: "Account suspended or not found" }, { status: 403 });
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

    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
    }

    await dbConnect();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const userId = (session.user as any).id;
    const user = await User.findById(userId);

    if (!user || user.isSuspended || user.status === "suspended") {
      return NextResponse.json({ error: "User not found or suspended" }, { status: 404 });
    }

    const hasProfileFields =
      body.name !== undefined ||
      body.currency !== undefined ||
      body.timezone !== undefined ||
      body.avatarUrl !== undefined ||
      body.avatarPublicId !== undefined;
    const hasPasswordFields = body.currentPassword !== undefined || body.newPassword !== undefined;

    if (!hasProfileFields && !hasPasswordFields) {
      return NextResponse.json({ error: "No valid update fields provided" }, { status: 400 });
    }

    let oldAvatarPublicIdToDelete: string | null = null;

    if (hasProfileFields) {
      const validated = profileSchema.parse(body);

      if (validated.timezone !== undefined) {
        try {
          Intl.DateTimeFormat(undefined, { timeZone: validated.timezone });
        } catch {
          return NextResponse.json({ error: "Invalid timezone" }, { status: 400 });
        }
      }

      if (
        validated.avatarPublicId &&
        !isAvatarPreset(validated.avatarUrl)
      ) {
        if (!isValidPublicId(validated.avatarPublicId)) {
          return NextResponse.json({ error: "Invalid avatarPublicId" }, { status: 400 });
        }
        const ownedAvatar = await verifyPublicIdOwnership(userId, validated.avatarPublicId, {
          requiredPrefix: "manageo/avatars/",
        });
        if (!ownedAvatar) {
          return NextResponse.json(
            { error: "Forbidden: avatarPublicId does not belong to an uploaded avatar" },
            { status: 403 }
          );
        }
      }

      if (validated.name !== undefined) user.name = validated.name;
      if (validated.currency !== undefined) user.preferences.currency = validated.currency;
      if (validated.timezone !== undefined) {
        user.preferences.timezone = validated.timezone;
        await NotificationPreference.findOneAndUpdate(
          { userId: user._id },
          { $set: { timezone: validated.timezone } },
          { upsert: true }
        );
      }

      const previousAvatarPublicId = user.avatarPublicId || null;

      if (validated.avatarUrl !== undefined) {
        user.avatarUrl = validated.avatarUrl || undefined;
        if (validated.avatarUrl && isAvatarPreset(validated.avatarUrl)) {
          if (previousAvatarPublicId) oldAvatarPublicIdToDelete = previousAvatarPublicId;
          user.avatarPublicId = undefined;
        }
      }
      if (validated.avatarPublicId !== undefined && !isAvatarPreset(validated.avatarUrl)) {
        const nextPublicId = validated.avatarPublicId || undefined;
        if (previousAvatarPublicId && previousAvatarPublicId !== nextPublicId) {
          oldAvatarPublicIdToDelete = previousAvatarPublicId;
        }
        user.avatarPublicId = nextPublicId;
      }

      if (validated.avatarUrl === null) user.avatarUrl = undefined;
      if (validated.avatarPublicId === null) {
        if (previousAvatarPublicId) oldAvatarPublicIdToDelete = previousAvatarPublicId;
        user.avatarPublicId = undefined;
      }
    }

    if (hasPasswordFields) {
      const validatedPwd = passwordSchema.parse(body);
      if (!user.passwordHash) {
        return NextResponse.json(
          { error: "This account uses Google Sign-In and has no local password set." },
          { status: 400 }
        );
      }
      const isValid = await bcrypt.compare(validatedPwd.currentPassword, user.passwordHash);
      if (!isValid) {
        return NextResponse.json({ error: "Current password is incorrect" }, { status: 400 });
      }
      user.passwordHash = await bcrypt.hash(validatedPwd.newPassword, 12);
      await OAuthAccessToken.updateMany(
        { userId: user._id, revokedAt: null },
        { $set: { revokedAt: new Date() } }
      ).catch(() => {});
    }

    await user.save();

    if (oldAvatarPublicIdToDelete) {
      deleteImage(oldAvatarPublicIdToDelete).catch(console.error);
    }

    return NextResponse.json({
      success: true,
      message: hasPasswordFields && !hasProfileFields ? "Password changed successfully" : "Profile updated",
    });
  } catch (error: unknown) {
    if (error instanceof z.ZodError) {
      return NextResponse.json({ error: error.errors[0].message }, { status: 400 });
    }
    console.error("Profile PATCH error:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
