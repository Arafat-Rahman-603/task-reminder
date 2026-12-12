import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import dbConnect from "@/lib/db";
import User from "@/models/User";
import VerificationToken from "@/models/VerificationToken";
import { sendEmail } from "@/lib/email/resend";
import { generateSecureOtp, hashOtpToken } from "@/lib/security-server";
import { checkCommRateLimit, getClientIp } from "@/lib/comm/rate-limit";

const forgotPasswordSchema = z.object({
  email: z.string().trim().email("Please enter a valid email address").max(254),
});

// POST /api/auth/forgot-password
export async function POST(req: NextRequest) {
  try {
    const rawBody = await req.json().catch(() => null);
    const parsed = forgotPasswordSchema.safeParse(rawBody);
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0]?.message || "Valid email is required" },
        { status: 400 }
      );
    }

    const normalizedEmail = parsed.data.email.toLowerCase().trim();
    const clientIp = getClientIp(req);

    const ipRate = checkCommRateLimit(`forgot-pwd-ip:${clientIp}`, 10, 15 * 60_000);
    if (!ipRate.allowed) {
      return NextResponse.json(
        { error: `Too many requests. Please try again in ${ipRate.retryAfterSeconds}s.` },
        { status: 429 }
      );
    }

    await dbConnect();

    // Cooldown check (60 seconds per email) before revealing anything
    const recentToken = await VerificationToken.findOne({
      email: normalizedEmail,
      type: "reset",
      createdAt: { $gt: new Date(Date.now() - 60 * 1000) },
    });
    if (recentToken) {
      const elapsedSeconds = Math.floor((Date.now() - recentToken.createdAt.getTime()) / 1000);
      const remainingSeconds = Math.max(1, 60 - elapsedSeconds);
      return NextResponse.json(
        { error: `Please wait ${remainingSeconds}s before requesting a new code.` },
        { status: 429 }
      );
    }

    const user = await User.findOne({ email: normalizedEmail });

    // Uniform generic success response for missing accounts to prevent email enumeration
    if (!user || user.isSuspended || user.status === "suspended") {
      return NextResponse.json({
        success: true,
        message: "If an account exists for this email, a verification code has been sent.",
      });
    }

    if (user.provider === "google" && !user.passwordHash) {
      // Notify privately via email rather than exposing auth provider in the API response
      await sendEmail({
        to: user.email,
        subject: "Manageo — Sign-In Reminder",
        htmlContent: `
          <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 480px; margin: 0 auto; background: #0f1524; color: #e0e8f0; padding: 32px; border-radius: 16px; border: 1px solid #2a3a48;">
            <h2 style="text-align: center; color: #7dd3fc;">Manageo Account Notice</h2>
            <p style="color: #a0b4c4; font-size: 14px; line-height: 1.5;">
              A password reset was requested for your email, but your Manageo account uses Google Sign-In. Please click <strong>Continue with Google</strong> on the login page.
            </p>
          </div>
        `,
      }).catch(() => {});

      return NextResponse.json({
        success: true,
        message: "If an account exists for this email, a verification code has been sent.",
      });
    }

    // Generate cryptographically random 6-digit OTP and store HMAC hash
    const otp = generateSecureOtp();
    const tokenHash = hashOtpToken(otp, normalizedEmail);
    const expires = new Date(Date.now() + 15 * 60 * 1000); // 15 minutes

    await VerificationToken.deleteMany({ email: normalizedEmail, type: "reset" });

    const createdToken = await VerificationToken.create({
      email: normalizedEmail,
      token: tokenHash,
      type: "reset",
      expires,
      attempts: 0,
    });

    const emailSent = await sendEmail({
      to: user.email,
      subject: "Manageo — Password Reset Code",
      htmlContent: `
        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 480px; margin: 0 auto; background: #0f1524; color: #e0e8f0; padding: 32px; border-radius: 16px; border: 1px solid #2a3a48;">
          <div style="text-align: center; margin-bottom: 24px;">
            <div style="display: inline-block; color: #7dd3fc; font-size: 20px; font-weight: bold; text-transform: uppercase; letter-spacing: 2px;">Manageo</div>
          </div>
          <h2 style="text-align: center; color: #7dd3fc; margin-bottom: 8px;">Password Reset Code</h2>
          <p style="text-align: center; color: #a0b4c4; margin-bottom: 32px; font-size: 14px;">Enter this 6-digit code to reset your account password.</p>
          <div style="background: #1a2438; border: 1px solid #2a3a48; border-radius: 12px; padding: 24px; text-align: center; margin-bottom: 24px;">
            <div style="font-size: 36px; font-weight: bold; letter-spacing: 0.5em; color: #7dd3fc; font-family: monospace;">${otp}</div>
            <p style="color: #a0b4c4; font-size: 12px; margin-top: 12px;">Expires in 15 minutes</p>
          </div>
          <div style="background-color: rgba(2, 132, 199, 0.08); border: 1px solid rgba(2, 132, 199, 0.25); border-radius: 10px; padding: 12px 16px; margin-bottom: 20px; text-align: left;">
            <p style="color: #38bdf8; font-size: 12px; font-weight: 700; margin: 0 0 4px 0;">📬 Missing from your inbox?</p>
            <p style="color: #94a3b8; font-size: 11px; line-height: 1.45; margin: 0;">
              Please check your <strong>Spam or Junk folder</strong> and mark this email as <em>&quot;Not Spam&quot;</em> to ensure uninterrupted access.
            </p>
          </div>
          <p style="color: #a0b4c4; font-size: 12px; text-align: center;">If you didn't request this code, you can safely ignore this email.</p>
        </div>
      `,
    });

    if (!emailSent) {
      await VerificationToken.deleteOne({ _id: createdToken._id }).catch(() => {});
      console.error("Failed to send password reset email via Resend to", user.email);
      return NextResponse.json(
        { error: "Could not deliver email. Please try again or contact support." },
        { status: 500 }
      );
    }

    return NextResponse.json({
      success: true,
      message: "If an account exists for this email, a verification code has been sent.",
    });
  } catch (error) {
    console.error("Forgot password error:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
