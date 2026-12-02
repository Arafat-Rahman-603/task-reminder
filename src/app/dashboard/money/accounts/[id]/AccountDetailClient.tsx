"use client";

import { useState, useTransition, useMemo } from "react";
import {
  ArrowLeft,
  ArrowLeftRight,
  Trash2,
  Building2,
  TrendingUp,
  TrendingDown,
  Receipt,
  Briefcase,
  PlusCircle,
} from "lucide-react";
import { formatDate } from "@/lib/utils";
import Link from "next/link";
import { deleteTransaction } from "@/actions/transaction.actions";
import { useRouter } from "next/navigation";
import {
  classifyInvestmentTxKind,
  computeAccountAnalytics,
  formatMoney,
  toSafeNumber,
  type AnalyticsAccount,
  type AnalyticsTransaction,
} from "@/lib/money-analytics";
import { AccountPerformanceChart } from "@/components/money/MoneyCharts";

export default function AccountDetailClient({
  account,
  transactions: initialTransactions,
}: {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  account: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  transactions: any[];
}) {
  const router = useRouter();
  const [transactions, setTransactions] = useState(initialTransactions);
  const [pending, startTransition] = useTransition();

  const analytics = useMemo(
    () =>
      computeAccountAnalytics({
        account: {
          _id: account._id,
          name: account.name,
          type: account.type,
          currency: account.currency || "BDT",
          balance: toSafeNumber(account.balance?.$numberDecimal || account.balance),
        } as AnalyticsAccount,
        transactions: transactions as AnalyticsTransaction[],
      }),
    [account, transactions]
  );

  const isInvestment = analytics.mode === "investment";
  const balance = analytics.currentBalance;

  const handleDeleteTransaction = (id: string, e: React.MouseEvent) => {
    e.stopPropagation();
    if (!confirm("Delete this transaction?")) return;

    setTransactions((prev) => prev.filter((t) => t._id !== id));
    startTransition(async () => {
      const res = await deleteTransaction(id);
      if (!res.success) {
        alert(res.error);
        setTransactions(initialTransactions);
      } else {
        router.refresh();
      }
    });
  };

  return (
    <div
      className={`flex flex-col w-full space-y-6 pb-8 text-on-surface ${
        pending ? "opacity-80" : ""
      }`}
    >
      {/* Header Navigation */}
      <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
        <div className="flex items-center gap-3 min-w-0">
          <Link
            href="/dashboard/money"
            aria-label="Back to Money & Investments"
            className="w-9 h-9 rounded-full flex items-center justify-center bg-surface-container-high hover:bg-surface-variant transition-colors shrink-0"
          >
            <ArrowLeft className="w-[18px] h-[18px] text-on-surface-variant" />
          </Link>
          <div className="flex flex-col min-w-0">
            <span className="text-xs font-semibold uppercase tracking-wider text-stitch-primary">
              {isInvestment ? "Investment Account" : "Account Analytics"}
            </span>
            <h1 className="text-xl font-bold tracking-tight text-on-surface flex items-center gap-2 flex-wrap">
              <span className="truncate">{account.name}</span>
              <span
                className={`px-2 py-0.5 rounded-md text-[10px] font-bold tracking-widest uppercase ${
                  isInvestment
                    ? "bg-indigo-500/15 text-indigo-400"
                    : "bg-surface-variant text-on-surface-variant"
                }`}
              >
                {account.type}
              </span>
            </h1>
          </div>
        </div>

        <Link
          href={`/dashboard/money/transactions/new?accountId=${account._id}`}
          className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-stitch-primary text-on-primary text-xs font-semibold shadow-md hover:opacity-90 transition-all"
        >
          <PlusCircle className="w-4 h-4" />
          {isInvestment ? "Log Invest / Return" : "Record Transaction"}
        </Link>
      </div>

      {/* Hero Balance + Mode-Specific Summary Cards */}
      <div className="rounded-3xl bg-surface-container/75 backdrop-blur-2xl p-5 sm:p-6 shadow-xl border border-surface-container-high space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="flex items-center gap-3.5">
            <div
              className={`w-12 h-12 rounded-2xl flex items-center justify-center shadow-sm shrink-0 ${
                isInvestment
                  ? "bg-indigo-500/15 text-indigo-400"
                  : "bg-primary/10 text-stitch-primary"
              }`}
            >
              {isInvestment ? <Briefcase className="w-6 h-6" /> : <Building2 className="w-6 h-6" />}
            </div>
            <div>
              <span className="text-xs font-medium uppercase tracking-wider text-on-surface-variant">
                {isInvestment ? "Portfolio Account Value" : "Current Account Balance"}
              </span>
              <p
                className={`text-3xl sm:text-4xl font-extrabold tracking-tight ${
                  balance < 0 ? "text-rose-500" : "text-on-surface"
                }`}
              >
                {formatMoney(balance, analytics.currency)}
              </p>
            </div>
          </div>

          {isInvestment ? (
            <span
              className={`self-start sm:self-center text-xs font-bold px-3 py-1.5 rounded-full ${
                analytics.roiPercent >= 0
                  ? "bg-emerald-500/15 text-emerald-500"
                  : "bg-rose-500/15 text-rose-500"
              }`}
            >
              {analytics.roiPercent >= 0 ? "+" : ""}
              {analytics.roiPercent}% Net ROI
            </span>
          ) : (
            <span
              className={`self-start sm:self-center text-xs font-bold px-3 py-1.5 rounded-full ${
                analytics.netFlow >= 0
                  ? "bg-emerald-500/15 text-emerald-500"
                  : "bg-rose-500/15 text-rose-500"
              }`}
            >
              Net Flow: {analytics.netFlow >= 0 ? "+" : ""}
              {formatMoney(analytics.netFlow, analytics.currency)}
            </span>
          )}
        </div>

        {isInvestment ? (
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <div className="p-3.5 rounded-2xl bg-surface-container-low/80 border border-surface-container-high">
              <span className="text-[10px] font-semibold uppercase tracking-wider text-on-surface-variant">
                Capital Invested
              </span>
              <p className="text-base font-bold text-indigo-400 mt-0.5">
                {formatMoney(analytics.capitalInvested, analytics.currency)}
              </p>
            </div>
            <div className="p-3.5 rounded-2xl bg-surface-container-low/80 border border-surface-container-high">
              <span className="text-[10px] font-semibold uppercase tracking-wider text-on-surface-variant">
                Returns &amp; Dividends
              </span>
              <p className="text-base font-bold text-emerald-500 mt-0.5">
                +{formatMoney(analytics.returnsEarned, analytics.currency)}
              </p>
            </div>
            <div className="p-3.5 rounded-2xl bg-surface-container-low/80 border border-surface-container-high">
              <span className="text-[10px] font-semibold uppercase tracking-wider text-on-surface-variant">
                Withdrawals
              </span>
              <p className="text-base font-bold text-amber-500 mt-0.5">
                {formatMoney(analytics.withdrawals, analytics.currency)}
              </p>
            </div>
            <div className="p-3.5 rounded-2xl bg-surface-container-low/80 border border-surface-container-high">
              <span className="text-[10px] font-semibold uppercase tracking-wider text-on-surface-variant">
                Net Profit / Loss
              </span>
              <p
                className={`text-base font-bold mt-0.5 ${
                  analytics.netReturn >= 0 ? "text-emerald-500" : "text-rose-500"
                }`}
              >
                {analytics.netReturn >= 0 ? "+" : ""}
                {formatMoney(analytics.netReturn, analytics.currency)}
              </p>
            </div>
          </div>
        ) : (
          <div className="grid grid-cols-3 gap-3">
            <div className="p-3.5 rounded-2xl bg-surface-container-low/80 border border-surface-container-high">
              <span className="text-[10px] font-semibold uppercase tracking-wider text-on-surface-variant">
                Total Income
              </span>
              <p className="text-base font-bold text-emerald-500 mt-0.5">
                +{formatMoney(analytics.totalIncome, analytics.currency)}
              </p>
            </div>
            <div className="p-3.5 rounded-2xl bg-surface-container-low/80 border border-surface-container-high">
              <span className="text-[10px] font-semibold uppercase tracking-wider text-on-surface-variant">
                Total Expenses
              </span>
              <p className="text-base font-bold text-rose-500 mt-0.5">
                -{formatMoney(analytics.totalExpense, analytics.currency)}
              </p>
            </div>
            <div className="p-3.5 rounded-2xl bg-surface-container-low/80 border border-surface-container-high">
              <span className="text-[10px] font-semibold uppercase tracking-wider text-on-surface-variant">
                Transfers
              </span>
              <p className="text-base font-bold text-on-surface mt-0.5">
                {analytics.transferInCount} In · {analytics.transferOutCount} Out
              </p>
            </div>
          </div>
        )}
      </div>

      {/* Per-Account Interactive Graphs */}
      <AccountPerformanceChart accountName={account.name} analytics={analytics} />

      {/* Account Ledger */}
      <div className="flex flex-col space-y-3">
        <div className="flex items-center justify-between px-1">
          <h2 className="text-sm font-bold text-on-surface">
            {isInvestment ? "Investment Activity Ledger" : "Transaction History"}
          </h2>
          <span className="text-xs font-medium text-on-surface-variant">
            {transactions.length} entries
          </span>
        </div>

        <div className="space-y-2">
          {transactions.length === 0 ? (
            <div className="py-10 text-center rounded-2xl bg-surface-container/40 border border-dashed border-surface-container-high">
              <Receipt className="w-10 h-10 text-on-surface-variant opacity-40 mx-auto mb-2" />
              <p className="text-sm font-medium text-on-surface-variant">
                No entries recorded in this account yet
              </p>
              <Link
                href={`/dashboard/money/transactions/new?accountId=${account._id}`}
                className="text-xs text-stitch-primary font-medium hover:underline mt-2 inline-block"
              >
                {isInvestment ? "Log first investment activity" : "Record your first transaction"}
              </Link>
            </div>
          ) : (
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            transactions.map((t: any) => {
              const amount = toSafeNumber(
                typeof t.amount === "object" && t.amount?.$numberDecimal
                  ? t.amount.$numberDecimal
                  : t.amount
              );

              let sign = "-";
              let badge = t.type;
              let colorClass = "text-rose-500";
              let iconBg = "bg-rose-500/15 text-rose-500";

              if (t.type === "transfer") {
                const isIncoming = (t.description || "").startsWith("Transfer from:");
                sign = isIncoming ? "+" : "-";
                badge = isIncoming ? "Transfer In" : "Transfer Out";
                colorClass = "text-on-surface";
                iconBg = "bg-surface-container-high text-on-surface-variant";
              } else if (isInvestment) {
                const kind = classifyInvestmentTxKind(t as AnalyticsTransaction);
                if (kind === "return") {
                  sign = "+";
                  badge = "Return / Profit";
                  colorClass = "text-emerald-500";
                  iconBg = "bg-emerald-500/15 text-emerald-500";
                } else if (kind === "deposit") {
                  sign = "+";
                  badge = "Capital Invested";
                  colorClass = "text-indigo-400";
                  iconBg = "bg-indigo-500/15 text-indigo-400";
                } else if (kind === "loss") {
                  sign = "-";
                  badge = "Fee / Loss";
                  colorClass = "text-rose-500";
                  iconBg = "bg-rose-500/15 text-rose-500";
                } else {
                  sign = "-";
                  badge = "Withdrawal";
                  colorClass = "text-amber-500";
                  iconBg = "bg-amber-500/15 text-amber-500";
                }
              } else if (t.type === "income") {
                sign = "+";
                badge = "Income";
                colorClass = "text-emerald-500";
                iconBg = "bg-emerald-500/15 text-emerald-500";
              }

              return (
                <div
                  key={t._id}
                  className="group flex items-center justify-between p-3.5 rounded-2xl bg-surface-container/60 hover:bg-surface-container-high/80 backdrop-blur-xl transition-all shadow-sm border border-transparent hover:border-surface-container-high"
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <div
                      className={`w-10 h-10 rounded-xl flex-shrink-0 flex items-center justify-center ${iconBg}`}
                    >
                      {t.type === "transfer" ? (
                        <ArrowLeftRight className="w-[18px] h-[18px]" />
                      ) : isInvestment ? (
                        <Briefcase className="w-[18px] h-[18px]" />
                      ) : sign === "+" ? (
                        <TrendingUp className="w-[18px] h-[18px]" />
                      ) : (
                        <TrendingDown className="w-[18px] h-[18px]" />
                      )}
                    </div>
                    <div className="flex flex-col min-w-0">
                      <span className="text-xs font-semibold text-on-surface truncate">
                        {t.description}
                      </span>
                      <span className="text-[10px] font-medium text-on-surface-variant">
                        {formatDate(new Date(t.date))}
                      </span>
                    </div>
                  </div>
                  <div className="text-right flex-shrink-0 flex items-center gap-2 pl-2">
                    <div className="flex flex-col items-end text-right">
                      <span className={`text-sm font-bold ${colorClass}`}>
                        {sign}
                        {formatMoney(amount, t.currency || account.currency)}
                      </span>
                      <span className={`text-[10px] px-1.5 py-0.5 rounded font-medium ${iconBg}`}>
                        {badge}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={(e) => handleDeleteTransaction(t._id, e)}
                      aria-label="Delete transaction"
                      className="w-8 h-8 rounded-lg flex items-center justify-center text-on-surface-variant hover:text-error hover:bg-error/10 transition-colors opacity-80 sm:opacity-0 sm:group-hover:opacity-100"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
