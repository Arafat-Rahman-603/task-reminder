"use server";

import dbConnect from "@/lib/db";
import User from "@/models/User";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import bcrypt from "bcryptjs";
import crypto from "crypto";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { generateSecureOtp, hashOtpToken, verifyOtpToken } from "@/lib/security-server";
import { signAuthGrant } from "@/lib/webauthn";

const sectionIdSchema = z
  .string()
  .trim()
  .regex(/^[a-zA-Z0-9_-]{1,64}$/, "Invalid section identifier");

async function setSectionLockCookie(userId: string, sectionId: string) {
  try {
    const { cookies } = await import("next/headers");
    const cookieStore = await cookies();
    const token = signAuthGrant(userId, `section:${sectionId}`, 15 * 60 * 1000);
    cookieStore.set(`manageo_sec_grant_${sectionId}`, token, {
      httpOnly: true,
      sameSite: "strict",
      secure: process.env.NODE_ENV === "production",
      path: "/",
      maxAge: 15 * 60,
    });
  } catch {
    // No-op in non-request contexts (e.g. Jest unit tests)
  }
}

const sectionLockConfigSchema = z.object({
  biometricEnabled: z.boolean().optional(),
  autoPromptBiometric: z.boolean().optional(),
  lockOnBackground: z.boolean().optional(),
  timeoutMinutes: z.number().int().min(0).max(1440).optional(),
});

async function verifySectionSecret(
  userId: string,
  password?: string
): Promise<{ success: boolean; error?: string }> {
  if (!password) {
    return { success: false, error: "Password is required." };
  }

  const user = await User.findById(userId).select("isSuspended status preferences.sectionSecurity");
  if (!user || user.isSuspended || user.status === "suspended") {
    return { success: false, error: "Account is suspended or inactive" };
  }

  const sec = user.preferences?.sectionSecurity as
    | {
        isInitialized?: boolean;
        passwordHash?: string;
        maxFailedAttempts?: number;
        lockoutDurationSeconds?: number;
        failedAttempts?: number;
        lockedUntil?: Date | null;
      }
    | undefined;

  if (!sec?.isInitialized && !sec?.passwordHash) {
    return { success: false, error: "Section security password is not initialized yet." };
  }
  if (!sec?.passwordHash) {
    return { success: false, error: "Section security not configured" };
  }

  const now = new Date();
  if (sec.lockedUntil && new Date(sec.lockedUntil) > now) {
    const remaining = Math.ceil((new Date(sec.lockedUntil).getTime() - now.getTime()) / 1000);
    return {
      success: false,
      error: `Too many failed attempts. Section security locked for ${remaining} seconds.`,
    };
  }

  const isValid = await bcrypt.compare(password, sec.passwordHash);
  if (!isValid) {
    const maxAttempts = sec.maxFailedAttempts || 5;
    const lockoutSeconds = sec.lockoutDurationSeconds || 30;
    const updatedUser = (await User.findOneAndUpdate(
      { _id: userId },
      { $inc: { "preferences.sectionSecurity.failedAttempts": 1 } },
      { returnDocument: "after" }
    )
      .select("preferences.sectionSecurity.failedAttempts")
      .lean()) as { preferences?: { sectionSecurity?: { failedAttempts?: number } } } | null;

    const currentFailed = updatedUser?.preferences?.sectionSecurity?.failedAttempts || 1;

    if (currentFailed >= maxAttempts) {
      const lockedUntil = new Date(Date.now() + lockoutSeconds * 1000);
      await User.updateOne(
        { _id: userId },
        {
          $set: {
            "preferences.sectionSecurity.failedAttempts": 0,
            "preferences.sectionSecurity.lockedUntil": lockedUntil,
          },
        }
      );
      return {
        success: false,
        error: `Too many failed attempts. Section security locked for ${lockoutSeconds} seconds.`,
      };
    }

    return {
      success: false,
      error: `Incorrect section password. ${maxAttempts - currentFailed} attempts remaining.`,
    };
  }

  if (sec.failedAttempts || sec.lockedUntil) {
    await User.updateOne(
      { _id: userId },
      {
        $set: {
          "preferences.sectionSecurity.failedAttempts": 0,
          "preferences.sectionSecurity.lockedUntil": null,
        },
      }
    );
  }

  return { success: true };
}

export interface SectionLockConfig {
  biometricEnabled: boolean;
  autoPromptBiometric: boolean;
  lockOnBackground: boolean;
  timeoutMinutes: number;
}

export interface SectionSecurityStatus {
  success: boolean;
  isInitialized: boolean;
  lockedSections: string[];
  sectionConfigs?: Record<string, SectionLockConfig>;
  userEmail?: string;
  strictSharedDeviceProtection?: boolean;
  error?: string;
}

function maskEmail(email: string): string {
  if (!email || !email.includes("@")) return "";
  const [local, domain] = email.split("@");
  if (local.length <= 2) return `${local[0]}*@${domain}`;
  return `${local[0]}${"*".repeat(local.length - 2)}${local[local.length - 1]}@${domain}`;
}

export async function getSectionSecurityStatus(): Promise<SectionSecurityStatus> {
  try {
    await dbConnect();
    const session = await getServerSession(authOptions);
    if (!session || !session.user?.id) {
      return { success: false, isInitialized: false, lockedSections: [], error: "Unauthorized" };
    }

    const userId = session.user.id;
    const user = await User.findById(userId).select("email isSuspended status preferences.sectionSecurity preferences.biometricSettings").lean();

    if (!user || user.isSuspended || user.status === "suspended") {
      return { success: false, isInitialized: false, lockedSections: [], error: "Account is suspended or inactive" };
    }

    const sec = (user as unknown as { preferences?: { sectionSecurity?: { isInitialized?: boolean; passwordHash?: string; lockedSections?: string[]; sectionConfigs?: Record<string, SectionLockConfig> } } }).preferences?.sectionSecurity;
    const bio = (user as unknown as { preferences?: { biometricSettings?: { strictSharedDeviceProtection?: boolean } } }).preferences?.biometricSettings;
    
    // Convert Mongoose Map or object to plain object
    let parsedConfigs: Record<string, SectionLockConfig> = {};
    if (sec?.sectionConfigs) {
      if (sec.sectionConfigs instanceof Map) {
        parsedConfigs = Object.fromEntries(sec.sectionConfigs.entries()) as Record<string, SectionLockConfig>;
      } else if (typeof (sec.sectionConfigs as unknown as { get?: (k: string) => unknown }).get === "function") {
        parsedConfigs = Object.fromEntries(sec.sectionConfigs as unknown as Iterable<[string, SectionLockConfig]>);
      } else {
        parsedConfigs = JSON.parse(JSON.stringify(sec.sectionConfigs)) as Record<string, SectionLockConfig>;
      }
    }

    return {
      success: true,
      isInitialized: !!(sec?.isInitialized || sec?.passwordHash),
      lockedSections: Array.isArray(sec?.lockedSections) ? sec.lockedSections : [],
      sectionConfigs: parsedConfigs,
      userEmail: user.email ? maskEmail(user.email) : undefined,
      strictSharedDeviceProtection: Boolean(bio?.strictSharedDeviceProtection),
    };
  } catch (err: unknown) {
    const error = err as Error;
    console.error("getSectionSecurityStatus error:", err);
    return { success: false, isInitialized: false, lockedSections: [], error: error.message };
  }
}

export async function setupSectionLockPassword(
  password: string,
  accountPassword: string = ""
): Promise<{ success: boolean; error?: string }> {
  try {
    if (!password || password.length < 4) {
      return { success: false, error: "Password must be at least 4 characters long" };
    }

    await dbConnect();
    const session = await getServerSession(authOptions);
    if (!session || !session.user?.id) {
      return { success: false, error: "Unauthorized" };
    }

    const userId = session.user.id;
    const user = await User.findById(userId).select("passwordHash isSuspended status preferences.sectionSecurity");
    if (!user || user.isSuspended || user.status === "suspended") {
      return { success: false, error: "Account is suspended or inactive" };
    }

    const existingSec = user.preferences?.sectionSecurity;
    if (existingSec?.isInitialized && existingSec?.passwordHash) {
      return {
        success: false,
        error: "Section security password is already initialized. Use Change Password or Reset via OTP.",
      };
    }

    if (user.passwordHash) {
      if (!accountPassword) {
        return { success: false, error: "Incorrect account login password" };
      }
      const isAccountValid = await bcrypt.compare(accountPassword, user.passwordHash);
      if (!isAccountValid) {
        return { success: false, error: "Incorrect account login password" };
      }
    }

    const salt = await bcrypt.genSalt(10);
    const hash = await bcrypt.hash(password, salt);

    await User.updateOne(
      { _id: userId },
      {
        $set: {
          "preferences.sectionSecurity.isInitialized": true,
          "preferences.sectionSecurity.passwordHash": hash,
          "preferences.sectionSecurity.failedAttempts": 0,
          "preferences.sectionSecurity.lockedUntil": null,
        },
      }
    );

    revalidatePath("/dashboard/settings");
    return { success: true };
  } catch (err: unknown) {
    const error = err as Error;
    return { success: false, error: error.message };
  }
}

export async function changeSectionLockPassword(currentPassword: string, newPassword: string): Promise<{ success: boolean; error?: string }> {
  try {
    if (!newPassword || newPassword.length < 4) {
      return { success: false, error: "New password must be at least 4 characters long" };
    }

    await dbConnect();
    const session = await getServerSession(authOptions);
    if (!session || !session.user?.id) {
      return { success: false, error: "Unauthorized" };
    }

    const userId = session.user.id;
    const check = await verifySectionSecret(userId, currentPassword);
    if (!check.success) {
      return { success: false, error: check.error || "Current section password is incorrect" };
    }

    const salt = await bcrypt.genSalt(10);
    const hash = await bcrypt.hash(newPassword, salt);

    await User.updateOne(
      { _id: userId },
      {
        $set: {
          "preferences.sectionSecurity.passwordHash": hash,
          "preferences.sectionSecurity.failedAttempts": 0,
          "preferences.sectionSecurity.lockedUntil": null,
        },
      }
    );

    revalidatePath("/dashboard/settings");
    return { success: true };
  } catch (err: unknown) {
    const error = err as Error;
    return { success: false, error: error.message };
  }
}

export async function toggleSectionLock(
  sectionId: string,
  shouldLock: boolean,
  password?: string
): Promise<{ success: boolean; lockedSections?: string[]; error?: string }> {
  try {
    const parsedId = sectionIdSchema.safeParse(sectionId);
    if (!parsedId.success) {
      return { success: false, error: "Invalid section identifier" };
    }
    const safeSectionId = parsedId.data;

    await dbConnect();
    const session = await getServerSession(authOptions);
    if (!session || !session.user?.id) {
      return { success: false, error: "Unauthorized" };
    }

    const userId = session.user.id;
    const user = await User.findById(userId).select("isSuspended status preferences.sectionSecurity");
    if (!user || user.isSuspended || user.status === "suspended") {
      return { success: false, error: "Account is suspended or inactive" };
    }

    const sec = user.preferences?.sectionSecurity;
    if (!sec?.isInitialized || !sec?.passwordHash) {
      return { success: false, error: "Please set up a section security password first before locking sections." };
    }

    // Must supply valid password to lock or unlock
    if (!password) {
      return { success: false, error: "Password is required to lock or unlock sections." };
    }

    const check = await verifySectionSecret(userId, password);
    if (!check.success) {
      return { success: false, error: check.error || "Incorrect section password. Verification failed." };
    }

    if (shouldLock) {
      await User.updateOne(
        { _id: userId },
        { $addToSet: { "preferences.sectionSecurity.lockedSections": safeSectionId } }
      );
    } else {
      await User.updateOne(
        { _id: userId },
        { $pull: { "preferences.sectionSecurity.lockedSections": safeSectionId } }
      );
    }

    const updatedUser = await User.findById(userId).select("preferences.sectionSecurity.lockedSections").lean();
    const updatedLocked = (updatedUser as unknown as { preferences?: { sectionSecurity?: { lockedSections?: string[] } } })?.preferences?.sectionSecurity?.lockedSections || [];

    revalidatePath("/dashboard");
    revalidatePath("/dashboard/settings");
    return { success: true, lockedSections: updatedLocked };
  } catch (err: unknown) {
    const error = err as Error;
    return { success: false, error: error.message };
  }
}

export async function verifySectionLockPassword(password: string, sectionId?: string): Promise<{ success: boolean; error?: string }> {
  try {
    await dbConnect();
    const session = await getServerSession(authOptions);
    if (!session || !session.user?.id) {
      return { success: false, error: "Unauthorized" };
    }

    const userId = session.user.id;
    const check = await verifySectionSecret(userId, password);
    if (!check.success) {
      return { success: false, error: check.error || "Incorrect password. Access denied." };
    }

    if (sectionId && sectionIdSchema.safeParse(sectionId).success) {
      await setSectionLockCookie(userId, sectionId.trim());
    }

    return { success: true };
  } catch (err: unknown) {
    const error = err as Error;
    return { success: false, error: error.message };
  }
}

export async function sendSectionLockResetOTP(): Promise<{ success: boolean; error?: string; message?: string }> {
  try {
    await dbConnect();
    const session = await getServerSession(authOptions);
    if (!session || !session.user?.id) {
      return { success: false, error: "Unauthorized" };
    }

    const userId = session.user.id;
    const user = await User.findById(userId).select("email isSuspended status preferences.sectionSecurity");
    if (!user || !user.email || user.isSuspended || user.status === "suspended") {
      return { success: false, error: "Account unavailable or suspended" };
    }

    const normalizedEmail = user.email.toLowerCase().trim();
    const otp = generateSecureOtp();
    const tokenHash = hashOtpToken(otp, normalizedEmail);
    const expires = new Date(Date.now() + 15 * 60 * 1000); // 15 mins

    const { default: VerificationToken } = await import("@/models/VerificationToken");
    const { sendEmail } = await import("@/lib/email/resend");

    // Anti-spam / flood protection: 60-second cooldown
    const existingRecentToken = await VerificationToken.findOne({
      email: normalizedEmail,
      type: "section_lock_reset",
      createdAt: { $gt: new Date(Date.now() - 60 * 1000) },
    });
    if (existingRecentToken) {
      return { success: false, error: "Please wait 60 seconds before requesting another verification code." };
    }

    await VerificationToken.deleteMany({ email: normalizedEmail, type: "section_lock_reset" });

    const createdToken = await VerificationToken.create({
      email: normalizedEmail,
      token: tokenHash,
      type: "section_lock_reset",
      expires,
      attempts: 0,
    });

    const emailSent = await sendEmail({
      to: user.email,
      subject: "Manageo — Section Security Verification Code",
      htmlContent: `
        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 500px; margin: 0 auto; background: #0b0f19; color: #f1f5f9; padding: 36px; border-radius: 20px; border: 1px solid rgba(56, 189, 248, 0.2);">
          <div style="text-align: center; margin-bottom: 24px;">
            <div style="display: inline-block; color: #38bdf8; font-size: 22px; font-weight: 800; letter-spacing: 2px; text-transform: uppercase;">Manageo</div>
            <div style="color: #94a3b8; font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 1px; margin-top: 4px;">Section Lock Security</div>
          </div>
          <h2 style="text-align: center; color: #f8fafc; font-size: 20px; font-weight: 700; margin-bottom: 8px;">Section Password Reset</h2>
          <p style="text-align: center; color: #94a3b8; font-size: 14px; margin-bottom: 28px; line-height: 1.5;">
            Use the following 6-digit verification code to confirm your identity and reset your protected section security password.
          </p>
          <div style="background: rgba(15, 23, 42, 0.8); border: 1px solid rgba(56, 189, 248, 0.3); border-radius: 14px; padding: 24px; text-align: center; margin-bottom: 28px;">
            <div style="font-size: 38px; font-weight: 800; letter-spacing: 8px; color: #38bdf8; font-family: monospace;">${otp}</div>
            <p style="color: #64748b; font-size: 12px; margin-top: 10px; font-weight: 500;">Valid for 15 minutes</p>
          </div>
          <div style="background-color: rgba(2, 132, 199, 0.08); border: 1px solid rgba(2, 132, 199, 0.25); border-radius: 10px; padding: 12px 16px; margin-bottom: 24px; text-align: left;">
            <p style="color: #38bdf8; font-size: 12px; font-weight: 700; margin: 0 0 4px 0;">📬 Important Security Tip</p>
            <p style="color: #94a3b8; font-size: 11px; line-height: 1.45; margin: 0;">
              If this security email was delivered to your <strong>Spam or Junk folder</strong>, please move it to your Inbox and mark as <em>&quot;Not Spam&quot;</em> so security codes arrive without delay.
            </p>
          </div>
          <p style="color: #64748b; font-size: 12px; line-height: 1.5; text-align: center;">
            If you did not request to reset your section password, please log into your account and verify your security settings immediately.
          </p>
        </div>
      `,
    });

    if (!emailSent) {
      await VerificationToken.deleteOne({ _id: createdToken._id }).catch(() => {});
      return { success: false, error: "Failed to send verification code. Please check your email configuration." };
    }

    return { success: true, message: `Verification code sent to ${maskEmail(user.email)}` };
  } catch (err: unknown) {
    const error = err as Error;
    console.error("sendSectionLockResetOTP error:", err);
    return { success: false, error: error.message };
  }
}

export async function resetSectionLockPassword(
  otp: string,
  accountPassword: string,
  newPassword: string
): Promise<{ success: boolean; error?: string }> {
  try {
    if (!otp || typeof otp !== "string") return { success: false, error: "Verification code is required" };
    if (!newPassword || newPassword.length < 4 || newPassword.length > 128) {
      return { success: false, error: "New password must be between 4 and 128 characters long" };
    }

    await dbConnect();
    const session = await getServerSession(authOptions);
    if (!session || !session.user?.id) return { success: false, error: "Unauthorized" };

    const userId = session.user.id;
    const user = await User.findById(userId).select("email passwordHash isSuspended status");
    if (!user || !user.email || user.isSuspended || user.status === "suspended") {
      return { success: false, error: "Account unavailable or suspended" };
    }

    const normalizedEmail = user.email.toLowerCase().trim();
    const { default: VerificationToken } = await import("@/models/VerificationToken");
    const tokenRecord = await VerificationToken.findOne({
      email: normalizedEmail,
      type: "section_lock_reset",
      expires: { $gt: new Date() },
      attempts: { $lt: 5 },
    });

    if (!tokenRecord) {
      return { success: false, error: "Invalid or expired verification code. Please request a new one." };
    }

    if (!verifyOtpToken(otp, normalizedEmail, tokenRecord.token)) {
      const updated = await VerificationToken.findOneAndUpdate(
        { _id: tokenRecord._id, attempts: { $lt: 5 } },
        { $inc: { attempts: 1 } },
        { returnDocument: "after" }
      );
      const attempts = updated?.attempts || 5;
      if (!updated || attempts >= 5) {
        await VerificationToken.deleteOne({ _id: tokenRecord._id });
        return { success: false, error: "Too many incorrect verification attempts. Code has been invalidated." };
      }
      return { success: false, error: `Invalid verification code. ${5 - attempts} attempts remaining.` };
    }

    if (user.passwordHash) {
      if (!accountPassword) {
        return { success: false, error: "Account login password is required" };
      }
      const isAccountValid = await bcrypt.compare(accountPassword, user.passwordHash);
      if (!isAccountValid) {
        const updated = await VerificationToken.findOneAndUpdate(
          { _id: tokenRecord._id, attempts: { $lt: 5 } },
          { $inc: { attempts: 1 } },
          { returnDocument: "after" }
        );
        if (!updated || (updated.attempts || 0) >= 5) {
          await VerificationToken.deleteOne({ _id: tokenRecord._id });
        }
        return { success: false, error: "Incorrect account login password" };
      }
    }

    const consumed = await VerificationToken.findOneAndDelete({
      _id: tokenRecord._id,
      attempts: { $lt: 5 },
    });
    if (!consumed) {
      return { success: false, error: "Verification code already used or expired. Please request a new one." };
    }

    const salt = await bcrypt.genSalt(10);
    const hash = await bcrypt.hash(newPassword, salt);

    await User.updateOne(
      { _id: userId },
      {
        $set: {
          "preferences.sectionSecurity.isInitialized": true,
          "preferences.sectionSecurity.passwordHash": hash,
          "preferences.sectionSecurity.failedAttempts": 0,
          "preferences.sectionSecurity.lockedUntil": null,
        },
      }
    );

    await VerificationToken.deleteMany({ email: normalizedEmail, type: "section_lock_reset" });

    revalidatePath("/dashboard");
    revalidatePath("/dashboard/settings");
    return { success: true };
  } catch (err: unknown) {
    const error = err as Error;
    return { success: false, error: error.message };
  }
}


export async function unlockSectionWithBiometrics(sectionId: string, data: {
  authData: string;
  clientDataJSON: string;
  signature: string;
  credentialId?: string;
}): Promise<{ success: boolean; grantToken?: string; error?: string }> {
  try {
    const { verifyBiometricAssertion } = await import("@/actions/biometric.actions");
    const result = await verifyBiometricAssertion({
      authData: data.authData,
      clientDataJSON: data.clientDataJSON,
      signature: data.signature,
      scope: "section",
      targetId: sectionId,
      credentialId: data.credentialId,
    });

    if (!result.success) {
      return { success: false, error: result.error || "Biometric authentication failed" };
    }

    return { success: true, grantToken: result.grantToken };
  } catch (err: unknown) {
    const error = err as Error;
    return { success: false, error: error.message };
  }
}

export async function updateSectionLockConfig(
  sectionId: string,
  config: Partial<SectionLockConfig>,
  password: string = ""
): Promise<{ success: boolean; error?: string }> {
  try {
    const parsedId = sectionIdSchema.safeParse(sectionId);
    if (!parsedId.success) {
      return { success: false, error: "Invalid section identifier" };
    }
    const safeSectionId = parsedId.data;

    const parsed = sectionLockConfigSchema.safeParse(config);
    if (!parsed.success) {
      return { success: false, error: parsed.error.issues[0]?.message || "Invalid section configuration" };
    }

    await dbConnect();
    const session = await getServerSession(authOptions);
    if (!session || !session.user?.id) {
      return { success: false, error: "Unauthorized" };
    }

    const userId = session.user.id;
    const check = await verifySectionSecret(userId, password);
    if (!check.success) {
      return { success: false, error: check.error || "Incorrect section password. Verification failed." };
    }

    const setObj: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(parsed.data)) {
      if (v !== undefined) {
        setObj[`preferences.sectionSecurity.sectionConfigs.${safeSectionId}.${k}`] = v;
      }
    }

    if (Object.keys(setObj).length > 0) {
      await User.updateOne({ _id: userId }, { $set: setObj });
    }

    revalidatePath("/dashboard/settings");
    return { success: true };
  } catch (err: unknown) {
    const error = err as Error;
    return { success: false, error: error.message };
  }
}
