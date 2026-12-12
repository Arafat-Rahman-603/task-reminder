import dbConnect from "@/lib/db";
import mongoose from "mongoose";
import TrashItem, { ITrashItem, TrashEntityType } from "@/models/TrashItem";
import Task from "@/models/Task";
import Note from "@/models/Note";
import NoteGroup from "@/models/NoteGroup";
import Routine from "@/models/Routine";
import Idea from "@/models/Idea";
import Document from "@/models/Document";
import CustomSection from "@/models/custom/CustomSection";
import CustomField from "@/models/custom/CustomField";
import CustomRecord from "@/models/custom/CustomRecord";
import DashboardBlock from "@/models/custom/DashboardBlock";
import Transaction from "@/models/Transaction";
import Account from "@/models/Account";
import Debt from "@/models/Debt";
import Investment from "@/models/Investment";
import InvestmentTransaction from "@/models/InvestmentTransaction";
import FinancialReminder from "@/models/FinancialReminder";
import VaultItem from "@/models/VaultItem";
import CalendarEvent from "@/models/CalendarEvent";
import Project from "@/models/Project";
import Habit from "@/models/Habit";
import Invoice from "@/models/Invoice";
import TaskComment from "@/models/TaskComment";
import TaskHistory from "@/models/TaskHistory";
import RoutineHistory from "@/models/RoutineHistory";
import SupportTicket from "@/models/SupportTicket";
import { deleteAttachments } from "@/lib/cloudinary-server";
import { systemDeleteAttachments } from "@/lib/cloudinary-internal";

export interface TrashAttachmentEntry {
  publicId: string;
  url?: string;
  resourceType?: string;
  originalFilename?: string;
  cleanupStatus?: string;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function getModelForEntityType(entityType: TrashEntityType): mongoose.Model<any> {
  switch (entityType) {
    case "Task": return Task;
    case "Project": return Project;
    case "Routine": return Routine;
    case "Habit": return Habit;
    case "Note": return Note;
    case "NoteGroup": return NoteGroup;
    case "Idea": return Idea;
    case "Document": return Document;
    case "CustomSection": return CustomSection;
    case "CustomRecord": return CustomRecord;
    case "DashboardBlock": return DashboardBlock;
    case "Transaction": return Transaction;
    case "Account": return Account;
    case "Debt": return Debt;
    case "Investment": return Investment;
    case "FinancialReminder": return FinancialReminder;
    case "Invoice": return Invoice;
    case "VaultItem": return VaultItem;
    case "CalendarEvent": return CalendarEvent;
    default:
      throw new Error(`Unsupported entity type: ${entityType}`);
  }
}

export function getModuleForEntityType(entityType: TrashEntityType): string {
  switch (entityType) {
    case "Task":
    case "Project":
      return "Tasks & Projects";
    case "Note":
    case "NoteGroup":
      return "Notes";
    case "Routine":
    case "Habit":
      return "Routines";
    case "Idea":
      return "Ideas";
    case "Document":
      return "Documents";
    case "CustomSection":
    case "CustomRecord":
      return "Custom Databases";
    case "DashboardBlock":
      return "Dashboard";
    case "Transaction":
    case "Account":
    case "Debt":
    case "Investment":
    case "FinancialReminder":
    case "Invoice":
      return "Finance";
    case "VaultItem":
      return "Vault";
    case "CalendarEvent":
      return "Calendar";
    default:
      return "General";
  }
}

export function collectAttachmentsFromCustomRecord(rec: { data?: unknown }): TrashAttachmentEntry[] {
  const result: TrashAttachmentEntry[] = [];
  if (!rec?.data) return result;
  const values = rec.data instanceof Map ? Array.from(rec.data.values()) : Object.values(rec.data as Record<string, unknown>);
  for (const val of values) {
    if (Array.isArray(val)) {
      for (const entry of val) {
        if (entry && typeof entry === "object" && "publicId" in entry) {
          const item = entry as { publicId?: string; imageId?: string; url?: string; resourceType?: string; originalFilename?: string };
          const pid = item.publicId || item.imageId;
          if (pid) {
            result.push({
              publicId: pid,
              url: item.url,
              resourceType: item.resourceType || "auto",
              originalFilename: item.originalFilename,
            });
          }
        }
      }
    } else if (val && typeof val === "object" && "publicId" in val) {
      const item = val as { publicId?: string; url?: string; resourceType?: string; originalFilename?: string };
      if (item.publicId) {
        result.push({
          publicId: item.publicId,
          url: item.url,
          resourceType: item.resourceType || "auto",
          originalFilename: item.originalFilename,
        });
      }
    }
  }
  return result;
}

export function collectItemAttachments(
  entityType: TrashEntityType,
  item: {
    publicId?: string;
    fileUrl?: string;
    resourceType?: string;
    fileName?: string;
    attachments?: Array<{ publicId?: string; url?: string; resourceType?: string; originalFilename?: string }>;
    imageId?: string;
    receiptPublicId?: string;
    pdfPublicId?: string;
    data?: unknown;
  }
): TrashAttachmentEntry[] {
  const raw: TrashAttachmentEntry[] = [];
  if (entityType === "Document") {
    if (item.publicId) {
      raw.push({
        publicId: item.publicId,
        url: item.fileUrl,
        resourceType: item.resourceType || "auto",
        originalFilename: item.fileName,
      });
    }
  } else if (entityType === "CustomRecord") {
    raw.push(...collectAttachmentsFromCustomRecord(item));
  } else if (item.attachments && Array.isArray(item.attachments)) {
    for (const a of item.attachments) {
      if (a?.publicId) {
        raw.push({
          publicId: a.publicId,
          url: a.url,
          resourceType: a.resourceType || "auto",
          originalFilename: a.originalFilename,
        });
      }
    }
  }
  if (item.imageId) {
    raw.push({ publicId: item.imageId, resourceType: "image" });
  }
  if (item.receiptPublicId) {
    raw.push({ publicId: item.receiptPublicId, resourceType: "image" });
  }
  if (item.pdfPublicId) {
    raw.push({ publicId: item.pdfPublicId, resourceType: "raw" });
  }

  const seen = new Set<string>();
  return raw.filter((a) => {
    if (!a.publicId || seen.has(a.publicId)) return false;
    seen.add(a.publicId);
    return true;
  });
}

/**
 * Check whether a Cloudinary asset (by publicId) is actively referenced
 * by any other model across asset-bearing collections.
 */
export async function isAssetReferencedAcrossModels(
  publicId: string,
  excludeEntityId?: mongoose.Types.ObjectId | string
): Promise<boolean> {
  if (!publicId) return false;

  const excludeId = excludeEntityId ? new mongoose.Types.ObjectId(excludeEntityId.toString()) : undefined;
  const excludeFilter = excludeId ? { _id: { $ne: excludeId } } : {};
  const notDeleted = { isDeleted: { $ne: true } };

  if (await Document.exists({ ...excludeFilter, ...notDeleted, publicId })) return true;

  if (await Task.exists({ ...excludeFilter, ...notDeleted, $or: [{ "attachments.publicId": publicId }, { imageId: publicId }] })) return true;

  if (await TaskComment.exists({ ...excludeFilter, "attachments.publicId": publicId })) return true;

  if (await Note.exists({ ...excludeFilter, ...notDeleted, $or: [{ "attachments.publicId": publicId }, { imageId: publicId }] })) return true;

  if (await Idea.exists({ ...excludeFilter, ...notDeleted, $or: [{ "attachments.publicId": publicId }, { imageId: publicId }] })) return true;

  if (
    await Transaction.exists({
      ...excludeFilter,
      ...notDeleted,
      $or: [{ "attachments.publicId": publicId }, { receiptPublicId: publicId }, { imageId: publicId }],
    })
  ) {
    return true;
  }

  if (await Invoice.exists({ ...excludeFilter, ...notDeleted, pdfPublicId: publicId })) return true;

  if (await VaultItem.exists({ ...excludeFilter, ...notDeleted, $or: [{ "attachments.publicId": publicId }, { imageId: publicId }] })) return true;

  if (await SupportTicket.exists({ ...excludeFilter, "messages.attachments.publicId": publicId })) return true;

  const customRecords = await CustomRecord.find({
    ...excludeFilter,
    ...notDeleted,
  })
    .select("data")
    .lean();

  for (const cr of customRecords) {
    const crAtts = collectAttachmentsFromCustomRecord(cr);
    if (crAtts.some((a) => a.publicId === publicId)) {
      return true;
    }
  }

  return false;
}

export async function hardDeleteEntityWithChildren(
  entityType: TrashEntityType,
  entityId: mongoose.Types.ObjectId | string,
  deletionBatchId?: string
): Promise<void> {
  if (entityType === "Task") {
    await Promise.all([
      TaskComment.deleteMany({ taskId: entityId }),
      TaskHistory.deleteMany({ taskId: entityId }),
    ]);
  } else if (entityType === "Routine") {
    await RoutineHistory.deleteMany({ routineId: entityId });
  } else if (entityType === "Investment") {
    await InvestmentTransaction.deleteMany({ investmentId: entityId });
  } else if (entityType === "NoteGroup") {
    const childFilter = deletionBatchId
      ? { $or: [{ groupId: entityId }, { deletionBatchId }] }
      : { groupId: entityId };
    await Note.deleteMany(childFilter);
  } else if (entityType === "CustomSection") {
    const childFilter = deletionBatchId
      ? { $or: [{ sectionId: entityId }, { deletionBatchId }] }
      : { sectionId: entityId };
    await Promise.all([
      CustomRecord.deleteMany(childFilter),
      CustomField.deleteMany({ sectionId: entityId }),
      DashboardBlock.deleteMany({ sectionId: String(entityId) }),
    ]);
  } else if (entityType === "Transaction") {
    const txDoc = await Transaction.findOne({ _id: entityId }).setOptions({ includeDeleted: true }).select("transferId type").lean() as { transferId?: unknown; type?: string } | null;
    if (txDoc?.type === "transfer") {
      if (txDoc.transferId) {
        await Transaction.deleteOne({ _id: txDoc.transferId });
      } else {
        await Transaction.deleteMany({ transferId: entityId });
      }
    }
  }

  const Model = getModelForEntityType(entityType);
  await Model.deleteOne({ _id: entityId });

  if (deletionBatchId) {
    await TrashItem.deleteMany({ deletionBatchId });
  }
}

export async function cleanupLockedTrashItemAttachments(
  locked: ITrashItem,
  options: { useSystemDelete: boolean; systemAuthToken?: string }
): Promise<{ hasAssetFailure: boolean; lastErrorMessage: string }> {
  let hasAssetFailure = false;
  let lastErrorMessage = "Partial or complete Cloudinary asset purge failure";

  if (!locked.attachments || locked.attachments.length === 0) {
    return { hasAssetFailure, lastErrorMessage };
  }

  for (const att of locked.attachments) {
    if (!att.publicId) continue;
    if (att.cleanupStatus === "deleted" || att.cleanupStatus === "retained_shared") {
      continue;
    }

    const isShared = await isAssetReferencedAcrossModels(att.publicId, locked.entityId);
    if (isShared) {
      att.cleanupStatus = "retained_shared";
      continue;
    }

    try {
      if (options.useSystemDelete) {
        await systemDeleteAttachments([att], options.systemAuthToken || process.env.CRON_SECRET);
      } else {
        await deleteAttachments([
          {
            publicId: att.publicId,
            resourceType: att.resourceType || "auto",
          },
        ]);
      }
      att.cleanupStatus = "deleted";
      att.error = undefined;
    } catch (attErr: unknown) {
      const aErr = attErr as Error;
      att.cleanupStatus = "failed";
      att.error = aErr.message || "Failed Cloudinary asset purge";
      lastErrorMessage = aErr.message || lastErrorMessage;
      hasAssetFailure = true;
    }
  }

  await TrashItem.updateOne(
    { _id: locked._id },
    { $set: { attachments: locked.attachments } }
  );

  return { hasAssetFailure, lastErrorMessage };
}

/**
 * Background purge process: permanently purges all records whose 7-day retention period has expired.
 * Concurrency-safe, idempotent, cleans up Cloudinary assets.
 */
export async function purgeExpiredTrash(batchSize: number = 100, systemAuthToken?: string): Promise<{
  success: boolean;
  purgedCount: number;
  errors: string[];
}> {
  await dbConnect();
  const now = new Date();
  const errors: string[] = [];
  let purgedCount = 0;

  try {
    const expiredItems = await TrashItem.find({
      status: { $in: ["active", "failed"] },
      purgeAt: { $lte: now },
    }).limit(batchSize);

    for (const trashItem of expiredItems) {
      try {
        const locked = await TrashItem.findOneAndUpdate(
          { _id: trashItem._id, status: { $in: ["active", "failed"] } },
          { $set: { status: "purging" } },
          { returnDocument: "after" }
        );

        if (!locked) continue;

        const { hasAssetFailure, lastErrorMessage } = await cleanupLockedTrashItemAttachments(locked, {
          useSystemDelete: true,
          systemAuthToken,
        });

        if (hasAssetFailure) {
          await TrashItem.updateOne(
            { _id: locked._id },
            {
              $set: {
                status: "failed",
                lastPurgeError: lastErrorMessage,
              },
              $inc: { purgeAttempts: 1 },
            }
          );
          errors.push(`Failed asset purge for item ${locked._id}: ${lastErrorMessage}`);
          continue;
        }

        try {
          await hardDeleteEntityWithChildren(locked.entityType, locked.entityId, locked.deletionBatchId);
          await TrashItem.deleteOne({ _id: locked._id });
          purgedCount++;
        } catch (dbErr: unknown) {
          const msg = dbErr instanceof Error ? dbErr.message : "DB hard-delete failed";
          console.error(`DB hard-delete failed for ${locked.entityType} ${locked.entityId}:`, dbErr);
          await TrashItem.updateOne(
            { _id: locked._id },
            {
              $set: {
                status: "failed",
                lastPurgeError: msg,
              },
              $inc: { purgeAttempts: 1 },
            }
          ).catch(() => {});
          errors.push(`DB purge failed for item ${locked._id}: ${msg}`);
        }
      } catch (itemErr: unknown) {
        const iErr = itemErr as Error;
        await TrashItem.updateOne(
          { _id: trashItem._id, status: "purging" },
          {
            $set: {
              status: "failed",
              lastPurgeError: iErr.message || "Unexpected purge error",
            },
            $inc: { purgeAttempts: 1 },
          }
        ).catch(() => {});
        errors.push(`Failed to purge item ${trashItem._id}: ${iErr.message}`);
      }
    }

    return { success: true, purgedCount, errors };
  } catch (err: unknown) {
    const error = err as Error;
    console.error("purgeExpiredTrash top-level error:", err);
    return { success: false, purgedCount, errors: [error.message] };
  }
}
