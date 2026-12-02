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

  const metricsGrid = isInvestment
    ? [
        {
          label: "Capital Invested",
          val: formatMoney(analytics.capitalInvested, analytics.currency),
          cls: "text-indigo-400",
        },
        {
          label: "Returns & Dividends",
          val: `+${formatMoney(analytics.returnsEarned, analytics.currency)}`,
          cls: "text-emerald-500",
        },
        {
          label: "Withdrawals",
          val: formatMoney(analytics.withdrawals, analytics.currency),
          cls: "text-amber-500",
        },
        {
          label: "Net Profit / Loss",
          val: `${analytics.netReturn >= 0 ? "+" : ""}${formatMoney(analytics.netReturn, analytics.currency)}`,
          cls: analytics.netReturn >= 0 ? "text-emerald-500" : "text-rose-500",
        },
      ]
    : [
        {
          label: "Total Income",
          val: `+${formatMoney(analytics.totalIncome, analytics.currency)}`,
          cls: "text-emerald-500",
        },
        {
          label: "Total Expenses",
          val: `-${formatMoney(analytics.totalExpense, analytics.currency)}`,
          cls: "text-rose-500",
        },
        {
          label: "Transfers",
          val: `${analytics.transferInCount} In · ${analytics.transferOutCount} Out`,
          cls: "text-on-surface",
        },
      ];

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
            className="w-10 h-10 rounded-full flex items-center justify-center bg-surface-container-high hover:bg-surface-variant transition-colors shrink-0"
          >
            <ArrowLeft className="w-[18px] h-[18px] text-on-surface-variant" />
          </Link>
          <div className="flex flex-col min-w-0">
            <span className="text-xs font-semibold uppercase tracking-[0.16em] text-stitch-primary">
              {isInvestment ? "Investment Account" : "Account Analytics"}
            </span>
            <h1 className="text-xl sm:text-2xl font-extrabold tracking-tight text-on-surface flex items-center gap-2 flex-wrap">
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
          className="inline-flex items-center gap-1.5 min-h-10 px-4 rounded-xl bg-stitch-primary text-on-primary text-xs font-semibold shadow-lg shadow-stitch-primary/20 hover:brightness-110 transition-all"
        >
          <PlusCircle className="w-4 h-4" />
          {isInvestment ? "Log Invest / Return" : "Record Transaction"}
        </Link>
      </div>

      {/* Hero Balance + Mode-Specific Summary Cards */}
      <section className="money-rise money-mesh relative overflow-hidden rounded-3xl p-5 sm:p-7 shadow-xl border border-surface-container-high space-y-5">
        <div className="money-grain pointer-events-none absolute inset-0" aria-hidden="true" />
        <div className="relative flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="flex items-center gap-4 min-w-0">
            <div
              className={`w-12 h-12 rounded-2xl flex items-center justify-center shadow-sm shrink-0 ${
                isInvestment
                  ? "bg-indigo-500/15 text-indigo-400"
                  : "bg-primary/15 text-stitch-primary"
              }`}
            >
              {isInvestment ? <Briefcase className="w-6 h-6" /> : <Building2 className="w-6 h-6" />}
            </div>
            <div className="min-w-0">
              <span className="text-xs font-medium uppercase tracking-wider text-on-surface-variant">
                {isInvestment ? "Portfolio Account Value" : "Current Account Balance"}
              </span>
              <p
                className={`font-extrabold tracking-tight tabular-nums text-[clamp(1.75rem,6vw,2.75rem)] leading-tight ${
                  balance < 0 ? "text-rose-500" : "text-on-surface"
                }`}
              >
                {formatMoney(balance, analytics.currency)}
              </p>
            </div>
          </div>

          {isInvestment ? (
            <span
              className={`self-start sm:self-center text-xs font-bold px-3 py-1.5 rounded-full tabular-nums ${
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
              className={`self-start sm:self-center text-xs font-bold px-3 py-1.5 rounded-full tabular-nums ${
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

        <div
          className={`relative grid gap-3 ${
            isInvestment ? "grid-cols-2 lg:grid-cols-4" : "grid-cols-1 sm:grid-cols-3"
          }`}
        >
          {metricsGrid.map((m, i) => (
            <div
              key={m.label}
              style={{ "--i": i } as React.CSSProperties}
              className="money-rise p-3.5 rounded-2xl bg-surface-container/75 backdrop-blur border border-surface-container-high"
            >
              <span className="text-[10px] font-semibold uppercase tracking-wider text-on-surface-variant">
                {m.label}
              </span>
              <p className={`text-base font-bold tabular-nums mt-0.5 ${m.cls}`}>{m.val}</p>
            </div>
          ))}
        </div>
      </section>

      {/* Per-Account Interactive Graphs */}
      <AccountPerformanceChart accountName={account.name} analytics={analytics} />

      {/* Account Ledger */}
      <section className="flex flex-col space-y-3">
        <div className="flex items-center justify-between px-1">
          <h2 className="text-sm font-bold text-on-surface">
            {isInvestment ? "Investment Activity Ledger" : "Transaction History"}
          </h2>
          <span className="text-xs font-medium text-on-surface-variant">
            {transactions.length} entries
          </span>
        </div>

        {transactions.length === 0 ? (
          <div className="py-12 text-center rounded-2xl bg-surface-container/40 border border-dashed border-surface-container-high">
            <Receipt className="w-10 h-10 text-on-surface-variant opacity-40 mx-auto mb-2" />
            <p className="text-sm font-medium text-on-surface-variant">
              No entries recorded in this account yet
            </p>
            <Link
              href={`/dashboard/money/transactions/new?accountId=${account._id}`}
              className="text-xs text-stitch-primary font-semibold hover:underline mt-2 inline-block"
            >
              {isInvestment ? "Log first investment activity" : "Record your first transaction"}
            </Link>
          </div>
        ) : (
          <ul className="rounded-2xl border border-surface-container-high bg-surface-container/60 divide-y divide-surface-container-high overflow-hidden">
            {/* eslint-disable-next-line @typescript-eslint/no-explicit-any */}
            {transactions.map((t: any) => {
              const amount = toSafeNumber(
                typeof t.amount === "object" && t.amount?.$numberDecimal
                  ? t.amount.$numberDecimal
                  : t.amount
              );

              let sign = "−";
              let badge = t.type;
              let colorClass = "text-rose-500";
              let iconBg = "bg-rose-500/15 text-rose-500";

              if (t.type === "transfer") {
                const isIncoming = (t.description || "").startsWith("Transfer from:");
                sign = isIncoming ? "+" : "−";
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
                  sign = "−";
                  badge = "Fee / Loss";
                  colorClass = "text-rose-500";
                  iconBg = "bg-rose-500/15 text-rose-500";
                } else {
                  sign = "−";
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
                <li
                  key={t._id}
                  className="group flex items-center justify-between gap-3 px-3.5 py-3 sm:px-4 hover:bg-surface-container-high/50 transition-colors"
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
                      <span className="text-sm font-semibold text-on-surface truncate">
                        {t.description}
                      </span>
                      <span className="text-[11px] font-medium text-on-surface-variant flex items-center gap-1.5">
                        <span className={`px-1.5 py-px rounded font-medium ${iconBg}`}>{badge}</span>
                        <span>{formatDate(new Date(t.date))}</span>
                      </span>
                    </div>
                  </div>
                  <div className="text-right flex-shrink-0 flex items-center gap-1.5 pl-2">
                    <span className={`text-sm font-bold tabular-nums ${colorClass}`}>
                      {sign}
                      {formatMoney(amount, t.currency || account.currency)}
                    </span>
                    <button
                      type="button"
                      onClick={(e) => handleDeleteTransaction(t._id, e)}
                      aria-label={`Delete ${t.description}`}
                      className="w-8 h-8 rounded-lg flex items-center justify-center text-on-surface-variant hover:text-error hover:bg-error/10 transition-opacity sm:opacity-0 sm:group-hover:opacity-100 focus-visible:opacity-100"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}
