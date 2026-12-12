"use server";

import mongoose from "mongoose";
import dbConnect from "@/lib/db";
import VaultItem from "@/models/VaultItem";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import User from "@/models/User";
import { deleteAttachments, deleteVaultImage, verifyPublicIdOwnership } from "@/lib/cloudinary-server";
import { deriveVaultKey, deriveCustomItemKey } from "@/lib/vault-key";
import { revalidatePath } from "next/cache";
import bcrypt from "bcryptjs";
import crypto from "crypto";
import { z } from "zod";
import { isValidPublicId } from "@/lib/security-utils";

const attachmentSchema = z.object({
  url: z.string(),
  publicId: z.string(),
  resourceType: z.string().optional(),
  originalFilename: z.string().optional(),
});

const createVaultItemSchema = z.object({
  title: z.string().trim().min(1, "Title is required").max(200, "Title cannot exceed 200 characters"),
  category: z.string().trim().min(1, "Category is required").max(60, "Category cannot exceed 60 characters"),
  encryptedData: z.string(),
  iv: z.string(),
  salt: z.string(),
  isCustomPassword: z.boolean().optional(),
  imageUrl: z.string().optional(),
  imageId: z.string().optional(),
  attachments: z.array(attachmentSchema).optional(),
  customPasswordPlaintext: z.string().optional(),
  notes: z.string().max(500, "Hint / note cannot exceed 500 characters").optional(),
  website: z.string().max(500, "Website URL cannot exceed 500 characters").optional(),
  iconEmoji: z.string().max(16, "Icon badge cannot exceed 16 characters").optional(),
  plaintextData: z.string().optional(),
});

const updateVaultItemSchema = z.object({
  title: z.string().trim().min(1, "Title cannot be empty").max(200, "Title cannot exceed 200 characters").optional(),
  category: z.string().trim().min(1, "Category cannot be empty").max(60, "Category cannot exceed 60 characters").optional(),
  encryptedData: z.string().optional(),
  iv: z.string().optional(),
  salt: z.string().optional(),
  isCustomPassword: z.boolean().optional(),
  customPasswordPlaintext: z.string().optional(),
  plaintextData: z.string().optional(),
  verificationPassword: z.string().optional(),
  imageUrl: z.string().optional(),
  imageId: z.string().optional(),
  attachments: z.array(attachmentSchema).optional(),
  notes: z.string().max(500, "Hint / note cannot exceed 500 characters").optional(),
  website: z.string().max(500, "Website URL cannot exceed 500 characters").optional(),
  iconEmoji: z.string().max(16, "Icon badge cannot exceed 16 characters").optional(),
});

export async function getVaultItems(): Promise<{ success: boolean; items?: unknown[]; vaultSettings?: Record<string, unknown>; error?: string }> {
  try {
    await dbConnect();
    const session = await getServerSession(authOptions);
    if (!session || !session.user?.id) {
      return { success: false, error: "Unauthorized" };
    }
    const userId = session.user.id;

    const items = await VaultItem.find({ userId })
      .select("-customPasswordHash")
      .sort({ createdAt: -1 })
      .lean();
    const user = (await User.findById(userId)
      .select("preferences.vaultSettings")
      .lean()) as {
      preferences?: {
        vaultSettings?: {
          isInitialized?: boolean;
          maxFailedAttempts?: number;
          lockoutDurationSeconds?: number;
          selfDestructAttempts?: number;
          lockedUntil?: Date | null;
        };
      };
    } | null;

    const vs = user?.preferences?.vaultSettings;
    const safeVaultSettings = vs
      ? {
          isInitialized: Boolean(vs.isInitialized),
          maxFailedAttempts: vs.maxFailedAttempts ?? 3,
          lockoutDurationSeconds: vs.lockoutDurationSeconds ?? 30,
          selfDestructAttempts: vs.selfDestructAttempts ?? 0,
          lockedUntil: vs.lockedUntil ?? null,
        }
      : { maxFailedAttempts: 3, lockoutDurationSeconds: 30 };

    return {
      success: true,
      items: JSON.parse(JSON.stringify(items)),
      vaultSettings: safeVaultSettings,
    };
  } catch (error) {
    console.error("Failed to fetch vault items:", error);
    return { success: false, error: "Failed to fetch vault items" };
  }
}

export async function createVaultItem(data: {
  title: string;
  category: string;
  encryptedData: string;
  iv: string;
  salt: string;
  isCustomPassword?: boolean;
  imageUrl?: string;
  imageId?: string;
  attachments?: { url: string; publicId: string; resourceType?: string; originalFilename?: string; }[];
  customPasswordPlaintext?: string; // If provided, server will encrypt it
  notes?: string;
  website?: string;
  iconEmoji?: string;
  plaintextData?: string; // If provided, server will encrypt it
}) {
  try {
    const parsed = createVaultItemSchema.safeParse(data);
    if (!parsed.success) {
      return { success: false, error: parsed.error.issues[0]?.message || "Invalid vault item input" };
    }

    await dbConnect();
    const session = await getServerSession(authOptions);
    if (!session || !session.user?.id) {
      return { success: false, error: "Unauthorized" };
    }
    const userId = session.user.id;
    const input = parsed.data;

    const user = await User.findById(userId).select("preferences.vaultSettings").lean() as {
      preferences?: { vaultSettings?: { lockedUntil?: Date | null } };
    } | null;
    const now = new Date();
    if (user?.preferences?.vaultSettings?.lockedUntil && new Date(user.preferences.vaultSettings.lockedUntil) > now) {
      const remainingSeconds = Math.ceil((new Date(user.preferences.vaultSettings.lockedUntil).getTime() - now.getTime()) / 1000);
      return { success: false, error: `Vault locked. Please wait ${remainingSeconds}s.` };
    }

    if (input.imageId) {
      if (!isValidPublicId(input.imageId) || !(await verifyPublicIdOwnership(userId, input.imageId))) {
        return { success: false, error: "Forbidden: invalid or unowned imageId" };
      }
    }
    if (input.attachments?.length) {
      for (const att of input.attachments) {
        if (!isValidPublicId(att.publicId) || !(await verifyPublicIdOwnership(userId, att.publicId))) {
          return { success: false, error: "Forbidden: invalid or unowned attachment publicId" };
        }
      }
    }

    const allocatedItemId = new mongoose.Types.ObjectId();
    const isCustom = Boolean(input.isCustomPassword);
    let customPasswordHash;
    if (isCustom && input.customPasswordPlaintext) {
      const salt = await bcrypt.genSalt(10);
      customPasswordHash = await bcrypt.hash(input.customPasswordPlaintext, salt);
    }

    let finalEncryptedData = input.encryptedData;
    let finalIv = input.iv;
    let finalSalt = input.salt;
    const keyVersion = isCustom ? 2 : 1;

    // Server-side encryption if plaintext is provided
    if (input.plaintextData) {
      const encryptionKey = isCustom
        ? deriveCustomItemKey(userId, allocatedItemId.toString())
        : deriveVaultKey(userId);

      const saltBuffer = crypto.randomBytes(16);
      const ivBuffer = crypto.randomBytes(12);

      // PBKDF2 to derive AES key exactly like client WebCrypto does
      const keyBuffer = crypto.pbkdf2Sync(encryptionKey, saltBuffer, 100000, 32, 'sha256');

      const cipher = crypto.createCipheriv('aes-256-gcm', keyBuffer, ivBuffer);
      const encryptedBuffer = Buffer.concat([cipher.update(input.plaintextData, 'utf8'), cipher.final()]);
      const authTag = cipher.getAuthTag();

      const finalCiphertext = Buffer.concat([encryptedBuffer, authTag]);

      finalEncryptedData = finalCiphertext.toString('base64');
      finalIv = ivBuffer.toString('base64');
      finalSalt = saltBuffer.toString('base64');
    }

    const newItem = await VaultItem.create({
      _id: allocatedItemId,
      title: input.title,
      category: input.category,
      encryptedData: finalEncryptedData,
      iv: finalIv,
      salt: finalSalt,
      isCustomPassword: isCustom,
      keyVersion,
      customPasswordHash,
      imageUrl: input.imageUrl,
      imageId: input.imageId,
      attachments: input.attachments,
      notes: input.notes,
      website: input.website,
      iconEmoji: input.iconEmoji,
      userId,
    });

    const safeItem = JSON.parse(JSON.stringify(newItem));
    delete safeItem.customPasswordHash;
    return { success: true, item: safeItem };
  } catch (error) {
    console.error("Failed to create vault item:", error);
    return { success: false, error: "Failed to create vault item" };
  }
}

export async function updateVaultItem(id: string, data: {
  title?: string;
  category?: string;
  encryptedData?: string;
  iv?: string;
  salt?: string;
  isCustomPassword?: boolean;
  customPasswordPlaintext?: string;
  plaintextData?: string;
  verificationPassword?: string;
  imageUrl?: string;
  imageId?: string;
  attachments?: { url: string; publicId: string; resourceType?: string; originalFilename?: string; }[];
  notes?: string;
  website?: string;
  iconEmoji?: string;
}) {
  try {
    const parsed = updateVaultItemSchema.safeParse(data);
    if (!parsed.success) {
      return { success: false, error: parsed.error.issues[0]?.message || "Invalid vault item update input" };
    }

    await dbConnect();
    const session = await getServerSession(authOptions);
    if (!session || !session.user?.id) {
      return { success: false, error: "Unauthorized" };
    }
    const userId = session.user.id;
    const input = parsed.data;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return { success: false, error: "Item not found" };
    }

    const oldItem = await VaultItem.findOne({ _id: id, userId });
    if (!oldItem) {
      return { success: false, error: "Item not found" };
    }

    if (!input.verificationPassword) {
      return { success: false, error: "Password verification is required to save changes" };
    }

    const user = await User.findById(userId);
    const vSettings = user?.preferences?.vaultSettings;
    const now = new Date();
    if (vSettings?.lockedUntil && new Date(vSettings.lockedUntil) > now) {
      const remainingSeconds = Math.ceil((new Date(vSettings.lockedUntil).getTime() - now.getTime()) / 1000);
      return { success: false, error: `Vault locked. Please wait ${remainingSeconds}s.` };
    }

    let isPasswordValid = false;
    if (oldItem.isCustomPassword && oldItem.customPasswordHash) {
      isPasswordValid = await bcrypt.compare(input.verificationPassword, oldItem.customPasswordHash);
    } else if (vSettings?.vaultPasswordHash) {
      isPasswordValid = await bcrypt.compare(input.verificationPassword, vSettings.vaultPasswordHash);
    } else if (user?.passwordHash) {
      isPasswordValid = await bcrypt.compare(input.verificationPassword, user.passwordHash);
    }

    if (!isPasswordValid) {
      if (user) {
        const updatedUser = (await User.findOneAndUpdate(
          { _id: userId },
          { $inc: { "preferences.vaultSettings.failedAttempts": 1 } },
          { returnDocument: "after" }
        )
          .select("preferences.vaultSettings.failedAttempts")
          .lean()) as { preferences?: { vaultSettings?: { failedAttempts?: number } } } | null;

        const currentFailed = updatedUser?.preferences?.vaultSettings?.failedAttempts || 1;
        const maxAttempts = vSettings?.maxFailedAttempts || 3;
        const lockoutSeconds = vSettings?.lockoutDurationSeconds || 30;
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
        return {
          success: false,
          error: `${oldItem.isCustomPassword ? "Incorrect custom password" : "Incorrect vault password"}. ${maxAttempts - currentFailed} attempts remaining.`,
        };
      }
      return { success: false, error: "Incorrect password. Changes were not saved." };
    }

    if (input.imageId && input.imageId !== oldItem.imageId) {
      if (!isValidPublicId(input.imageId) || !(await verifyPublicIdOwnership(userId, input.imageId))) {
        return { success: false, error: "Forbidden: invalid or unowned imageId" };
      }
    }
    if (input.attachments?.length) {
      const oldAttIds = new Set((oldItem.attachments || []).map((a: { publicId: string }) => a.publicId));
      for (const att of input.attachments) {
        if (
          !oldAttIds.has(att.publicId) &&
          (!isValidPublicId(att.publicId) || !(await verifyPublicIdOwnership(userId, att.publicId)))
        ) {
          return { success: false, error: "Forbidden: invalid or unowned attachment publicId" };
        }
      }
    }

    if (user && (vSettings?.failedAttempts || vSettings?.lockedUntil)) {
      await User.updateOne(
        { _id: userId },
        {
          $set: {
            "preferences.vaultSettings.failedAttempts": 0,
            "preferences.vaultSettings.lockedUntil": null,
          },
        }
      );
    }

    let customPasswordHash = oldItem.customPasswordHash;
    const effectiveIsCustom =
      input.isCustomPassword !== undefined ? input.isCustomPassword : Boolean(oldItem.isCustomPassword);
    let keyVersion = oldItem.keyVersion || 1;

    if (input.isCustomPassword === false) {
      customPasswordHash = null;
      keyVersion = 1;
    } else if (effectiveIsCustom && input.customPasswordPlaintext) {
      const salt = await bcrypt.genSalt(10);
      customPasswordHash = await bcrypt.hash(input.customPasswordPlaintext, salt);
    }

    let finalEncryptedData = input.encryptedData || oldItem.encryptedData;
    let finalIv = input.iv || oldItem.iv;
    let finalSalt = input.salt || oldItem.salt;

    // Server-side encryption if plaintext is provided
    if (input.plaintextData) {
      const encryptionKey = effectiveIsCustom
        ? deriveCustomItemKey(userId, oldItem._id.toString())
        : deriveVaultKey(userId);
      keyVersion = effectiveIsCustom ? 2 : 1;

      const saltBuffer = crypto.randomBytes(16);
      const ivBuffer = crypto.randomBytes(12);

      const keyBuffer = crypto.pbkdf2Sync(encryptionKey, saltBuffer, 100000, 32, 'sha256');

      const cipher = crypto.createCipheriv('aes-256-gcm', keyBuffer, ivBuffer);
      const encryptedBuffer = Buffer.concat([cipher.update(input.plaintextData, 'utf8'), cipher.final()]);
      const authTag = cipher.getAuthTag();

      const finalCiphertext = Buffer.concat([encryptedBuffer, authTag]);

      finalEncryptedData = finalCiphertext.toString('base64');
      finalIv = ivBuffer.toString('base64');
      finalSalt = saltBuffer.toString('base64');
    }

    const updateFields: Record<string, unknown> = {
      title: input.title !== undefined ? input.title.trim() : oldItem.title,
      category: input.category ?? oldItem.category,
      encryptedData: finalEncryptedData,
      iv: finalIv,
      salt: finalSalt,
      isCustomPassword: effectiveIsCustom,
      keyVersion,
      customPasswordHash,
      imageUrl: input.imageUrl !== undefined ? input.imageUrl : oldItem.imageUrl,
      imageId: input.imageId !== undefined ? input.imageId : oldItem.imageId,
      attachments: input.attachments !== undefined ? input.attachments : oldItem.attachments,
      notes: input.notes !== undefined ? input.notes : oldItem.notes,
      website: input.website !== undefined ? input.website : oldItem.website,
      iconEmoji: input.iconEmoji !== undefined ? input.iconEmoji : oldItem.iconEmoji,
    };

    const updateQuery: Record<string, unknown> = { $set: updateFields };
    if (input.isCustomPassword === false) {
      updateQuery.$unset = { customPasswordHash: 1 };
      delete updateFields.customPasswordHash;
    }

    const updatedItem = await VaultItem.findOneAndUpdate(
      { _id: id, userId },
      updateQuery,
      { returnDocument: "after" }
    )
      .select("-customPasswordHash")
      .lean();

    if (!updatedItem) {
      return { success: false, error: "Item not found" };
    }

    if (oldItem.imageId && oldItem.imageId !== updatedItem.imageId) {
      deleteVaultImage(oldItem.imageId).catch(console.error);
    }

    if (oldItem && updatedItem && oldItem.attachments) {
      interface AttachmentItem { publicId: string; url?: string; resourceType?: string; originalFilename?: string; }
      const newAttIds = new Set(((updatedItem.attachments as AttachmentItem[]) || []).map((a) => a.publicId));
      const removedAtts = ((oldItem.attachments as AttachmentItem[]) || []).filter((a) => !newAttIds.has(a.publicId));
      if (removedAtts.length > 0) deleteAttachments(removedAtts).catch(console.error);
    }

    revalidatePath("/dashboard/vault");
    return { success: true, item: JSON.parse(JSON.stringify(updatedItem)) };
  } catch (error) {
    console.error("Failed to update vault item:", error);
    return { success: false, error: "Failed to update vault item" };
  }
}

export async function deleteVaultItem(id: string, verificationPassword?: string) {
  try {
    await dbConnect();
    const session = await getServerSession(authOptions);
    if (!session || !session.user?.id) {
      return { success: false, error: "Unauthorized" };
    }
    const userId = session.user.id;
    const item = await VaultItem.findOne({ _id: id, userId });
    if (!item) return { success: false, error: "Item not found" };

    if (!verificationPassword) {
      return { success: false, error: "Password verification is required to delete vault items" };
    }

    const user = await User.findById(userId).select("passwordHash preferences.vaultSettings");
    const vSettings = user?.preferences?.vaultSettings;
    const now = new Date();
    if (vSettings?.lockedUntil && new Date(vSettings.lockedUntil) > now) {
      const remainingSeconds = Math.ceil((new Date(vSettings.lockedUntil).getTime() - now.getTime()) / 1000);
      return { success: false, error: `Vault locked. Please wait ${remainingSeconds}s.` };
    }

    let isPasswordValid = false;
    if (item.isCustomPassword && item.customPasswordHash) {
      isPasswordValid = await bcrypt.compare(verificationPassword, item.customPasswordHash);
    } else if (vSettings?.vaultPasswordHash) {
      isPasswordValid = await bcrypt.compare(verificationPassword, vSettings.vaultPasswordHash);
    } else if (user?.passwordHash) {
      isPasswordValid = await bcrypt.compare(verificationPassword, user.passwordHash);
    }

    if (!isPasswordValid) {
      return { success: false, error: "Incorrect password. Deletion denied." };
    }

    const { moveToTrash } = await import("@/actions/trash.actions");
    const res = await moveToTrash("VaultItem", id);
    if (!res.success) return { success: false, error: res.error };

    return { success: true };
  } catch (error) {
    console.error("Failed to delete vault item:", error);
    return { success: false, error: "Failed to delete vault item" };
  }
}


