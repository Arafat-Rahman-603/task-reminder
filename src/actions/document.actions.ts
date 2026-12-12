"use server";

import dbConnect from "@/lib/db";
import Document from "@/models/Document";
import User from "@/models/User";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { PLAN_LIMITS, PlanType } from "@/config/plans";
import mongoose from "mongoose";
import { formatBytes } from "@/lib/formatBytes";
import { escapeRegex, isValidPublicId } from "@/lib/security-utils";
import { verifyPublicIdOwnership } from "@/lib/cloudinary-server";
import UploadedAsset from "@/models/UploadedAsset";

const DOCUMENT_CATEGORIES = ["General", "Finance", "Legal", "Work", "Personal", "Medical", "Other"] as const;

const createDocumentSchema = z.object({
  title: z.string().trim().min(1, "Document title is required").max(300),
  category: z.enum(DOCUMENT_CATEGORIES).default("General"),
  fileUrl: z.string().min(1, "File URL is required"),
  publicId: z.string().optional(),
  resourceType: z.string().optional(),
  originalFilename: z.string().optional(),
  mimeType: z.string().optional(),
  sizeBytes: z.number().finite().nonnegative().default(0),
  expiryDate: z.string().optional().nullable(),
  notes: z.string().max(3000).optional(),
  tags: z.array(z.string().max(50)).max(30).default([]),
});

const updateDocumentSchema = z.object({
  title: z.string().trim().min(1, "Title cannot be empty").max(300).optional(),
  category: z.enum(DOCUMENT_CATEGORIES).optional(),
  expiryDate: z.string().optional().nullable(),
  notes: z.string().max(3000).optional(),
  tags: z.array(z.string().max(50)).max(30).optional(),
});

export interface StorageUsageResult {
  success: boolean;
  usedBytes: number;
  maxBytes: number;
  usedFormatted: string;
  maxFormatted: string;
  percentUsed: number;
  planName: string;
  planType: PlanType;
  totalDocuments: number;
  error?: string;
}

/**
 * Returns storage usage and limits based on user's active subscription tier (Free: 100MB, Pro: 5GB, Enterprise: 50GB)
 */
export async function getStorageUsage(): Promise<StorageUsageResult> {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user) {
      return {
        success: false,
        usedBytes: 0,
        maxBytes: PLAN_LIMITS.free.maxStorageBytes,
        usedFormatted: "0 B",
        maxFormatted: formatBytes(PLAN_LIMITS.free.maxStorageBytes),
        percentUsed: 0,
        planName: "Starter",
        planType: "free",
        totalDocuments: 0,
        error: "Unauthorized",
      };
    }

    await dbConnect();
    const userId = session.user.id;
    const userObjectId = new mongoose.Types.ObjectId(userId);

    const user = await User.findById(userId).select("subscription").lean();
    const planType: PlanType = (user?.subscription?.plan as PlanType) || "free";
    const plan = PLAN_LIMITS[planType] || PLAN_LIMITS.free;
    const maxBytes = plan.maxStorageBytes;

    const [aggResult, count] = await Promise.all([
      Document.aggregate([
        { $match: { userId: userObjectId } },
        { $group: { _id: null, totalSize: { $sum: "$sizeBytes" } } },
      ]),
      Document.countDocuments({ userId: userObjectId }),
    ]);

    const usedBytes = aggResult[0]?.totalSize || 0;
    const percentUsed = maxBytes > 0 ? Math.min(100, Math.round((usedBytes / maxBytes) * 1000) / 10) : 0;

    return {
      success: true,
      usedBytes,
      maxBytes,
      usedFormatted: formatBytes(usedBytes),
      maxFormatted: formatBytes(maxBytes),
      percentUsed,
      planName: plan.name,
      planType,
      totalDocuments: count,
    };
  } catch (error: unknown) {
    const err = error as Error;
    console.error("Error calculating storage usage:", error);
    return {
      success: false,
      usedBytes: 0,
      maxBytes: PLAN_LIMITS.free.maxStorageBytes,
      usedFormatted: "0 B",
      maxFormatted: formatBytes(PLAN_LIMITS.free.maxStorageBytes),
      percentUsed: 0,
      planName: "Starter",
      planType: "free",
      totalDocuments: 0,
      error: err.message || "Failed to calculate storage",
    };
  }
}

/**
 * Fetch documents for the authenticated user with optional category & search filter
 */
export async function getDocuments(filter?: { category?: string; search?: string }) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user) {
      return { success: false, error: "Unauthorized", documents: [] };
    }

    await dbConnect();
    const userId = session.user.id;

    const query: Record<string, unknown> = { userId: new mongoose.Types.ObjectId(userId) };

    if (filter?.category && filter.category !== "All" && DOCUMENT_CATEGORIES.includes(filter.category as typeof DOCUMENT_CATEGORIES[number])) {
      query.category = filter.category;
    }

    if (filter?.search && filter.search.trim()) {
      const s = escapeRegex(filter.search.trim(), 100);
      if (s) {
        const regex = new RegExp(s, "i");
        query.$or = [
          { title: regex },
          { originalFilename: regex },
          { notes: regex },
          { tags: regex },
        ];
      }
    }

    const documents = await Document.find(query)
      .sort({ createdAt: -1 })
      .lean();

    interface LeanDoc {
      _id: { toString(): string };
      userId: { toString(): string };
      workspaceId?: { toString(): string } | null;
      title: string;
      category: "General" | "Finance" | "Legal" | "Work" | "Personal" | "Medical" | "Other";
      fileUrl: string;
      publicId?: string;
      resourceType?: string;
      originalFilename?: string;
      mimeType?: string;
      notes?: string;
      tags?: string[];
      createdAt?: Date;
      updatedAt?: Date;
      expiryDate?: Date | null;
      sizeBytes: number;
    }
    const serialized = (documents as unknown as LeanDoc[]).map((doc) => ({
      ...doc,
      _id: doc._id.toString(),
      userId: doc.userId.toString(),
      workspaceId: doc.workspaceId?.toString() || null,
      createdAt: doc.createdAt ? doc.createdAt.toISOString() : new Date().toISOString(),
      updatedAt: doc.updatedAt ? doc.updatedAt.toISOString() : new Date().toISOString(),
      expiryDate: doc.expiryDate ? doc.expiryDate.toISOString() : null,
      sizeFormatted: formatBytes(doc.sizeBytes),
    }));

    return { success: true, documents: serialized };
  } catch (error: unknown) {
    const err = error as Error;
    console.error("Error fetching documents:", error);
    return { success: false, error: err.message || "Failed to fetch documents", documents: [] };
  }
}

/**
 * Create a new Document record with storage quota check
 */
export async function createDocument(data: z.infer<typeof createDocumentSchema>) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user) {
      return { success: false, error: "Unauthorized" };
    }

    await dbConnect();
    const userId = session.user.id;

    const validated = createDocumentSchema.parse(data);

    let effectiveSizeBytes = validated.sizeBytes;
    if (validated.publicId) {
      if (!isValidPublicId(validated.publicId) || !(await verifyPublicIdOwnership(userId, validated.publicId))) {
        return { success: false, error: "Forbidden: invalid or unowned document publicId" };
      }
      const assetRecord = await UploadedAsset.findOne({ publicId: validated.publicId, ownerId: userId })
        .select("sizeBytes")
        .lean() as { sizeBytes?: number } | null;
      if (assetRecord?.sizeBytes && assetRecord.sizeBytes > effectiveSizeBytes) {
        effectiveSizeBytes = assetRecord.sizeBytes;
      }
    }

    let parsedExpiry: Date | undefined;
    if (validated.expiryDate) {
      parsedExpiry = new Date(validated.expiryDate);
      if (isNaN(parsedExpiry.getTime())) {
        return { success: false, error: "Invalid expiry date" };
      }
    }

    // Verify storage limit before saving (fail closed)
    const usage = await getStorageUsage();
    if (!usage.success) {
      return { success: false, error: usage.error || "Unable to verify storage quota" };
    }
    if (usage.usedBytes + effectiveSizeBytes > usage.maxBytes) {
      return {
        success: false,
        error: `Cloud storage limit reached (${usage.maxFormatted}). Upgrade to Professional for 5 GB storage.`,
        limitExceeded: true,
      };
    }

    const newDoc = await Document.create({
      userId: new mongoose.Types.ObjectId(userId),
      title: validated.title,
      category: validated.category,
      fileUrl: validated.fileUrl,
      publicId: validated.publicId,
      resourceType: validated.resourceType || "auto",
      originalFilename: validated.originalFilename || validated.title,
      mimeType: validated.mimeType || "application/octet-stream",
      sizeBytes: effectiveSizeBytes,
      expiryDate: parsedExpiry,
      notes: validated.notes,
      tags: validated.tags || [],
    });

    revalidatePath("/dashboard/documents");
    revalidatePath("/dashboard");

    return {
      success: true,
      document: {
        ...newDoc.toObject(),
        _id: newDoc._id.toString(),
        userId: newDoc.userId.toString(),
        expiryDate: newDoc.expiryDate ? newDoc.expiryDate.toISOString() : null,
        createdAt: newDoc.createdAt ? newDoc.createdAt.toISOString() : new Date().toISOString(),
        updatedAt: newDoc.updatedAt ? newDoc.updatedAt.toISOString() : new Date().toISOString(),
        sizeFormatted: formatBytes(newDoc.sizeBytes),
      },
    };
  } catch (error: unknown) {
    const err = error as Error;
    console.error("Error creating document:", error);
    return { success: false, error: err.message || "Failed to create document" };
  }
}

/**
 * Delete a document and purge file from Cloudinary
 */
export async function deleteDocument(id: string) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user) {
      return { success: false, error: "Unauthorized" };
    }
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return { success: false, error: "Invalid document ID" };
    }

    await dbConnect();
    const userId = session.user.id;

    const doc = await Document.findOne({
      _id: new mongoose.Types.ObjectId(id),
      userId: new mongoose.Types.ObjectId(userId),
    });

    if (!doc) {
      return { success: false, error: "Document not found" };
    }

    const { moveToTrash } = await import("@/actions/trash.actions");
    const trashRes = await moveToTrash("Document", id);
    if (!trashRes.success) {
      return { success: false, error: trashRes.error || "Failed to move document to trash" };
    }

    revalidatePath("/dashboard/documents");
    revalidatePath("/dashboard");

    return { success: true };
  } catch (error: unknown) {
    const err = error as Error;
    console.error("Error deleting document:", error);
    return { success: false, error: err.message || "Failed to delete document" };
  }
}

/**
 * Update document details (title, category, expiryDate, notes, tags)
 */
export async function updateDocument(
  id: string,
  updates: {
    title?: string;
    category?: 'General' | 'Finance' | 'Legal' | 'Work' | 'Personal' | 'Medical' | 'Other';
    expiryDate?: string | null;
    notes?: string;
    tags?: string[];
  }
) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user) {
      return { success: false, error: "Unauthorized" };
    }

    const validatedUpdates = updateDocumentSchema.parse(updates);

    await dbConnect();
    const userId = session.user.id;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return { success: false, error: "Invalid document ID" };
    }

    const doc = await Document.findOne({
      _id: new mongoose.Types.ObjectId(id),
      userId: new mongoose.Types.ObjectId(userId),
    });

    if (!doc) {
      return { success: false, error: "Document not found" };
    }

    if (validatedUpdates.title !== undefined) doc.title = validatedUpdates.title;
    if (validatedUpdates.category !== undefined) doc.category = validatedUpdates.category;
    if (validatedUpdates.notes !== undefined) doc.notes = validatedUpdates.notes;
    if (validatedUpdates.tags !== undefined) doc.tags = validatedUpdates.tags;
    if (validatedUpdates.expiryDate !== undefined) {
      if (validatedUpdates.expiryDate) {
        const parsedExp = new Date(validatedUpdates.expiryDate);
        if (isNaN(parsedExp.getTime())) {
          return { success: false, error: "Invalid expiry date" };
        }
        doc.expiryDate = parsedExp;
      } else {
        doc.expiryDate = undefined;
      }
    }

    await doc.save();

    revalidatePath("/dashboard/documents");

    return {
      success: true,
      document: {
        ...doc.toObject(),
        _id: doc._id.toString(),
        userId: doc.userId.toString(),
        expiryDate: doc.expiryDate ? doc.expiryDate.toISOString() : null,
        createdAt: doc.createdAt ? doc.createdAt.toISOString() : new Date().toISOString(),
        updatedAt: doc.updatedAt ? doc.updatedAt.toISOString() : new Date().toISOString(),
        sizeFormatted: formatBytes(doc.sizeBytes),
      },
    };
  } catch (error: unknown) {
    const err = error as Error;
    console.error("Error updating document:", error);
    return { success: false, error: err.message || "Failed to update document" };
  }
}
