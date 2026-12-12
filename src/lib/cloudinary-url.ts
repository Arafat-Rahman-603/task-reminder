import { v2 as cloudinary } from "cloudinary";
import { normalizeAssetResourceType } from "./media-utils";

const cloudName = process.env.CLOUDINARY_CLOUD_NAME || "";
const apiKey = process.env.CLOUDINARY_API_KEY || "";
const apiSecret = process.env.CLOUDINARY_API_SECRET || "";

if (
  process.env.NODE_ENV === "production" &&
  (!cloudName || !apiKey || !apiSecret)
) {
  console.error(
    "[CLOUDINARY SECURITY WARNING] CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, or CLOUDINARY_API_SECRET is missing in production."
  );
}

cloudinary.config({
  cloud_name: cloudName,
  api_key: apiKey,
  api_secret: apiSecret,
  secure: true,
  analytics: false,
});

/**
 * Generates a signed Cloudinary delivery URL for an authenticated asset.
 */
export function generateSignedAssetUrl(
  publicId: string,
  resourceType?: string | null,
  deliveryType: "authenticated" | "upload" = "authenticated"
): string {
  if (!cloudName || !apiKey || !apiSecret) {
    throw new Error("Cloudinary asset signing is not configured");
  }
  const normalizedType = normalizeAssetResourceType(resourceType, publicId);
  return cloudinary.url(publicId, {
    type: deliveryType,
    sign_url: deliveryType === "authenticated",
    ...(deliveryType === "authenticated" ? { expires_at: Math.floor(Date.now() / 1000) + 3600 } : {}),
    resource_type: normalizedType,
    secure: true,
    analytics: false,
    urlAnalytics: false,
  });
}
