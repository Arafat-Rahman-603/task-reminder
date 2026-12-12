import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import dbConnect from "@/lib/db";
import User from "@/models/User";
import VerificationToken from "@/models/VerificationToken";
import { OAuthAccessToken } from "@/models/OAuthAccessToken";
import bcrypt from "bcryptjs";
import { verifyOtpToken } from "@/lib/security-server";
import { checkCommRateLimit, getClientIp } from "@/lib/comm/rate-limit";

const resetPasswordSchema = z.object({
  email: z.string().trim().email("Valid email is required").max(254),
  otp: z.string().trim().regex(/^\d{6}$/, "Verification code must be 6 digits"),
  newPassword: z
    .string()
    .min(6, "Password must be at least 6 characters")
    .max(128, "Password must not exceed 128 characters"),
});

// POST /api/auth/reset-password
export async function POST(req: NextRequest) {
  try {
    const rawBody = await req.json().catch(() => null);
    const parsed = resetPasswordSchema.safeParse(rawBody);
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0]?.message || "Invalid input" },
        { status: 400 }
      );
    }

    const normalizedEmail = parsed.data.email.toLowerCase().trim();
    const { otp, newPassword } = parsed.data;
    const clientIp = getClientIp(req);

    const ipRate = checkCommRateLimit(`reset-pwd-ip:${clientIp}`, 15, 15 * 60_000);
    const emailRate = checkCommRateLimit(`reset-pwd-email:${normalizedEmail}`, 10, 15 * 60_000);
    if (!ipRate.allowed || !emailRate.allowed) {
      return NextResponse.json(
        { error: "Too many verification attempts. Please request a new code later." },
        { status: 429 }
      );
    }

    await dbConnect();

    const tokenRecord = await VerificationToken.findOne({
      email: normalizedEmail,
      type: "reset",
      expires: { $gt: new Date() },
      attempts: { $lt: 5 },
    });

    if (!tokenRecord) {
      return NextResponse.json(
        { error: "Invalid or expired code. Please request a new one." },
        { status: 400 }
      );
    }

    if (!verifyOtpToken(otp, normalizedEmail, tokenRecord.token)) {
      const updated = await VerificationToken.findOneAndUpdate(
        { _id: tokenRecord._id, attempts: { $lt: 5 } },
        { $inc: { attempts: 1 } },
        { returnDocument: "after" }
      );
      if (!updated || (updated.attempts || 0) >= 5) {
        await VerificationToken.deleteOne({ _id: tokenRecord._id });
        return NextResponse.json(
          { error: "Too many failed attempts. Please request a new code." },
          { status: 400 }
        );
      }
      return NextResponse.json(
        { error: "Invalid or expired code. Please request a new one." },
        { status: 400 }
      );
    }

    const consumed = await VerificationToken.findOneAndDelete({
      _id: tokenRecord._id,
      attempts: { $lt: 5 },
    });
    if (!consumed) {
      return NextResponse.json(
        { error: "Verification code already used. Please request a new one." },
        { status: 400 }
      );
    }

    const user = await User.findOne({ email: normalizedEmail });
    if (!user || user.isSuspended || user.status === "suspended") {
      return NextResponse.json({ error: "Unable to reset password for this account" }, { status: 400 });
    }

    const passwordHash = await bcrypt.hash(newPassword, 12);

    await User.findByIdAndUpdate(user._id, { $set: { passwordHash } });
    // Revoke existing OAuth sessions on password reset
    await OAuthAccessToken.updateMany(
      { userId: user._id, revokedAt: null },
      { $set: { revokedAt: new Date() } }
    ).catch(() => {});

    await VerificationToken.deleteMany({ email: normalizedEmail, type: "reset" });

    return NextResponse.json({
      success: true,
      message: "Password reset successfully. You can now log in.",
    });
  } catch (error) {
    console.error("Reset password error:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
