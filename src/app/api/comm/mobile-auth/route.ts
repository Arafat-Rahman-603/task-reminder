import { NextRequest, NextResponse } from "next/server";
import bcrypt from "bcryptjs";
import { encode } from "next-auth/jwt";
import { z } from "zod";
import dbConnect from "@/lib/db";
import User from "@/models/User";
import { checkCommRateLimit, getClientIp } from "@/lib/comm/rate-limit";
import { resolveUserAvatarUrl } from "@/lib/comm/avatars";
import { getCommAuthSession } from "@/lib/comm/auth-helper";

export const dynamic = "force-dynamic";

const MobileLoginSchema = z.object({
  email: z.string().trim().email(),
  password: z.string().min(1).max(200),
});

export async function GET(req: NextRequest) {
  try {
    const session = await getCommAuthSession(req);
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    await dbConnect();
    const userDoc = await User.findById(session.user.id)
      .select("name email avatarUrl avatarPublicId isPlatformAdmin isSuspended accountStatus status preferences.commSettings")
      .lean();
    if (!userDoc) {
      return NextResponse.json({ error: "User not found" }, { status: 404 });
    }
    const statusRecord = userDoc as { isSuspended?: boolean; accountStatus?: string; status?: string };
    if (
      statusRecord.isSuspended ||
      statusRecord.accountStatus === "suspended" ||
      statusRecord.status === "suspended"
    ) {
      return NextResponse.json({ error: "Account is suspended" }, { status: 403 });
    }

    const commRaw = (
      userDoc.preferences as { commSettings?: Record<string, unknown> } | undefined
    )?.commSettings;

    return NextResponse.json({
      user: {
        id: userDoc._id.toString(),
        name: userDoc.name || session.user.name,
        email: userDoc.email || session.user.email,
        avatarUrl: resolveUserAvatarUrl({
          id: userDoc._id.toString(),
          name: userDoc.name,
          avatarUrl: userDoc.avatarUrl,
          avatarPublicId: userDoc.avatarPublicId,
        }),
        isPlatformAdmin: Boolean(userDoc.isPlatformAdmin),
        commSettings: {
          ringtone: (commRaw?.ringtone as string) || "manageo_chime",
          ringtoneVolume:
            typeof commRaw?.ringtoneVolume === "number" ? commRaw.ringtoneVolume : 0.8,
          muteMessageChime: Boolean(commRaw?.muteMessageChime),
          customRingtoneUrl: commRaw?.customRingtoneUrl
            ? String(commRaw.customRingtoneUrl)
            : undefined,
          customRingtonePublicId: commRaw?.customRingtonePublicId
            ? String(commRaw.customRingtonePublicId)
            : undefined,
          customRingtoneName: commRaw?.customRingtoneName
            ? String(commRaw.customRingtoneName)
            : undefined,
        },
      },
    });
  } catch (error) {
    console.error("GET /api/comm/mobile-auth error:", error);
    return NextResponse.json({ error: "Failed to verify session" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => null);
    const parsed = MobileLoginSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0]?.message || "Valid email and password are required" },
        { status: 400 }
      );
    }

    const clientIp = getClientIp(req);
    const ipRate = checkCommRateLimit(`mobile-auth-ip:${clientIp}`, 25, 60_000);
    if (!ipRate.allowed) {
      return NextResponse.json(
        { error: `Too many login attempts. Retry in ${ipRate.retryAfterSeconds}s.` },
        { status: 429 }
      );
    }

    const emailNormalized = parsed.data.email.toLowerCase().trim();
    const rate = checkCommRateLimit(`mobile-auth:${emailNormalized}`, 12, 60_000);
    if (!rate.allowed) {
      return NextResponse.json(
        { error: `Too many login attempts. Retry in ${rate.retryAfterSeconds}s.` },
        { status: 429 }
      );
    }

    const secret = process.env.NEXTAUTH_SECRET;
    if (!secret) {
      return NextResponse.json(
        { error: "Server authentication secret is not configured" },
        { status: 500 }
      );
    }

    await dbConnect();
    const user = await User.findOne({ email: emailNormalized });
    if (!user || !user.passwordHash) {
      return NextResponse.json({ error: "Invalid email or password" }, { status: 401 });
    }
    if (user.isSuspended || user.accountStatus === "suspended" || user.status === "suspended") {
      return NextResponse.json({ error: "Account is suspended" }, { status: 403 });
    }

    const isPasswordValid = await bcrypt.compare(parsed.data.password, user.passwordHash);
    if (!isPasswordValid) {
      return NextResponse.json({ error: "Invalid email or password" }, { status: 401 });
    }

    const userId = user._id.toString();
    const token = await encode({
      secret,
      maxAge: 7 * 24 * 60 * 60,
      token: {
        sub: userId,
        id: userId,
        name: user.name,
        email: user.email,
        isPlatformAdmin: Boolean(user.isPlatformAdmin),
      },
    });

    const commRaw = (
      user.preferences as { commSettings?: Record<string, unknown> } | undefined
    )?.commSettings;

    return NextResponse.json({
      token,
      user: {
        id: userId,
        name: user.name,
        email: user.email,
        avatarUrl: resolveUserAvatarUrl({
          id: userId,
          name: user.name,
          avatarUrl: user.avatarUrl,
          avatarPublicId: user.avatarPublicId,
        }),
        isPlatformAdmin: Boolean(user.isPlatformAdmin),
        commSettings: {
          ringtone: (commRaw?.ringtone as string) || "manageo_chime",
          ringtoneVolume:
            typeof commRaw?.ringtoneVolume === "number" ? commRaw.ringtoneVolume : 0.8,
          muteMessageChime: Boolean(commRaw?.muteMessageChime),
          customRingtoneUrl: commRaw?.customRingtoneUrl
            ? String(commRaw.customRingtoneUrl)
            : undefined,
          customRingtonePublicId: commRaw?.customRingtonePublicId
            ? String(commRaw.customRingtonePublicId)
            : undefined,
          customRingtoneName: commRaw?.customRingtoneName
            ? String(commRaw.customRingtoneName)
            : undefined,
        },
      },
    });
  } catch (error) {
    console.error("POST /api/comm/mobile-auth error:", error);
    return NextResponse.json({ error: "Authentication failed" }, { status: 500 });
  }
}
