/* eslint-disable @typescript-eslint/no-explicit-any */
"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { createTransaction } from "@/actions/transaction.actions";
import {
  ArrowDownRight,
  ArrowUpRight,
  ArrowLeftRight,
  Briefcase,
  Loader2,
  Paperclip,
  TrendingUp,
} from "lucide-react";
import { AttachmentUpload } from "@/components/ui/AttachmentUpload";
import { getCurrencySymbol } from "@/lib/money-analytics";

export default function NewTransactionForm({
  accounts,
  initialAccountId,
  initialMode,
}: {
  accounts: any[];
  initialAccountId?: string;
  initialMode?: string;
}) {
  const router = useRouter();
  const defaultAccountId =
    initialAccountId && accounts.some((a) => a._id === initialAccountId)
      ? initialAccountId
      : accounts[0]?._id || "";

  const [selectedAccountId, setSelectedAccountId] = useState(defaultAccountId);
  const [toAccountId, setToAccountId] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [txType, setTxType] = useState<"expense" | "income" | "transfer">(
    initialMode === "transfer"
      ? "transfer"
      : initialMode === "income"
      ? "income"
      : "expense"
  );
  const [investmentAction, setInvestmentAction] = useState<
    "deposit" | "return" | "withdraw" | "loss"
  >("deposit");
  const [attachments, setAttachments] = useState<any[]>([]);

  const selectedAccount = accounts.find((a) => a._id === selectedAccountId);
  const isInvestmentAccount = selectedAccount?.type === "investment";
  const currencySymbol = getCurrencySymbol(selectedAccount?.currency);

  const handleSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setLoading(true);
    setError("");

    const formData = new FormData(e.currentTarget);
    const amount = parseFloat(formData.get("amount") as string);
    const date = formData.get("date") as string;
    const description = formData.get("description") as string;

    if (isNaN(amount) || amount <= 0) {
      setError("Please enter a valid amount greater than 0");
      setLoading(false);
      return;
    }

    if (!selectedAccountId) {
      setError("Please select an account");
      setLoading(false);
      return;
    }

    if (txType === "transfer" && (!toAccountId || toAccountId === selectedAccountId)) {
      setError("Please select a different destination account for the transfer");
      setLoading(false);
      return;
    }

    const resolvedType: "income" | "expense" | "transfer" =
      txType === "transfer"
        ? "transfer"
        : isInvestmentAccount
        ? investmentAction === "deposit" || investmentAction === "return"
          ? "income"
          : "expense"
        : txType;

    const res = await createTransaction({
      amount,
      currency: selectedAccount?.currency || "BDT",
      date,
      accountId: selectedAccountId,
      toAccountId: txType === "transfer" ? toAccountId : undefined,
      description,
      type: resolvedType,
      ...(isInvestmentAccount && txType !== "transfer" ? { investmentAction } : {}),
      attachments: attachments.length > 0 ? attachments : undefined,
    });

    if (res.success) {
      setLoading(false);
      router.refresh();
      router.push(
        initialAccountId
          ? `/dashboard/money/accounts/${initialAccountId}`
          : "/dashboard/money"
      );
    } else {
      setError(res.error || "Failed to record entry");
      setLoading(false);
    }
  };

  const today = new Date().toISOString().split("T")[0];

  return (
    <form onSubmit={handleSubmit} className="flex flex-col gap-5">
      {error && (
        <div
          role="alert"
          className="p-3 text-sm font-medium text-rose-500 bg-rose-500/10 border border-rose-500/20 rounded-xl text-center"
        >
          {error}
        </div>
      )}

      {/* Account Selection first so mode adapts immediately */}
      <div className="flex flex-col gap-1.5">
        <label htmlFor="accountId" className="text-xs font-medium text-on-surface-variant">
          {txType === "transfer" ? "From Account" : "Account"}
        </label>
        {accounts.length === 0 ? (
          <div className="p-3 rounded-xl bg-surface-container-high/60 text-xs text-on-surface-variant text-center">
            No accounts found.{" "}
            <Link href="/dashboard/money/accounts/new" className="text-stitch-primary underline">
              Add one first
            </Link>
          </div>
        ) : (
          <select
            id="accountId"
            name="accountId"
            required
            value={selectedAccountId}
            onChange={(e) => setSelectedAccountId(e.target.value)}
            className="w-full h-12 px-3.5 rounded-xl bg-surface-container-high/60 text-on-surface text-sm focus:outline-none focus:bg-surface-container-high transition-all"
          >
            <option value="">Select account...</option>
            {accounts.map((acc: any) => (
              <option key={acc._id} value={acc._id}>
                {acc.name} ({acc.type})
              </option>
            ))}
          </select>
        )}
      </div>

      {/* Mode Selection: adapts cleanly for Investment Accounts vs Spending Accounts */}
      {isInvestmentAccount ? (
        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between">
            <label className="text-xs font-medium text-on-surface-variant uppercase tracking-wider">
              Investment Action
            </label>
            <span className="text-[10px] px-2 py-0.5 rounded-full bg-indigo-500/15 text-indigo-400 font-semibold">
              Won&apos;t count as household expense
            </span>
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
            <button
              type="button"
              onClick={() => {
                setTxType("income");
                setInvestmentAction("deposit");
              }}
              className={`flex items-center justify-center gap-1.5 p-3 rounded-xl border-2 text-xs font-semibold transition-all ${
                txType !== "transfer" && investmentAction === "deposit"
                  ? "border-indigo-500 bg-indigo-500/15 text-indigo-400"
                  : "border-surface-container-high bg-surface-container/60 text-on-surface-variant"
              }`}
            >
              <Briefcase className="w-4 h-4 shrink-0" />
              Invest / Deposit
            </button>
            <button
              type="button"
              onClick={() => {
                setTxType("income");
                setInvestmentAction("return");
              }}
              className={`flex items-center justify-center gap-1.5 p-3 rounded-xl border-2 text-xs font-semibold transition-all ${
                txType !== "transfer" && investmentAction === "return"
                  ? "border-emerald-500 bg-emerald-500/15 text-emerald-500"
                  : "border-surface-container-high bg-surface-container/60 text-on-surface-variant"
              }`}
            >
              <TrendingUp className="w-4 h-4 shrink-0" />
              Return / Profit
            </button>
            <button
              type="button"
              onClick={() => {
                setTxType("expense");
                setInvestmentAction("withdraw");
              }}
              className={`flex items-center justify-center gap-1.5 p-3 rounded-xl border-2 text-xs font-semibold transition-all ${
                txType !== "transfer" && investmentAction === "withdraw"
                  ? "border-amber-500 bg-amber-500/15 text-amber-500"
                  : "border-surface-container-high bg-surface-container/60 text-on-surface-variant"
              }`}
            >
              <ArrowDownRight className="w-4 h-4 shrink-0" />
              Withdraw
            </button>
            <button
              type="button"
              onClick={() => {
                setTxType("expense");
                setInvestmentAction("loss");
              }}
              className={`flex items-center justify-center gap-1.5 p-3 rounded-xl border-2 text-xs font-semibold transition-all ${
                txType !== "transfer" && investmentAction === "loss"
                  ? "border-rose-500 bg-rose-500/15 text-rose-500"
                  : "border-surface-container-high bg-surface-container/60 text-on-surface-variant"
              }`}
            >
              <ArrowDownRight className="w-4 h-4 shrink-0" />
              Fee / Loss
            </button>
            {accounts.length > 1 && (
              <button
                type="button"
                onClick={() => setTxType("transfer")}
                className={`flex items-center justify-center gap-1.5 p-3 rounded-xl border-2 text-xs font-semibold transition-all col-span-2 sm:col-span-2 ${
                  txType === "transfer"
                    ? "border-stitch-primary bg-primary/10 text-stitch-primary"
                    : "border-surface-container-high bg-surface-container/60 text-on-surface-variant"
                }`}
              >
                <ArrowLeftRight className="w-4 h-4 shrink-0" />
                Transfer to Another Account
              </button>
            )}
          </div>
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          <label className="text-xs font-medium text-on-surface-variant uppercase tracking-wider">
            Transaction Type
          </label>
          <div className={`grid ${accounts.length > 1 ? "grid-cols-3" : "grid-cols-2"} gap-2`}>
            <button
              type="button"
              onClick={() => setTxType("expense")}
              className={`flex items-center justify-center gap-2 p-3 rounded-xl border-2 transition-all font-medium text-sm ${
                txType === "expense"
                  ? "border-error bg-error/10 text-error"
                  : "border-surface-container-high bg-surface-container/60 text-on-surface-variant hover:border-error/50"
              }`}
            >
              <ArrowDownRight className="w-4 h-4 shrink-0" />
              Expense
            </button>
            <button
              type="button"
              onClick={() => setTxType("income")}
              className={`flex items-center justify-center gap-2 p-3 rounded-xl border-2 transition-all font-medium text-sm ${
                txType === "income"
                  ? "border-stitch-primary bg-primary/10 text-stitch-primary"
                  : "border-surface-container-high bg-surface-container/60 text-on-surface-variant hover:border-primary/50"
              }`}
            >
              <ArrowUpRight className="w-4 h-4 shrink-0" />
              Income
            </button>
            {accounts.length > 1 && (
              <button
                type="button"
                onClick={() => setTxType("transfer")}
                className={`flex items-center justify-center gap-2 p-3 rounded-xl border-2 transition-all font-medium text-sm ${
                  txType === "transfer"
                    ? "border-indigo-500 bg-indigo-500/10 text-indigo-400"
                    : "border-surface-container-high bg-surface-container/60 text-on-surface-variant hover:border-indigo-500/50"
                }`}
              >
                <ArrowLeftRight className="w-4 h-4 shrink-0" />
                Transfer
              </button>
            )}
          </div>
        </div>
      )}

      {/* Destination Account for Transfers */}
      {txType === "transfer" && (
        <div className="flex flex-col gap-1.5">
          <label htmlFor="toAccountId" className="text-xs font-medium text-on-surface-variant">
            To Destination Account
          </label>
          <select
            id="toAccountId"
            value={toAccountId}
            onChange={(e) => setToAccountId(e.target.value)}
            required
            className="w-full h-12 px-3.5 rounded-xl bg-surface-container-high/60 text-on-surface text-sm focus:outline-none focus:bg-surface-container-high transition-all"
          >
            <option value="">Select destination account...</option>
            {accounts
              .filter((acc) => acc._id !== selectedAccountId)
              .map((acc: any) => (
                <option key={acc._id} value={acc._id}>
                  {acc.name} ({acc.type})
                </option>
              ))}
          </select>
        </div>
      )}

      {/* Amount */}
      <div className="flex flex-col gap-1.5">
        <label htmlFor="amount" className="text-xs font-medium text-on-surface-variant">
          Amount ({selectedAccount?.currency || "BDT"})
        </label>
        <div className="relative">
          <span className="absolute left-3.5 top-1/2 -translate-y-1/2 text-on-surface-variant font-medium text-sm">
            {currencySymbol}
          </span>
          <input
            id="amount"
            name="amount"
            type="number"
            step="0.01"
            min="0.01"
            required
            placeholder="0.00"
            className="w-full h-12 pl-9 pr-4 rounded-xl bg-surface-container-high/60 text-on-surface placeholder:text-on-surface-variant/40 text-sm focus:outline-none focus:bg-surface-container-high transition-all"
          />
        </div>
      </div>

      {/* Description */}
      <div className="flex flex-col gap-1.5">
        <label htmlFor="description" className="text-xs font-medium text-on-surface-variant">
          Description
        </label>
        <input
          id="description"
          name="description"
          type="text"
          required
          placeholder={
            txType === "transfer"
              ? "e.g. Monthly SIP transfer to brokerage"
              : isInvestmentAccount
              ? investmentAction === "return"
                ? "e.g. Quarterly Dividend, Stock profit"
                : investmentAction === "deposit"
                ? "e.g. DPS deposit, ETF top-up"
                : "e.g. Profit booking withdrawal, Brokerage fee"
              : txType === "income"
              ? "e.g. Freelance payment, Salary..."
              : "e.g. Groceries, Rent, Utilities..."
          }
          className="w-full h-12 px-3.5 rounded-xl bg-surface-container-high/60 text-on-surface placeholder:text-on-surface-variant/40 text-sm focus:outline-none focus:bg-surface-container-high transition-all"
        />
      </div>

      {/* Date */}
      <div className="flex flex-col gap-1.5">
        <label htmlFor="date" className="text-xs font-medium text-on-surface-variant">
          Date
        </label>
        <input
          id="date"
          name="date"
          type="date"
          required
          defaultValue={today}
          className="w-full h-12 px-3.5 rounded-xl bg-surface-container-high/60 text-on-surface text-sm focus:outline-none focus:bg-surface-container-high transition-all"
        />
      </div>

      {/* Attachments Upload */}
      {txType !== "transfer" && (
        <div className="flex flex-col gap-1.5">
          <label className="text-xs font-medium text-on-surface-variant flex items-center gap-1.5">
            <Paperclip className="w-3.5 h-3.5" /> Attachments (Receipts, Statements)
          </label>
          <AttachmentUpload
            multiple
            folder="manageo/receipts"
            attachments={attachments}
            onChange={setAttachments}
            label="Upload receipt or document"
          />
        </div>
      )}

      {/* Submit */}
      <button
        type="submit"
        disabled={loading || accounts.length === 0}
        className="w-full h-12 rounded-xl bg-stitch-primary text-on-primary font-semibold text-sm flex items-center justify-center gap-2 shadow-lg shadow-primary/20 active:scale-[0.98] transition-transform disabled:opacity-60 disabled:pointer-events-none mt-1"
      >
        {loading ? (
          <>
            <Loader2 className="w-4 h-4 animate-spin" /> Recording...
          </>
        ) : txType === "transfer" ? (
          "Record Transfer"
        ) : isInvestmentAccount ? (
          investmentAction === "deposit"
            ? "Record Capital Invested"
            : investmentAction === "return"
            ? "Record Return / Dividend"
            : investmentAction === "withdraw"
            ? "Record Withdrawal"
            : "Record Fee / Loss"
        ) : (
          `Record ${txType === "income" ? "Income" : "Expense"}`
        )}
      </button>
    </form>
  );
}
