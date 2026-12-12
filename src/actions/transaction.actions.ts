"use server";

import dbConnect from "@/lib/db";
import mongoose from "mongoose";
import Transaction from "@/models/Transaction";
import Account from "@/models/Account";
import Category from "@/models/Category";
import { executeInTransaction } from "@/lib/db-transaction";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { revalidatePath } from "next/cache";
import { calculateNewBalance, toCents, toDecimal } from "@/lib/finance";
import { z } from "zod";
import { deleteAttachments, deleteImage, verifyPublicIdOwnership } from "@/lib/cloudinary-server";
import { checkAccountLowBalance } from "@/lib/finance-alerts";
import { isValidPublicId } from "@/lib/security-utils";

const attachmentItemSchema = z.object({
  url: z.string(),
  publicId: z.string(),
  resourceType: z.string().optional(),
  originalFilename: z.string().optional(),
});

const updateAttachmentsSchema = z.array(attachmentItemSchema).max(20);

const createTransactionSchema = z.object({
  amount: z.number().finite("Amount must be finite").positive("Amount must be positive").max(1_000_000_000_000),
  currency: z.string().optional(),
  date: z.string().min(1, "Date is required"),
  accountId: z.string().min(1, "Account is required"),
  categoryId: z.string().optional(),
  description: z.string().min(1, "Description is required"),
  type: z.enum(["income", "expense", "transfer"]),
  investmentAction: z.enum(["deposit", "return", "withdraw", "loss"]).optional(),
  toAccountId: z.string().optional(), // required when type === 'transfer'
  tags: z.array(z.string()).optional(),
  receiptUrl: z.string().optional(),
  receiptPublicId: z.string().optional(),
  attachments: z.array(z.object({
    url: z.string(),
    publicId: z.string(),
    resourceType: z.string().optional(),
    originalFilename: z.string().optional()
  })).optional(),
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const serializeDoc = (doc: any) => {
  const obj = JSON.parse(JSON.stringify(doc));
  if (obj.amount && obj.amount.$numberDecimal) {
    obj.amount = obj.amount.$numberDecimal;
  }
  return obj;
};

export async function createTransaction(data: {
  amount: number;
  currency?: string;
  date: string;
  accountId: string;
  categoryId?: string;
  description: string;
  type: "income" | "expense" | "transfer";
  investmentAction?: "deposit" | "return" | "withdraw" | "loss";
  toAccountId?: string;
  tags?: string[];
  receiptUrl?: string;
  receiptPublicId?: string;
  attachments?: { url: string; publicId: string; resourceType?: string; originalFilename?: string; }[];
}) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) {
      throw new Error("Unauthorized");
    }

    const validated = createTransactionSchema.parse(data);
    const parsedDate = new Date(validated.date);
    if (isNaN(parsedDate.getTime())) {
      throw new Error("Invalid transaction date");
    }

    await dbConnect();
    const userId = session.user.id;

    if (validated.receiptPublicId) {
      if (!isValidPublicId(validated.receiptPublicId) || !(await verifyPublicIdOwnership(userId, validated.receiptPublicId))) {
        throw new Error("Forbidden: invalid or unowned receiptPublicId");
      }
    }
    if (validated.attachments?.length) {
      for (const att of validated.attachments) {
        if (!isValidPublicId(att.publicId) || !(await verifyPublicIdOwnership(userId, att.publicId))) {
          throw new Error("Forbidden: invalid or unowned attachment publicId");
        }
      }
    }

    // Validate source account & optional category belong to user
    if (!mongoose.Types.ObjectId.isValid(validated.accountId)) {
      throw new Error("Invalid account ID");
    }
    if (validated.categoryId) {
      if (!mongoose.Types.ObjectId.isValid(validated.categoryId)) {
        throw new Error("Invalid category ID");
      }
      const cat = await Category.findOne({ _id: validated.categoryId, userId }).select("_id").lean();
      if (!cat) {
        throw new Error("Category not found or access denied");
      }
    }
    const accountCheck = await Account.findOne({ _id: validated.accountId, userId }).select("_id type").lean();
    if (!accountCheck) {
      throw new Error("Account not found or access denied");
    }

    if (validated.type === "transfer") {
      if (!validated.toAccountId || !mongoose.Types.ObjectId.isValid(validated.toAccountId)) {
        throw new Error("Valid toAccountId is required for transfer");
      }
      if (validated.toAccountId === validated.accountId) {
        throw new Error("Source and destination accounts must be different");
      }
      const toAccountCheck = await Account.findOne({ _id: validated.toAccountId, userId }).select("_id").lean();
      if (!toAccountCheck) {
        throw new Error("Destination account not found or access denied");
      }

      const { txOut, senderBalance } = await executeInTransaction(
        async (dbSession) => {
          const sOpts = dbSession ? { session: dbSession } : undefined;
          const accQ = Account.findOne({ _id: validated.accountId, userId });
          const toAccQ = Account.findOne({ _id: validated.toAccountId, userId });
          if (dbSession) {
            accQ.session(dbSession);
            toAccQ.session(dbSession);
          }
          const [account, toAccount] = await Promise.all([accQ, toAccQ]);
          if (!account || !toAccount) {
            throw new Error("Source or destination account not found");
          }
          const currentBalance = parseFloat(account.balance.toString());
          const toBalance = parseFloat(toAccount.balance.toString());
          const nextFromBal = calculateNewBalance(currentBalance, validated.amount, "expense");
          const nextToBal = calculateNewBalance(toBalance, validated.amount, "income");
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          account.balance = nextFromBal.toString() as any;
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          toAccount.balance = nextToBal.toString() as any;

          const [createdOut] = await Transaction.create(
            [
              {
                userId,
                amount: validated.amount.toString(),
                currency: validated.currency || account.currency,
                date: parsedDate,
                accountId: validated.accountId,
                toAccountId: validated.toAccountId,
                categoryId: validated.categoryId,
                description: validated.description,
                type: "transfer",
                transferDirection: "out",
                tags: validated.tags || [],
                receiptUrl: validated.receiptUrl,
                receiptPublicId: validated.receiptPublicId,
                attachments: validated.attachments,
              },
            ],
            sOpts
          );
          const [createdIn] = await Transaction.create(
            [
              {
                userId,
                amount: validated.amount.toString(),
                currency: validated.currency || toAccount.currency,
                date: parsedDate,
                accountId: validated.toAccountId,
                toAccountId: validated.accountId,
                description: `Transfer from: ${validated.description}`,
                type: "transfer",
                transferDirection: "in",
                transferId: createdOut._id,
                tags: validated.tags || [],
              },
            ],
            sOpts
          );
          createdOut.transferId = createdIn._id;
          await Promise.all([account.save(sOpts), toAccount.save(sOpts), createdOut.save(sOpts)]);
          return { txOut: createdOut, senderBalance: nextFromBal };
        },
        { requireTransactions: false }
      );

      // Low balance check on sender account
      await checkAccountLowBalance(userId, validated.accountId, senderBalance);

      revalidatePath("/dashboard/money");
      revalidatePath(`/dashboard/money/accounts/${validated.accountId}`);
      revalidatePath(`/dashboard/money/accounts/${validated.toAccountId}`);
      revalidatePath("/dashboard");
      return { success: true, transaction: serializeDoc(txOut) };
    }

    // Normalize investmentAction for investment accounts so balance math aligns
    let resolvedType: "income" | "expense" = validated.type as "income" | "expense";
    let resolvedInvestmentAction = validated.investmentAction;
    if (accountCheck.type === "investment") {
      if (resolvedInvestmentAction === "deposit" || resolvedInvestmentAction === "return") {
        resolvedType = "income";
      } else if (resolvedInvestmentAction === "withdraw" || resolvedInvestmentAction === "loss") {
        resolvedType = "expense";
      } else {
        resolvedInvestmentAction = resolvedType === "income" ? "deposit" : "withdraw";
      }
    }

    const { transaction, newBalance } = await executeInTransaction(
      async (dbSession) => {
        const sOpts = dbSession ? { session: dbSession } : undefined;
        const accQ = Account.findOne({ _id: validated.accountId, userId });
        if (dbSession) accQ.session(dbSession);
        const account = await accQ;
        if (!account) {
          throw new Error("Account not found or access denied");
        }
        const currentBalance = parseFloat(account.balance.toString());
        const nextBal = calculateNewBalance(currentBalance, validated.amount, resolvedType);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        account.balance = nextBal.toString() as any;

        const [createdTx] = await Transaction.create(
          [
            {
              userId,
              amount: validated.amount.toString(),
              currency: validated.currency || account.currency,
              date: parsedDate,
              accountId: validated.accountId,
              categoryId: validated.categoryId,
              description: validated.description,
              type: resolvedType,
              ...(resolvedInvestmentAction ? { investmentAction: resolvedInvestmentAction } : {}),
              ...(validated.tags ? { tags: validated.tags } : {}),
              receiptUrl: validated.receiptUrl,
              receiptPublicId: validated.receiptPublicId,
              attachments: validated.attachments,
            },
          ],
          sOpts
        );
        await account.save(sOpts);
        return { transaction: createdTx, newBalance: nextBal };
      },
      { requireTransactions: false }
    );

    if (resolvedType === "expense") {
      await checkAccountLowBalance(userId, validated.accountId, newBalance);
    }

    revalidatePath("/dashboard/money");
    revalidatePath(`/dashboard/money/accounts/${validated.accountId}`);
    revalidatePath("/dashboard");
    return { success: true, transaction: serializeDoc(transaction) };
  } catch (error: unknown) {
    const err = error as Error;
    return { success: false, error: err.message || "Failed to create transaction" };
  }
}

const revalueInvestmentSchema = z.object({
  accountId: z.string().min(1, "Account is required"),
  newValue: z.number().finite("Value must be finite").min(0, "Current value cannot be negative").max(1_000_000_000_000),
  date: z.string().min(1, "Date is required"),
  note: z.string().max(300).optional(),
});

/**
 * Mark an investment account to its current market value.
 * The difference vs. the stored balance is recorded as a Profit (return)
 * or Loss entry so the account history and ROI stay accurate.
 */
export async function revalueInvestmentAccount(data: {
  accountId: string;
  newValue: number;
  date: string;
  note?: string;
}) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) throw new Error("Unauthorized");

    const validated = revalueInvestmentSchema.parse(data);
    await dbConnect();
    const userId = session.user.id;

    const account = await Account.findOne({ _id: validated.accountId, userId });
    if (!account) throw new Error("Account not found or access denied");
    if (account.type !== "investment") {
      throw new Error("Market value updates are only available for investment accounts");
    }

    const currentBalance = parseFloat(account.balance.toString());
    const diffCents = toCents(validated.newValue) - toCents(currentBalance);
    if (diffCents === 0) {
      return { success: true, unchanged: true, difference: 0 };
    }

    const isGain = diffCents > 0;
    const diff = toDecimal(Math.abs(diffCents));
    const txType: "income" | "expense" = isGain ? "income" : "expense";

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    account.balance = calculateNewBalance(currentBalance, diff, txType).toString() as any;

    const transaction = await Transaction.create({
      userId,
      amount: diff.toString(),
      currency: account.currency,
      date: new Date(validated.date),
      accountId: account._id,
      description:
        validated.note?.trim() ||
        (isGain ? "Market value gain (revaluation)" : "Market value loss (revaluation)"),
      type: txType,
      investmentAction: isGain ? "return" : "loss",
      tags: ["revaluation"],
    });

    await account.save();

    revalidatePath("/dashboard/money");
    revalidatePath(`/dashboard/money/accounts/${validated.accountId}`);
    revalidatePath("/dashboard");
    return {
      success: true,
      unchanged: false,
      difference: isGain ? diff : -diff,
      transaction: serializeDoc(transaction),
    };
  } catch (error: unknown) {
    const err = error as Error;
    return { success: false, error: err.message || "Failed to update market value" };
  }
}

export async function getRecentTransactions(limit = 10) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) return { transactions: [] };

    await dbConnect();
  const userId = session.user.id;

    // Guard against unbounded queries (e.g. limit=0)
    const safeLimit = limit && limit > 0 && limit <= 200 ? limit : 50;

    const transactions = await Transaction.find({ userId })
      .sort({ date: -1, createdAt: -1 })
      .limit(safeLimit)
      .populate("accountId", "name type currency")
      .populate("toAccountId", "name type currency")
      .lean();

    return { transactions: transactions.map(serializeDoc) };
  } catch {
    return { transactions: [] };
  }
}

export async function getTransactionsByAccount(accountId: string) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) return { transactions: [] };

    await dbConnect();
  const userId = session.user.id;

    const transactions = await Transaction.find({ userId, accountId })
      .sort({ date: -1, createdAt: -1 })
      .populate("accountId", "name type currency")
      .populate("toAccountId", "name type currency")
      .lean();

    return { transactions: transactions.map(serializeDoc) };
  } catch {
    return { transactions: [] };
  }
}

export async function deleteTransaction(transactionId: string) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) throw new Error("Unauthorized");
    if (!mongoose.Types.ObjectId.isValid(transactionId)) {
      throw new Error("Invalid transaction ID");
    }
    await dbConnect();
    const userId = session.user.id;

    const transaction = await executeInTransaction(
      async (dbSession) => {
        const sOpts = dbSession ? { session: dbSession } : undefined;
        const delTx = await Transaction.findOneAndDelete({ _id: transactionId, userId }, sOpts);
        if (!delTx) throw new Error("Transaction not found");

        if (delTx.type === "transfer") {
          const linkedTx = delTx.transferId
            ? await Transaction.findOneAndDelete({ _id: delTx.transferId, userId }, sOpts)
            : await Transaction.findOneAndDelete({ transferId: delTx._id, userId }, sOpts);

          const txAmount = parseFloat(delTx.amount.toString());
          const isCurrentTxSender =
            delTx.transferDirection === "out"
              ? true
              : delTx.transferDirection === "in"
                ? false
                : !delTx.description.startsWith("Transfer from:");

          if (linkedTx) {
            const senderTx = isCurrentTxSender ? delTx : linkedTx;
            const receiverTx = isCurrentTxSender ? linkedTx : delTx;

            const sAccQ = Account.findOne({ _id: senderTx.accountId, userId });
            const rAccQ = Account.findOne({ _id: receiverTx.accountId, userId });
            if (dbSession) {
              sAccQ.session(dbSession);
              rAccQ.session(dbSession);
            }
            const [senderAccount, receiverAccount] = await Promise.all([sAccQ, rAccQ]);

            if (senderAccount) {
              const curBal = parseFloat(senderAccount.balance.toString());
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              senderAccount.balance = calculateNewBalance(curBal, txAmount, "income").toString() as any;
              await senderAccount.save(sOpts);
            }

            if (receiverAccount) {
              const curBal = parseFloat(receiverAccount.balance.toString());
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              receiverAccount.balance = calculateNewBalance(curBal, txAmount, "expense").toString() as any;
              await receiverAccount.save(sOpts);
            }
          } else {
            // Reverse at least the deleted transfer leg's account if peer leg is missing
            const legAccQ = Account.findOne({ _id: delTx.accountId, userId });
            if (dbSession) legAccQ.session(dbSession);
            const legAccount = await legAccQ;
            if (legAccount) {
              const curBal = parseFloat(legAccount.balance.toString());
              const reverseDir = isCurrentTxSender ? "income" : "expense";
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              legAccount.balance = calculateNewBalance(curBal, txAmount, reverseDir).toString() as any;
              await legAccount.save(sOpts);
            }
          }
        } else {
          const accQ = Account.findOne({ _id: delTx.accountId, userId });
          if (dbSession) accQ.session(dbSession);
          const account = await accQ;
          if (account) {
            const currentBalance = parseFloat(account.balance.toString());
            const txAmount = parseFloat(delTx.amount.toString());
            const reverseType = delTx.type === "income" ? "expense" : "income";
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            account.balance = calculateNewBalance(currentBalance, txAmount, reverseType).toString() as any;
            await account.save(sOpts);
          }
        }

        return delTx;
      },
      { requireTransactions: false }
    );

    if (transaction.attachments?.length > 0) deleteAttachments(transaction.attachments).catch(console.error);
    if (transaction.receiptPublicId) deleteImage(transaction.receiptPublicId).catch(console.error);

    revalidatePath("/dashboard/money");
    revalidatePath("/dashboard");
    return { success: true };
  } catch (error: unknown) {
    const err = error as Error;
    return { success: false, error: err.message || "Failed to delete transaction" };
  }
}

export async function updateTransactionAttachments(transactionId: string, attachments: { url: string; publicId: string; resourceType?: string; originalFilename?: string; }[]) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) throw new Error("Unauthorized");
    if (!mongoose.Types.ObjectId.isValid(transactionId)) {
      throw new Error("Invalid transaction ID");
    }
    const validatedAttachments = updateAttachmentsSchema.parse(attachments);
    await dbConnect();
    const userId = session.user.id;

    const oldTx = await Transaction.findOne({ _id: transactionId, userId });
    if (!oldTx) throw new Error("Transaction not found");

    const oldAttIds = new Set(((oldTx.attachments || []) as Array<{ publicId: string }>).map((a) => a.publicId));
    for (const att of validatedAttachments) {
      if (
        !oldAttIds.has(att.publicId) &&
        (!isValidPublicId(att.publicId) || !(await verifyPublicIdOwnership(userId, att.publicId)))
      ) {
        throw new Error("Forbidden: invalid or unowned attachment publicId");
      }
    }

    const transaction = await Transaction.findOneAndUpdate(
      { _id: transactionId, userId },
      { $set: { attachments: validatedAttachments } },
      { returnDocument: 'after' }
    );
    if (!transaction) throw new Error("Transaction not found");

    if (oldTx && transaction && oldTx.attachments) {
      interface AttachmentItem { publicId: string; url?: string; resourceType?: string; originalFilename?: string; }
      const newAttIds = new Set(((transaction.attachments as AttachmentItem[]) || []).map((a) => a.publicId));
      const removedAtts = ((oldTx.attachments as AttachmentItem[]) || []).filter((a) => !newAttIds.has(a.publicId));
      if (removedAtts.length > 0) deleteAttachments(removedAtts).catch(console.error);
    }

    revalidatePath("/dashboard/money");
    return { success: true, transaction: serializeDoc(transaction) };
  } catch (error: unknown) {
    const err = error as Error;
    return { success: false, error: err.message || "Failed to update attachments" };
  }
}
