import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import dbConnect from "@/lib/db";
import Document from "@/models/Document";
import User from "@/models/User";
import { v2 as cloudinary } from "cloudinary";
import mongoose from "mongoose";
import { z } from "zod";
import { PLAN_LIMITS, PlanType } from "@/config/plans";
import { formatBytes } from "@/lib/formatBytes";
import { getActiveWorkspaceInfo } from "@/actions/workspace.actions";
import { deleteAttachments, recordUploadedAsset } from "@/lib/cloudinary-server";

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME || "",
  api_key: process.env.CLOUDINARY_API_KEY || "",
  api_secret: process.env.CLOUDINARY_API_SECRET || "",
  secure: true,
  analytics: false,
});

export const runtime = "nodejs";

const MAX_DOC_BYTES = 50 * 1024 * 1024;
const BLOCKED_EXTENSIONS = new Set([
  ".html", ".htm", ".svg", ".js", ".mjs", ".cjs", ".exe", ".bat", ".cmd", ".sh", ".ps1", ".vbs", ".msi", ".dll", ".php",
]);
const BLOCKED_MIMES = new Set([
  "text/html", "application/xhtml+xml", "image/svg+xml", "application/javascript", "text/javascript", "application/x-msdownload", "application/x-sh",
]);

const docMetadataSchema = z.object({
  title: z.string().trim().min(1).max(300),
  category: z.enum(["General", "Finance", "Legal", "Work", "Personal", "Medical", "Other"]).default("General"),
  notes: z.string().max(3000).optional(),
  expiryDate: z.string().nullable().optional(),
  tags: z.array(z.string().max(50)).max(30),
});

export async function POST(req: NextRequest) {
  let uploadedAssetForRollback: { publicId: string; resourceType?: string } | null = null;
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user?.id) {
      return NextResponse.json({ success: false, error: "Unauthorized" }, { status: 401 });
    }

    await dbConnect();
    const userId = session.user.id;
    const userObjectId = new mongoose.Types.ObjectId(userId);

    const formData = await req.formData();
    const file = formData.get("file") as File | null;
    if (!file) {
      return NextResponse.json({ success: false, error: "No file provided" }, { status: 400 });
    }

    if (file.size <= 0 || file.size > MAX_DOC_BYTES) {
      return NextResponse.json(
        { success: false, error: "File size must be between 1 byte and 50MB" },
        { status: 400 }
      );
    }

    const filename = (file.name || "").trim();
    const extIdx = filename.lastIndexOf(".");
    const ext = extIdx !== -1 ? filename.slice(extIdx).toLowerCase() : "";
    const mime = (file.type || "").toLowerCase().split(";")[0].trim();
    if (BLOCKED_EXTENSIONS.has(ext) || (mime && BLOCKED_MIMES.has(mime))) {
      return NextResponse.json({ success: false, error: "Unsupported or unsafe file type" }, { status: 400 });
    }

    // Validate metadata BEFORE uploading to Cloudinary
    const tagsRaw = (formData.get("tags") as string) || "";
    const parsedMeta = docMetadataSchema.safeParse({
      title: ((formData.get("title") as string) || file.name).trim(),
      category: (formData.get("category") as string) || "General",
      notes: ((formData.get("notes") as string) || "").trim() || undefined,
      expiryDate: (formData.get("expiryDate") as string) || null,
      tags: tagsRaw ? tagsRaw.split(",").map((t) => t.trim()).filter(Boolean) : [],
    });
    if (!parsedMeta.success) {
      return NextResponse.json(
        { success: false, error: parsedMeta.error.issues[0]?.message || "Invalid document metadata" },
        { status: 400 }
      );
    }

    let parsedExpiry: Date | null = null;
    if (parsedMeta.data.expiryDate) {
      parsedExpiry = new Date(parsedMeta.data.expiryDate);
      if (isNaN(parsedExpiry.getTime())) {
        return NextResponse.json({ success: false, error: "Invalid expiry date" }, { status: 400 });
      }
    }

    // 1. Quota & Limits Verification
    const user = await User.findById(userId).select("subscription").lean();
    const planType: PlanType = (user?.subscription?.plan as PlanType) || "free";
    const plan = PLAN_LIMITS[planType] || PLAN_LIMITS.free;
    const maxBytes = plan.maxStorageBytes;

    const aggResult = await Document.aggregate([
      { $match: { userId: userObjectId } },
      { $group: { _id: null, totalSize: { $sum: "$sizeBytes" } } },
    ]);
    const currentUsedBytes = aggResult[0]?.totalSize || 0;

    if (currentUsedBytes + file.size > maxBytes) {
      return NextResponse.json(
        {
          success: false,
          error: `Storage quota exceeded. You have ${formatBytes(
            Math.max(0, maxBytes - currentUsedBytes)
          )} remaining. Please upgrade for more storage.`,
        },
        { status: 403 }
      );
    }

    // 2. Stream Upload to Cloudinary
    const arrayBuffer = await file.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    const uploadResult = await new Promise<{
      url: string;
      publicId: string;
      resourceType: string;
    }>((resolve, reject) => {
      const uploadStream = cloudinary.uploader.upload_stream(
        {
          folder: `manageo/documents/${userId}`,
          resource_type: "auto",
          use_filename: true,
          unique_filename: true,
          type: "authenticated",
        },
        (error, result) => {
          if (error || !result) {
            reject(error || new Error("Cloudinary upload failed"));
          } else {
            resolve({
              url: result.secure_url,
              publicId: result.public_id,
              resourceType: result.resource_type,
            });
          }
        }
      );
      uploadStream.end(buffer);
    });

    uploadedAssetForRollback = {
      publicId: uploadResult.publicId,
      resourceType: uploadResult.resourceType,
    };

    await recordUploadedAsset({
      publicId: uploadResult.publicId,
      ownerId: userId,
      folder: `manageo/documents/${userId}`,
      resourceType: uploadResult.resourceType,
      sizeBytes: file.size,
    });

    // Documents are strictly personal user-owned entities (never team-workspace scoped)
    const doc = await Document.create({
      userId: userObjectId,
      workspaceId: null,
      title: parsedMeta.data.title,
      category: parsedMeta.data.category,
      fileUrl: uploadResult.url,
      publicId: uploadResult.publicId,
      resourceType: uploadResult.resourceType,
      originalFilename: file.name,
      mimeType: file.type || "application/octet-stream",
      sizeBytes: file.size,
      expiryDate: parsedExpiry,
      notes: parsedMeta.data.notes,
      tags: parsedMeta.data.tags,
    });

    const serializedDoc = {
      _id: doc._id.toString(),
      userId: doc.userId.toString(),
      workspaceId: doc.workspaceId ? doc.workspaceId.toString() : null,
      title: doc.title,
      category: doc.category,
      fileUrl: doc.fileUrl,
      publicId: doc.publicId,
      resourceType: doc.resourceType,
      originalFilename: doc.originalFilename,
      mimeType: doc.mimeType,
      sizeBytes: doc.sizeBytes,
      sizeFormatted: formatBytes(doc.sizeBytes),
      expiryDate: doc.expiryDate ? doc.expiryDate.toISOString() : null,
      notes: doc.notes,
      tags: doc.tags,
      createdAt: doc.createdAt.toISOString(),
      updatedAt: doc.updatedAt.toISOString(),
    };

    return NextResponse.json({ success: true, document: serializedDoc });
  } catch (err: unknown) {
    if (uploadedAssetForRollback) {
      deleteAttachments([uploadedAssetForRollback]).catch(() => {});
    }
    console.error("Document upload API error:", err);
    return NextResponse.json(
      { success: false, error: err instanceof Error ? err.message : "Failed to upload document" },
      { status: 500 }
    );
  }
}
