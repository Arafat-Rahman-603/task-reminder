import { v2 as cloudinary } from "cloudinary";
import mongoose from "mongoose";
import dbConnect from "@/lib/db";
import UploadedAsset from "@/models/UploadedAsset";
import { normalizeAssetResourceType } from "@/lib/media-utils";
import { isValidPublicId } from "@/lib/security-utils";

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME || "",
  api_key: process.env.CLOUDINARY_API_KEY || "",
  api_secret: process.env.CLOUDINARY_API_SECRET || "",
  secure: true,
  analytics: false,
});

export async function recordUploadedAsset(input: {
  publicId: string;
  ownerId: string;
  folder: string;
  resourceType?: string;
  sizeBytes?: number;
}): Promise<void> {
  if (!isValidPublicId(input.publicId) || !mongoose.Types.ObjectId.isValid(input.ownerId)) {
    return;
  }
  try {
    await dbConnect();
    await UploadedAsset.findOneAndUpdate(
      { publicId: input.publicId.trim() },
      {
        $setOnInsert: {
          publicId: input.publicId.trim(),
          ownerId: new mongoose.Types.ObjectId(input.ownerId),
          folder: input.folder,
          resourceType: input.resourceType || "auto",
          sizeBytes: input.sizeBytes || 0,
        },
      },
      { upsert: true, returnDocument: "after" }
    );
  } catch (err) {
    console.error("Failed to record UploadedAsset:", err);
  }
}

export async function verifyPublicIdOwnership(
  userId: string,
  publicId: string,
  options?: { requiredPrefix?: string }
): Promise<boolean> {
  if (!isValidPublicId(publicId)) return false;
  if (options?.requiredPrefix && !publicId.startsWith(options.requiredPrefix)) {
    return false;
  }
  await dbConnect();
  const assetRecord = await UploadedAsset.findOne({ publicId: publicId.trim() })
    .select("ownerId")
    .lean() as { ownerId?: unknown } | null;

  if (assetRecord?.ownerId) {
    return String(assetRecord.ownerId) === String(userId);
  }

  // Legacy migration/pre-UploadedAsset compatibility: allow only if explicitly scoped under user's folder
  if (publicId.includes(`/${userId}/`)) {
    return true;
  }

  // Allow existing assets already owned on the user's own models (for updates preserving attachments)
  const VaultItem = (await import("@/models/VaultItem")).default;
  if (await VaultItem.exists({ $or: [{ imageId: publicId }, { "attachments.publicId": publicId }], userId })) return true;

  const Transaction = (await import("@/models/Transaction")).default;
  if (await Transaction.exists({ $or: [{ receiptPublicId: publicId }, { "attachments.publicId": publicId }], userId })) return true;

  const Document = (await import("@/models/Document")).default;
  if (await Document.exists({ publicId, userId })) return true;

  const User = (await import("@/models/User")).default;
  if (await User.exists({ _id: userId, avatarPublicId: publicId })) return true;

  const WorkspaceMembership = (await import("@/models/WorkspaceMembership")).default;
  const memberships = await WorkspaceMembership.find({ userId, status: { $ne: "suspended" } })
    .select("workspaceId")
    .lean();
  const wsIds = memberships.map((m: { workspaceId?: unknown }) => m.workspaceId).filter(Boolean);

  if (wsIds.length > 0) {
    const Task = (await import("@/models/Task")).default;
    if (await Task.exists({ "attachments.publicId": publicId, workspaceId: { $in: wsIds } })) return true;
    const Note = (await import("@/models/Note")).default;
    if (await Note.exists({ "attachments.publicId": publicId, workspaceId: { $in: wsIds } })) return true;
    const Idea = (await import("@/models/Idea")).default;
    if (await Idea.exists({ "attachments.publicId": publicId, workspaceId: { $in: wsIds } })) return true;
  }

  return false;
}

async function destroyCloudinaryAssetInternal(
  publicId: string,
  resourceTypeHint?: string
): Promise<boolean> {
  if (!isValidPublicId(publicId)) return false;
  const primaryType = normalizeAssetResourceType(resourceTypeHint, publicId);
  const candidates = Array.from(new Set([primaryType, "image", "video", "raw"] as const));

  for (const rType of candidates) {
    try {
      const resAuth = await cloudinary.uploader.destroy(publicId, {
        resource_type: rType,
        type: "authenticated",
      });
      if (resAuth?.result === "ok") {
        await UploadedAsset.deleteOne({ publicId }).catch(() => {});
        return true;
      }
    } catch {
      // try public upload fallback below
    }

    try {
      const resPublic = await cloudinary.uploader.destroy(publicId, {
        resource_type: rType,
      });
      if (resPublic?.result === "ok") {
        await UploadedAsset.deleteOne({ publicId }).catch(() => {});
        return true;
      }
    } catch {
      // try next type
    }
  }
  return false;
}

export async function deleteVaultImage(
  publicId: string
): Promise<{ success: boolean; error?: string }> {
  try {
    if (!isValidPublicId(publicId)) {
      return { success: false, error: "Invalid publicId" };
    }
    await destroyCloudinaryAssetInternal(publicId, "image");
    return { success: true };
  } catch (error: unknown) {
    const err = error as Error;
    console.error("Cloudinary vault delete error:", err);
    return { success: false, error: err.message || "Failed to delete image" };
  }
}

export async function deleteImage(
  publicId: string
): Promise<{ success: boolean; error?: string }> {
  try {
    if (!isValidPublicId(publicId)) {
      return { success: false, error: "Invalid publicId" };
    }
    await destroyCloudinaryAssetInternal(publicId, "image");
    return { success: true };
  } catch (error: unknown) {
    const err = error as Error;
    console.error("Cloudinary image delete error:", err);
    return { success: false, error: err.message || "Failed to delete image" };
  }
}

export async function deleteAttachments(
  attachments: { publicId: string; resourceType?: string }[] | undefined
): Promise<void> {
  if (!attachments || !attachments.length) return;
  for (const att of attachments) {
    if (att?.publicId && isValidPublicId(att.publicId)) {
      await destroyCloudinaryAssetInternal(att.publicId, att.resourceType);
    }
  }
}
