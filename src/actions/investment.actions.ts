"use server";

import dbConnect from "@/lib/db";
import Investment from "@/models/Investment";
import InvestmentTransaction from "@/models/InvestmentTransaction";
import Account from "@/models/Account";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { revalidatePath } from "next/cache";
import { calculateNewBalance, toCents, toDecimal } from "@/lib/finance";
import { z } from "zod";
import mongoose from "mongoose";
import { executeInTransaction } from "@/lib/db-transaction";

const ASSET_TYPES = ["Stock", "Bond", "Crypto", "Mutual Fund", "ETF", "Other"] as const;

const CreateInvestmentSchema = z.object({
  assetName: z.string().trim().min(1, "Asset name is required").max(120),
  assetType: z.enum(ASSET_TYPES).default("Stock"),
  quantity: z.number().finite().positive("Quantity must be positive").max(1_000_000_000),
  averageCost: z.number().finite().nonnegative("Unit cost cannot be negative").max(1_000_000_000_000),
  currentPrice: z.number().finite().nonnegative("Current price cannot be negative").max(1_000_000_000_000).optional(),
  currency: z.string().trim().min(1).max(10).default("BDT"),
  sourceAccountId: z.string().optional(),
  notes: z.string().max(400).optional(),
});

const UpdateInvestmentPriceSchema = z.object({
  investmentId: z.string().min(1),
  currentPrice: z.number().finite().nonnegative("Price cannot be negative").max(1_000_000_000_000),
});

const RecordInvestmentActivitySchema = z.object({
  investmentId: z.string().min(1),
  type: z.enum(["BUY", "SELL", "DIVIDEND", "FEE"]),
  quantity: z.number().finite().nonnegative().max(1_000_000_000).default(1),
  price: z.number().finite().nonnegative().max(1_000_000_000_000),
  fee: z.number().finite().nonnegative().max(1_000_000_000_000).default(0),
  date: z.string().optional(),
  notes: z.string().max(400).optional(),
  cashAccountId: z.string().optional(),
});

function parseDecimal(val: unknown): number {
  if (typeof val === "number") return Number.isFinite(val) ? val : 0;
  if (typeof val === "string") {
    const parsed = parseFloat(val);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  if (val && typeof val === "object") {
    if ("$numberDecimal" in val) {
      return parseDecimal((val as { $numberDecimal: unknown }).$numberDecimal);
    }
    if ("toString" in val && typeof val.toString === "function") {
      return parseDecimal(val.toString());
    }
  }
  return 0;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function serializeInvestment(doc: any) {
  const plain = JSON.parse(JSON.stringify(doc));
  return {
    ...plain,
    quantity: parseDecimal(plain.quantity),
    averageCost: parseDecimal(plain.averageCost),
    currentPrice: parseDecimal(plain.currentPrice),
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function serializeInvestmentTx(doc: any) {
  const plain = JSON.parse(JSON.stringify(doc));
  return {
    ...plain,
    quantity: parseDecimal(plain.quantity),
    unitPrice: parseDecimal(plain.unitPrice),
    fees: parseDecimal(plain.fees),
    amount: parseDecimal(plain.amount),
  };
}

export async function getInvestments() {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return { investments: [], investmentTransactions: [] };
    }

    await dbConnect();
    const userObjId = new mongoose.Types.ObjectId(session.user.id);

    const [investments, investmentTransactions] = await Promise.all([
      Investment.find({ userId: userObjId }).sort({ createdAt: -1 }).lean(),
      InvestmentTransaction.find({ userId: userObjId })
        .sort({ date: -1, createdAt: -1 })
        .limit(100)
        .populate("investmentId", "assetName assetType currency")
        .populate("accountId", "name type currency")
        .lean(),
    ]);

    return {
      investments: investments.map(serializeInvestment),
      investmentTransactions: investmentTransactions.map(serializeInvestmentTx),
    };
  } catch {
    return { investments: [], investmentTransactions: [] };
  }
}

export async function createInvestment(input: z.infer<typeof CreateInvestmentSchema>) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return { success: false, error: "Unauthorized" };
    }

    const parsed = CreateInvestmentSchema.safeParse(input);
    if (!parsed.success) {
      return {
        success: false,
        error: parsed.error.issues[0]?.message || "Invalid investment input",
      };
    }

    await dbConnect();
    const userId = session.user.id;
    const data = parsed.data;
    const currentPrice = data.currentPrice ?? data.averageCost;
    const totalCost = toDecimal(Math.round(data.quantity * data.averageCost * 100));

    let linkedAccountId: string | undefined;
    if (data.sourceAccountId && data.sourceAccountId.trim()) {
      if (!mongoose.Types.ObjectId.isValid(data.sourceAccountId)) {
        return { success: false, error: "Invalid source account ID" };
      }
      const accountExists = await Account.findOne({ _id: data.sourceAccountId, userId }).select("_id").lean();
      if (!accountExists) {
        return { success: false, error: "Linked source account not found or unauthorized" };
      }
      linkedAccountId = accountExists._id.toString();
    }

    const { investment } = await executeInTransaction(
      async (dbSession) => {
        const sOpts = dbSession ? { session: dbSession } : undefined;
        if (linkedAccountId && totalCost > 0) {
          const accountQuery = Account.findOne({ _id: linkedAccountId, userId });
          if (dbSession) accountQuery.session(dbSession);
          const account = await accountQuery;
          if (!account) {
            throw new Error("Linked source account not found or unauthorized");
          }
          const curBal = parseDecimal(account.balance);
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          account.balance = calculateNewBalance(curBal, totalCost, "expense").toString() as any;
          await account.save(sOpts);
        }

        const createdArr = await Investment.create(
          [
            {
              userId,
              assetName: data.assetName,
              assetType: data.assetType,
              quantity: data.quantity.toString(),
              averageCost: data.averageCost.toString(),
              currentPrice: currentPrice.toString(),
              currency: data.currency,
            },
          ],
          sOpts
        );
        const createdInv = createdArr[0];

        await InvestmentTransaction.create(
          [
            {
              userId,
              investmentId: createdInv._id,
              ...(linkedAccountId ? { accountId: linkedAccountId } : {}),
              type: "BUY",
              quantity: data.quantity.toString(),
              unitPrice: data.averageCost.toString(),
              fees: "0",
              amount: totalCost.toString(),
              currency: data.currency,
              date: new Date(),
              notes: data.notes || "Initial holding position",
            },
          ],
          sOpts
        );

        return { investment: createdInv };
      },
      { requireTransactions: false }
    );

    revalidatePath("/dashboard/money");
    revalidatePath("/dashboard");
    return { success: true, investment: serializeInvestment(investment) };
  } catch (err: unknown) {
    return {
      success: false,
      error: err instanceof Error ? err.message : "Failed to add holding",
    };
  }
}

export async function updateInvestmentPrice(input: z.infer<typeof UpdateInvestmentPriceSchema>) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return { success: false, error: "Unauthorized" };
    }

    const parsed = UpdateInvestmentPriceSchema.safeParse(input);
    if (!parsed.success || !mongoose.Types.ObjectId.isValid(parsed.data.investmentId)) {
      return { success: false, error: "Invalid price update input" };
    }

    await dbConnect();
    const updated = await Investment.findOneAndUpdate(
      { _id: parsed.data.investmentId, userId: session.user.id },
      { $set: { currentPrice: parsed.data.currentPrice.toString() } },
      { returnDocument: "after" }
    ).lean();

    if (!updated) {
      return { success: false, error: "Holding not found" };
    }

    revalidatePath("/dashboard/money");
    revalidatePath("/dashboard");
    return { success: true, investment: serializeInvestment(updated) };
  } catch (err: unknown) {
    return {
      success: false,
      error: err instanceof Error ? err.message : "Failed to update price",
    };
  }
}

export async function recordInvestmentActivity(
  input: z.infer<typeof RecordInvestmentActivitySchema>
) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return { success: false, error: "Unauthorized" };
    }

    const parsed = RecordInvestmentActivitySchema.safeParse(input);
    if (!parsed.success || !mongoose.Types.ObjectId.isValid(parsed.data.investmentId)) {
      return {
        success: false,
        error: parsed.error?.issues?.[0]?.message || "Invalid investment activity payload",
      };
    }

    await dbConnect();
    const userId = session.user.id;
    const data = parsed.data;
    const holding = await Investment.findOne({ _id: data.investmentId, userId });
    if (!holding) {
      return { success: false, error: "Holding not found" };
    }

    const prevQty = parseDecimal(holding.quantity);
    const prevAvgCost = parseDecimal(holding.averageCost);
    const fee = data.fee || 0;
    let totalAmount = 0;

    if (data.type === "BUY") {
      if (data.quantity <= 0) {
        return { success: false, error: "Quantity must be positive for BUY" };
      }
      const grossCents = Math.round(data.quantity * data.price * 100) + toCents(fee);
      totalAmount = toDecimal(grossCents);
      const newQty = prevQty + data.quantity;
      const totalPrevCost = prevQty * prevAvgCost;
      const newAvgCost = newQty > 0 ? (totalPrevCost + data.quantity * data.price) / newQty : data.price;

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      holding.quantity = Number(newQty.toFixed(6)).toString() as any;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      holding.averageCost = Number(newAvgCost.toFixed(4)).toString() as any;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      holding.currentPrice = data.price.toString() as any;
    } else if (data.type === "SELL") {
      if (data.quantity <= 0 || data.quantity > prevQty + 1e-8) {
        return { success: false, error: "Sell quantity exceeds current holding quantity" };
      }
      const netCents = Math.max(0, Math.round(data.quantity * data.price * 100) - toCents(fee));
      totalAmount = toDecimal(netCents);
      const newQty = Math.max(0, prevQty - data.quantity);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      holding.quantity = Number(newQty.toFixed(6)).toString() as any;
      if (data.price > 0) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        holding.currentPrice = data.price.toString() as any;
      }
    } else if (data.type === "DIVIDEND") {
      const dividendCents = Math.max(0, toCents(data.price * (data.quantity || 1)) - toCents(fee));
      totalAmount = toDecimal(dividendCents);
      if (totalAmount <= 0) {
        return { success: false, error: "Dividend amount must be positive" };
      }
    } else if (data.type === "FEE") {
      const feeCents = toCents(fee > 0 ? fee : data.price);
      totalAmount = toDecimal(feeCents);
      if (totalAmount <= 0) {
        return { success: false, error: "Fee amount must be positive" };
      }
    }

    const txDate = data.date ? new Date(data.date) : new Date();
    if (Number.isNaN(txDate.getTime())) {
      return { success: false, error: "Invalid transaction date" };
    }

    let linkedAccountId: string | undefined;
    if (data.cashAccountId && data.cashAccountId.trim()) {
      if (!mongoose.Types.ObjectId.isValid(data.cashAccountId)) {
        return { success: false, error: "Invalid cash account ID" };
      }
      const accCheck = await Account.findOne({ _id: data.cashAccountId, userId }).select("_id").lean();
      if (!accCheck) {
        return { success: false, error: "Selected account not found" };
      }
      linkedAccountId = accCheck._id.toString();
    }

    const invTx = await executeInTransaction(
      async (dbSession) => {
        const sOpts = dbSession ? { session: dbSession } : undefined;
        if (linkedAccountId) {
          const accQuery = Account.findOne({ _id: linkedAccountId, userId });
          if (dbSession) accQuery.session(dbSession);
          const account = await accQuery;
          if (!account) {
            throw new Error("Selected account not found");
          }
          const curBal = parseDecimal(account.balance);
          const balDirection = data.type === "SELL" || data.type === "DIVIDEND" ? "income" : "expense";
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          account.balance = calculateNewBalance(curBal, totalAmount, balDirection).toString() as any;
          await account.save(sOpts);
        }

        await holding.save(sOpts);

        const createdTx = await InvestmentTransaction.create(
          [
            {
              userId,
              investmentId: holding._id,
              ...(linkedAccountId ? { accountId: linkedAccountId } : {}),
              type: data.type,
              quantity: data.quantity.toString(),
              unitPrice: data.price.toString(),
              fees: fee.toString(),
              amount: totalAmount.toString(),
              currency: holding.currency || "BDT",
              date: txDate,
              notes: data.notes,
            },
          ],
          sOpts
        );
        return createdTx[0];
      },
      { requireTransactions: false }
    );

    revalidatePath("/dashboard/money");
    revalidatePath("/dashboard");
    return {
      success: true,
      investment: serializeInvestment(holding),
      transaction: serializeInvestmentTx(invTx),
    };
  } catch (err: unknown) {
    return {
      success: false,
      error: err instanceof Error ? err.message : "Failed to record investment activity",
    };
  }
}

export async function deleteInvestment(investmentId: string) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return { success: false, error: "Unauthorized" };
    }
    if (!mongoose.Types.ObjectId.isValid(investmentId)) {
      return { success: false, error: "Invalid holding ID" };
    }

    await dbConnect();
    const holding = await Investment.findOne({ _id: investmentId, userId: session.user.id });
    if (!holding) {
      return { success: false, error: "Holding not found" };
    }

    await Investment.deleteOne({ _id: investmentId, userId: session.user.id });
    await InvestmentTransaction.deleteMany({ investmentId, userId: session.user.id });

    revalidatePath("/dashboard/money");
    revalidatePath("/dashboard");
    return { success: true };
  } catch (err: unknown) {
    return {
      success: false,
      error: err instanceof Error ? err.message : "Failed to delete holding",
    };
  }
}
