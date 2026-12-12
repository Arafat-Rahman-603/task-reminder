"use server";

import dbConnect from "@/lib/db";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { revalidatePath } from "next/cache";
import mongoose from "mongoose";
import TrashItem, { ITrashItem, TrashEntityType } from "@/models/TrashItem";
import Note from "@/models/Note";
import NoteGroup from "@/models/NoteGroup";
import Idea from "@/models/Idea";
import CustomSection from "@/models/custom/CustomSection";
import CustomRecord from "@/models/custom/CustomRecord";
import Transaction from "@/models/Transaction";
import Account from "@/models/Account";
import WorkspaceMembership from "@/models/WorkspaceMembership";
import { calculateNewBalance } from "@/lib/finance";
import { executeInTransaction } from "@/lib/db-transaction";
import { verifyWorkspaceAccess, hasModulePermission, IWorkspacePermissions } from "@/lib/workspace";
import { canUserViewItem, canUserEditItem } from "@/lib/itemPermissions";
import {
  getModelForEntityType,
  getModuleForEntityType,
  collectItemAttachments,
  cleanupLockedTrashItemAttachments,
  hardDeleteEntityWithChildren,
  TrashAttachmentEntry,
} from "@/lib/trash-service";

export interface TrashItemRecord {
  _id: string;
  entityId: string;
  title: string;
  module: string;
  entityType: string;
  deletedAt: string;
  purgeAt: string;
  daysRemaining: number;
  hoursRemaining: number;
  expiresLabel: string;
  attachments?: unknown[];
  userId?: string;
  workspaceId?: string;
  status?: string;
  deletionBatchId?: string;
}

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

const PERSONAL_ONLY_ENTITY_TYPES = new Set<TrashEntityType>([
  "Transaction",
  "Account",
  "Debt",
  "Investment",
  "FinancialReminder",
  "Invoice",
  "VaultItem",
  "Document",
]);

function getDeleteModuleCheck(entityType: TrashEntityType): {
  module?: keyof IWorkspacePermissions;
  action?: string;
} {
  switch (entityType) {
    case "Task":
      return { module: "tasks", action: "delete" };
    case "Project":
      return { module: "projects", action: "delete" };
    case "Routine":
    case "Habit":
      return { module: "routines", action: "manage" };
    case "CustomSection":
    case "CustomRecord":
    case "DashboardBlock":
      return { module: "customSections", action: "manage" };
    default:
      return {};
  }
}

function getViewModuleCheck(entityType: TrashEntityType): keyof IWorkspacePermissions | undefined {
  switch (entityType) {
    case "Task":
      return "tasks";
    case "Project":
      return "projects";
    case "Routine":
    case "Habit":
      return "routines";
    case "CustomSection":
    case "CustomRecord":
    case "DashboardBlock":
      return "customSections";
    default:
      return undefined;
  }
}

async function authorizeTrashMutation(
  entityType: TrashEntityType,
  item: {
    userId?: unknown;
    workspaceId?: unknown;
    visibility?: string;
    visibleToMembers?: unknown[];
    editableBy?: string;
    editableByMembers?: unknown[];
  },
  userId: string
): Promise<{ allowed: boolean; error?: string }> {
  if (PERSONAL_ONLY_ENTITY_TYPES.has(entityType) || !item.workspaceId) {
    if (item.userId && String(item.userId) === userId) {
      return { allowed: true };
    }
    return { allowed: false, error: "Item not found" };
  }

  const { membership } = await verifyWorkspaceAccess(String(item.workspaceId), "member");
  const isCreator = item.userId ? String(item.userId) === userId : false;

  if (entityType === "Note" || entityType === "Idea") {
    if (!canUserEditItem({ item, userId, userRole: membership.role })) {
      return { allowed: false, error: "You do not have permission to modify this item" };
    }
    return { allowed: true };
  }

  const modCheck = getDeleteModuleCheck(entityType);
  if (modCheck.module && modCheck.action) {
    if (entityType === "Task" && isCreator) {
      return { allowed: true };
    }
    if (!hasModulePermission(membership, modCheck.module, modCheck.action)) {
      return {
        allowed: false,
        error: `Insufficient permissions: cannot ${modCheck.action} on ${modCheck.module}`,
      };
    }
  }

  return { allowed: true };
}

/**
 * Move any supported record to the 7-Day Trash.
 */
export async function moveToTrash(
  entityType: TrashEntityType,
  entityId: string,
  options: {
    deletionBatchId?: string;
    parentId?: string;
    parentType?: string;
    customTitle?: string;
  } = {}
): Promise<{ success: boolean; trashItem?: unknown; error?: string }> {
  try {
    await dbConnect();
    const session = await getServerSession(authOptions);
    if (!session || !session.user?.id) {
      return { success: false, error: "Unauthorized" };
    }
    if (!mongoose.Types.ObjectId.isValid(entityId)) {
      return { success: false, error: `Invalid ${entityType} ID` };
    }
    const userId = new mongoose.Types.ObjectId(session.user.id);
    const userIdStr = session.user.id;

    const Model = getModelForEntityType(entityType);
    const item = await Model.findOne({ _id: entityId }).setOptions({ includeDeleted: true });
    if (!item) {
      return { success: false, error: `${entityType} not found` };
    }

    if (item.isDeleted === true) {
      return { success: false, error: `${entityType} is already in trash` };
    }

    const authz = await authorizeTrashMutation(entityType, item, userIdStr);
    if (!authz.allowed) {
      return { success: false, error: authz.error || "Access denied" };
    }

    const now = new Date();
    const purgeAt = new Date(now.getTime() + SEVEN_DAYS_MS);
    const batchId = options.deletionBatchId || new mongoose.Types.ObjectId().toString();

    let title =
      options.customTitle ||
      item.title ||
      item.name ||
      item.description ||
      item.assetName ||
      `${entityType} Item`;
    let attachments: TrashAttachmentEntry[] = collectItemAttachments(entityType, item);
    const metadata: Record<string, unknown> = {};

    // Vault Item: ensure we never store decrypted data or passwords in Trash
    if (entityType === "VaultItem") {
      title = item.title || "Encrypted Vault Item";
      metadata.category = item.category;
    }

    // Financial Transaction consistency: reverse the account balance atomically while claiming soft-delete
    if (entityType === "Transaction") {
      metadata.amount = item.amount?.toString();
      metadata.type = item.type;
      metadata.accountId = item.accountId?.toString();

      await executeInTransaction(async (dbSession) => {
        const claimed = await Transaction.updateOne(
          { _id: entityId, isDeleted: { $ne: true } },
          {
            $set: {
              isDeleted: true,
              deletedAt: now,
              purgeAt,
              deletedBy: userId,
              deletionBatchId: batchId,
              originalState: metadata,
            },
          },
          { session: dbSession ?? undefined, includeDeleted: true } as {
            session?: mongoose.ClientSession;
            includeDeleted?: boolean;
          }
        );

        if (claimed.modifiedCount === 0) {
          throw new Error("Transaction is already in trash");
        }

        if (item.type === "transfer") {
          let linkedTx = null;
          if (item.transferId) {
            linkedTx = await Transaction.findOne({ _id: item.transferId })
              .setOptions({ includeDeleted: true })
              .session(dbSession);
          } else {
            linkedTx = await Transaction.findOne({ transferId: item._id })
              .setOptions({ includeDeleted: true })
              .session(dbSession);
          }

          const txAmount = parseFloat(item.amount.toString());
          if (linkedTx) {
            const isCurrentTxSender = item.transferDirection
              ? item.transferDirection === "out"
              : !item.description?.startsWith("Transfer from:");
            const senderTx = isCurrentTxSender ? item : linkedTx;
            const receiverTx = isCurrentTxSender ? linkedTx : item;

            const senderAccount = await Account.findOne({ _id: senderTx.accountId, userId }).session(dbSession);
            const receiverAccount = await Account.findOne({ _id: receiverTx.accountId, userId }).session(dbSession);

            if (senderAccount) {
              const curBal = parseFloat(senderAccount.balance.toString());
              senderAccount.balance = mongoose.Types.Decimal128.fromString(
                calculateNewBalance(curBal, txAmount, "income").toString()
              );
              await senderAccount.save({ session: dbSession ?? undefined });
            }
            if (receiverAccount) {
              const curBal = parseFloat(receiverAccount.balance.toString());
              receiverAccount.balance = mongoose.Types.Decimal128.fromString(
                calculateNewBalance(curBal, txAmount, "expense").toString()
              );
              await receiverAccount.save({ session: dbSession ?? undefined });
            }

            await Transaction.updateOne(
              { _id: linkedTx._id, isDeleted: { $ne: true } },
              {
                $set: {
                  isDeleted: true,
                  deletedAt: now,
                  purgeAt,
                  deletedBy: userId,
                  deletionBatchId: batchId,
                },
              },
              { session: dbSession ?? undefined, includeDeleted: true } as {
                session?: mongoose.ClientSession;
                includeDeleted?: boolean;
              }
            );
          }
        } else {
          const account = await Account.findOne({ _id: item.accountId, userId }).session(dbSession);
          if (account) {
            const currentBalance = parseFloat(account.balance.toString());
            const txAmount = parseFloat(item.amount.toString());
            const reverseType = item.type === "income" ? "expense" : "income";
            account.balance = mongoose.Types.Decimal128.fromString(
              calculateNewBalance(currentBalance, txAmount, reverseType).toString()
            );
            await account.save({ session: dbSession ?? undefined });
          }
        }
      });
    } else {
      // Non-transaction: atomically claim soft-delete so concurrent delete cannot double-trash
      const claimed = await Model.updateOne(
        { _id: entityId, isDeleted: { $ne: true } },
        {
          $set: {
            isDeleted: true,
            deletedAt: now,
            purgeAt,
            deletedBy: userId,
            deletionBatchId: batchId,
            originalState: metadata,
          },
        },
        { includeDeleted: true } as { includeDeleted?: boolean }
      );

      if (claimed.modifiedCount === 0) {
        return { success: false, error: `${entityType} is already in trash` };
      }
    }

    // Cascade for NoteGroup: soft-delete all notes in group & collect attachments
    if (entityType === "NoteGroup") {
      const childNotes = await Note.find({ groupId: item._id, isDeleted: { $ne: true } }).setOptions({
        includeDeleted: true,
      });
      for (const note of childNotes) {
        attachments.push(...collectItemAttachments("Note", note));
        await Note.updateOne(
          { _id: note._id },
          {
            $set: {
              isDeleted: true,
              deletedAt: now,
              purgeAt,
              deletedBy: userId,
              deletionBatchId: batchId,
            },
          },
          { includeDeleted: true } as { includeDeleted?: boolean }
        );
      }
      metadata.childCount = childNotes.length;
    }

    // Cascade for CustomSection: soft-delete all records & collect attachments
    if (entityType === "CustomSection") {
      const records = await CustomRecord.find({ sectionId: item._id, isDeleted: { $ne: true } }).setOptions({
        includeDeleted: true,
      });
      for (const rec of records) {
        attachments.push(...collectItemAttachments("CustomRecord", rec));
        await CustomRecord.updateOne(
          { _id: rec._id },
          {
            $set: {
              isDeleted: true,
              deletedAt: now,
              purgeAt,
              deletedBy: userId,
              deletionBatchId: batchId,
            },
          },
          { includeDeleted: true } as { includeDeleted?: boolean }
        );
      }
      metadata.recordCount = records.length;
    }

    // Deduplicate & initialize all attachments with cleanupStatus: 'pending'
    const uniqueAttMap = new Map<string, TrashAttachmentEntry>();
    for (const a of attachments) {
      if (a.publicId && !uniqueAttMap.has(a.publicId)) {
        uniqueAttMap.set(a.publicId, {
          publicId: a.publicId,
          url: a.url,
          resourceType: a.resourceType || "auto",
          originalFilename: a.originalFilename,
          cleanupStatus: "pending",
        });
      }
    }
    attachments = Array.from(uniqueAttMap.values());

    // Create central TrashItem entry
    const trashItem = await TrashItem.create({
      userId,
      workspaceId: PERSONAL_ONLY_ENTITY_TYPES.has(entityType) ? undefined : item.workspaceId,
      entityType,
      entityId: new mongoose.Types.ObjectId(entityId),
      title,
      module: getModuleForEntityType(entityType),
      deletedAt: now,
      purgeAt,
      deletedBy: userId,
      deletionBatchId: batchId,
      parentId:
        options.parentId && mongoose.Types.ObjectId.isValid(options.parentId)
          ? new mongoose.Types.ObjectId(options.parentId)
          : undefined,
      parentType: options.parentType,
      status: "active",
      attachments,
      metadata,
    });

    revalidatePath("/dashboard/trash");
    revalidatePath("/dashboard");

    return { success: true, trashItem: JSON.parse(JSON.stringify(trashItem)) };
  } catch (error: unknown) {
    const err = error as Error;
    console.error("moveToTrash error:", error);
    return { success: false, error: err.message || "Failed to move item to trash" };
  }
}

/**
 * Get items currently in Trash for the authenticated user / workspace.
 */
export async function getTrashItems(options: {
  module?: string;
  page?: number;
  limit?: number;
} = {}): Promise<{ success: boolean; items: TrashItemRecord[]; total: number; error?: string }> {
  try {
    await dbConnect();
    const session = await getServerSession(authOptions);
    if (!session || !session.user?.id) {
      return { success: false, items: [], total: 0, error: "Unauthorized" };
    }
    const userId = session.user.id;

    const { getActiveWorkspaceInfo } = await import("@/actions/workspace.actions");
    const workspaceInfo = await getActiveWorkspaceInfo().catch(() => null);
    const activeWorkspace = workspaceInfo?.activeWorkspace;

    let activeMembership: { role: string; permissions?: IWorkspacePermissions } | null = null;
    if (activeWorkspace?._id) {
      activeMembership = (await WorkspaceMembership.findOne({
        workspaceId: activeWorkspace._id,
        userId,
        status: { $ne: "suspended" },
      })
        .select("role permissions")
        .lean()) as { role: string; permissions?: IWorkspacePermissions } | null;
    }

    const query: Record<string, unknown> = {
      status: "active",
      purgeAt: { $gt: new Date() },
    };

    const personalTypes = Array.from(PERSONAL_ONLY_ENTITY_TYPES);
    if (activeWorkspace && activeWorkspace.type === "team" && activeMembership) {
      query.$or = [
        { workspaceId: activeWorkspace._id, entityType: { $nin: personalTypes } },
        { userId, entityType: { $in: personalTypes } },
      ];
    } else if (activeWorkspace) {
      query.userId = userId;
      query.$or = [
        { workspaceId: activeWorkspace._id },
        { workspaceId: null },
        { workspaceId: { $exists: false } },
      ];
    } else {
      query.userId = userId;
      query.entityType = { $in: personalTypes };
    }

    if (options.module && options.module !== "All") {
      query.module = options.module;
    }

    const page = Math.max(1, Math.trunc(Number(options.page) || 1));
    const limit = Math.min(Math.max(Math.trunc(Number(options.limit) || 50), 1), 100);
    const skip = (page - 1) * limit;

    const rawItems = await TrashItem.find(query).sort({ deletedAt: -1 }).lean();

    // Filter team workspace items by module view permission & item visibility
    const typedRaw = rawItems as unknown as ITrashItem[];
    const noteIdsToCheck = typedRaw
      .filter((i) => i.entityType === "Note" && String(i.userId) !== userId)
      .map((i) => i.entityId);
    const ideaIdsToCheck = typedRaw
      .filter((i) => i.entityType === "Idea" && String(i.userId) !== userId)
      .map((i) => i.entityId);

    const [noteDocs, ideaDocs] = await Promise.all([
      noteIdsToCheck.length > 0
        ? Note.find({ _id: { $in: noteIdsToCheck } })
            .setOptions({ includeDeleted: true })
            .select("userId visibility visibleToMembers")
            .lean()
        : [],
      ideaIdsToCheck.length > 0
        ? Idea.find({ _id: { $in: ideaIdsToCheck } })
            .setOptions({ includeDeleted: true })
            .select("userId visibility visibleToMembers")
            .lean()
        : [],
    ]);

    const noteVisMap = new Map(
      (noteDocs as Array<{ _id: unknown; userId?: unknown; visibility?: string; visibleToMembers?: unknown[] }>).map(
        (d) => [String(d._id), d]
      )
    );
    const ideaVisMap = new Map(
      (ideaDocs as Array<{ _id: unknown; userId?: unknown; visibility?: string; visibleToMembers?: unknown[] }>).map(
        (d) => [String(d._id), d]
      )
    );

    const visibleItems = typedRaw.filter((i) => {
      if (PERSONAL_ONLY_ENTITY_TYPES.has(i.entityType)) {
        return String(i.userId) === userId;
      }
      if (activeMembership) {
        const viewMod = getViewModuleCheck(i.entityType);
        if (viewMod && !hasModulePermission(activeMembership, viewMod, "view")) {
          return false;
        }
      }
      if (String(i.userId) === userId) return true;
      if (!activeMembership) return false;
      if (i.entityType === "Note") {
        const doc = noteVisMap.get(String(i.entityId));
        return doc ? canUserViewItem({ item: doc, userId, userRole: activeMembership.role }) : false;
      }
      if (i.entityType === "Idea") {
        const doc = ideaVisMap.get(String(i.entityId));
        return doc ? canUserViewItem({ item: doc, userId, userRole: activeMembership.role }) : false;
      }
      return true;
    });

    const total = visibleItems.length;
    const paged = visibleItems.slice(skip, skip + limit);

    const formatted: TrashItemRecord[] = paged.map((i) => {
      const now = Date.now();
      const purgeTime = new Date(i.purgeAt).getTime();
      const msRemaining = Math.max(0, purgeTime - now);
      const daysRemaining = Math.floor(msRemaining / (24 * 60 * 60 * 1000));
      const hoursRemaining = Math.floor((msRemaining % (24 * 60 * 60 * 1000)) / (60 * 60 * 1000));

      return {
        _id: i._id.toString(),
        entityId: i.entityId.toString(),
        title: i.title || "Untitled",
        module: i.module || "General",
        entityType: i.entityType,
        deletedAt: new Date(i.deletedAt).toISOString(),
        purgeAt: new Date(i.purgeAt).toISOString(),
        daysRemaining,
        hoursRemaining,
        expiresLabel: daysRemaining > 0 ? `${daysRemaining}d ${hoursRemaining}h left` : `${hoursRemaining}h left`,
        attachments: i.attachments || [],
        userId: i.userId.toString(),
        workspaceId: i.workspaceId ? i.workspaceId.toString() : undefined,
        status: i.status,
      };
    });

    return { success: true, items: formatted, total };
  } catch (error: unknown) {
    const err = error as Error;
    console.error("getTrashItems error:", error);
    return { success: false, items: [], total: 0, error: err.message };
  }
}

/**
 * Restore an item from Trash before 7-day expiration.
 */
export async function restoreFromTrash(trashItemId: string): Promise<{ success: boolean; error?: string }> {
  try {
    await dbConnect();
    const session = await getServerSession(authOptions);
    if (!session || !session.user?.id) {
      return { success: false, error: "Unauthorized" };
    }
    if (!mongoose.Types.ObjectId.isValid(trashItemId)) {
      return { success: false, error: "Invalid trash item ID" };
    }
    const userId = session.user.id;

    const trashItem = await TrashItem.findById(trashItemId);
    if (!trashItem) {
      return { success: false, error: "Trash item not found or already purged" };
    }

    const now = new Date();
    if (new Date(trashItem.purgeAt) <= now) {
      return { success: false, error: "This item has exceeded the 7-day retention period and cannot be restored." };
    }

    if (trashItem.status === "purging" || trashItem.status === "purged") {
      return { success: false, error: "Trash item not found or already purged" };
    }

    if (trashItem.status === "failed") {
      const anyAssetDeleted = trashItem.attachments?.some((a: { cleanupStatus?: string }) => a.cleanupStatus === "deleted");
      if (anyAssetDeleted) {
        return {
          success: false,
          error: "This item cannot be restored because its associated assets were already permanently cleaned up.",
        };
      }
      return {
        success: false,
        error: "This item entered purge processing and cannot be restored.",
      };
    }

    if (trashItem.status !== "active") {
      return { success: false, error: `Item in status '${trashItem.status}' cannot be restored` };
    }

    const Model = getModelForEntityType(trashItem.entityType);
    const existingEntity = await Model.findOne({ _id: trashItem.entityId }).setOptions({ includeDeleted: true });

    if (!existingEntity) {
      return { success: false, error: "Original document could not be found or was permanently purged" };
    }

    // Strict ownership / workspace module permission / item editability check
    const authz = await authorizeTrashMutation(
      trashItem.entityType,
      {
        ...(existingEntity.toObject ? existingEntity.toObject() : existingEntity),
        userId: existingEntity.userId || trashItem.userId,
        workspaceId: existingEntity.workspaceId || trashItem.workspaceId,
      },
      userId
    );
    if (!authz.allowed) {
      return { success: false, error: authz.error || "Access denied" };
    }

    // Check parent dependencies before claiming restoration
    let parentGroup: { isDeleted?: boolean } | null = null;
    if (trashItem.entityType === "Note" && existingEntity.groupId) {
      parentGroup = await NoteGroup.findOne({ _id: existingEntity.groupId }).setOptions({ includeDeleted: true });
      if (!parentGroup) {
        return { success: false, error: "Parent note group was permanently removed. Cannot restore note." };
      }
    }

    let parentSection: { isDeleted?: boolean } | null = null;
    if (trashItem.entityType === "CustomRecord" && existingEntity.sectionId) {
      parentSection = await CustomSection.findOne({ _id: existingEntity.sectionId }).setOptions({ includeDeleted: true });
      if (!parentSection) {
        return { success: false, error: "Parent database section was permanently removed. Cannot restore record." };
      }
    }

    // Atomically claim the item for restoration from active state
    const claimed = await TrashItem.findOneAndUpdate(
      { _id: trashItemId, status: "active" },
      { $set: { status: "restored" } },
      { returnDocument: "after" }
    );
    if (!claimed) {
      return { success: false, error: "Trash item not found or already locked for purge" };
    }

    const item = existingEntity;

    try {
      // If Note: restore soft-deleted parent NoteGroup if needed
      if (trashItem.entityType === "Note" && item.groupId && parentGroup?.isDeleted) {
        await NoteGroup.updateOne(
          { _id: item.groupId },
          { $set: { isDeleted: false, deletedAt: null, purgeAt: null, deletedBy: null } },
          { includeDeleted: true } as { includeDeleted?: boolean }
        );
        await TrashItem.updateMany(
          { entityId: item.groupId, entityType: "NoteGroup" },
          { $set: { status: "restored" } }
        );
      }

      // If CustomRecord: restore soft-deleted parent CustomSection if needed
      if (trashItem.entityType === "CustomRecord" && item.sectionId && parentSection?.isDeleted) {
        await CustomSection.updateOne(
          { _id: item.sectionId },
          { $set: { isDeleted: false, deletedAt: null, purgeAt: null, deletedBy: null } },
          { includeDeleted: true } as { includeDeleted?: boolean }
        );
        await TrashItem.updateMany(
          { entityId: item.sectionId, entityType: "CustomSection" },
          { $set: { status: "restored" } }
        );
      }
    } catch (restoreParentErr) {
      await TrashItem.updateOne({ _id: trashItemId, status: "restored" }, { $set: { status: "active" } }).catch(() => {});
      throw restoreParentErr;
    }

    // Financial Transaction consistency: re-apply transaction to account balance
    if (trashItem.entityType === "Transaction") {
      await executeInTransaction(async (dbSession) => {
        const txAmount = parseFloat(item.amount.toString());
        if (item.type === "transfer") {
          let linkedTx = null;
          if (item.transferId) {
            linkedTx = await Transaction.findOne({ _id: item.transferId })
              .setOptions({ includeDeleted: true })
              .session(dbSession);
          } else {
            linkedTx = await Transaction.findOne({ transferId: item._id })
              .setOptions({ includeDeleted: true })
              .session(dbSession);
          }

          if (linkedTx) {
            const isCurrentTxSender = item.transferDirection
              ? item.transferDirection === "out"
              : !item.description?.startsWith("Transfer from:");
            const senderTx = isCurrentTxSender ? item : linkedTx;
            const receiverTx = isCurrentTxSender ? linkedTx : item;

            const senderAccount = await Account.findOne({ _id: senderTx.accountId, userId }).session(dbSession);
            const receiverAccount = await Account.findOne({ _id: receiverTx.accountId, userId }).session(dbSession);

            if (senderAccount) {
              const curBal = parseFloat(senderAccount.balance.toString());
              senderAccount.balance = mongoose.Types.Decimal128.fromString(
                calculateNewBalance(curBal, txAmount, "expense").toString()
              );
              await senderAccount.save({ session: dbSession ?? undefined });
            }
            if (receiverAccount) {
              const curBal = parseFloat(receiverAccount.balance.toString());
              receiverAccount.balance = mongoose.Types.Decimal128.fromString(
                calculateNewBalance(curBal, txAmount, "income").toString()
              );
              await receiverAccount.save({ session: dbSession ?? undefined });
            }

            await Transaction.updateOne(
              { _id: linkedTx._id },
              { $set: { isDeleted: false, deletedAt: null, purgeAt: null, deletedBy: null } },
              { session: dbSession ?? undefined, includeDeleted: true } as {
                session?: mongoose.ClientSession;
                includeDeleted?: boolean;
              }
            );
          }
        } else {
          const account = await Account.findOne({ _id: item.accountId, userId }).session(dbSession);
          if (account) {
            const curBal = parseFloat(account.balance.toString());
            account.balance = mongoose.Types.Decimal128.fromString(
              calculateNewBalance(curBal, txAmount, item.type).toString()
            );
            await account.save({ session: dbSession ?? undefined });
          }
        }
      });
    }

    // Cascade restore if NoteGroup was deleted with batch
    if (trashItem.entityType === "NoteGroup" && trashItem.deletionBatchId) {
      await Note.updateMany(
        { deletionBatchId: trashItem.deletionBatchId },
        { $set: { isDeleted: false, deletedAt: null, purgeAt: null, deletedBy: null } },
        { includeDeleted: true } as { includeDeleted?: boolean }
      );
      await TrashItem.updateMany(
        { deletionBatchId: trashItem.deletionBatchId },
        { $set: { status: "restored" } }
      );
    }

    // Cascade restore if CustomSection was deleted with batch
    if (trashItem.entityType === "CustomSection" && trashItem.deletionBatchId) {
      await CustomRecord.updateMany(
        { deletionBatchId: trashItem.deletionBatchId },
        { $set: { isDeleted: false, deletedAt: null, purgeAt: null, deletedBy: null } },
        { includeDeleted: true } as { includeDeleted?: boolean }
      );
      await TrashItem.updateMany(
        { deletionBatchId: trashItem.deletionBatchId },
        { $set: { status: "restored" } }
      );
    }

    // Restore the underlying document
    await Model.updateOne(
      { _id: trashItem.entityId },
      { $set: { isDeleted: false, deletedAt: null, purgeAt: null, deletedBy: null, deletionBatchId: null } },
      { includeDeleted: true } as { includeDeleted?: boolean }
    );

    await TrashItem.deleteOne({ _id: trashItemId });

    revalidatePath("/dashboard/trash");
    revalidatePath("/dashboard");

    return { success: true };
  } catch (error: unknown) {
    const err = error as Error;
    console.error("restoreFromTrash error:", error);
    return { success: false, error: err.message || "Failed to restore item" };
  }
}

/**
 * Permanently delete a single item from Trash immediately.
 */
export async function permanentlyDeleteTrashItem(trashItemId: string): Promise<{ success: boolean; error?: string }> {
  try {
    await dbConnect();
    const session = await getServerSession(authOptions);
    if (!session || !session.user?.id) {
      return { success: false, error: "Unauthorized" };
    }
    if (!mongoose.Types.ObjectId.isValid(trashItemId)) {
      return { success: false, error: "Invalid trash item ID" };
    }
    const userId = session.user.id;

    const trashItem = await TrashItem.findById(trashItemId);
    if (!trashItem) return { success: true };

    const Model = getModelForEntityType(trashItem.entityType);
    const existingEntity = await Model.findOne({ _id: trashItem.entityId }).setOptions({ includeDeleted: true });

    const authz = await authorizeTrashMutation(
      trashItem.entityType,
      existingEntity || {
        userId: trashItem.userId,
        workspaceId: trashItem.workspaceId,
      },
      userId
    );
    if (!authz.allowed) {
      return { success: false, error: authz.error || "Access denied" };
    }

    // Atomic state claim to avoid racing restoreFromTrash or purgeExpiredTrash
    const locked = await TrashItem.findOneAndUpdate(
      { _id: trashItemId, status: { $in: ["active", "failed"] } },
      { $set: { status: "purging" } },
      { returnDocument: "after" }
    );
    if (!locked) {
      return { success: false, error: "Trash item is already locked for purge or was restored" };
    }

    try {
      const { hasAssetFailure, lastErrorMessage } = await cleanupLockedTrashItemAttachments(locked, {
        useSystemDelete: false,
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
        return { success: false, error: lastErrorMessage };
      }

      await hardDeleteEntityWithChildren(locked.entityType, locked.entityId, locked.deletionBatchId);
      await TrashItem.deleteOne({ _id: trashItemId });
    } catch (purgeErr: unknown) {
      const msg = purgeErr instanceof Error ? purgeErr.message : "Failed during permanent deletion";
      await TrashItem.updateOne(
        { _id: locked._id, status: "purging" },
        { $set: { status: "failed", lastPurgeError: msg }, $inc: { purgeAttempts: 1 } }
      ).catch(() => {});
      return { success: false, error: msg };
    }

    revalidatePath("/dashboard/trash");
    return { success: true };
  } catch (error: unknown) {
    const err = error as Error;
    console.error("permanentlyDeleteTrashItem error:", error);
    return { success: false, error: err.message || "Failed to permanently delete item" };
  }
}
