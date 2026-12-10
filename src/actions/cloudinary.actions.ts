"use server";

import { v2 as cloudinary } from "cloudinary";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { generateSignedAssetUrl } from "@/lib/cloudinary-url";
import { normalizeAssetResourceType } from "@/lib/media-utils";

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME || "demo",
  api_key: process.env.CLOUDINARY_API_KEY || "1234567890",
  api_secret: process.env.CLOUDINARY_API_SECRET || "dummy_secret",
  secure: true,
  analytics: false,
});

export async function uploadVaultImage(base64Image: string): Promise<{ success: boolean; url?: string; publicId?: string; error?: string }> {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) {
      return { success: false, error: "Unauthorized" };
    }

    // Attempt upload
    const result = await cloudinary.uploader.upload(base64Image, {
      folder: "manageo/vault",
      type: "authenticated",
    });

    return { success: true, url: result.secure_url, publicId: result.public_id };
  } catch (error: unknown) {
    const err = error as Error;
    console.error("Cloudinary upload error:", error);
    return { success: false, error: err.message || "Failed to upload image" };
  }
}

export async function deleteVaultImage(publicId: string): Promise<{ success: boolean; error?: string }> {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) {
      return { success: false, error: "Unauthorized" };
    }

    await cloudinary.uploader.destroy(publicId);
    return { success: true };
  } catch (error: unknown) {
    const err = error as Error;
    console.error("Cloudinary delete error:", error);
    return { success: false, error: err.message || "Failed to delete image" };
  }
}

export async function uploadImage(base64Image: string, folder: string = "manageo/general"): Promise<{ success: boolean; url?: string; publicId?: string; error?: string }> {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) {
      return { success: false, error: "Unauthorized" };
    }

    const result = await cloudinary.uploader.upload(base64Image, {
      folder,
      type: "authenticated",
    });

    return { success: true, url: result.secure_url, publicId: result.public_id };
  } catch (error: unknown) {
    const err = error as Error;
    console.error("Cloudinary upload error:", error);
    return { success: false, error: err.message || "Failed to upload image" };
  }
}

export async function deleteImage(
  publicId: string
): Promise<{ success: boolean; error?: string }> {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) {
      return { success: false, error: "Unauthorized" };
    }

    await cloudinary.uploader.destroy(publicId);
    return { success: true };
  } catch (error: unknown) {
    const err = error as Error;
    console.error("Cloudinary delete error:", error);
    return { success: false, error: err.message || "Failed to delete image" };
  }
}

export async function deleteAttachments(
  attachments: { publicId: string; resourceType?: string }[] | undefined
): Promise<void> {
  if (!attachments || !attachments.length) return;
  const session = await getServerSession(authOptions);
  if (!session || !session.user) {
    throw new Error("Unauthorized");
  }

  try {
    for (const att of attachments) {
      if (att.publicId) {
        const resourceType = normalizeAssetResourceType(att.resourceType, att.publicId);
        await cloudinary.uploader
          .destroy(att.publicId, { resource_type: resourceType, type: "authenticated" })
          .catch(() =>
            cloudinary.uploader.destroy(att.publicId, { resource_type: resourceType })
          )
          .catch((err) => {
            console.error(`Failed to delete attachment ${att.publicId}:`, err);
            throw err;
          });
      }
    }
  } catch (error) {
    console.error("Error during deleteAttachments:", error);
    throw error;
  }
}

export async function uploadFile(formData: FormData, folder: string = "manageo/general"): Promise<{ success: boolean; url?: string; publicId?: string; resourceType?: string; originalFilename?: string; error?: string }> {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) {
      return { success: false, error: "Unauthorized" };
    }

    const file = formData.get("file") as File | null;
    if (!file) {
      return { success: false, error: "No file provided" };
    }

    const arrayBuffer = await file.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    return new Promise((resolve) => {
      const uploadStream = cloudinary.uploader.upload_stream(
        { 
          folder, 
          resource_type: "auto",
          use_filename: true,
          unique_filename: true,
          type: "authenticated",
        },
        (error, result) => {
          if (error || !result) {
            console.error("Cloudinary upload error:", error);
            resolve({ success: false, error: error?.message || "Failed to upload file" });
          } else {
            resolve({ 
              success: true, 
              url: result.secure_url, 
              publicId: result.public_id,
              resourceType: result.resource_type,
              originalFilename: file.name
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

export async function getSignedUrl(publicId: string, resourceType: string = "image"): Promise<{ success: boolean; url?: string; error?: string }> {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) {
      return { success: false, error: "Unauthorized" };
    }

    const normalizedType = normalizeAssetResourceType(resourceType, publicId);
    const url = generateSignedAssetUrl(publicId, normalizedType, "authenticated");

    return { success: true, url };
  } catch (error: unknown) {
    const err = error as Error;
    console.error("Error generating signed URL:", error);
    return { success: false, error: err.message || "Failed to generate signed URL" };
  }
}
