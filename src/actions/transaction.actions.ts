"use server";

import dbConnect from "@/lib/db";
import Transaction from "@/models/Transaction";
import Account from "@/models/Account";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { revalidatePath } from "next/cache";
import { calculateNewBalance, toCents, toDecimal } from "@/lib/finance";
import { z } from "zod";
import { deleteAttachments, deleteImage } from "./cloudinary.actions";
import { checkAccountLowBalance } from "./financialReminder.actions";

const createTransactionSchema = z.object({
  amount: z.number().positive("Amount must be positive"),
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
    await dbConnect();
    const userId = session.user.id;

    // Validate source account belongs to user
    const account = await Account.findOne({ _id: validated.accountId, userId });
    if (!account) {
      throw new Error("Account not found or access denied");
    }

    const currentBalance = parseFloat(account.balance.toString());

    if (validated.type === "transfer") {
      // Transfer: requires toAccountId
      if (!validated.toAccountId) {
        throw new Error("toAccountId is required for transfer");
      }
      if (validated.toAccountId === validated.accountId) {
        throw new Error("Source and destination accounts must be different");
      }
      const toAccount = await Account.findOne({ _id: validated.toAccountId, userId });
      if (!toAccount) {
        throw new Error("Destination account not found or access denied");
      }

      const toBalance = parseFloat(toAccount.balance.toString());

      // Deduct from source
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      account.balance = calculateNewBalance(currentBalance, validated.amount, "expense").toString() as any;
      // Add to destination
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      toAccount.balance = calculateNewBalance(toBalance, validated.amount, "income").toString() as any;

      // Create two linked transaction records
      const [txOut] = await Promise.all([
        Transaction.create({
          userId,
          amount: validated.amount.toString(),
          currency: validated.currency || account.currency,
          date: new Date(validated.date),
          accountId: validated.accountId,
          toAccountId: validated.toAccountId,
          categoryId: validated.categoryId,
          description: validated.description,
          type: "transfer",
          tags: validated.tags || [],
        }),
      ]);
      const txIn = await Transaction.create({
        userId,
        amount: validated.amount.toString(),
        currency: validated.currency || toAccount.currency,
        date: new Date(validated.date),
        accountId: validated.toAccountId,
        toAccountId: validated.accountId,
        description: `Transfer from: ${validated.description}`,
        type: "transfer",
        transferId: txOut._id,
        tags: validated.tags || [],
      });
      // Link them
      txOut.transferId = txIn._id;
      await Promise.all([account.save(), toAccount.save(), txOut.save()]);

      // Low balance check on sender account
      await checkAccountLowBalance(userId, account._id.toString(), parseFloat(account.balance.toString()));

      revalidatePath("/dashboard/money");
      revalidatePath(`/dashboard/money/accounts/${validated.accountId}`);
      revalidatePath(`/dashboard/money/accounts/${validated.toAccountId}`);
      revalidatePath("/dashboard");
      return { success: true, transaction: serializeDoc(txOut) };
    }

    // Normalize investmentAction for investment accounts so balance math aligns
    let resolvedType: "income" | "expense" = validated.type as "income" | "expense";
    let resolvedInvestmentAction = validated.investmentAction;
    if (account.type === "investment") {
      if (resolvedInvestmentAction === "deposit" || resolvedInvestmentAction === "return") {
        resolvedType = "income";
      } else if (resolvedInvestmentAction === "withdraw" || resolvedInvestmentAction === "loss") {
        resolvedType = "expense";
      } else {
        resolvedInvestmentAction = resolvedType === "income" ? "deposit" : "withdraw";
      }
    }

    // Income or Expense
    const newBalance = calculateNewBalance(currentBalance, validated.amount, resolvedType);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    account.balance = newBalance.toString() as any;

    const transaction = await Transaction.create({
      userId,
      amount: validated.amount.toString(),
      currency: validated.currency || account.currency,
      date: new Date(validated.date),
      accountId: validated.accountId,
      categoryId: validated.categoryId,
      description: validated.description,
      type: resolvedType,
      ...(resolvedInvestmentAction ? { investmentAction: resolvedInvestmentAction } : {}),
      ...(validated.tags ? { tags: validated.tags } : {}),
      receiptUrl: validated.receiptUrl,
      receiptPublicId: validated.receiptPublicId,
      attachments: validated.attachments,
    });

    await account.save();

    if (resolvedType === "expense") {
      await checkAccountLowBalance(userId, account._id.toString(), newBalance);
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
  newValue: z.number().min(0, "Current value cannot be negative"),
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
    await dbConnect();
    const userId = session.user.id;

    const transaction = await Transaction.findOne({ _id: transactionId, userId });
    if (!transaction) throw new Error("Transaction not found");

    if (transaction.type === "transfer") {
      let linkedTx = null;
      if (transaction.transferId) {
        linkedTx = await Transaction.findOne({ _id: transaction.transferId, userId });
      } else {
        linkedTx = await Transaction.findOne({ transferId: transaction._id, userId });
      }

      const txAmount = parseFloat(transaction.amount.toString());

      if (linkedTx) {
        const isCurrentTxSender = !transaction.description.startsWith("Transfer from:");
        const senderTx = isCurrentTxSender ? transaction : linkedTx;
        const receiverTx = isCurrentTxSender ? linkedTx : transaction;

        const senderAccount = await Account.findOne({ _id: senderTx.accountId, userId });
        const receiverAccount = await Account.findOne({ _id: receiverTx.accountId, userId });

        if (senderAccount) {
          const curBal = parseFloat(senderAccount.balance.toString());
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          senderAccount.balance = calculateNewBalance(curBal, txAmount, "income").toString() as any;
          await senderAccount.save();
        }

        if (receiverAccount) {
          const curBal = parseFloat(receiverAccount.balance.toString());
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          receiverAccount.balance = calculateNewBalance(curBal, txAmount, "expense").toString() as any;
          await receiverAccount.save();
        }

        await Transaction.deleteOne({ _id: linkedTx._id, userId });
      }
    } else {
      const account = await Account.findOne({ _id: transaction.accountId, userId });
      if (account) {
        const currentBalance = parseFloat(account.balance.toString());
        const txAmount = parseFloat(transaction.amount.toString());
        const reverseType = transaction.type === "income" ? "expense" : "income";
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        account.balance = calculateNewBalance(currentBalance, txAmount, reverseType).toString() as any;
        await account.save();
      }
    }

    await Transaction.deleteOne({ _id: transactionId, userId });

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
    await dbConnect();
    const userId = session.user.id;

    const oldTx = await Transaction.findOne({ _id: transactionId, userId });

    const transaction = await Transaction.findOneAndUpdate(
      { _id: transactionId, userId },
      { $set: { attachments } },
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
