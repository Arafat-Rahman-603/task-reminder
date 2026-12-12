import { NextRequest, NextResponse } from "next/server";
import { v2 as cloudinary } from "cloudinary";
import { getCommAuthSession } from "@/lib/comm/auth-helper";
import { checkCommRateLimit } from "@/lib/comm/rate-limit";
import dbConnect from "@/lib/db";
import ChatMessage from "@/models/ChatMessage";
import { destroyCloudinaryAttachments } from "@/lib/comm/cloudinary-cleanup";
import { recordUploadedAsset, verifyPublicIdOwnership } from "@/lib/cloudinary-server";
import { isValidPublicId } from "@/lib/security-utils";

export const dynamic = "force-dynamic";

const MAX_CHAT_UPLOAD_BYTES = 15 * 1024 * 1024; // 15 MB
const BLOCKED_MIME_TYPES = new Set([
  "image/svg+xml",
  "text/html",
  "application/xhtml+xml",
  "application/javascript",
  "text/javascript",
  "application/x-msdownload",
  "application/x-sh",
]);
const BLOCKED_EXT_RE = /\.(svg|html?|xhtml|m?js|jsx|ts|tsx|bat|cmd|exe|ps1|sh)$/i;

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME || "",
  api_key: process.env.CLOUDINARY_API_KEY || "",
  api_secret: process.env.CLOUDINARY_API_SECRET || "",
  secure: true,
  analytics: false,
});

export async function POST(req: NextRequest) {
  try {
    const session = await getCommAuthSession(req);
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    if (
      !process.env.CLOUDINARY_CLOUD_NAME ||
      !process.env.CLOUDINARY_API_KEY ||
      !process.env.CLOUDINARY_API_SECRET
    ) {
      return NextResponse.json({ error: "File storage is not configured" }, { status: 500 });
    }

    const rate = checkCommRateLimit(`upload:${session.user.id}`, 30, 60_000);
    if (!rate.allowed) {
      return NextResponse.json(
        { error: `Too many uploads. Try again in ${rate.retryAfterSeconds}s.` },
        { status: 429 }
      );
    }

    const formData = await req.formData().catch(() => null);
    if (!formData) {
      return NextResponse.json({ error: "Invalid multipart form data" }, { status: 400 });
    }

    const file = formData.get("file");
    if (!file || !(file instanceof Blob)) {
      return NextResponse.json({ error: "File is required" }, { status: 400 });
    }

    if (file.size <= 0 || file.size > MAX_CHAT_UPLOAD_BYTES) {
      return NextResponse.json(
        { error: "File size must be between 1 byte and 15 MB" },
        { status: 400 }
      );
    }

    const rawFilename =
      file instanceof File && file.name
        ? file.name
        : String(formData.get("filename") || "attachment");
    const safeFilename = rawFilename.replace(/[^\w.\-()\s]/g, "_").slice(0, 140) || "attachment";
    const mimeType = (file.type || "").toLowerCase().split(";")[0].trim();

    if (BLOCKED_MIME_TYPES.has(mimeType) || BLOCKED_EXT_RE.test(safeFilename)) {
      return NextResponse.json(
        { error: "Unsupported or potentially unsafe file type" },
        { status: 400 }
      );
    }

    const isAudioOrVideo =
      mimeType.startsWith("audio/") ||
      mimeType.startsWith("video/") ||
      /\.(mp3|wav|m4a|ogg|aac|flac|opus|webm|mp4|mov)$/i.test(safeFilename);
    const isImageOrPdf =
      mimeType.startsWith("image/") ||
      mimeType === "application/pdf" ||
      /\.(jpe?g|png|webp|gif|bmp|avif|pdf)$/i.test(safeFilename);

    const resourceType: "image" | "video" | "raw" = isAudioOrVideo
      ? "video"
      : isImageOrPdf
        ? "image"
        : "raw";

    const arrayBuffer = await file.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);
    const userFolder = `manageo/chat/${session.user.id}`;

    const uploaded = await new Promise<{
      url: string;
      publicId: string;
      resourceType: string;
      originalFilename: string;
    }>((resolve, reject) => {
      const stream = cloudinary.uploader.upload_stream(
        {
          folder: userFolder,
          resource_type: resourceType,
          use_filename: true,
          unique_filename: true,
          type: "authenticated",
        },
        (err, result) => {
          if (err || !result) {
            reject(err || new Error("Cloudinary upload failed"));
          } else {
            resolve({
              url: result.secure_url,
              publicId: result.public_id,
              resourceType: result.resource_type || resourceType,
              originalFilename: safeFilename,
            });
          }
        }
      );
      stream.end(buffer);
    });

    await recordUploadedAsset({
      publicId: uploaded.publicId,
      ownerId: session.user.id,
      folder: userFolder,
      resourceType: uploaded.resourceType,
      sizeBytes: file.size,
    });

    return NextResponse.json(uploaded, { status: 201 });
  } catch (err) {
    console.error("POST /api/comm/upload error:", err);
    return NextResponse.json({ error: "Failed to upload chat file" }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const session = await getCommAuthSession(req);
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    let publicId = (req.nextUrl.searchParams.get("publicId") || "").trim();
    let resourceType = (req.nextUrl.searchParams.get("resourceType") || "").trim();
    if (!publicId) {
      const body = (await req.json().catch(() => null)) as
        | { publicId?: string; resourceType?: string }
        | null;
      publicId = (body?.publicId || "").trim();
      resourceType = (body?.resourceType || resourceType).trim();
    }

    if (!isValidPublicId(publicId) || !publicId.startsWith("manageo/chat/")) {
      return NextResponse.json(
        { error: "Invalid draft attachment publicId" },
        { status: 400 }
      );
    }

    await dbConnect();
    const owned = await verifyPublicIdOwnership(session.user.id, publicId, {
      requiredPrefix: "manageo/chat/",
    });
    if (!owned) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    const persisted = await ChatMessage.exists({ "attachments.publicId": publicId });
    if (persisted) {
      return NextResponse.json(
        { error: "Attachment belongs to a sent message; delete the message instead." },
        { status: 403 }
      );
    }

    await destroyCloudinaryAttachments([
      { publicId, resourceType: resourceType || undefined },
    ]);

    return NextResponse.json({ deleted: true, publicId });
  } catch (err) {
    console.error("DELETE /api/comm/upload error:", err);
    return NextResponse.json({ error: "Failed to delete draft upload" }, { status: 500 });
  }
}
