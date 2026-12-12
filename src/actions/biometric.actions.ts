"use server";

import dbConnect from "@/lib/db";
import User from "@/models/User";
import VerificationToken from "@/models/VerificationToken";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import bcrypt from "bcryptjs";
import crypto from "crypto";
import { revalidatePath } from "next/cache";
import { deriveVaultKey } from "@/lib/vault-key";
import { z } from "zod";
import {
  parseAttestationObject,
  verifyWebAuthnSignature,
  signAuthGrant,
} from "@/lib/webauthn";
import { timingSafeStringEqual } from "@/lib/security-server";
import { checkCommRateLimit } from "@/lib/comm/rate-limit";

const updateAppLockSettingsSchema = z.object({
  isEnabled: z.boolean().optional(),
  authMethod: z.enum(["password", "biometric", "both"]).optional(),
  timeoutMinutes: z.number().int().min(0).max(1440).optional(),
  lockOnBackground: z.boolean().optional(),
  requireBiometricWithoutFallback: z.boolean().optional(),
  strictSharedDeviceMode: z.boolean().optional(),
});

const updateBiometricSettingsSchema = z.object({
  isEnabled: z.boolean().optional(),
  requireForVault: z.boolean().optional(),
  requireForSections: z.boolean().optional(),
  requireForAppLock: z.boolean().optional(),
  allowPasswordFallback: z.boolean().optional(),
  strictSharedDeviceProtection: z.boolean().optional(),
  autoPromptAppLock: z.boolean().optional(),
  autoPromptVault: z.boolean().optional(),
});

const setAppLockPinSchema = z
  .string()
  .trim()
  .min(4, "App Lock passcode must be at least 4 characters")
  .max(64, "App Lock passcode cannot exceed 64 characters");

function getSectionBiometricConfig(
  rawConfigs: unknown,
  sectionId?: string
): { biometricEnabled?: boolean } | undefined {
  if (!rawConfigs || !sectionId) return undefined;
  if (rawConfigs instanceof Map) {
    return rawConfigs.get(sectionId) as { biometricEnabled?: boolean } | undefined;
  }
  if (typeof (rawConfigs as { get?: (k: string) => unknown }).get === "function") {
    return (rawConfigs as { get: (k: string) => unknown }).get(sectionId) as
      | { biometricEnabled?: boolean }
      | undefined;
  }
  return (rawConfigs as Record<string, { biometricEnabled?: boolean }>)[sectionId];
}

async function verifyAppSecurityPassword(
  userId: string,
  verificationPassword?: string,
  options: { allowPin?: boolean; respectStrictBiometricOnly?: boolean } = {}
): Promise<{ success: boolean; error?: string }> {
  const { allowPin = true, respectStrictBiometricOnly = false } = options;

  const user = await User.findById(userId).select("passwordHash preferences.appLockSettings");
  if (!user) {
    return { success: false, error: "Account not found" };
  }

  const lockSettings = user.preferences?.appLockSettings as
    | {
        requireBiometricWithoutFallback?: boolean;
        appLockPinHash?: string | null;
        failedAttempts?: number;
        lockedUntil?: Date | null;
      }
    | undefined;

  if (respectStrictBiometricOnly && lockSettings?.requireBiometricWithoutFallback) {
    return { success: false, error: "Account policy strictly requires biometric verification." };
  }

  if (!verificationPassword) {
    return { success: false, error: "Password verification is required" };
  }

  const now = new Date();
  if (lockSettings?.lockedUntil && new Date(lockSettings.lockedUntil) > now) {
    const remaining = Math.ceil((new Date(lockSettings.lockedUntil).getTime() - now.getTime()) / 1000);
    return {
      success: false,
      error: `Too many failed attempts. App security locked for ${remaining} seconds.`,
    };
  }

  const pinHash = allowPin ? lockSettings?.appLockPinHash || undefined : undefined;
  let isValid = false;

  if (pinHash) {
    isValid = await bcrypt.compare(verificationPassword, pinHash);
  }
  if (!isValid && user.passwordHash) {
    isValid = await bcrypt.compare(verificationPassword, user.passwordHash);
  }

  if (!isValid) {
    const maxAttempts = 5;
    const lockoutSeconds = 30;
    const updatedUser = (await User.findOneAndUpdate(
      { _id: userId },
      { $inc: { "preferences.appLockSettings.failedAttempts": 1 } },
      { returnDocument: "after" }
    )
      .select("preferences.appLockSettings.failedAttempts")
      .lean()) as { preferences?: { appLockSettings?: { failedAttempts?: number } } } | null;

    const currentFailed = updatedUser?.preferences?.appLockSettings?.failedAttempts || 1;

    if (currentFailed >= maxAttempts) {
      const lockedUntil = new Date(Date.now() + lockoutSeconds * 1000);
      await User.updateOne(
        { _id: userId },
        {
          $set: {
            "preferences.appLockSettings.failedAttempts": 0,
            "preferences.appLockSettings.lockedUntil": lockedUntil,
          },
        }
      );
      return {
        success: false,
        error: `Too many failed attempts. App security locked for ${lockoutSeconds} seconds.`,
      };
    }

    const remainingAttempts = maxAttempts - currentFailed;
    return {
      success: false,
      error: pinHash
        ? `Incorrect App passcode or account password. ${remainingAttempts} attempts remaining.`
        : `Incorrect Manageo account password. ${remainingAttempts} attempts remaining.`,
    };
  }

  if (lockSettings?.failedAttempts || lockSettings?.lockedUntil) {
    await User.updateOne(
      { _id: userId },
      {
        $set: {
          "preferences.appLockSettings.failedAttempts": 0,
          "preferences.appLockSettings.lockedUntil": null,
        },
      }
    );
  }

  return { success: true };
}

export interface BiometricStatus {
  isBiometricEnrolled: boolean;
  biometricSettings?: {
    isEnabled: boolean;
    credentials?: Array<{
      credentialId: string;
      deviceName?: string;
      enrolledAt: string | Date;
    }>;
    requireForVault: boolean;
    requireForSections: boolean;
    requireForAppLock: boolean;
    allowPasswordFallback: boolean;
    strictSharedDeviceProtection: boolean;
    autoPromptAppLock?: boolean;
    autoPromptVault?: boolean;
    enrolledAt?: Date;
  };
  appLockSettings?: {
    isEnabled: boolean;
    authMethod: "password" | "biometric" | "both";
    timeoutMinutes: number;
    lockOnBackground: boolean;
    requireBiometricWithoutFallback?: boolean;
    strictSharedDeviceMode?: boolean;
    hasCustomPin?: boolean;
  };
}

export async function getAppLockAndBiometricStatus(): Promise<{ success: boolean; status?: BiometricStatus; error?: string }> {
  try {
    await dbConnect();
    const session = await getServerSession(authOptions);
    if (!session || !session.user?.id) {
      return { success: false, error: "Unauthorized" };
    }
    const userId = session.user.id;

    const user = await User.findById(userId).select("preferences.biometricSettings preferences.appLockSettings").lean();
    if (!user) return { success: false, error: "User not found" };

    interface StoredBioCred {
      credentialId: string;
      publicKey: string;
      deviceName?: string;
      counter?: number;
      enrolledAt: Date;
    }
    const uPrefs = user as unknown as {
      preferences?: {
        biometricSettings?: BiometricStatus["biometricSettings"] & { 
          publicKey?: string; 
          credentialId?: string;
          credentials?: StoredBioCred[];
        };
        appLockSettings?: BiometricStatus["appLockSettings"];
      };
    };
    const bio = uPrefs?.preferences?.biometricSettings;
    const lock = uPrefs?.preferences?.appLockSettings;

    const deviceList = (bio?.credentials && bio.credentials.length > 0)
      ? bio.credentials.map((c) => ({
          credentialId: c.credentialId,
          deviceName: c.deviceName || "Registered Device",
          enrolledAt: c.enrolledAt || new Date(),
        }))
      : (bio?.credentialId ? [{
          credentialId: bio.credentialId,
          deviceName: "Primary Device",
          enrolledAt: new Date(),
        }] : []);

    const isBiometricEnrolled = Boolean(
      (bio?.credentials && bio.credentials.length > 0) ||
      (bio?.publicKey && bio?.credentialId)
    );

    return {
      success: true,
      status: {
        isBiometricEnrolled,
        biometricSettings: {
          isEnabled: bio?.isEnabled ?? isBiometricEnrolled,
          credentials: deviceList,
          requireForVault: bio?.requireForVault ?? true,
          requireForSections: bio?.requireForSections ?? true,
          requireForAppLock: bio?.requireForAppLock ?? true,
          allowPasswordFallback: bio?.allowPasswordFallback ?? true,
          strictSharedDeviceProtection: bio?.strictSharedDeviceProtection ?? false,
          autoPromptAppLock: bio?.autoPromptAppLock ?? true,
          autoPromptVault: bio?.autoPromptVault ?? true,
        },
        appLockSettings: {
          isEnabled: lock?.isEnabled ?? false,
          authMethod: lock?.authMethod || "password",
          timeoutMinutes: lock?.timeoutMinutes ?? 5,
          lockOnBackground: lock?.lockOnBackground ?? true,
          requireBiometricWithoutFallback: lock?.requireBiometricWithoutFallback ?? false,
          strictSharedDeviceMode: lock?.strictSharedDeviceMode ?? false,
          hasCustomPin: !!(lock as Record<string, unknown>)?.appLockPinHash,
        },
      },
    };
  } catch (err: unknown) {
    const error = err as Error;
    return { success: false, error: error.message };
  }
}

/**
 * 1. Generate WebAuthn Registration Challenge
 */
export async function getBiometricRegistrationChallenge(
  verificationPassword: string = ""
): Promise<{
  success: boolean;
  challenge?: string;
  userId?: string;
  userEmail?: string;
  userName?: string;
  error?: string;
}> {
  try {
    await dbConnect();
    const session = await getServerSession(authOptions);
    if (!session || !session.user?.id) {
      return { success: false, error: "Unauthorized" };
    }
    const userId = session.user.id;
    const authCheck = await verifyAppSecurityPassword(userId, verificationPassword, {
      allowPin: true,
      respectStrictBiometricOnly: false,
    });
    if (!authCheck.success) {
      return { success: false, error: authCheck.error };
    }

    const user = await User.findById(userId);
    if (!user || !user.email) return { success: false, error: "User not found" };

    const challenge = crypto.randomBytes(32).toString("base64url");
    const expires = new Date(Date.now() + 2 * 60 * 1000); // 2 minutes

    // Delete existing registration challenge
    await VerificationToken.deleteMany({
      email: user.email.toLowerCase().trim(),
      type: "webauthn_register_challenge" ,
    });

    await VerificationToken.create({
      email: user.email.toLowerCase().trim(),
      token: challenge,
      type: "webauthn_register_challenge" ,
      expires,
    });

    return {
      success: true,
      challenge,
      userId: user._id.toString(),
      userEmail: user.email,
      userName: user.name || "Manageo User",
    };
  } catch (err: unknown) {
    const error = err as Error;
    return { success: false, error: error.message };
  }
}

/**
 * 2. Verify and enroll WebAuthn credential on server
 */
export async function verifyAndEnrollBiometrics(data: {
  credentialId: string;
  attestationObject: string;
  clientDataJSON: string;
  deviceName?: string;
}): Promise<{ success: boolean; error?: string }> {
  try {
    if (!data.credentialId || !data.attestationObject || !data.clientDataJSON) {
      return { success: false, error: "Incomplete WebAuthn response data" };
    }

    await dbConnect();
    const session = await getServerSession(authOptions);
    if (!session || !session.user?.id) {
      return { success: false, error: "Unauthorized" };
    }
    const userId = session.user.id;
    const rate = checkCommRateLimit(`bio-assert:${userId}:${data.scope}`, 20, 60_000);
    if (!rate.allowed) {
      return { success: false, error: "Too many biometric verification attempts. Please wait a moment." };
    }
    const user = await User.findById(userId);
    if (!user || !user.email) return { success: false, error: "User not found" };
    if (user.isSuspended || user.accountStatus === "suspended" || user.status === "suspended") {
      return { success: false, error: "Account unavailable or suspended" };
    }

    // Atomically consume registration challenge to prevent TOCTOU replay
    const tokenRecord = await VerificationToken.findOneAndDelete({
      email: user.email.toLowerCase().trim(),
      type: "webauthn_register_challenge",
      expires: { $gt: new Date() },
    });

    if (!tokenRecord) {
      return { success: false, error: "Registration session expired. Please try again." };
    }

    const clientDataStr = Buffer.from(data.clientDataJSON, "base64").toString("utf8");
    const clientData = JSON.parse(clientDataStr);

    if (clientData.type !== "webauthn.create") {
      return { success: false, error: "Invalid clientData type" };
    }

    if (
      typeof clientData.challenge !== "string" ||
      !timingSafeStringEqual(clientData.challenge, tokenRecord.token)
    ) {
      return { success: false, error: "Challenge mismatch during registration" };
    }

    const expectedAppUrl = (process.env.NEXTAUTH_URL || "").trim();
    if (expectedAppUrl) {
      let expectedOrigin = "";
      let expectedHost = "";
      try {
        const parsedApp = new URL(expectedAppUrl);
        expectedOrigin = parsedApp.origin;
        expectedHost = parsedApp.hostname;
      } catch {
        return { success: false, error: "Server WebAuthn configuration is invalid" };
      }

      if (typeof clientData.origin !== "string" || clientData.origin !== expectedOrigin) {
        return { success: false, error: "WebAuthn registration origin mismatch" };
      }

      const attestationBufPreCheck = Buffer.from(data.attestationObject, "base64");
      const parsedPre = parseAttestationObject(attestationBufPreCheck);
      const expectedRpHash = crypto.createHash("sha256").update(expectedHost).digest();
      if (
        parsedPre.authData.length < 37 ||
        !crypto.timingSafeEqual(parsedPre.authData.subarray(0, 32), expectedRpHash)
      ) {
        return { success: false, error: "WebAuthn rpIdHash mismatch" };
      }
      if ((parsedPre.authData[32] & 0x05) !== 0x05) {
        return { success: false, error: "WebAuthn user presence & verification required" };
      }
    } else if (process.env.NODE_ENV !== "test") {
      return { success: false, error: "NEXTAUTH_URL must be configured for WebAuthn enrollment" };
    }

    // Parse attestation object and extract verified credentialId and public key
    const attestationBuf = Buffer.from(data.attestationObject, "base64");
    const { publicKeyJwk, counter, credentialId: parsedCredId } = parseAttestationObject(attestationBuf);
    const resolvedCredId = parsedCredId || data.credentialId;
    const pubKeyStr = JSON.stringify(publicKeyJwk);

    const existingCreds = user.preferences?.biometricSettings?.credentials || [];
    const credIndex = existingCreds.findIndex((c: { credentialId: string }) => c.credentialId === resolvedCredId);

    const newCred = {
      credentialId: resolvedCredId,
      publicKey: pubKeyStr,
      deviceName: data.deviceName || "Personal Device",
      counter: counter || 0,
      enrolledAt: new Date(),
    };

    const updatedCreds = [...existingCreds];
    if (credIndex >= 0) {
      updatedCreds[credIndex] = newCred;
    } else {
      updatedCreds.push(newCred);
    }

    const setFields: Record<string, unknown> = {
      "preferences.biometricSettings.isEnabled": true,
      "preferences.biometricSettings.credentialId": resolvedCredId,
      "preferences.biometricSettings.publicKey": pubKeyStr,
      "preferences.biometricSettings.counter": counter || 0,
      "preferences.biometricSettings.enrolledAt": new Date(),
      "preferences.biometricSettings.credentials": updatedCreds,
    };

    // Only initialize policy defaults on initial enrollment so existing preferences are preserved
    if (existingCreds.length === 0) {
      setFields["preferences.biometricSettings.requireForVault"] = true;
      setFields["preferences.biometricSettings.requireForSections"] = true;
      setFields["preferences.biometricSettings.requireForAppLock"] = true;
      setFields["preferences.biometricSettings.allowPasswordFallback"] = true;
      setFields["preferences.biometricSettings.autoPromptAppLock"] = true;
      setFields["preferences.biometricSettings.autoPromptVault"] = true;
    }

    await User.updateOne({ _id: userId }, { $set: setFields });

    revalidatePath("/dashboard/settings");
    return { success: true };
  } catch (err: unknown) {
    const error = err as Error;
    console.error("verifyAndEnrollBiometrics error:", err);
    return { success: false, error: error.message || "Failed to enroll biometrics" };
  }
}

/**
 * 3. Generate WebAuthn Authentication Challenge for specific scope
 */
export async function getBiometricAuthChallenge(
  scope: "app_lock" | "vault" | "section" = "app_lock",
  targetId?: string
): Promise<{
  success: boolean;
  challenge?: string;
  credentialId?: string;
  credentialIds?: string[];
  error?: string;
}> {
  try {
    await dbConnect();
    const session = await getServerSession(authOptions);
    if (!session || !session.user?.id) {
      return { success: false, error: "Unauthorized" };
    }
    const userId = session.user.id;
    const user = await User.findById(userId).select("email preferences.biometricSettings preferences.sectionSecurity");
    if (!user || !user.email) return { success: false, error: "User not found" };

    const bio = user.preferences?.biometricSettings;
    if (bio?.isEnabled === false) {
      return { success: false, error: "Biometric authentication is disabled on this account" };
    }
    if (bio?.strictSharedDeviceProtection && (scope === "vault" || scope === "section")) {
      return { success: false, error: "Strict Shared Device Mode is active: Password verification required." };
    }

    if (scope === "section") {
      const sec = user.preferences?.sectionSecurity as
        | { lockedUntil?: Date | null; sectionConfigs?: unknown }
        | undefined;
      if (sec?.lockedUntil && new Date(sec.lockedUntil) > new Date()) {
        const remaining = Math.ceil((new Date(sec.lockedUntil).getTime() - Date.now()) / 1000);
        return { success: false, error: `Section security locked due to too many failed attempts. Try again in ${remaining}s.` };
      }
      const secCfg = getSectionBiometricConfig(sec?.sectionConfigs, targetId);
      if (secCfg?.biometricEnabled === false) {
        return { success: false, error: "Biometric authentication is disabled for this section" };
      }
    }
    const credIds: string[] = (bio?.credentials && bio.credentials.length > 0)
      ? bio.credentials.map((c: { credentialId: string }) => c.credentialId)
      : (bio?.credentialId ? [bio.credentialId] : []);

    if (credIds.length === 0) {
      return { success: false, error: "Biometric authentication is not enrolled on this account" };
    }

    const challenge = crypto.randomBytes(32).toString("base64url");
    const expires = new Date(Date.now() + 2 * 60 * 1000);

    // Save challenge with scope
    await VerificationToken.deleteMany({
      email: `${user.email.toLowerCase().trim()}:${scope}`,
      type: "webauthn_auth_challenge" ,
    });

    await VerificationToken.create({
      email: `${user.email.toLowerCase().trim()}:${scope}`,
      token: challenge,
      type: "webauthn_auth_challenge" ,
      expires,
    });

    return {
      success: true,
      challenge,
      credentialId: credIds[0] || bio.credentialId,
      credentialIds: credIds,
    };
  } catch (err: unknown) {
    const error = err as Error;
    return { success: false, error: error.message };
  }
}

/**
 * 4. Verify Biometric Assertion cryptographically on server
 */
export async function verifyBiometricAssertion(data: {
  authData: string;
  clientDataJSON: string;
  signature: string;
  scope: "app_lock" | "vault" | "section";
  targetId?: string; // e.g. sectionId or vaultItemId
  credentialId?: string;
}): Promise<{
  success: boolean;
  grantToken?: string;
  vaultKey?: string;
  error?: string;
}> {
  try {
    if (!data.authData || !data.clientDataJSON || !data.signature || !data.scope) {
      return { success: false, error: "Missing cryptographic assertion data" };
    }

    await dbConnect();
    const session = await getServerSession(authOptions);
    if (!session || !session.user?.id) {
      return { success: false, error: "Unauthorized" };
    }
    const userId = session.user.id;
    const rate = checkCommRateLimit(`bio-assert:${userId}:${data.scope}`, 20, 60_000);
    if (!rate.allowed) {
      return { success: false, error: "Too many biometric verification attempts. Please wait a moment." };
    }
    const user = await User.findById(userId);
    if (!user || !user.email) return { success: false, error: "User not found" };
    if (user.isSuspended || user.accountStatus === "suspended" || user.status === "suspended") {
      return { success: false, error: "Account unavailable or suspended" };
    }

    const bio = user.preferences?.biometricSettings;
    if (bio?.isEnabled === false) {
      return { success: false, error: "Biometric authentication is disabled on this account" };
    }
    const creds: Array<{ credentialId: string; publicKey: string; counter?: number }> = 
      (bio?.credentials && bio.credentials.length > 0)
        ? bio.credentials
        : (bio?.publicKey && bio?.credentialId ? [{ credentialId: bio.credentialId, publicKey: bio.publicKey, counter: bio.counter }] : []);

    if (creds.length === 0) {
      return { success: false, error: "No biometric public key enrolled" };
    }

    // Vault server-side lockout check
    if (data.scope === "vault") {
      const vSettings = user.preferences?.vaultSettings;
      const now = new Date();
      if (vSettings?.lockedUntil && new Date(vSettings.lockedUntil) > now) {
        const remaining = Math.ceil((new Date(vSettings.lockedUntil).getTime() - now.getTime()) / 1000);
        return { success: false, error: `Vault account locked due to too many failed attempts. Try again in ${remaining}s.` };
      }
    }

    // Enforce feature-level biometric permissions
    if (data.scope === "vault" && bio.requireForVault === false) {
      return { success: false, error: "Biometric authentication is disabled for Vault in settings" };
    }
    if (data.scope === "app_lock" && bio.requireForAppLock === false) {
      return { success: false, error: "Biometric authentication is disabled for App Lock in settings" };
    }
    if (data.scope.startsWith("section") && bio.requireForSections === false) {
      return { success: false, error: "Biometric authentication is disabled for Sections in settings" };
    }

    // Strict Shared Device Mode: deny biometrics for high-risk sections (vault and custom sections)
    if (bio.strictSharedDeviceProtection && (data.scope === "vault" || data.scope.startsWith("section"))) {
      return { success: false, error: "Strict Shared Device Mode is active: Please use your password to unlock this section." };
    }

    // Section server-side lockout and per-section biometric toggle enforcement
    if (data.scope === "section" || data.scope.startsWith("section")) {
      const sec = user.preferences?.sectionSecurity as
        | { lockedUntil?: Date | null; sectionConfigs?: unknown }
        | undefined;
      const now = new Date();
      if (sec?.lockedUntil && new Date(sec.lockedUntil) > now) {
        const remaining = Math.ceil((new Date(sec.lockedUntil).getTime() - now.getTime()) / 1000);
        return { success: false, error: `Section security locked due to too many failed attempts. Try again in ${remaining}s.` };
      }
      const secCfg = getSectionBiometricConfig(sec?.sectionConfigs, data.targetId);
      if (secCfg?.biometricEnabled === false) {
        return { success: false, error: "Biometric authentication is disabled for this section" };
      }
    }

    // Target item ownership validation if scope is vault item
    if (data.scope === "vault" && data.targetId) {
      const { default: VaultItem } = await import("@/models/VaultItem");
      const vItem = await VaultItem.findOne({ _id: data.targetId, userId });
      if (!vItem) {
        return { success: false, error: "Vault item not found or access denied" };
      }
      if (vItem.isCustomPassword) {
        return { success: false, error: "This item uses an isolated custom password and cannot be unlocked with biometrics" };
      }
    }

    // Atomically consume authentication challenge to prevent TOCTOU replay
    const tokenRecord = await VerificationToken.findOneAndDelete({
      email: `${user.email.toLowerCase().trim()}:${data.scope}`,
      type: "webauthn_auth_challenge",
      expires: { $gt: new Date() },
    });

    if (!tokenRecord) {
      return { success: false, error: "Authentication challenge expired or not found. Please try again." };
    }

    const clientDataStr = Buffer.from(data.clientDataJSON, "base64").toString("utf8");
    const clientData = JSON.parse(clientDataStr);

    if (clientData.type !== "webauthn.get") {
      return { success: false, error: "Invalid clientData type for authentication" };
    }

    if (
      typeof clientData.challenge !== "string" ||
      !timingSafeStringEqual(clientData.challenge, tokenRecord.token)
    ) {
      return { success: false, error: "Cryptographic challenge mismatch" };
    }

    const authDataBuf = Buffer.from(data.authData, "base64");
    if (authDataBuf.length < 37) {
      return { success: false, error: "Invalid authenticatorData length" };
    }
    const signatureBuf = Buffer.from(data.signature, "base64");

    // Mandatory Origin & rpIdHash validation when NEXTAUTH_URL is configured (or outside test)
    const configuredAppUrl = (process.env.NEXTAUTH_URL || "").trim();
    if (configuredAppUrl) {
      let expectedOrigin = "";
      let expectedHost = "";
      try {
        const parsedApp = new URL(configuredAppUrl);
        expectedOrigin = parsedApp.origin;
        expectedHost = parsedApp.hostname;
      } catch {
        return { success: false, error: "Invalid server WebAuthn origin configuration" };
      }

      if (typeof clientData.origin !== "string" || clientData.origin !== expectedOrigin) {
        return { success: false, error: "WebAuthn origin mismatch" };
      }

      const expectedRpHash = crypto.createHash("sha256").update(expectedHost).digest();
      if (!crypto.timingSafeEqual(authDataBuf.subarray(0, 32), expectedRpHash)) {
        return { success: false, error: "WebAuthn rpIdHash mismatch" };
      }
    } else if (process.env.NODE_ENV !== "test") {
      return { success: false, error: "NEXTAUTH_URL must be configured for WebAuthn verification" };
    }

    const flags = authDataBuf[32];
    const userPresent = (flags & 0x01) !== 0;
    const userVerified = (flags & 0x04) !== 0;
    if (!userPresent) {
      return { success: false, error: "User presence verification failed" };
    }
    if (
      (data.scope === "vault" ||
        data.scope.startsWith("section") ||
        user.preferences?.appLockSettings?.requireBiometricWithoutFallback) &&
      !userVerified
    ) {
      return { success: false, error: "User verification required. Authenticator only provided user presence." };
    }

    // Verify ECDSA signature against enrolled credentials
    let matchedCred = data.credentialId ? creds.find(c => c.credentialId === data.credentialId) : null;
    let isValid = false;

    if (matchedCred) {
      try {
        const pkJwk = JSON.parse(matchedCred.publicKey);
        isValid = verifyWebAuthnSignature(pkJwk, clientDataStr, authDataBuf, signatureBuf);
      } catch {
        isValid = false;
      }
    }

    if (!isValid) {
      for (const c of creds) {
        try {
          const pkJwk = JSON.parse(c.publicKey);
          if (verifyWebAuthnSignature(pkJwk, clientDataStr, authDataBuf, signatureBuf)) {
            isValid = true;
            matchedCred = c;
            break;
          }
        } catch {
          // Continue searching
        }
      }
    }

    if (!isValid || !matchedCred) {
      return { success: false, error: "Biometric cryptographic signature verification failed" };
    }

    // Anti-replay signature counter verification
    const signCount = authDataBuf.readUInt32BE(33);
    const storedCounter = matchedCred.counter || 0;
    if (storedCounter > 0 && signCount <= storedCounter) {
      return {
        success: false,
        error: "Authenticator replay detected: signature counter did not advance.",
      };
    }
    if (signCount > storedCounter) {
      await User.updateOne(
        { _id: userId, "preferences.biometricSettings.credentials.credentialId": matchedCred.credentialId },
        { 
          $set: { 
            "preferences.biometricSettings.credentials.$.counter": signCount,
            "preferences.biometricSettings.counter": signCount 
          } 
        }
      );
    }

    // Generate short-lived scoped grant token
    const fullScope = data.targetId ? `${data.scope}:${data.targetId}` : data.scope;
    const grantToken = signAuthGrant(userId, fullScope);

    if (data.scope === "app_lock") {
      try {
        const { cookies } = await import("next/headers");
        const cookieStore = await cookies();
        cookieStore.set("manageo_app_lock_grant", grantToken, {
          httpOnly: true,
          sameSite: "lax",
          secure: process.env.NODE_ENV === "production",
          path: "/",
          maxAge: 60 * 15,
        });
      } catch {
        // Ignore outside Next.js request context (e.g. Jest unit tests)
      }
    }

    // If scope is vault: return the deterministic vaultKey so client can decrypt in-memory
    let vaultKey: string | undefined;
    if (data.scope === "vault") {
      vaultKey = deriveVaultKey(userId);
    }

    return {
      success: true,
      grantToken,
      vaultKey,
    };
  } catch (err: unknown) {
    const error = err as Error;
    console.error("verifyBiometricAssertion error:", err);
    return { success: false, error: error.message || "Failed to verify biometrics" };
  }
}

/**
 * 5. Verify Account Password for App Lock fallback
 */
export async function verifyAccountPasswordForAppLock(password: string): Promise<{
  success: boolean;
  grantToken?: string;
  error?: string;
}> {
  try {
    if (!password) return { success: false, error: "Password is required" };

    await dbConnect();
    const session = await getServerSession(authOptions);
    if (!session || !session.user?.id) {
      return { success: false, error: "Unauthorized" };
    }
    const userId = session.user.id;
    const authCheck = await verifyAppSecurityPassword(userId, password, {
      allowPin: true,
      respectStrictBiometricOnly: true,
    });
    if (!authCheck.success) {
      return { success: false, error: authCheck.error };
    }

    const grantToken = signAuthGrant(userId, "app_lock");
    try {
      const { cookies } = await import("next/headers");
      const cookieStore = await cookies();
      cookieStore.set("manageo_app_lock_grant", grantToken, {
        httpOnly: true,
        sameSite: "lax",
        secure: process.env.NODE_ENV === "production",
        path: "/",
        maxAge: 60 * 15,
      });
    } catch {
      // Ignore outside Next.js request context (e.g. Jest unit tests)
    }
    return { success: true, grantToken };
  } catch (err: unknown) {
    const error = err as Error;
    return { success: false, error: error.message };
  }
}

/**
 * 6. Remove Specific Biometric Credential for a device
 */
export async function removeSpecificBiometricCredential(
  credentialId: string,
  verificationPassword: string = ""
): Promise<{ success: boolean; error?: string }> {
  try {
    await dbConnect();
    const session = await getServerSession(authOptions);
    if (!session || !session.user?.id) return { success: false, error: "Unauthorized" };
    const userId = session.user.id;

    const authCheck = await verifyAppSecurityPassword(userId, verificationPassword, {
      allowPin: true,
      respectStrictBiometricOnly: false,
    });
    if (!authCheck.success) {
      return { success: false, error: authCheck.error };
    }

    const user = await User.findById(userId);
    if (!user) return { success: false, error: "User not found" };

    interface BioCredItem { credentialId: string; publicKey: string; counter?: number; deviceName?: string; enrolledAt: Date; }
    const existingCreds: BioCredItem[] = user.preferences?.biometricSettings?.credentials || [];
    const remaining = existingCreds.filter(c => c.credentialId !== credentialId);
    const isStillEnabled = remaining.length > 0;
    const topCred = remaining[0] || null;

    await User.updateOne(
      { _id: userId },
      {
        $set: {
          "preferences.biometricSettings.credentials": remaining,
          "preferences.biometricSettings.isEnabled": isStillEnabled,
          "preferences.biometricSettings.credentialId": topCred ? topCred.credentialId : null,
          "preferences.biometricSettings.publicKey": topCred ? topCred.publicKey : null,
          "preferences.biometricSettings.counter": topCred ? (topCred.counter || 0) : 0,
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

/**
 * 7. Remove All Biometric Credentials
 */
export async function removeBiometricCredential(
  verificationPassword: string = ""
): Promise<{ success: boolean; error?: string }> {
  try {
    await dbConnect();
    const session = await getServerSession(authOptions);
    if (!session || !session.user?.id) return { success: false, error: "Unauthorized" };
    const userId = session.user.id;

    const authCheck = await verifyAppSecurityPassword(userId, verificationPassword, {
      allowPin: true,
      respectStrictBiometricOnly: false,
    });
    if (!authCheck.success) {
      return { success: false, error: authCheck.error };
    }

    await User.updateOne(
      { _id: userId },
      {
        $unset: {
          "preferences.biometricSettings.publicKey": 1,
          "preferences.biometricSettings.credentialId": 1,
          "preferences.biometricSettings.counter": 1,
          "preferences.biometricSettings.enrolledAt": 1,
          "preferences.biometricSettings.credentials": 1,
        },
        $set: {
          "preferences.biometricSettings.isEnabled": false,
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

/**
 * 7. Update Biometric Configuration Settings
 */
export async function updateBiometricSettings(
  settings: {
    isEnabled?: boolean;
    requireForVault?: boolean;
    requireForSections?: boolean;
    requireForAppLock?: boolean;
    allowPasswordFallback?: boolean;
    strictSharedDeviceProtection?: boolean;
    autoPromptAppLock?: boolean;
    autoPromptVault?: boolean;
  },
  verificationPassword: string = ""
): Promise<{ success: boolean; error?: string }> {
  try {
    const parsed = updateBiometricSettingsSchema.safeParse(settings);
    if (!parsed.success) {
      return { success: false, error: parsed.error.issues[0]?.message || "Invalid biometric settings" };
    }

    await dbConnect();
    const session = await getServerSession(authOptions);
    if (!session || !session.user?.id) return { success: false, error: "Unauthorized" };
    const userId = session.user.id;

    const authCheck = await verifyAppSecurityPassword(userId, verificationPassword, {
      allowPin: true,
      respectStrictBiometricOnly: false,
    });
    if (!authCheck.success) {
      return { success: false, error: authCheck.error };
    }

    const updateObj: Record<string, unknown> = {};
    if (parsed.data.isEnabled !== undefined) updateObj["preferences.biometricSettings.isEnabled"] = parsed.data.isEnabled;
    if (parsed.data.requireForVault !== undefined) updateObj["preferences.biometricSettings.requireForVault"] = parsed.data.requireForVault;
    if (parsed.data.requireForSections !== undefined) updateObj["preferences.biometricSettings.requireForSections"] = parsed.data.requireForSections;
    if (parsed.data.requireForAppLock !== undefined) updateObj["preferences.biometricSettings.requireForAppLock"] = parsed.data.requireForAppLock;
    if (parsed.data.allowPasswordFallback !== undefined) updateObj["preferences.biometricSettings.allowPasswordFallback"] = parsed.data.allowPasswordFallback;
    if (parsed.data.strictSharedDeviceProtection !== undefined) updateObj["preferences.biometricSettings.strictSharedDeviceProtection"] = parsed.data.strictSharedDeviceProtection;
    if (parsed.data.autoPromptAppLock !== undefined) updateObj["preferences.biometricSettings.autoPromptAppLock"] = parsed.data.autoPromptAppLock;
    if (parsed.data.autoPromptVault !== undefined) updateObj["preferences.biometricSettings.autoPromptVault"] = parsed.data.autoPromptVault;

    if (Object.keys(updateObj).length > 0) {
      await User.updateOne({ _id: userId }, { $set: updateObj });
    }
    revalidatePath("/dashboard/settings");
    return { success: true };
  } catch (err: unknown) {
    const error = err as Error;
    return { success: false, error: error.message };
  }
}

/**
 * 8. Update App Lock Configuration Settings
 */
export async function updateAppLockSettings(
  settings: {
    isEnabled?: boolean;
    authMethod?: "password" | "biometric" | "both";
    timeoutMinutes?: number;
    lockOnBackground?: boolean;
    requireBiometricWithoutFallback?: boolean;
    strictSharedDeviceMode?: boolean;
  },
  verificationPassword: string = ""
): Promise<{ success: boolean; error?: string }> {
  try {
    const parsed = updateAppLockSettingsSchema.safeParse(settings);
    if (!parsed.success) {
      return { success: false, error: parsed.error.issues[0]?.message || "Invalid App Lock settings" };
    }

    await dbConnect();
    const session = await getServerSession(authOptions);
    if (!session || !session.user?.id) return { success: false, error: "Unauthorized" };
    const userId = session.user.id;

    const authCheck = await verifyAppSecurityPassword(userId, verificationPassword, {
      allowPin: true,
      respectStrictBiometricOnly: false,
    });
    if (!authCheck.success) {
      return { success: false, error: authCheck.error };
    }

    const updateObj: Record<string, unknown> = {};
    if (parsed.data.isEnabled !== undefined) updateObj["preferences.appLockSettings.isEnabled"] = parsed.data.isEnabled;
    if (parsed.data.authMethod !== undefined) updateObj["preferences.appLockSettings.authMethod"] = parsed.data.authMethod;
    if (parsed.data.timeoutMinutes !== undefined) updateObj["preferences.appLockSettings.timeoutMinutes"] = parsed.data.timeoutMinutes;
    if (parsed.data.lockOnBackground !== undefined) updateObj["preferences.appLockSettings.lockOnBackground"] = parsed.data.lockOnBackground;
    if (parsed.data.requireBiometricWithoutFallback !== undefined) updateObj["preferences.appLockSettings.requireBiometricWithoutFallback"] = parsed.data.requireBiometricWithoutFallback;
    if (parsed.data.strictSharedDeviceMode !== undefined) updateObj["preferences.appLockSettings.strictSharedDeviceMode"] = parsed.data.strictSharedDeviceMode;

    if (Object.keys(updateObj).length > 0) {
      await User.updateOne({ _id: userId }, { $set: updateObj });
    }
    revalidatePath("/dashboard");
    revalidatePath("/dashboard/settings");
    return { success: true };
  } catch (err: unknown) {
    const error = err as Error;
    return { success: false, error: error.message };
  }
}

/**
 * 9. Set Dedicated App Lock Passcode / PIN
 */
export async function setAppLockPin(
  pin: string,
  verificationPassword: string = ""
): Promise<{ success: boolean; error?: string }> {
  try {
    const parsed = setAppLockPinSchema.safeParse(pin);
    if (!parsed.success) {
      return { success: false, error: parsed.error.issues[0]?.message || "App Lock passcode must be at least 4 characters" };
    }

    await dbConnect();
    const session = await getServerSession(authOptions);
    if (!session || !session.user?.id) return { success: false, error: "Unauthorized" };
    const userId = session.user.id;

    const authCheck = await verifyAppSecurityPassword(userId, verificationPassword, {
      allowPin: true,
      respectStrictBiometricOnly: false,
    });
    if (!authCheck.success) {
      return { success: false, error: authCheck.error };
    }

    const hash = await bcrypt.hash(parsed.data, 10);
    await User.updateOne(
      { _id: userId },
      { $set: { "preferences.appLockSettings.appLockPinHash": hash } }
    );

    revalidatePath("/dashboard");
    revalidatePath("/dashboard/settings");
    return { success: true };
  } catch (err: unknown) {
    const error = err as Error;
    return { success: false, error: error.message };
  }
}

/**
 * 10. Remove Dedicated App Lock Passcode / PIN (reverts to account password)
 */
export async function removeAppLockPin(
  verificationPassword: string = ""
): Promise<{ success: boolean; error?: string }> {
  try {
    await dbConnect();
    const session = await getServerSession(authOptions);
    if (!session || !session.user?.id) return { success: false, error: "Unauthorized" };
    const userId = session.user.id;

    const authCheck = await verifyAppSecurityPassword(userId, verificationPassword, {
      allowPin: true,
      respectStrictBiometricOnly: false,
    });
    if (!authCheck.success) {
      return { success: false, error: authCheck.error };
    }

    await User.updateOne(
      { _id: userId },
      { $set: { "preferences.appLockSettings.appLockPinHash": null } }
    );

    revalidatePath("/dashboard");
    revalidatePath("/dashboard/settings");
    return { success: true };
  } catch (err: unknown) {
    const error = err as Error;
    return { success: false, error: error.message };
  }
}
