"use server";

import dbConnect from "@/lib/db";
import User from "@/models/User";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import bcrypt from "bcryptjs";
import mongoose from "mongoose";
import { revalidatePath } from "next/cache";
import { deriveVaultKey, deriveCustomItemKey } from "@/lib/vault-key";
import { z } from "zod";
import { generateSecureOtp, hashOtpToken, verifyOtpToken } from "@/lib/security-server";
import { deleteAttachments, deleteVaultImage } from "@/lib/cloudinary-server";

export type VaultAuthResult = { success: true; vaultKey: string } | { success: false; error: string };

export async function setupVaultPassword(password: string, accountPassword: string = "") {
  try {
    if (!password || password.length < 6) {
      return { success: false, error: "Password must be at least 6 characters." };
    }

    await dbConnect();
    const session = await getServerSession(authOptions);
    if (!session || !session.user?.id) return { success: false, error: "Unauthorized" };
    
    const userId = session.user.id;
    const user = await User.findById(userId);
    if (!user) return { success: false, error: "User not found" };

    const existingSettings = user.preferences?.vaultSettings;
    if (existingSettings?.isInitialized && existingSettings?.vaultPasswordHash) {
      return {
        success: false,
        error: "Vault password is already initialized. Use Reset Vault Password via OTP to change it.",
      };
    }

    if (user.passwordHash) {
      if (!accountPassword) {
        return { success: false, error: "Account login password is required to initialize the vault" };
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
          "preferences.vaultSettings.isInitialized": true,
          "preferences.vaultSettings.vaultPasswordHash": hash,
          "preferences.vaultSettings.failedAttempts": 0,
          "preferences.vaultSettings.lockedUntil": null,
        } 
      }
    );

    revalidatePath("/dashboard/vault");
    revalidatePath("/dashboard/settings");
    return { success: true };
  } catch (err: unknown) {
    const error = err as Error;
    return { success: false, error: error.message };
  }
}

export async function unlockVault(password: string): Promise<VaultAuthResult> {
  try {
    await dbConnect();
    const session = await getServerSession(authOptions);
    if (!session || !session.user?.id) return { success: false, error: "Unauthorized" };
    
    const userId = session.user.id;
    const user = await User.findById(userId);
    if (!user || !user.preferences?.vaultSettings?.vaultPasswordHash) {
      return { success: false, error: "Vault not setup" };
    }

    const settings = user.preferences.vaultSettings;
    const now = new Date();

    // Check if user is locked out on the server
    if (settings.lockedUntil && new Date(settings.lockedUntil) > now) {
      const remainingSeconds = Math.ceil((new Date(settings.lockedUntil).getTime() - now.getTime()) / 1000);
      return { success: false, error: `Account locked. Please wait ${remainingSeconds}s.` };
    }

    const isValid = await bcrypt.compare(password, settings.vaultPasswordHash);
    if (!isValid) {
      const updatedUser = (await User.findOneAndUpdate(
        { _id: userId },
        { $inc: { "preferences.vaultSettings.failedAttempts": 1 } },
        { returnDocument: "after" }
      )
        .select("preferences.vaultSettings.failedAttempts")
        .lean()) as { preferences?: { vaultSettings?: { failedAttempts?: number } } } | null;

      const currentFailed = updatedUser?.preferences?.vaultSettings?.failedAttempts || 1;
      const maxAttempts = settings.maxFailedAttempts || 3;
      const lockoutSeconds = settings.lockoutDurationSeconds || 30;
      const selfDestructLimit = settings.selfDestructAttempts || 0;

      if (selfDestructLimit > 0 && currentFailed >= selfDestructLimit) {
        const { default: VaultItem } = await import("@/models/VaultItem");
        const doomedItems = await VaultItem.find({ userId }).lean();
        for (const doomed of doomedItems) {
          if (doomed.imagePublicId) {
            await deleteVaultImage(doomed.imagePublicId).catch(() => {});
          }
          if (doomed.attachments && doomed.attachments.length > 0) {
            await deleteAttachments(doomed.attachments).catch(() => {});
          }
        }
        await VaultItem.deleteMany({ userId });
      }

      if (currentFailed >= maxAttempts) {
        const lockedUntil = new Date(Date.now() + lockoutSeconds * 1000);
        await User.updateOne(
          { _id: userId },
          {
            $set: {
              "preferences.vaultSettings.failedAttempts": 0,
              "preferences.vaultSettings.lockedUntil": lockedUntil,
            },
          }
        );
        return { success: false, error: `Too many failed attempts. Vault locked for ${lockoutSeconds} seconds.` };
      }

      return { success: false, error: `Incorrect password. ${maxAttempts - currentFailed} attempts remaining.` };
    }

    // Success: Reset failed attempts & lockout
    if (settings.failedAttempts || settings.lockedUntil) {
      await User.updateOne(
        { _id: userId },
        { 
          $set: { 
            "preferences.vaultSettings.failedAttempts": 0,
            "preferences.vaultSettings.lockedUntil": null 
          } 
        }
      );
    }

    // Generate deterministic vault key
    const vaultKey = deriveVaultKey(userId);

    return { success: true, vaultKey };
  } catch (err: unknown) {
    const error = err as Error;
    return { success: false, error: error.message };
  }
}

export async function verifyCustomPassword(itemId: string, customPassword: string): Promise<VaultAuthResult> {
  try {
    await dbConnect();
    const session = await getServerSession(authOptions);
    if (!session || !session.user?.id) return { success: false, error: "Unauthorized" };
    
    const userId = session.user.id;
    const user = await User.findById(userId);
    const settings = user?.preferences?.vaultSettings;
    const now = new Date();

    if (settings?.lockedUntil && new Date(settings.lockedUntil) > now) {
      const remainingSeconds = Math.ceil((new Date(settings.lockedUntil).getTime() - now.getTime()) / 1000);
      return { success: false, error: `Account locked. Please wait ${remainingSeconds}s.` };
    }

    if (!mongoose.Types.ObjectId.isValid(itemId)) {
      return { success: false, error: "Invalid vault item ID" };
    }

    const { default: VaultItem } = await import("@/models/VaultItem");
    const item = await VaultItem.findOne({ _id: itemId, userId });

    if (!item || !item.customPasswordHash) {
      return { success: false, error: "Invalid item or not a custom password item" };
    }

    const isValid = await bcrypt.compare(customPassword, item.customPasswordHash);
    if (!isValid) {
      const updatedUser = (await User.findOneAndUpdate(
        { _id: userId },
        { $inc: { "preferences.vaultSettings.failedAttempts": 1 } },
        { returnDocument: "after" }
      )
        .select("preferences.vaultSettings.failedAttempts")
        .lean()) as { preferences?: { vaultSettings?: { failedAttempts?: number } } } | null;

      const currentFailed = updatedUser?.preferences?.vaultSettings?.failedAttempts || 1;
      const maxAttempts = settings?.maxFailedAttempts || 3;
      const lockoutSeconds = settings?.lockoutDurationSeconds || 30;
      const selfDestructLimit = settings?.selfDestructAttempts || 0;

      if (selfDestructLimit > 0 && currentFailed >= selfDestructLimit) {
        if (item.imagePublicId) {
          await deleteVaultImage(item.imagePublicId).catch(() => {});
        }
        if (item.attachments && item.attachments.length > 0) {
          await deleteAttachments(item.attachments).catch(() => {});
        }
        await VaultItem.deleteOne({ _id: item._id, userId });
        return {
          success: false,
          error: "Too many failed attempts. This custom-protected item has self-destructed.",
        };
      }

      if (currentFailed >= maxAttempts) {
        const lockedUntil = new Date(Date.now() + lockoutSeconds * 1000);
        await User.updateOne(
          { _id: userId },
          {
            $set: {
              "preferences.vaultSettings.failedAttempts": 0,
              "preferences.vaultSettings.lockedUntil": lockedUntil,
            },
          }
        );
        return { success: false, error: `Too many failed attempts. Vault locked for ${lockoutSeconds} seconds.` };
      }

      return { success: false, error: `Incorrect custom password. ${maxAttempts - currentFailed} attempts remaining.` };
    }

    // Success: only clear failedAttempts counter (never reset active lockout unless non-v2 unlocked cleanly)
    if (settings?.failedAttempts) {
      await User.updateOne(
        { _id: userId },
        {
          $set: {
            "preferences.vaultSettings.failedAttempts": 0,
          },
        }
      );
    }

    const vaultKey =
      item.keyVersion === 2
        ? deriveCustomItemKey(userId, item._id.toString())
        : deriveVaultKey(userId);

    revalidatePath("/dashboard/vault");
    revalidatePath("/dashboard/settings");
    return { success: true, vaultKey };
  } catch (err: unknown) {
    const error = err as Error;
    return { success: false, error: error.message };
  }
}

export async function sendVaultResetOTP(): Promise<{ success: boolean; error?: string; message?: string }> {
  try {
    await dbConnect();
    const session = await getServerSession(authOptions);
    if (!session || !session.user?.id) return { success: false, error: "Unauthorized" };

    const userId = session.user.id;
    const user = await User.findById(userId);
    if (!user || !user.email) return { success: false, error: "User email not found" };

    const normalizedEmail = user.email.toLowerCase().trim();
    const otp = generateSecureOtp();
    const tokenHash = hashOtpToken(otp, normalizedEmail);
    const expires = new Date(Date.now() + 15 * 60 * 1000); // 15 minutes

    const { default: VerificationToken } = await import("@/models/VerificationToken");
    const { sendEmail } = await import("@/lib/email/resend");

    // Anti-spam / flood protection: 60-second cooldown
    const existingRecentToken = await VerificationToken.findOne({
      email: normalizedEmail,
      type: "vault_reset",
      createdAt: { $gt: new Date(Date.now() - 60 * 1000) }
    });
    if (existingRecentToken) {
      return { success: false, error: "Please wait 60 seconds before requesting another verification code." };
    }

    await VerificationToken.deleteMany({ email: normalizedEmail, type: "vault_reset" });

    const createdToken = await VerificationToken.create({
      email: normalizedEmail,
      token: tokenHash,
      type: "vault_reset",
      expires,
      attempts: 0
    });

    // Send email to user
    const emailSent = await sendEmail({
      to: user.email,
      subject: "Manageo — Vault Security Verification Code",
      htmlContent: `
        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 500px; margin: 0 auto; background: #0b0f19; color: #f1f5f9; padding: 36px; border-radius: 20px; border: 1px solid rgba(56, 189, 248, 0.2);">
          <div style="text-align: center; margin-bottom: 24px;">
            <div style="display: inline-block; color: #38bdf8; font-size: 22px; font-weight: 800; letter-spacing: 2px; text-transform: uppercase;">Manageo</div>
            <div style="color: #94a3b8; font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 1px; margin-top: 4px;">Vault Security Services</div>
          </div>
          <h2 style="text-align: center; color: #f8fafc; font-size: 20px; font-weight: 700; margin-bottom: 8px;">Vault Password Reset</h2>
          <p style="text-align: center; color: #94a3b8; font-size: 14px; margin-bottom: 28px; line-height: 1.5;">
            Use the following 6-digit verification code to confirm your identity and reset your vault security credentials.
          </p>
          <div style="background: rgba(15, 23, 42, 0.8); border: 1px solid rgba(56, 189, 248, 0.3); border-radius: 14px; padding: 24px; text-align: center; margin-bottom: 28px;">
            <div style="font-size: 38px; font-weight: 800; letter-spacing: 8px; color: #38bdf8; font-family: monospace;">${otp}</div>
            <p style="color: #64748b; font-size: 12px; margin-top: 10px; font-weight: 500;">Valid for 15 minutes</p>
          </div>
          <div style="background-color: rgba(2, 132, 199, 0.08); border: 1px solid rgba(2, 132, 199, 0.25); border-radius: 10px; padding: 12px 16px; margin-bottom: 24px; text-align: left;">
            <p style="color: #38bdf8; font-size: 12px; font-weight: 700; margin: 0 0 4px 0;">📬 Important Security Tip</p>
            <p style="color: #94a3b8; font-size: 11px; line-height: 1.45; margin: 0;">
              If this security email was delivered to your <strong>Spam or Junk folder</strong>, please move it to your Inbox and mark as <em>&quot;Not Spam&quot;</em> so emergency codes arrive without delay.
            </p>
          </div>
          <p style="color: #64748b; font-size: 12px; line-height: 1.5; text-align: center;">
            If you did not request a vault password reset, please log into your Manageo account immediately and verify your security settings.
          </p>
        </div>
      `,
    });

    if (!emailSent) {
      await VerificationToken.deleteOne({ _id: createdToken._id }).catch(() => {});
      return { success: false, error: "Failed to deliver OTP to your email. Please try again later." };
    }

    return { success: true, message: `Verification code sent to ${user.email}` };
  } catch (err: unknown) {
    const error = err as Error;
    console.error("sendVaultResetOTP error:", err);
    return { success: false, error: error.message };
  }
}

export async function resetCustomPassword(itemId: string, otp: string, accountPassword: string, newCustomPassword: string): Promise<VaultAuthResult> {
  try {
    if (!otp || typeof otp !== "string") return { success: false, error: "OTP code is required" };
    if (!mongoose.Types.ObjectId.isValid(itemId)) return { success: false, error: "Invalid vault item ID" };
    if (!newCustomPassword || newCustomPassword.length < 6 || newCustomPassword.length > 128) {
      return { success: false, error: "New password must be between 6 and 128 characters." };
    }

    await dbConnect();
    const session = await getServerSession(authOptions);
    if (!session || !session.user?.id) return { success: false, error: "Unauthorized" };
    
    const userId = session.user.id;
    const user = await User.findById(userId);
    if (!user || !user.email) return { success: false, error: "User not found" };
    if (!user.passwordHash) return { success: false, error: "Website account password not set" };

    const normalizedEmail = user.email.toLowerCase().trim();
    const { default: VerificationToken } = await import("@/models/VerificationToken");
    const tokenRecord = await VerificationToken.findOne({
      email: normalizedEmail,
      type: "vault_reset",
      expires: { $gt: new Date() },
    });

    if (!tokenRecord) {
      return { success: false, error: "Invalid or expired OTP code. Please request a new code." };
    }

    if (!verifyOtpToken(otp, normalizedEmail, tokenRecord.token)) {
      const updated = await VerificationToken.findByIdAndUpdate(
        tokenRecord._id,
        { $inc: { attempts: 1 } },
        { returnDocument: "after" }
      );
      const attempts = updated?.attempts || 1;
      if (attempts >= 5) {
        await VerificationToken.deleteOne({ _id: tokenRecord._id });
        return { success: false, error: "Too many incorrect OTP attempts. Code has been invalidated." };
      }
      return { success: false, error: `Invalid OTP code. ${5 - attempts} attempts remaining.` };
    }

    const isAccountValid = await bcrypt.compare(accountPassword, user.passwordHash);
    if (!isAccountValid) {
      const updated = await VerificationToken.findByIdAndUpdate(
        tokenRecord._id,
        { $inc: { attempts: 1 } },
        { returnDocument: "after" }
      );
      if (updated && (updated.attempts || 0) >= 5) {
        await VerificationToken.deleteOne({ _id: tokenRecord._id });
      }
      return { success: false, error: "Incorrect website account password" };
    }

    const { default: VaultItem } = await import("@/models/VaultItem");
    
    const salt = await bcrypt.genSalt(10);
    const hash = await bcrypt.hash(newCustomPassword, salt);
    
    const updatedItem = await VaultItem.findOneAndUpdate(
      { _id: itemId, userId },
      { $set: { customPasswordHash: hash } },
      { returnDocument: "after" }
    ).lean() as { _id: mongoose.Types.ObjectId; keyVersion?: number } | null;

    if (!updatedItem) {
      return { success: false, error: "Vault item not found" };
    }

    await VerificationToken.deleteMany({ email: normalizedEmail, type: "vault_reset" });

    const vaultKey =
      updatedItem.keyVersion === 2
        ? deriveCustomItemKey(userId, updatedItem._id.toString())
        : deriveVaultKey(userId);

    revalidatePath("/dashboard/vault");
    revalidatePath("/dashboard/settings");
    return { success: true, vaultKey };
  } catch (err: unknown) {
    const error = err as Error;
    return { success: false, error: error.message };
  }
}

export async function resetVaultPassword(otp: string, accountPassword: string, newVaultPassword: string): Promise<VaultAuthResult> {
  try {
    if (!otp || typeof otp !== "string") return { success: false, error: "OTP code is required" };
    if (!newVaultPassword || newVaultPassword.length < 6 || newVaultPassword.length > 128) {
      return { success: false, error: "New vault password must be between 6 and 128 characters." };
    }

    await dbConnect();
    const session = await getServerSession(authOptions);
    if (!session || !session.user?.id) return { success: false, error: "Unauthorized" };
    
    const userId = session.user.id;
    const user = await User.findById(userId);
    if (!user || !user.email) return { success: false, error: "User not found" };
    if (!user.passwordHash) return { success: false, error: "Website account password not set" };

    const normalizedEmail = user.email.toLowerCase().trim();
    const { default: VerificationToken } = await import("@/models/VerificationToken");
    const tokenRecord = await VerificationToken.findOne({
      email: normalizedEmail,
      type: "vault_reset",
      expires: { $gt: new Date() },
    });

    if (!tokenRecord) {
      return { success: false, error: "Invalid or expired OTP code. Please request a new code." };
    }

    if (!verifyOtpToken(otp, normalizedEmail, tokenRecord.token)) {
      const updated = await VerificationToken.findByIdAndUpdate(
        tokenRecord._id,
        { $inc: { attempts: 1 } },
        { returnDocument: "after" }
      );
      const attempts = updated?.attempts || 1;
      if (attempts >= 5) {
        await VerificationToken.deleteOne({ _id: tokenRecord._id });
        return { success: false, error: "Too many incorrect OTP attempts. Code has been invalidated." };
      }
      return { success: false, error: `Invalid OTP code. ${5 - attempts} attempts remaining.` };
    }

    const isAccountValid = await bcrypt.compare(accountPassword, user.passwordHash);
    if (!isAccountValid) {
      const updated = await VerificationToken.findByIdAndUpdate(
        tokenRecord._id,
        { $inc: { attempts: 1 } },
        { returnDocument: "after" }
      );
      if (updated && (updated.attempts || 0) >= 5) {
        await VerificationToken.deleteOne({ _id: tokenRecord._id });
      }
      return { success: false, error: "Incorrect website account password" };
    }
    
    const salt = await bcrypt.genSalt(10);
    const hash = await bcrypt.hash(newVaultPassword, salt);
    
    await User.updateOne(
      { _id: userId },
      { $set: { "preferences.vaultSettings.vaultPasswordHash": hash, "preferences.vaultSettings.failedAttempts": 0, "preferences.vaultSettings.lockedUntil": null } }
    );

    await VerificationToken.deleteMany({ email: normalizedEmail, type: "vault_reset" });

    const vaultKey = deriveVaultKey(userId);

    revalidatePath("/dashboard/vault");
    revalidatePath("/dashboard/settings");
    return { success: true, vaultKey };
  } catch (err: unknown) {
    const error = err as Error;
    return { success: false, error: error.message };
  }
}


export async function unlockVaultWithBiometrics(data: {
  authData: string;
  clientDataJSON: string;
  signature: string;
  itemId?: string;
  credentialId?: string;
}): Promise<VaultAuthResult> {
  try {
    const { verifyBiometricAssertion } = await import("@/actions/biometric.actions");
    const result = await verifyBiometricAssertion({
      authData: data.authData,
      clientDataJSON: data.clientDataJSON,
      signature: data.signature,
      scope: "vault",
      targetId: data.itemId,
      credentialId: data.credentialId,
    });

    if (!result.success || !result.vaultKey) {
      return { success: false, error: result.error || "Biometric authentication failed" };
    }

    return { success: true, vaultKey: result.vaultKey };
  } catch (err: unknown) {
    const error = err as Error;
    return { success: false, error: error.message };
  }
}

const vaultSecuritySettingsSchema = z.object({
  maxFailedAttempts: z.number().int().min(1, "Max attempts must be at least 1").max(20, "Max attempts cannot exceed 20"),
  lockoutDurationSeconds: z.number().int().min(5, "Lockout duration must be at least 5 seconds").max(86400, "Lockout duration cannot exceed 86400 seconds"),
  selfDestructAttempts: z.number().int().min(0, "Self destruct attempts must be 0 or greater").max(20, "Self destruct attempts cannot exceed 20"),
  password: z.string().min(1, "Password is required"),
});

export async function updateVaultSecuritySettings(input: {
  maxFailedAttempts: number;
  lockoutDurationSeconds: number;
  selfDestructAttempts: number;
  password: string;
}): Promise<{ success: boolean; error?: string }> {
  try {
    const parsed = vaultSecuritySettingsSchema.safeParse(input);
    if (!parsed.success) {
      return { success: false, error: parsed.error.issues[0]?.message || "Invalid settings values" };
    }

    await dbConnect();
    const session = await getServerSession(authOptions);
    if (!session || !session.user?.id) return { success: false, error: "Unauthorized" };

    const userId = session.user.id;
    const user = await User.findById(userId);
    if (!user) return { success: false, error: "User not found" };

    const settings = user.preferences?.vaultSettings;
    const now = new Date();

    if (settings?.lockedUntil && new Date(settings.lockedUntil) > now) {
      const remainingSeconds = Math.ceil((new Date(settings.lockedUntil).getTime() - now.getTime()) / 1000);
      return { success: false, error: `Account locked. Please wait ${remainingSeconds}s.` };
    }

    if (settings?.isInitialized && settings?.vaultPasswordHash) {
      const isValid = await bcrypt.compare(parsed.data.password, settings.vaultPasswordHash);
      if (!isValid) {
        const updatedUser = (await User.findOneAndUpdate(
          { _id: userId },
          { $inc: { "preferences.vaultSettings.failedAttempts": 1 } },
          { returnDocument: "after" }
        )
          .select("preferences.vaultSettings.failedAttempts")
          .lean()) as { preferences?: { vaultSettings?: { failedAttempts?: number } } } | null;

        const currentFailed = updatedUser?.preferences?.vaultSettings?.failedAttempts || 1;
        const maxAttempts = settings.maxFailedAttempts || 3;
        const lockoutSeconds = settings.lockoutDurationSeconds || 30;

        if (currentFailed >= maxAttempts) {
          const lockedUntil = new Date(Date.now() + lockoutSeconds * 1000);
          await User.updateOne(
            { _id: userId },
            {
              $set: {
                "preferences.vaultSettings.failedAttempts": 0,
                "preferences.vaultSettings.lockedUntil": lockedUntil,
              },
            }
          );
          return { success: false, error: `Too many failed attempts. Vault locked for ${lockoutSeconds} seconds.` };
        }
        return { success: false, error: `Incorrect vault password. ${maxAttempts - currentFailed} attempts remaining.` };
      }
    } else if (user.passwordHash) {
      const isValid = await bcrypt.compare(parsed.data.password, user.passwordHash);
      if (!isValid) {
        return { success: false, error: "Incorrect account password." };
      }
    } else {
      return { success: false, error: "Vault password is not configured." };
    }

    await User.updateOne(
      { _id: userId },
      {
        $set: {
          "preferences.vaultSettings.maxFailedAttempts": parsed.data.maxFailedAttempts,
          "preferences.vaultSettings.lockoutDurationSeconds": parsed.data.lockoutDurationSeconds,
          "preferences.vaultSettings.selfDestructAttempts": parsed.data.selfDestructAttempts,
          "preferences.vaultSettings.failedAttempts": 0,
          "preferences.vaultSettings.lockedUntil": null,
        },
      }
    );

    revalidatePath("/dashboard/vault");
    revalidatePath("/dashboard/settings");
    return { success: true };
  } catch (err: unknown) {
    const error = err as Error;
    return { success: false, error: error.message || "Failed to update vault settings" };
  }
}
