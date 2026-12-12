import { v2 as cloudinary } from "cloudinary";
import { normalizeAssetResourceType } from "@/lib/media-utils";

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME || "",
  api_key: process.env.CLOUDINARY_API_KEY || "",
  api_secret: process.env.CLOUDINARY_API_SECRET || "",
  secure: true,
  analytics: false,
});

export interface CleanupAttachmentInput {
  publicId: string;
  resourceType?: string;
  originalFilename?: string;
  url?: string;
}

/**
 * Deletes Cloudinary attachments directly using server-side Admin credentials,
 * trying both `authenticated` and default upload types and normalized resource types.
 */
export async function destroyCloudinaryAttachments(
  attachments: CleanupAttachmentInput[] | undefined
): Promise<void> {
  if (!attachments || attachments.length === 0) return;
  if (
    !process.env.CLOUDINARY_CLOUD_NAME ||
    !process.env.CLOUDINARY_API_KEY ||
    !process.env.CLOUDINARY_API_SECRET
  ) {
    return;
  }

  for (const att of attachments) {
    const publicId = att?.publicId?.trim();
    if (!publicId) continue;

    const primaryType = normalizeAssetResourceType(
      att.resourceType,
      att.originalFilename || att.url || publicId
    );
    const candidateTypes: Array<"image" | "video" | "raw"> = Array.from(
      new Set([primaryType, "image", "video", "raw"])
    );

    let deleted = false;
    for (const rType of candidateTypes) {
      if (deleted) break;
      try {
        const resAuth = await cloudinary.uploader.destroy(publicId, {
          resource_type: rType,
          type: "authenticated",
        });
        if (resAuth?.result === "ok") {
          deleted = true;
          break;
        }
      } catch {
        // Fallback to default delivery type below
      }

      try {
        const resPublic = await cloudinary.uploader.destroy(publicId, {
          resource_type: rType,
        });
        if (resPublic?.result === "ok") {
          deleted = true;
          break;
        }
      } catch {
        // Try next candidate resource type
      }
    }
  }
}
