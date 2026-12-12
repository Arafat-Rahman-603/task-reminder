"use server";

import { v2 as cloudinary } from "cloudinary";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { recordUploadedAsset } from "@/lib/cloudinary-server";
import { isValidPublicId } from "@/lib/security-utils";

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME || "",
  api_key: process.env.CLOUDINARY_API_KEY || "",
  api_secret: process.env.CLOUDINARY_API_SECRET || "",
  secure: true,
  analytics: false,
});

const ALLOWED_UPLOAD_FOLDERS = new Set([
  "manageo/vault",
  "manageo/tasks",
  "manageo/notes",
  "manageo/ideas",
  "manageo/receipts",
  "manageo/transactions",
  "manageo/money",
  "manageo/general",
  "manageo/custom",
  "manageo/support",
  "manageo/avatars",
  "manageo/chat",
  "manageo/documents",
]);

const MAX_IMAGE_BYTES = 10 * 1024 * 1024; // 10MB
const MAX_FILE_BYTES = 50 * 1024 * 1024; // 50MB

const BLOCKED_EXTENSIONS = new Set([
  ".html",
  ".htm",
  ".svg",
  ".js",
  ".mjs",
  ".cjs",
  ".jsx",
  ".ts",
  ".tsx",
  ".exe",
  ".bat",
  ".cmd",
  ".sh",
  ".ps1",
  ".vbs",
  ".msi",
  ".dll",
  ".scr",
  ".pif",
  ".php",
  ".asp",
  ".aspx",
  ".jsp",
]);

const BLOCKED_MIME_TYPES = new Set([
  "text/html",
  "application/xhtml+xml",
  "image/svg+xml",
  "application/javascript",
  "text/javascript",
  "application/x-msdownload",
  "application/x-sh",
]);

function resolveAllowedFolder(rawFolder: string | undefined, userId: string): string {
  const cleaned = (rawFolder || "manageo/general").trim().replace(/^\/+|\/+$/g, "");
  if (!cleaned || cleaned.includes("..") || cleaned.includes("\\")) {
    throw new Error("Invalid upload folder");
  }
  if (!ALLOWED_UPLOAD_FOLDERS.has(cleaned)) {
    throw new Error("Upload folder is not permitted");
  }
  if (cleaned === "manageo/avatars") {
    return `manageo/avatars/${userId}`;
  }
  return cleaned;
}

function validateBase64Image(base64Image: string): void {
  if (typeof base64Image !== "string") {
    throw new Error("Invalid image payload");
  }
  const match = /^data:image\/(png|jpeg|jpg|webp|gif);base64,([A-Za-z0-9+/=\s]+)$/i.exec(base64Image);
  if (!match) {
    throw new Error("Only PNG, JPEG, WEBP, and GIF base64 images are allowed");
  }
  const b64Body = match[2].replace(/\s+/g, "");
  const approxBytes = Math.floor((b64Body.length * 3) / 4);
  if (approxBytes <= 0 || approxBytes > MAX_IMAGE_BYTES) {
    throw new Error("Image exceeds maximum allowed size of 10MB");
  }
}

export async function uploadVaultImage(
  base64Image: string
): Promise<{ success: boolean; url?: string; publicId?: string; error?: string }> {
  try {
    const session = await getServerSession(authOptions);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const userId = (session?.user as any)?.id;
    if (!session || !session.user || !userId) {
      return { success: false, error: "Unauthorized" };
    }

    validateBase64Image(base64Image);

    const folder = `manageo/vault/${userId}`;
    const result = await cloudinary.uploader.upload(base64Image, {
      folder,
      type: "authenticated",
    });

    if (isValidPublicId(result.public_id)) {
      await recordUploadedAsset({
        publicId: result.public_id,
        ownerId: String(userId),
        folder: "manageo/vault",
        resourceType: result.resource_type || "image",
        sizeBytes: result.bytes || 0,
      });
    }

    return { success: true, url: result.secure_url, publicId: result.public_id };
  } catch (error: unknown) {
    const err = error as Error;
    console.error("Cloudinary upload error:", error);
    return { success: false, error: err.message || "Failed to upload image" };
  }
}

export async function uploadImage(
  base64Image: string,
  folder: string = "manageo/general"
): Promise<{ success: boolean; url?: string; publicId?: string; error?: string }> {
  try {
    const session = await getServerSession(authOptions);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const userId = (session?.user as any)?.id;
    if (!session || !session.user || !userId) {
      return { success: false, error: "Unauthorized" };
    }

    validateBase64Image(base64Image);
    const resolvedFolder = resolveAllowedFolder(folder, String(userId));

    const result = await cloudinary.uploader.upload(base64Image, {
      folder: resolvedFolder,
      type: "authenticated",
    });

    if (isValidPublicId(result.public_id)) {
      await recordUploadedAsset({
        publicId: result.public_id,
        ownerId: String(userId),
        folder: resolvedFolder,
        resourceType: result.resource_type || "image",
        sizeBytes: result.bytes || 0,
      });
    }

    return { success: true, url: result.secure_url, publicId: result.public_id };
  } catch (error: unknown) {
    const err = error as Error;
    console.error("Cloudinary upload error:", error);
    return { success: false, error: err.message || "Failed to upload image" };
  }
}

export async function uploadFile(
  formData: FormData,
  folder: string = "manageo/general"
): Promise<{
  success: boolean;
  url?: string;
  publicId?: string;
  resourceType?: string;
  originalFilename?: string;
  error?: string;
}> {
  try {
    const session = await getServerSession(authOptions);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const userId = (session?.user as any)?.id;
    if (!session || !session.user || !userId) {
      return { success: false, error: "Unauthorized" };
    }

    const file = formData.get("file") as File | null;
    if (!file) {
      return { success: false, error: "No file provided" };
    }

    if (file.size <= 0 || file.size > MAX_FILE_BYTES) {
      return { success: false, error: "File size must be between 1 byte and 50MB" };
    }

    const filename = (file.name || "").trim();
    const extIdx = filename.lastIndexOf(".");
    const ext = extIdx !== -1 ? filename.slice(extIdx).toLowerCase() : "";
    const mime = (file.type || "").toLowerCase().split(";")[0].trim();

    if (BLOCKED_EXTENSIONS.has(ext) || (mime && BLOCKED_MIME_TYPES.has(mime))) {
      return { success: false, error: "Unsupported or unsafe file type" };
    }

    const resolvedFolder = resolveAllowedFolder(folder, String(userId));

    const arrayBuffer = await file.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    return new Promise((resolve) => {
      const uploadStream = cloudinary.uploader.upload_stream(
        {
          folder: resolvedFolder,
          resource_type: "auto",
          use_filename: true,
          unique_filename: true,
          type: "authenticated",
        },
        async (error, result) => {
          if (error || !result) {
            console.error("Cloudinary upload error:", error);
            resolve({ success: false, error: error?.message || "Failed to upload file" });
          } else {
            if (isValidPublicId(result.public_id)) {
              await recordUploadedAsset({
                publicId: result.public_id,
                ownerId: String(userId),
                folder: resolvedFolder,
                resourceType: result.resource_type || "raw",
                sizeBytes: result.bytes || file.size,
              });
            }
            resolve({
              success: true,
              url: result.secure_url,
              publicId: result.public_id,
              resourceType: result.resource_type,
              originalFilename: file.name,
            });
          }
        }
      );

      uploadStream.end(buffer);
    });
  } catch (error: unknown) {
    const err = error as Error;
    console.error("Cloudinary upload error:", error);
    return { success: false, error: err.message || "Failed to upload file" };
  }
}
