"use client";

import { useState, useTransition, useMemo, useRef, useId } from "react";
import {
  ArrowRight,
  Receipt,
  PlusCircle,
  Building2,
  TrendingUp,
  TrendingDown,
  Wallet,
  LayoutList,
  Trash2,
  Image as ImageIcon,
  CalendarClock,
  Briefcase,
  ArrowLeftRight,
  Plus,
  RefreshCw,
  Check,
  X,
} from "lucide-react";
import { formatDate } from "@/lib/utils";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { deleteAccount } from "@/actions/account.actions";
import { deleteTransaction } from "@/actions/transaction.actions";
import {
  createInvestment,
  updateInvestmentPrice,
  recordInvestmentActivity,
  deleteInvestment,
} from "@/actions/investment.actions";
import { FilterSystem, FilterDefinition } from "@/components/ui/FilterSystem";
import { FilePreviewModal, type PreviewableFile } from "@/components/ui/FilePreviewModal";
import { buildAssetProxyUrl, normalizeAssetResourceType } from "@/lib/media-utils";
import {
  classifyInvestmentTxKind,
  computeMoneyOverviewMetrics,
  formatMoney,
  getCurrencySymbol,
  toSafeNumber,
  type AnalyticsAccount,
  type AnalyticsInvestment,
  type AnalyticsInvestmentTx,
  type AnalyticsTransaction,
} from "@/lib/money-analytics";
import {
  AccountsOverviewChart,
  CashflowTrendChart,
  InvestmentAllocationChart,
} from "@/components/money/MoneyCharts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type MoneyAny = any;

type MoneyTab = "overview" | "accounts" | "investments" | "transactions";
type TxScopeFilter = "all" | "cashflow" | "investments" | "transfers";

function getTxPresentation(t: MoneyAny, accounts: AnalyticsAccount[]) {
  const accountType =
    t.accountId?.type ||
    accounts.find((a) => a._id === (t.accountId?._id || t.accountId))?.type ||
    "cash";

  if (t.type === "transfer") {
    const isIncoming = (t.description || "").startsWith("Transfer from:");
    return {
      isPositive: isIncoming,
      isNeutral: true,
      badge: "Transfer",
      sign: isIncoming ? "+" : "-",
      amountClass: "text-on-surface",
      badgeClass: "bg-surface-container-high text-on-surface-variant",
      icon: "transfer" as const,
    };
  }

  if (accountType === "investment") {
    const invKind = classifyInvestmentTxKind(t as AnalyticsTransaction);
    if (invKind === "return") {
      return {
        isPositive: true,
        isNeutral: false,
        badge: "Return / Profit",
        sign: "+",
        amountClass: "text-emerald-500",
        badgeClass: "bg-emerald-500/15 text-emerald-500",
        icon: "up" as const,
      };
    }
    if (invKind === "deposit") {
      return {
        isPositive: true,
        isNeutral: false,
        badge: "Capital Invested",
        sign: "+",
        amountClass: "text-indigo-400",
        badgeClass: "bg-indigo-500/15 text-indigo-400",
        icon: "invest" as const,
      };
    }
    if (invKind === "loss") {
      return {
        isPositive: false,
        isNeutral: false,
        badge: "Fee / Loss",
        sign: "-",
        amountClass: "text-rose-500",
        badgeClass: "bg-rose-500/15 text-rose-500",
        icon: "down" as const,
      };
    }
    return {
      isPositive: false,
      isNeutral: false,
      badge: "Withdrawal",
      sign: "-",
      amountClass: "text-amber-500",
      badgeClass: "bg-amber-500/15 text-amber-500",
      icon: "down" as const,
    };
  }

  if (t.type === "income") {
    return {
      isPositive: true,
      isNeutral: false,
      badge: "Income",
      sign: "+",
      amountClass: "text-emerald-500",
      badgeClass: "bg-emerald-500/15 text-emerald-500",
      icon: "up" as const,
    };
  }

  return {
    isPositive: false,
    isNeutral: false,
    badge: "Expense",
    sign: "-",
    amountClass: "text-rose-500",
    badgeClass: "bg-rose-500/15 text-rose-500",
    icon: "down" as const,
  };
}

export default function MoneyClient({
  totalBalance: _totalBalance,
  transactions: initialTransactions,
  accounts: initialAccounts,
  investments: initialInvestments = [],
  investmentTransactions: initialInvestmentTxs = [],
}: {
  totalBalance: number;
  transactions: MoneyAny[];
  accounts: MoneyAny[];
  investments?: MoneyAny[];
  investmentTransactions?: MoneyAny[];
}) {
  const router = useRouter();
  const tabsId = useId();
  const [activeTab, setActiveTab] = useState<MoneyTab>("overview");
  const [txScopeFilter, setTxScopeFilter] = useState<TxScopeFilter>("all");
  const [filters, setFilters] = useState<Record<string, string>>({});
  const [transactions, setTransactions] = useState(initialTransactions);
  const [accounts, setAccounts] = useState(initialAccounts);
  const [investments, setInvestments] = useState<AnalyticsInvestment[]>(initialInvestments);
  const [investmentTxs] = useState<AnalyticsInvestmentTx[]>(initialInvestmentTxs);
  const [previewFile, setPreviewFile] = useState<PreviewableFile | null>(null);
  const [pending, startTransition] = useTransition();

  // Add Holding form state
  const [showAddHolding, setShowAddHolding] = useState(false);
  const [holdingName, setHoldingName] = useState("");
  const [holdingType, setHoldingType] = useState<"Stock" | "Bond" | "Crypto" | "Mutual Fund" | "ETF" | "Other">("Stock");
  const [holdingQty, setHoldingQty] = useState("1");
  const [holdingAvgCost, setHoldingAvgCost] = useState("");
  const [holdingCurPrice, setHoldingCurPrice] = useState("");
  const [holdingCurrency, setHoldingCurrency] = useState("BDT");
  const [holdingSourceAcc, setHoldingSourceAcc] = useState("");
  const [holdingError, setHoldingError] = useState("");

  // Inline Update Price or Quick Activity on a holding
  const [editingPriceId, setEditingPriceId] = useState<string | null>(null);
  const [editingPriceValue, setEditingPriceValue] = useState("");
  const [activityHoldingId, setActivityHoldingId] = useState<string | null>(null);
  const [activityType, setActivityType] = useState<"BUY" | "SELL" | "DIVIDEND" | "FEE">("BUY");
  const [activityQty, setActivityQty] = useState("1");
  const [activityPrice, setActivityPrice] = useState("");
  const [activityNotes, setActivityNotes] = useState("");

  const tabButtonRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const metrics = useMemo(
    () =>
      computeMoneyOverviewMetrics({
        accounts: accounts as AnalyticsAccount[],
        transactions: transactions as AnalyticsTransaction[],
        investments,
        investmentTransactions: investmentTxs,
      }),
    [accounts, transactions, investments, investmentTxs]
  );

  const openReceiptPreview = (t: MoneyAny, e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const firstAtt = t.attachments && t.attachments.length > 0 ? t.attachments[0] : null;
    const publicId = t.receiptPublicId || firstAtt?.publicId;
    const fallbackUrl = t.receiptUrl || firstAtt?.url || "";
    const resType = normalizeAssetResourceType(
      firstAtt?.resourceType,
      firstAtt?.originalFilename || fallbackUrl
    );
    const url = buildAssetProxyUrl(publicId, fallbackUrl, {
      resourceType: resType,
      filename: firstAtt?.originalFilename || fallbackUrl,
    });
    if (!url) return;
    setPreviewFile({
      title: firstAtt?.originalFilename || `${t.description || "Transaction"} Receipt`,
      url,
      fallbackUrl,
      originalFilename: firstAtt?.originalFilename,
      resourceType: resType,
    });
  };

  const MONEY_FILTERS: FilterDefinition[] = [
    {
      id: "type",
      label: "Transaction Type",
      type: "select",
      options: [
        { value: "income", label: "Income / Inflow" },
        { value: "expense", label: "Expense / Outflow" },
        { value: "transfer", label: "Transfer" },
      ],
    },
    {
      id: "accountId",
      label: "Account",
      type: "select",
      options: accounts.map((acc: MoneyAny) => ({ value: acc._id, label: acc.name })),
    },
    {
      id: "date",
      label: "Custom Date Range",
      type: "date-range",
    },
  ];

  const handleDeleteAccount = (id: string, e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (!confirm("Delete this account?")) return;

    setAccounts((prev) => prev.filter((a) => a._id !== id));
    startTransition(async () => {
      const res = await deleteAccount(id);
      if (!res.success) {
        alert(res.error);
        setAccounts(initialAccounts);
      } else {
        router.refresh();
      }
    });
  };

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

  const handleCreateHolding = (e: React.FormEvent) => {
    e.preventDefault();
    setHoldingError("");
    const qty = parseFloat(holdingQty);
    const avgCost = parseFloat(holdingAvgCost);
    const curPrice = holdingCurPrice.trim() ? parseFloat(holdingCurPrice) : avgCost;

    if (!holdingName.trim() || !Number.isFinite(qty) || qty <= 0 || !Number.isFinite(avgCost) || avgCost < 0) {
      setHoldingError("Enter a valid asset name, quantity, and cost.");
      return;
    }

    startTransition(async () => {
      const res = await createInvestment({
        assetName: holdingName.trim(),
        assetType: holdingType,
        quantity: qty,
        averageCost: avgCost,
        currentPrice: Number.isFinite(curPrice) ? curPrice : avgCost,
        currency: holdingCurrency,
        sourceAccountId: holdingSourceAcc || undefined,
      });
      if (!res.success) {
        setHoldingError(res.error || "Failed to add holding");
        return;
      }
      if (res.investment) {
        setInvestments((prev) => [res.investment as AnalyticsInvestment, ...prev]);
      }
      setHoldingName("");
      setHoldingQty("1");
      setHoldingAvgCost("");
      setHoldingCurPrice("");
      setHoldingSourceAcc("");
      setShowAddHolding(false);
      router.refresh();
    });
  };

  const handleSavePrice = (investmentId: string) => {
    const val = parseFloat(editingPriceValue);
    if (!Number.isFinite(val) || val < 0) return;

    startTransition(async () => {
      const res = await updateInvestmentPrice({ investmentId, currentPrice: val });
      if (res.success && res.investment) {
        setInvestments((prev) =>
          prev.map((inv) => (inv._id === investmentId ? (res.investment as AnalyticsInvestment) : inv))
        );
        setEditingPriceId(null);
        router.refresh();
      } else if (res.error) {
        alert(res.error);
      }
    });
  };

  const handleRecordHoldingActivity = (e: React.FormEvent, investmentId: string) => {
    e.preventDefault();
    const qty = parseFloat(activityQty) || 1;
    const price = parseFloat(activityPrice) || 0;
    startTransition(async () => {
      const res = await recordInvestmentActivity({
        investmentId,
        type: activityType,
        quantity: qty,
        price,
        fee: 0,
        notes: activityNotes.trim() || undefined,
      });
      if (res.success && res.investment) {
        setInvestments((prev) =>
          prev.map((inv) => (inv._id === investmentId ? (res.investment as AnalyticsInvestment) : inv))
        );
        setActivityHoldingId(null);
        setActivityPrice("");
        setActivityNotes("");
        router.refresh();
      } else if (res.error) {
        alert(res.error);
      }
    });
  };

  const handleDeleteHolding = (investmentId: string) => {
    if (!confirm("Delete this investment holding?")) return;
    setInvestments((prev) => prev.filter((i) => i._id !== investmentId));
    startTransition(async () => {
      const res = await deleteInvestment(investmentId);
      if (!res.success) {
        alert(res.error || "Failed to delete holding");
        setInvestments(initialInvestments);
      } else {
        router.refresh();
      }
    });
  };

  const filteredTransactions = useMemo(() => {
    const accountTypeMap = new Map<string, string>(
      accounts.map((a: AnalyticsAccount) => [a._id, a.type])
    );

    return transactions.filter((t: MoneyAny) => {
      const accId = typeof t.accountId === "string" ? t.accountId : t.accountId?._id;
      const accType = t.accountId?.type || accountTypeMap.get(accId) || "cash";

      if (txScopeFilter === "cashflow" && (accType === "investment" || t.type === "transfer")) {
        return false;
      }
      if (txScopeFilter === "investments" && accType !== "investment") {
        return false;
      }
      if (txScopeFilter === "transfers" && t.type !== "transfer") {
        return false;
      }

      if (filters.type && t.type !== filters.type) return false;
      if (filters.accountId && accId !== filters.accountId) return false;

      if (t.date && (filters.date_start || filters.date_end)) {
        const date = new Date(t.date);
        if (filters.date_start) {
          const start = new Date(filters.date_start);
          start.setHours(0, 0, 0, 0);
          if (date < start) return false;
        }
        if (filters.date_end) {
          const end = new Date(filters.date_end);
          end.setHours(23, 59, 59, 999);
          if (date > end) return false;
        }
      }
      return true;
    });
  }, [transactions, accounts, txScopeFilter, filters]);

  const tabItems: Array<{
    key: MoneyTab;
    label: string;
    icon: typeof Wallet;
  }> = [
    { key: "overview", label: "Overview", icon: Wallet },
    { key: "accounts", label: `Accounts (${accounts.length})`, icon: Building2 },
    {
      key: "investments",
      label: `Investments (${metrics.investmentAccounts.length + investments.length})`,
      icon: Briefcase,
    },
    { key: "transactions", label: `Transactions (${transactions.length})`, icon: LayoutList },
  ];

  const handleTabKeyDown = (e: React.KeyboardEvent, idx: number) => {
    let nextIdx: number | null = null;
    if (e.key === "ArrowRight") nextIdx = (idx + 1) % tabItems.length;
    else if (e.key === "ArrowLeft") nextIdx = (idx - 1 + tabItems.length) % tabItems.length;
    else if (e.key === "Home") nextIdx = 0;
    else if (e.key === "End") nextIdx = tabItems.length - 1;

    if (nextIdx !== null) {
      e.preventDefault();
      const target = tabItems[nextIdx];
      setActiveTab(target.key);
      tabButtonRefs.current[nextIdx]?.focus();
    }
  };

  const renderTxRow = (t: MoneyAny) => {
    const pres = getTxPresentation(t, accounts as AnalyticsAccount[]);
    const amount = toSafeNumber(
      typeof t.amount === "object" && t.amount?.$numberDecimal
        ? t.amount.$numberDecimal
        : t.amount
    );
    const currency = t.currency || t.accountId?.currency || metrics.primaryCurrency;

    return (
      <div
        key={t._id}
        className="group flex items-center justify-between p-3.5 rounded-2xl bg-surface-container/60 hover:bg-surface-container-high/80 backdrop-blur-xl transition-all shadow-sm border border-transparent hover:border-surface-container-high"
      >
        <div className="flex items-center gap-3 min-w-0">
          <div
            className={`w-10 h-10 rounded-xl flex-shrink-0 flex items-center justify-center ${pres.badgeClass}`}
          >
            {pres.icon === "transfer" ? (
              <ArrowLeftRight className="w-[18px] h-[18px]" />
            ) : pres.icon === "invest" ? (
              <Briefcase className="w-[18px] h-[18px]" />
            ) : pres.icon === "up" ? (
              <TrendingUp className="w-[18px] h-[18px]" />
            ) : (
              <TrendingDown className="w-[18px] h-[18px]" />
            )}
          </div>
          <div className="flex flex-col min-w-0">
            <span className="text-xs font-semibold text-on-surface truncate">{t.description}</span>
            <span className="text-[10px] font-medium text-on-surface-variant flex items-center gap-1.5 flex-wrap">
              <span>{t.accountId?.name || "Account"}</span>
              <span>·</span>
              <span>{formatDate(new Date(t.date))}</span>
            </span>
          </div>
        </div>
        <div className="text-right flex-shrink-0 flex items-center gap-2 pl-2">
          <div className="flex flex-col items-end text-right">
            <span className={`text-sm font-bold ${pres.amountClass}`}>
              {pres.sign}
              {formatMoney(amount, currency)}
            </span>
            <span className={`text-[10px] px-1.5 py-0.5 rounded font-medium ${pres.badgeClass}`}>
              {pres.badge}
            </span>
          </div>
          {(t.receiptUrl || (t.attachments && t.attachments.length > 0)) && (
            <button
              type="button"
              onClick={(e) => openReceiptPreview(t, e)}
              className="w-8 h-8 rounded-lg flex items-center justify-center text-stitch-primary hover:bg-primary/10 transition-colors opacity-80 sm:opacity-0 sm:group-hover:opacity-100"
              title="View Attachment"
            >
              <ImageIcon className="w-4 h-4" />
            </button>
          )}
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
  };

  return (
    <div
      className={`flex flex-col w-full space-y-5 pb-8 text-on-surface ${
        pending ? "opacity-80" : ""
      }`}
    >
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
        <div className="flex flex-col">
          <span className="text-xs font-semibold uppercase tracking-wider text-stitch-primary">
            Finance &amp; Wealth
          </span>
          <h1 className="text-xl sm:text-2xl font-bold tracking-tight text-on-surface">
            Money &amp; Investments
          </h1>
        </div>
        <div className="flex items-center gap-2">
          <FilterSystem
            filters={MONEY_FILTERS}
            appliedState={filters}
            onApply={(newFilters) => setFilters(newFilters)}
          />
          <Link
            href="/dashboard/money/transactions/new"
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-stitch-primary text-on-primary font-semibold text-xs shadow-md hover:opacity-90 transition-all active:scale-95"
          >
            <PlusCircle className="w-4 h-4" />
            <span>New Entry</span>
          </Link>
        </div>
      </div>

      {/* 4 Clear KPI Cards: Net Worth | Liquid Cash | Investments | Cashflow */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="rounded-2xl bg-surface-container/75 border border-surface-container-high p-4 shadow-md space-y-1">
          <span className="text-[11px] font-medium uppercase tracking-wider text-on-surface-variant flex items-center gap-1.5">
            <span className="w-2 h-2 rounded-full bg-stitch-primary" />
            Net Worth
          </span>
          <p className="text-2xl font-extrabold text-on-surface">
            {formatMoney(metrics.netWorth, metrics.primaryCurrency)}
          </p>
          <p className="text-[11px] text-on-surface-variant">
            Across {accounts.length} account{accounts.length !== 1 ? "s" : ""} &amp;{" "}
            {investments.length} holding{investments.length !== 1 ? "s" : ""}
          </p>
        </div>

        <div className="rounded-2xl bg-surface-container/75 border border-surface-container-high p-4 shadow-md space-y-1">
          <span className="text-[11px] font-medium uppercase tracking-wider text-on-surface-variant flex items-center gap-1.5">
            <Wallet className="w-3.5 h-3.5 text-emerald-500" />
            Liquid Cash
          </span>
          <p className="text-2xl font-extrabold text-emerald-500">
            {formatMoney(metrics.liquidCashTotal, metrics.primaryCurrency)}
          </p>
          <p className="text-[11px] text-on-surface-variant">
            Cash, Bank, Mobile &amp; Credit ({metrics.liquidAccounts.length + metrics.creditAccounts.length})
          </p>
        </div>

        <div className="rounded-2xl bg-surface-container/75 border border-surface-container-high p-4 shadow-md space-y-1">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-medium uppercase tracking-wider text-on-surface-variant flex items-center gap-1.5">
              <Briefcase className="w-3.5 h-3.5 text-indigo-400" />
              Investments
            </span>
            <span
              className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${
                metrics.investmentRoiPercent >= 0
                  ? "bg-emerald-500/15 text-emerald-500"
                  : "bg-rose-500/15 text-rose-500"
              }`}
            >
              {metrics.investmentRoiPercent >= 0 ? "+" : ""}
              {metrics.investmentRoiPercent}% ROI
            </span>
          </div>
          <p className="text-2xl font-extrabold text-indigo-400">
            {formatMoney(metrics.totalPortfolioValue, metrics.primaryCurrency)}
          </p>
          <p className="text-[11px] text-on-surface-variant">
            Returns: {formatMoney(metrics.totalInvestmentNetReturn, metrics.primaryCurrency)}
          </p>
        </div>

        <div className="rounded-2xl bg-surface-container/75 border border-surface-container-high p-4 shadow-md space-y-1">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-medium uppercase tracking-wider text-on-surface-variant">
              Liquid Cashflow
            </span>
            <span className="text-[10px] px-1.5 py-0.5 rounded bg-surface-container-high text-on-surface-variant">
              Excl. Investments
            </span>
          </div>
          <p
            className={`text-2xl font-extrabold ${
              metrics.netCashflow >= 0 ? "text-emerald-500" : "text-rose-500"
            }`}
          >
            {metrics.netCashflow >= 0 ? "+" : ""}
            {formatMoney(metrics.netCashflow, metrics.primaryCurrency)}
          </p>
          <p className="text-[11px] text-on-surface-variant truncate">
            In +{formatMoney(metrics.liquidIncome, metrics.primaryCurrency)} · Out -
            {formatMoney(metrics.liquidExpense, metrics.primaryCurrency)}
          </p>
        </div>
      </div>

      {/* Accessible Single-Row Tablist */}
      <div
        role="tablist"
        aria-label="Money and Investments views"
        className="flex items-center gap-1 overflow-x-auto border-b border-surface-container-high pb-0.5 no-scrollbar"
      >
        {tabItems.map(({ key, label, icon: Icon }, idx) => {
          const selected = activeTab === key;
          return (
            <button
              key={key}
              id={`${tabsId}-tab-${key}`}
              ref={(el) => {
                tabButtonRefs.current[idx] = el;
              }}
              type="button"
              role="tab"
              aria-selected={selected}
              onClick={() => setActiveTab(key)}
              onKeyDown={(e) => handleTabKeyDown(e, idx)}
              className="relative flex-none whitespace-nowrap inline-flex items-center gap-1.5 px-3.5 py-2.5 text-xs font-semibold text-on-surface-variant hover:text-on-surface aria-selected:text-stitch-primary aria-selected:after:content-[''] aria-selected:after:absolute aria-selected:after:inset-x-0 aria-selected:after:bottom-0 aria-selected:after:border-b-2 aria-selected:after:border-stitch-primary focus-visible:outline-2 focus-visible:outline-stitch-primary cursor-pointer transition-colors"
            >
              <Icon className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              <span>{label}</span>
            </button>
          );
        })}
      </div>

      {/* Quick Actions Bar */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
        <Link
          href="/dashboard/money/transactions/new"
          className="group flex items-center gap-2.5 p-3 rounded-xl bg-surface-container/60 hover:bg-surface-container-high/90 border border-surface-container-high transition-all text-left"
        >
          <div className="w-9 h-9 rounded-lg bg-primary/10 flex items-center justify-center text-stitch-primary shrink-0">
            <Receipt className="w-4 h-4" />
          </div>
          <div className="min-w-0">
            <p className="text-xs font-semibold text-on-surface truncate">Record Entry</p>
            <p className="text-[10px] text-on-surface-variant truncate">Expense, Income, Transfer</p>
          </div>
        </Link>
        <Link
          href="/dashboard/money/accounts/new"
          className="group flex items-center gap-2.5 p-3 rounded-xl bg-surface-container/60 hover:bg-surface-container-high/90 border border-surface-container-high transition-all text-left"
        >
          <div className="w-9 h-9 rounded-lg bg-tertiary/10 flex items-center justify-center text-tertiary shrink-0">
            <Building2 className="w-4 h-4" />
          </div>
          <div className="min-w-0">
            <p className="text-xs font-semibold text-on-surface truncate">Add Account</p>
            <p className="text-[10px] text-on-surface-variant truncate">Bank, Mobile, Investment</p>
          </div>
        </Link>
        <button
          type="button"
          onClick={() => {
            setActiveTab("investments");
            setShowAddHolding(true);
          }}
          className="group flex items-center gap-2.5 p-3 rounded-xl bg-surface-container/60 hover:bg-surface-container-high/90 border border-surface-container-high transition-all text-left"
        >
          <div className="w-9 h-9 rounded-lg bg-indigo-500/15 flex items-center justify-center text-indigo-400 shrink-0">
            <Briefcase className="w-4 h-4" />
          </div>
          <div className="min-w-0">
            <p className="text-xs font-semibold text-on-surface truncate">Add Holding</p>
            <p className="text-[10px] text-on-surface-variant truncate">Stock, ETF, Crypto, Bond</p>
          </div>
        </button>
        <Link
          href="/dashboard/money/reminders"
          className="group flex items-center gap-2.5 p-3 rounded-xl bg-surface-container/60 hover:bg-surface-container-high/90 border border-surface-container-high transition-all text-left"
        >
          <div className="w-9 h-9 rounded-lg bg-amber-500/15 flex items-center justify-center text-amber-500 shrink-0">
            <CalendarClock className="w-4 h-4" />
          </div>
          <div className="min-w-0">
            <p className="text-xs font-semibold text-on-surface truncate">Reminders</p>
            <p className="text-[10px] text-on-surface-variant truncate">Bills, EMIs &amp; Maturities</p>
          </div>
        </Link>
      </div>

      {/* TAB 1: OVERVIEW */}
      {activeTab === "overview" && (
        <div
          role="tabpanel"
          aria-labelledby={`${tabsId}-tab-overview`}
          tabIndex={0}
          className="space-y-5"
        >
          <AccountsOverviewChart metrics={metrics} />
          <CashflowTrendChart metrics={metrics} />

          {/* Recent Activity */}
          <div className="space-y-2.5">
            <div className="flex items-center justify-between px-1">
              <span className="text-xs font-semibold uppercase tracking-wider text-on-surface-variant">
                Recent Activity
              </span>
              <button
                type="button"
                onClick={() => setActiveTab("transactions")}
                className="text-xs font-medium text-stitch-primary hover:underline inline-flex items-center gap-1"
              >
                View All <ArrowRight className="w-3.5 h-3.5" />
              </button>
            </div>
            <div className="space-y-2">
              {filteredTransactions.length === 0 ? (
                <div className="py-8 text-center text-on-surface-variant text-sm rounded-2xl bg-surface-container/60 border border-dashed border-surface-container-high">
                  <Receipt className="w-8 h-8 opacity-40 mx-auto mb-2" />
                  <p>No entries recorded yet.</p>
                </div>
              ) : (
                filteredTransactions.slice(0, 6).map(renderTxRow)
              )}
            </div>
          </div>
        </div>
      )}

      {/* TAB 2: ACCOUNTS (Split cleanly between Liquid & Investment Accounts) */}
      {activeTab === "accounts" && (
        <div
          role="tabpanel"
          aria-labelledby={`${tabsId}-tab-accounts`}
          tabIndex={0}
          className="space-y-5"
        >
          {accounts.length === 0 ? (
            <div className="py-10 text-center rounded-2xl bg-surface-container/60 border border-dashed border-surface-container-high">
              <Building2 className="w-10 h-10 text-on-surface-variant opacity-40 mx-auto mb-2" />
              <p className="text-sm text-on-surface-variant">No accounts yet</p>
              <Link
                href="/dashboard/money/accounts/new"
                className="text-xs text-stitch-primary font-medium hover:underline mt-1 inline-block"
              >
                Add your first account
              </Link>
            </div>
          ) : (
            <>
              {/* Liquid & Credit Accounts */}
              <div className="space-y-2.5">
                <div className="flex items-center justify-between px-1">
                  <h2 className="text-xs font-bold uppercase tracking-wider text-on-surface-variant">
                    Cash, Banking &amp; Credit Accounts (
                    {metrics.liquidAccounts.length + metrics.creditAccounts.length})
                  </h2>
                  <span className="text-xs font-semibold text-emerald-500">
                    {formatMoney(metrics.liquidCashTotal, metrics.primaryCurrency)}
                  </span>
                </div>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  {[...metrics.liquidAccounts, ...metrics.creditAccounts].map((acc) => (
                    <Link
                      key={acc.id}
                      href={`/dashboard/money/accounts/${acc.id}`}
                      className="group p-4 rounded-2xl bg-surface-container/70 hover:bg-surface-container-high/80 border border-surface-container-high transition-all shadow-sm flex flex-col justify-between gap-3"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex items-center gap-3 min-w-0">
                          <div className="w-10 h-10 rounded-xl bg-emerald-500/15 text-emerald-500 flex items-center justify-center shrink-0">
                            <Wallet className="w-5 h-5" />
                          </div>
                          <div className="min-w-0">
                            <p className="text-sm font-bold text-on-surface truncate group-hover:text-stitch-primary transition-colors">
                              {acc.name}
                            </p>
                            <p className="text-[11px] text-on-surface-variant capitalize">
                              {acc.type} · {acc.sharePercent}% of wealth
                            </p>
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={(e) => handleDeleteAccount(acc.id, e)}
                          aria-label={`Delete ${acc.name}`}
                          className="w-8 h-8 rounded-lg flex items-center justify-center text-on-surface-variant hover:text-error hover:bg-error/10 opacity-80 sm:opacity-0 sm:group-hover:opacity-100"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </div>
                      <div className="space-y-1.5">
                        <div className="h-1.5 w-full rounded-full bg-surface-container-high overflow-hidden">
                          <div
                            className="h-full rounded-full bg-emerald-500"
                            style={{ width: `${Math.min(100, Math.max(4, acc.sharePercent))}%` }}
                          />
                        </div>
                        <div className="flex items-center justify-between">
                          <span
                            className={`text-base font-extrabold ${
                              acc.balance < 0 ? "text-rose-500" : "text-on-surface"
                            }`}
                          >
                            {formatMoney(acc.balance, acc.currency)}
                          </span>
                          <span className="text-[11px] font-medium text-stitch-primary inline-flex items-center gap-1">
                            View Graph <ArrowRight className="w-3 h-3" />
                          </span>
                        </div>
                      </div>
                    </Link>
                  ))}
                </div>
              </div>

              {/* Investment Accounts */}
              <div className="space-y-2.5">
                <div className="flex items-center justify-between px-1">
                  <h2 className="text-xs font-bold uppercase tracking-wider text-on-surface-variant">
                    Investment Accounts ({metrics.investmentAccounts.length})
                  </h2>
                  <span className="text-xs font-semibold text-indigo-400">
                    {formatMoney(metrics.investmentAccountsTotal, metrics.primaryCurrency)}
                  </span>
                </div>
                {metrics.investmentAccounts.length === 0 ? (
                  <div className="p-5 text-center rounded-2xl bg-surface-container/50 border border-dashed border-surface-container-high text-xs text-on-surface-variant">
                    No dedicated investment accounts yet.{" "}
                    <Link href="/dashboard/money/accounts/new" className="text-stitch-primary underline">
                      Create an Investment account
                    </Link>
                  </div>
                ) : (
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    {metrics.investmentAccounts.map((acc) => (
                      <Link
                        key={acc.id}
                        href={`/dashboard/money/accounts/${acc.id}`}
                        className="group p-4 rounded-2xl bg-surface-container/70 hover:bg-surface-container-high/80 border border-surface-container-high transition-all shadow-sm flex flex-col justify-between gap-3"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="flex items-center gap-3 min-w-0">
                            <div className="w-10 h-10 rounded-xl bg-indigo-500/15 text-indigo-400 flex items-center justify-center shrink-0">
                              <Briefcase className="w-5 h-5" />
                            </div>
                            <div className="min-w-0">
                              <p className="text-sm font-bold text-on-surface truncate group-hover:text-stitch-primary transition-colors">
                                {acc.name}
                              </p>
                              <p className="text-[11px] text-on-surface-variant">
                                Investment Portfolio · {acc.sharePercent}% of wealth
                              </p>
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={(e) => handleDeleteAccount(acc.id, e)}
                            aria-label={`Delete ${acc.name}`}
                            className="w-8 h-8 rounded-lg flex items-center justify-center text-on-surface-variant hover:text-error hover:bg-error/10 opacity-80 sm:opacity-0 sm:group-hover:opacity-100"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </div>
                        <div className="space-y-1.5">
                          <div className="h-1.5 w-full rounded-full bg-surface-container-high overflow-hidden">
                            <div
                              className="h-full rounded-full bg-indigo-500"
                              style={{ width: `${Math.min(100, Math.max(4, acc.sharePercent))}%` }}
                            />
                          </div>
                          <div className="flex items-center justify-between">
                            <span className="text-base font-extrabold text-on-surface">
                              {formatMoney(acc.balance, acc.currency)}
                            </span>
                            <span className="text-[11px] font-medium text-indigo-400 inline-flex items-center gap-1">
                              Performance Graph <ArrowRight className="w-3 h-3" />
                            </span>
                          </div>
                        </div>
                      </Link>
                    ))}
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      )}

      {/* TAB 3: INVESTMENTS (Dedicated Portfolio Hub — No Income/Expense Confusion!) */}
      {activeTab === "investments" && (
        <div
          role="tabpanel"
          aria-labelledby={`${tabsId}-tab-investments`}
          tabIndex={0}
          className="space-y-5"
        >
          {/* Investment KPI Strip */}
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            <div className="rounded-xl bg-surface-container/70 border border-surface-container-high p-3.5">
              <span className="text-[10px] font-semibold uppercase tracking-wider text-on-surface-variant">
                Portfolio Value
              </span>
              <p className="text-lg font-extrabold text-indigo-400 mt-0.5">
                {formatMoney(metrics.totalPortfolioValue, metrics.primaryCurrency)}
              </p>
            </div>
            <div className="rounded-xl bg-surface-container/70 border border-surface-container-high p-3.5">
              <span className="text-[10px] font-semibold uppercase tracking-wider text-on-surface-variant">
                Capital Invested
              </span>
              <p className="text-lg font-extrabold text-on-surface mt-0.5">
                {formatMoney(metrics.investmentCapitalDeposited, metrics.primaryCurrency)}
              </p>
            </div>
            <div className="rounded-xl bg-surface-container/70 border border-surface-container-high p-3.5">
              <span className="text-[10px] font-semibold uppercase tracking-wider text-on-surface-variant">
                Net Return / P&amp;L
              </span>
              <p
                className={`text-lg font-extrabold mt-0.5 ${
                  metrics.totalInvestmentNetReturn >= 0 ? "text-emerald-500" : "text-rose-500"
                }`}
              >
                {metrics.totalInvestmentNetReturn >= 0 ? "+" : ""}
                {formatMoney(metrics.totalInvestmentNetReturn, metrics.primaryCurrency)}
              </p>
            </div>
            <div className="rounded-xl bg-surface-container/70 border border-surface-container-high p-3.5">
              <span className="text-[10px] font-semibold uppercase tracking-wider text-on-surface-variant">
                Portfolio ROI
              </span>
              <p
                className={`text-lg font-extrabold mt-0.5 ${
                  metrics.investmentRoiPercent >= 0 ? "text-emerald-500" : "text-rose-500"
                }`}
              >
                {metrics.investmentRoiPercent >= 0 ? "+" : ""}
                {metrics.investmentRoiPercent}%
              </p>
            </div>
          </div>

          <InvestmentAllocationChart metrics={metrics} />

          {/* Asset Holdings Section */}
          <div className="rounded-2xl bg-surface-container/70 border border-surface-container-high p-4 sm:p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-sm font-bold text-on-surface">
                  Asset Holdings ({investments.length})
                </h2>
                <p className="text-[11px] text-on-surface-variant">
                  Track Stocks, ETFs, Mutual Funds, Crypto, and Bonds with Buy, Sell, Dividend &amp; Price updates
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowAddHolding((v) => !v)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-indigo-500 text-white text-xs font-semibold hover:bg-indigo-600 transition-colors"
              >
                <Plus className="w-3.5 h-3.5" />
                {showAddHolding ? "Close Form" : "Add Holding"}
              </button>
            </div>

            {showAddHolding && (
              <form
                onSubmit={handleCreateHolding}
                className="rounded-xl bg-surface-container-low/80 border border-surface-container-high p-4 space-y-3"
              >
                {holdingError && (
                  <p className="text-xs text-rose-500 font-medium">{holdingError}</p>
                )}
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div className="flex flex-col gap-1">
                    <label htmlFor="inv-name" className="text-[11px] font-medium text-on-surface-variant">
                      Asset / Symbol
                    </label>
                    <input
                      id="inv-name"
                      type="text"
                      required
                      value={holdingName}
                      onChange={(e) => setHoldingName(e.target.value)}
                      placeholder="e.g. DSE GP, S&P 500 ETF, BTC"
                      className="h-10 px-3 rounded-lg bg-surface-container-high text-on-surface text-xs"
                    />
                  </div>
                  <div className="flex flex-col gap-1">
                    <label htmlFor="inv-type" className="text-[11px] font-medium text-on-surface-variant">
                      Asset Class
                    </label>
                    <select
                      id="inv-type"
                      value={holdingType}
                      onChange={(e) => setHoldingType(e.target.value as typeof holdingType)}
                      className="h-10 px-3 rounded-lg bg-surface-container-high text-on-surface text-xs"
                    >
                      <option value="Stock">Stock</option>
                      <option value="ETF">ETF</option>
                      <option value="Mutual Fund">Mutual Fund</option>
                      <option value="Bond">Bond</option>
                      <option value="Crypto">Crypto</option>
                      <option value="Other">Other</option>
                    </select>
                  </div>
                  <div className="flex flex-col gap-1">
                    <label htmlFor="inv-currency" className="text-[11px] font-medium text-on-surface-variant">
                      Currency
                    </label>
                    <select
                      id="inv-currency"
                      value={holdingCurrency}
                      onChange={(e) => setHoldingCurrency(e.target.value)}
                      className="h-10 px-3 rounded-lg bg-surface-container-high text-on-surface text-xs"
                    >
                      <option value="BDT">BDT (৳)</option>
                      <option value="USD">USD ($)</option>
                      <option value="EUR">EUR (€)</option>
                      <option value="GBP">GBP (£)</option>
                    </select>
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
                  <div className="flex flex-col gap-1">
                    <label htmlFor="inv-qty" className="text-[11px] font-medium text-on-surface-variant">
                      Quantity / Units
                    </label>
                    <input
                      id="inv-qty"
                      type="number"
                      step="any"
                      min="0.0001"
                      required
                      value={holdingQty}
                      onChange={(e) => setHoldingQty(e.target.value)}
                      className="h-10 px-3 rounded-lg bg-surface-container-high text-on-surface text-xs"
                    />
                  </div>
                  <div className="flex flex-col gap-1">
                    <label htmlFor="inv-cost" className="text-[11px] font-medium text-on-surface-variant">
                      Avg Buy Price ({getCurrencySymbol(holdingCurrency)})
                    </label>
                    <input
                      id="inv-cost"
                      type="number"
                      step="any"
                      min="0"
                      required
                      value={holdingAvgCost}
                      onChange={(e) => setHoldingAvgCost(e.target.value)}
                      placeholder="100"
                      className="h-10 px-3 rounded-lg bg-surface-container-high text-on-surface text-xs"
                    />
                  </div>
                  <div className="flex flex-col gap-1">
                    <label htmlFor="inv-cur" className="text-[11px] font-medium text-on-surface-variant">
                      Current Market Price
                    </label>
                    <input
                      id="inv-cur"
                      type="number"
                      step="any"
                      min="0"
                      value={holdingCurPrice}
                      onChange={(e) => setHoldingCurPrice(e.target.value)}
                      placeholder="Defaults to buy price"
                      className="h-10 px-3 rounded-lg bg-surface-container-high text-on-surface text-xs"
                    />
                  </div>
                  <div className="flex flex-col gap-1">
                    <label htmlFor="inv-src" className="text-[11px] font-medium text-on-surface-variant">
                      Deduct From Account (Optional)
                    </label>
                    <select
                      id="inv-src"
                      value={holdingSourceAcc}
                      onChange={(e) => setHoldingSourceAcc(e.target.value)}
                      className="h-10 px-3 rounded-lg bg-surface-container-high text-on-surface text-xs"
                    >
                      <option value="">Track holding only</option>
                      {accounts.map((a: AnalyticsAccount) => (
                        <option key={a._id} value={a._id}>
                          {a.name} ({formatMoney(toSafeNumber(a.balance), a.currency)})
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setShowAddHolding(false)}
                    className="px-3 py-1.5 rounded-lg text-xs text-on-surface-variant hover:text-on-surface"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={pending}
                    className="px-4 py-1.5 rounded-lg bg-indigo-500 text-white text-xs font-semibold hover:bg-indigo-600 disabled:opacity-50"
                  >
                    Save Holding
                  </button>
                </div>
              </form>
            )}

            {investments.length === 0 ? (
              <div className="py-8 text-center rounded-xl bg-surface-container-low/50 border border-dashed border-surface-container-high text-xs text-on-surface-variant">
                No individual asset holdings added yet. Click &ldquo;Add Holding&rdquo; above to track Stocks, ETFs, Crypto, or Bonds.
              </div>
            ) : (
              <div className="space-y-2.5">
                {investments.map((inv) => {
                  const qty = toSafeNumber(inv.quantity);
                  const avg = toSafeNumber(inv.averageCost);
                  const cur = toSafeNumber(inv.currentPrice);
                  const costBasis = qty * avg;
                  const marketVal = qty * cur;
                  const gain = marketVal - costBasis;
                  const roi = costBasis > 0 ? Math.round((gain / costBasis) * 1000) / 10 : 0;

                  return (
                    <div
                      key={inv._id}
                      className="rounded-xl bg-surface-container-low/75 border border-surface-container-high p-3.5 space-y-3"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-3">
                        <div className="min-w-0">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="text-sm font-bold text-on-surface">{inv.assetName}</span>
                            <span className="text-[10px] px-2 py-0.5 rounded-full bg-indigo-500/15 text-indigo-400 font-semibold">
                              {inv.assetType}
                            </span>
                          </div>
                          <p className="text-[11px] text-on-surface-variant mt-0.5">
                            {qty} units · Avg {formatMoney(avg, inv.currency)} · Current{" "}
                            {formatMoney(cur, inv.currency)}
                          </p>
                        </div>

                        <div className="flex items-center gap-3">
                          <div className="text-right">
                            <p className="text-sm font-extrabold text-on-surface">
                              {formatMoney(marketVal, inv.currency)}
                            </p>
                            <p
                              className={`text-[11px] font-semibold ${
                                gain >= 0 ? "text-emerald-500" : "text-rose-500"
                              }`}
                            >
                              {gain >= 0 ? "+" : ""}
                              {formatMoney(gain, inv.currency)} ({roi >= 0 ? "+" : ""}
                              {roi}%)
                            </p>
                          </div>

                          <div className="flex items-center gap-1">
                            <button
                              type="button"
                              onClick={() => {
                                setEditingPriceId(inv._id);
                                setEditingPriceValue(String(cur));
                              }}
                              title="Update Market Price"
                              className="px-2.5 py-1.5 rounded-lg bg-surface-container hover:bg-surface-container-high border border-surface-container-high text-[11px] font-medium text-on-surface inline-flex items-center gap-1"
                            >
                              <RefreshCw className="w-3 h-3" />
                              Price
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setActivityHoldingId((prev) => (prev === inv._id ? null : inv._id));
                                setActivityPrice(String(cur));
                              }}
                              className="px-2.5 py-1.5 rounded-lg bg-indigo-500/15 hover:bg-indigo-500/25 text-[11px] font-semibold text-indigo-400"
                            >
                              Buy / Sell / Div
                            </button>
                            <button
                              type="button"
                              onClick={() => handleDeleteHolding(inv._id)}
                              aria-label={`Delete ${inv.assetName}`}
                              className="p-1.5 rounded-lg text-on-surface-variant hover:text-error hover:bg-error/10"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </div>
                      </div>

                      {editingPriceId === inv._id && (
                        <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-surface-container-high">
                          <label className="text-[11px] text-on-surface-variant">
                            New market price ({inv.currency}):
                          </label>
                          <input
                            type="number"
                            step="any"
                            min="0"
                            value={editingPriceValue}
                            onChange={(e) => setEditingPriceValue(e.target.value)}
                            className="h-8 w-32 px-2.5 rounded-lg bg-surface-container-high text-on-surface text-xs"
                          />
                          <button
                            type="button"
                            onClick={() => handleSavePrice(inv._id)}
                            className="h-8 px-2.5 rounded-lg bg-emerald-500 text-white text-xs font-semibold inline-flex items-center gap-1"
                          >
                            <Check className="w-3.5 h-3.5" /> Save
                          </button>
                          <button
                            type="button"
                            onClick={() => setEditingPriceId(null)}
                            className="h-8 px-2 rounded-lg text-xs text-on-surface-variant"
                          >
                            <X className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      )}

                      {activityHoldingId === inv._id && (
                        <form
                          onSubmit={(e) => handleRecordHoldingActivity(e, inv._id)}
                          className="grid grid-cols-1 sm:grid-cols-5 gap-2 pt-2 border-t border-surface-container-high items-end"
                        >
                          <div className="flex flex-col gap-1">
                            <label className="text-[10px] text-on-surface-variant">Action</label>
                            <select
                              value={activityType}
                              onChange={(e) => setActivityType(e.target.value as typeof activityType)}
                              className="h-9 px-2 rounded-lg bg-surface-container-high text-on-surface text-xs"
                            >
                              <option value="BUY">Buy More</option>
                              <option value="SELL">Sell Units</option>
                              <option value="DIVIDEND">Dividend / Profit</option>
                              <option value="FEE">Fee</option>
                            </select>
                          </div>
                          <div className="flex flex-col gap-1">
                            <label className="text-[10px] text-on-surface-variant">
                              {activityType === "DIVIDEND" || activityType === "FEE" ? "Multiplier" : "Quantity"}
                            </label>
                            <input
                              type="number"
                              step="any"
                              min="0.0001"
                              value={activityQty}
                              onChange={(e) => setActivityQty(e.target.value)}
                              className="h-9 px-2 rounded-lg bg-surface-container-high text-on-surface text-xs"
                            />
                          </div>
                          <div className="flex flex-col gap-1">
                            <label className="text-[10px] text-on-surface-variant">
                              {activityType === "DIVIDEND" ? "Dividend Amount" : activityType === "FEE" ? "Fee Amount" : "Unit Price"}
                            </label>
                            <input
                              type="number"
                              step="any"
                              min="0"
                              required
                              value={activityPrice}
                              onChange={(e) => setActivityPrice(e.target.value)}
                              className="h-9 px-2 rounded-lg bg-surface-container-high text-on-surface text-xs"
                            />
                          </div>
                          <div className="flex flex-col gap-1">
                            <label className="text-[10px] text-on-surface-variant">Notes</label>
                            <input
                              type="text"
                              value={activityNotes}
                              onChange={(e) => setActivityNotes(e.target.value)}
                              placeholder="Optional note"
                              className="h-9 px-2 rounded-lg bg-surface-container-high text-on-surface text-xs"
                            />
                          </div>
                          <div className="flex gap-1.5">
                            <button
                              type="submit"
                              className="flex-1 h-9 px-3 rounded-lg bg-indigo-500 text-white text-xs font-semibold"
                            >
                              Record
                            </button>
                            <button
                              type="button"
                              onClick={() => setActivityHoldingId(null)}
                              className="h-9 px-2.5 rounded-lg bg-surface-container-high text-xs text-on-surface-variant"
                            >
                              Cancel
                            </button>
                          </div>
                        </form>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Investment Accounts Quick Access */}
          <div className="space-y-2.5">
            <h2 className="text-xs font-bold uppercase tracking-wider text-on-surface-variant px-1">
              Investment Accounts ({metrics.investmentAccounts.length})
            </h2>
            {metrics.investmentAccounts.length === 0 ? (
              <div className="p-4 rounded-2xl bg-surface-container/60 border border-dashed border-surface-container-high text-xs text-on-surface-variant text-center">
                Want to track a brokerage cash pool, FDR/DPS, or mutual fund account?{" "}
                <Link href="/dashboard/money/accounts/new" className="text-stitch-primary underline">
                  Create an Investment Account
                </Link>
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                {metrics.investmentAccounts.map((acc) => (
                  <div
                    key={acc.id}
                    className="p-4 rounded-2xl bg-surface-container/70 border border-surface-container-high flex items-center justify-between gap-3"
                  >
                    <div className="min-w-0">
                      <p className="text-sm font-bold text-on-surface truncate">{acc.name}</p>
                      <p className="text-base font-extrabold text-indigo-400">
                        {formatMoney(acc.balance, acc.currency)}
                      </p>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <Link
                        href={`/dashboard/money/transactions/new?accountId=${acc.id}`}
                        className="px-3 py-1.5 rounded-lg bg-indigo-500/15 hover:bg-indigo-500/25 text-indigo-400 text-xs font-semibold"
                      >
                        Invest / Return
                      </Link>
                      <Link
                        href={`/dashboard/money/accounts/${acc.id}`}
                        className="px-3 py-1.5 rounded-lg bg-surface-container-high text-on-surface text-xs font-medium"
                      >
                        Graph
                      </Link>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* TAB 4: TRANSACTIONS */}
      {activeTab === "transactions" && (
        <div
          role="tabpanel"
          aria-labelledby={`${tabsId}-tab-transactions`}
          tabIndex={0}
          className="space-y-3"
        >
          <div className="flex flex-wrap items-center gap-1.5">
            {(
              [
                { id: "all", label: "All Entries" },
                { id: "cashflow", label: "Cashflow Only (Spending/Income)" },
                { id: "investments", label: "Investment Entries" },
                { id: "transfers", label: "Transfers" },
              ] as const
            ).map((f) => (
              <button
                key={f.id}
                type="button"
                onClick={() => setTxScopeFilter(f.id)}
                className={`px-3 py-1.5 rounded-full text-xs font-medium border transition-colors ${
                  txScopeFilter === f.id
                    ? "bg-stitch-primary/15 border-stitch-primary text-stitch-primary"
                    : "bg-surface-container border-surface-container-high text-on-surface-variant hover:text-on-surface"
                }`}
              >
                {f.label}
              </button>
            ))}
          </div>

          {filteredTransactions.length === 0 ? (
            <div className="py-8 text-center rounded-2xl bg-surface-container/60 border border-dashed border-surface-container-high">
              <Receipt className="w-10 h-10 text-on-surface-variant opacity-40 mx-auto mb-2" />
              <p className="text-sm text-on-surface-variant">No matching transactions</p>
              <Link
                href="/dashboard/money/transactions/new"
                className="text-xs text-stitch-primary font-medium hover:underline mt-1 inline-block"
              >
                Record an entry
              </Link>
            </div>
          ) : (
            <div className="space-y-2">{filteredTransactions.map(renderTxRow)}</div>
          )}
        </div>
      )}

      <FilePreviewModal
        isOpen={!!previewFile}
        onClose={() => setPreviewFile(null)}
        file={previewFile}
      />
    </div>
  );
}
