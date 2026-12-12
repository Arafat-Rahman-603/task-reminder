import { NextRequest, NextResponse } from "next/server";
import { v2 as cloudinary } from "cloudinary";
import { getCommAuthSession } from "@/lib/comm/auth-helper";
import dbConnect from "@/lib/db";
import User from "@/models/User";
import { checkCommRateLimit } from "@/lib/comm/rate-limit";
import { buildAssetProxyUrl } from "@/lib/media-utils";
import { isValidRingtoneFile } from "@/lib/comm/ringtone-validation";
import { recordUploadedAsset } from "@/lib/cloudinary-server";

export const dynamic = "force-dynamic";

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

    const rate = checkCommRateLimit(`ringtone:${session.user.id}`, 10, 60_000);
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
      return NextResponse.json({ error: "Audio file is required" }, { status: 400 });
    }

    const fileName =
      file instanceof File && file.name
        ? file.name
        : String(formData.get("filename") || "custom-ringtone.mp3");
    const validation = isValidRingtoneFile({
      name: fileName,
      type: file.type,
      size: file.size,
    });
    if (!validation.ok) {
      return NextResponse.json({ error: validation.error }, { status: 400 });
    }

    await dbConnect();
    const user = await User.findById(session.user.id);
    if (!user) {
      return NextResponse.json({ error: "User not found" }, { status: 404 });
    }

    const safeName = fileName.replace(/[^\w.\-()\s]/g, "_").slice(0, 100) || "custom-ringtone";
    const buffer = Buffer.from(await file.arrayBuffer());

    const uploaded = await new Promise<{ secureUrl: string; publicId: string }>((resolve, reject) => {
      const stream = cloudinary.uploader.upload_stream(
        {
          folder: "manageo/ringtones",
          resource_type: "video",
          use_filename: true,
          unique_filename: true,
          type: "authenticated",
        },
        (err, result) => {
          if (err || !result) {
            reject(err || new Error("Cloudinary upload failed"));
          } else {
            resolve({
              secureUrl: result.secure_url,
              publicId: result.public_id,
            });
          }
        }
      );
      stream.end(buffer);
    });

    const current =
      (
        user.preferences as {
          commSettings?: {
            ringtone?: string;
            ringtoneVolume?: number;
            muteMessageChime?: boolean;
            customRingtonePublicId?: string;
          };
        }
      )?.commSettings || {};

    const oldPublicId = current.customRingtonePublicId;
    if (oldPublicId && oldPublicId !== uploaded.publicId) {
      await cloudinary.uploader
        .destroy(oldPublicId, { resource_type: "video", type: "authenticated" })
        .catch(() => cloudinary.uploader.destroy(oldPublicId, { resource_type: "video" }))
        .catch((err) => console.warn("[Ringtone Upload] Old tone cleanup warning:", err));
    }

    const proxyUrl = buildAssetProxyUrl(uploaded.publicId, uploaded.secureUrl, {
      resourceType: "video",
      filename: safeName,
    });

    await recordUploadedAsset({
      publicId: uploaded.publicId,
      ownerId: session.user.id,
      folder: "manageo/ringtones",
      resourceType: "video",
      sizeBytes: file.size,
    });

    const updated = {
      ringtone: "custom" as const,
      ringtoneVolume:
        typeof current.ringtoneVolume === "number" ? current.ringtoneVolume : 0.8,
      muteMessageChime: Boolean(current.muteMessageChime),
      customRingtoneUrl: proxyUrl,
      customRingtonePublicId: uploaded.publicId,
      customRingtoneName: safeName,
    };

    user.set("preferences.commSettings", updated);
    await user.save();

    return NextResponse.json({ commSettings: updated }, { status: 201 });
  } catch (err) {
    console.error("POST /api/comm/ringtone-upload error:", err);
    return NextResponse.json({ error: "Failed to upload custom ringtone" }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest) {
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

    await dbConnect();
    const user = await User.findById(session.user.id);
    if (!user) {
      return NextResponse.json({ error: "User not found" }, { status: 404 });
    }

    const current =
      (
        user.preferences as {
          commSettings?: {
            ringtone?: string;
            ringtoneVolume?: number;
            muteMessageChime?: boolean;
            customRingtonePublicId?: string;
          };
        }
      )?.commSettings || {};

    if (current.customRingtonePublicId) {
      await cloudinary.uploader
        .destroy(current.customRingtonePublicId, {
          resource_type: "video",
          type: "authenticated",
        })
        .catch(() =>
          cloudinary.uploader.destroy(current.customRingtonePublicId!, {
            resource_type: "video",
          })
        )
        .catch((err) => console.warn("[Ringtone DELETE] Cloudinary cleanup warning:", err));
    }

    const updated = {
      ringtone:
        current.ringtone && current.ringtone !== "custom"
          ? current.ringtone
          : "manageo_chime",
      ringtoneVolume:
        typeof current.ringtoneVolume === "number" ? current.ringtoneVolume : 0.8,
      muteMessageChime: Boolean(current.muteMessageChime),
      customRingtoneUrl: undefined,
      customRingtonePublicId: undefined,
      customRingtoneName: undefined,
    };

    user.set("preferences.commSettings", updated);
    await user.save();

    return NextResponse.json({ commSettings: updated });
  } catch (err) {
    console.error("DELETE /api/comm/ringtone-upload error:", err);
    return NextResponse.json({ error: "Failed to remove custom ringtone" }, { status: 500 });
  }
}
