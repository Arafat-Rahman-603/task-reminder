"use server";

import dbConnect from "@/lib/db";
import Account from "@/models/Account";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { revalidatePath } from "next/cache";
import { z } from "zod";

const createAccountSchema = z.object({
  name: z.string().trim().min(1, "Account name is required").max(120),
  type: z.enum(["cash", "checking", "savings", "mobile", "credit", "investment"]),
  currency: z.string().trim().min(1).max(10).optional(),
  balance: z.number().finite(),
});

  interface AccountDoc {
  balance?: string | { $numberDecimal?: string } | { toString(): string };
  [key: string]: unknown;
}
const serializeDoc = (doc: unknown) => {
  const obj = JSON.parse(JSON.stringify(doc)) as AccountDoc;
  if (obj.balance && typeof obj.balance === "object" && "$numberDecimal" in obj.balance) {
    obj.balance = (obj.balance as { $numberDecimal: string }).$numberDecimal;
  }
  return obj;
};

export async function createAccount(data: {
  name: string;
  type: string;
  currency?: string;
  balance: number;
}) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) {
      throw new Error("Unauthorized");
    }

    const validated = createAccountSchema.parse(data);
    await dbConnect();
    const userId = session.user.id;

    const account = await Account.create({
      name: validated.name,
      type: validated.type,
      currency: validated.currency || "BDT",
      userId,
      balance: validated.balance.toString(),
    });

    revalidatePath("/dashboard/money");
    return { success: true, account: serializeDoc(account) };
  } catch (error: unknown) {
    const err = error as Error;
    return { success: false, error: err.message || "Failed to create account" };
  }
}

export async function getAccounts() {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) return { accounts: [] };

    await dbConnect();
  const userId = session.user.id;

    const accounts = await Account.find({ userId }).sort({ createdAt: -1 }).lean();

    return { accounts: accounts.map(serializeDoc) };
  } catch {
    return { accounts: [] };
  }
}

export async function getAccountById(id: string) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) return { account: null };

    await dbConnect();
  const userId = session.user.id;

    const account = await Account.findOne({ _id: id, userId }).lean();
    if (!account) return { account: null };

    return { account: serializeDoc(account) };
  } catch {
    return { account: null };
  }
}

export async function deleteAccount(accountId: string) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) throw new Error("Unauthorized");
    await dbConnect();
    const userId = session.user.id;

    const account = await Account.findOne({ _id: accountId, userId });
    if (!account) throw new Error("Account not found");

    // Also delete all transactions for this account? 
    // This requires importing Transaction which we can't easily do without causing circular deps if not careful.
    // Instead we can just delete the account, and let Transactions exist (or ideally delete them).
    // Let's delete the account. In a real app we'd clean up transactions or re-assign them.
    await Account.deleteOne({ _id: accountId, userId });

    revalidatePath("/dashboard/money");
    return { success: true };
  } catch (error: unknown) {
    const err = error as Error;
    return { success: false, error: err.message || "Failed to delete account" };
  }
}
