"use server";

import dbConnect from "@/lib/db";
import User from "@/models/User";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import Workspace from "@/models/Workspace";
import WorkspaceMembership from "@/models/WorkspaceMembership";
import { z } from "zod";
import { isSupportedLanguage } from "@/lib/client-language";

const ALLOWED_PREFERENCE_ROOTS = new Set([
  "language",
  "timezone",
  "currency",
  "theme",
  "taskSettings",
  "notificationSettings",
]);

const PROTECTED_KEYS = new Set([
  "vaultSettings",
  "sectionSecurity",
  "appLockSettings",
  "biometricSettings",
  "aiSettings",
  "commSettings",
]);

const accountTypeSchema = z.enum(["individual", "team_owner"]);

export async function updateUserPreferences(preferences: Record<string, unknown>) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) {
      throw new Error("Unauthorized");
    }
    if (!preferences || typeof preferences !== "object" || Array.isArray(preferences)) {
      return { success: false, error: "Invalid preferences payload" };
    }

    await dbConnect();
    const userId = session.user.id;
    const activeUser = await User.findById(userId).select("isSuspended status").lean();
    if (!activeUser || activeUser.isSuspended || activeUser.status === "suspended") {
      return { success: false, error: "Account is suspended or inactive" };
    }

    const updateQuery: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(preferences)) {
      if (!/^[a-zA-Z0-9_.-]{1,100}$/.test(key) || key.includes("$") || key.includes("__proto__") || key.includes("constructor")) {
        return { success: false, error: "Invalid preference key format" };
      }

      const rootKey = key.split(".")[0];
      if (PROTECTED_KEYS.has(rootKey)) {
        return {
          success: false,
          error: "Protected security settings must be updated via dedicated security actions",
        };
      }
      if (!ALLOWED_PREFERENCE_ROOTS.has(rootKey)) {
        return {
          success: false,
          error: `Unsupported preference key: ${rootKey}`,
        };
      }

      if (key === "language" && !isSupportedLanguage(value)) {
        return { success: false, error: "Unsupported language" };
      }
      if (key === "theme" && value !== "light" && value !== "dark" && value !== "system") {
        return { success: false, error: "Unsupported theme" };
      }
      if (key === "timezone") {
        if (typeof value !== "string" || value.length > 64) {
          return { success: false, error: "Invalid timezone" };
        }
        try {
          Intl.DateTimeFormat(undefined, { timeZone: value });
        } catch {
          return { success: false, error: "Invalid timezone" };
        }
      }

      updateQuery[`preferences.${key}`] = value;
    }

    if (Object.keys(updateQuery).length === 0) {
      return { success: false, error: "No preferences provided" };
    }

    await User.findByIdAndUpdate(userId, { $set: updateQuery });

    return { success: true };
  } catch (error: unknown) {
    const err = error as Error;
    return { success: false, error: err.message };
  }
}

export async function updateAccountType(newType: "individual" | "team_owner") {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) {
      throw new Error("Unauthorized");
    }

    const parsedType = accountTypeSchema.safeParse(newType);
    if (!parsedType.success) {
      return { success: false, error: "Invalid account type" };
    }

    await dbConnect();
    const userId = session.user.id;
    const user = await User.findById(userId);
    if (!user || user.isSuspended || user.status === "suspended") {
      throw new Error("User not found or suspended");
    }

    if (parsedType.data === "team_owner" && user.accountType !== "team_owner") {
      const teamWorkspace = await Workspace.findOne({ ownerId: userId, type: "team" });
      if (!teamWorkspace) {
        const ws = await Workspace.create({
          name: `${user.name}'s Team`,
          type: "team",
          ownerId: userId,
        });
        await WorkspaceMembership.create({
          workspaceId: ws._id,
          userId: userId,
          role: "owner",
        });
      }
    }

    user.accountType = parsedType.data;
    await user.save();

    return { success: true };
  } catch (error: unknown) {
    const err = error as Error;
    return { success: false, error: err.message };
  }
}
