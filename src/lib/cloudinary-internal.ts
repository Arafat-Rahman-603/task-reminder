import { v2 as cloudinary } from "cloudinary";
import { timingSafeStringEqual } from "@/lib/security-server";
import { normalizeAssetResourceType } from "@/lib/media-utils";
import { isValidPublicId } from "@/lib/security-utils";

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME || "",
  api_key: process.env.CLOUDINARY_API_KEY || "",
  api_secret: process.env.CLOUDINARY_API_SECRET || "",
  secure: true,
  analytics: false,
});

/**
 * Internal system-only Cloudinary asset deletion for background cron jobs (e.g. Trash purge).
 * This module is NOT marked "use server" and is NEVER exposed as a Next.js Server Action or public endpoint.
 * It requires a valid system authorization token (matching CRON_SECRET) to prevent unauthorized internal invocations.
 */
export async function systemDeleteAttachments(
  attachments: { publicId: string; resourceType?: string }[] | undefined,
  systemAuthToken?: string
): Promise<{ success: boolean; deletedCount: number; errors: string[] }> {
  if (!attachments || !attachments.length) {
    return { success: true, deletedCount: 0, errors: [] };
  }

  const cronSecret = (process.env.CRON_SECRET || "").trim();
  if (!cronSecret || !systemAuthToken || !timingSafeStringEqual(systemAuthToken.trim(), cronSecret)) {
    throw new Error("Unauthorized system operation: invalid or missing system authorization token");
  }

  let deletedCount = 0;
  const errors: string[] = [];

  for (const att of attachments) {
    if (att.publicId && isValidPublicId(att.publicId)) {
      const primaryType = normalizeAssetResourceType(att.resourceType, att.publicId);
      const candidates = Array.from(new Set([primaryType, "image", "video", "raw"] as const));
      let lastStatus = "unknown";
      let deleted = false;

      try {
        for (const rType of candidates) {
          const resAuth = await cloudinary.uploader.destroy(att.publicId, {
            resource_type: rType,
            type: "authenticated",
          });
          lastStatus = resAuth?.result || "unknown";
          if (lastStatus === "ok") {
            deleted = true;
            break;
          }

          const resPublic = await cloudinary.uploader.destroy(att.publicId, {
            resource_type: rType,
          });
          lastStatus = resPublic?.result || "unknown";
          if (lastStatus === "ok") {
            deleted = true;
            break;
          }
        }

        if (deleted || lastStatus === "not found") {
          deletedCount++;
        } else {
          throw new Error(`Cloudinary returned status: ${lastStatus}`);
        }
      } catch (err: unknown) {
        console.error(`System failed to delete attachment ${att.publicId}:`, err);
        errors.push(`Asset ${att.publicId}: ${err instanceof Error ? err.message : "Deletion failed"}`);
        throw err; // Rethrow to allow purge worker to track partial failure and schedule retry
      }
    }
  }

  return { success: errors.length === 0, deletedCount, errors };
}

export async function systemDeleteImage(
  publicId: string,
  systemAuthToken?: string,
  resourceTypeHint?: string
): Promise<{ success: boolean; error?: string }> {
  const cronSecret = (process.env.CRON_SECRET || "").trim();
  if (!cronSecret || !systemAuthToken || !timingSafeStringEqual(systemAuthToken.trim(), cronSecret)) {
    throw new Error("Unauthorized system operation: invalid or missing system authorization token");
  }

  if (!isValidPublicId(publicId)) {
    return { success: false, error: "Invalid publicId" };
  }

  try {
    const primaryType = normalizeAssetResourceType(resourceTypeHint, publicId);
    const candidates = Array.from(new Set([primaryType, "image", "video", "raw"] as const));
    let lastStatus = "unknown";
    for (const rType of candidates) {
      const resAuth = await cloudinary.uploader.destroy(publicId, {
        resource_type: rType,
        type: "authenticated",
      });
      lastStatus = resAuth?.result || "unknown";
      if (lastStatus === "ok") return { success: true };

      const resPublic = await cloudinary.uploader.destroy(publicId, {
        resource_type: rType,
      });
      lastStatus = resPublic?.result || "unknown";
      if (lastStatus === "ok") return { success: true };
    }

    if (lastStatus === "not found") {
      return { success: true };
    }
    return { success: false, error: `Cloudinary returned: ${lastStatus}` };
  } catch (err: unknown) {
    return { success: false, error: err instanceof Error ? err.message : "Failed to delete image" };
  }
}
