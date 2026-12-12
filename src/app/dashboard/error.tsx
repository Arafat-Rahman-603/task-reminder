"use client";

import { useEffect } from "react";
import Link from "next/link";

export default function DashboardError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error("Dashboard route error:", error);
  }, [error]);

  return (
    <div className="min-h-[60vh] flex items-center justify-center p-4">
      <div className="max-w-md w-full rounded-2xl border border-outline-variant bg-surface-container p-6 text-center shadow-lg">
        <h2 className="text-lg font-semibold text-on-surface mb-2">
          Unable to load workspace view
        </h2>
        <p className="text-sm text-on-surface-variant mb-5">
          Something interrupted this dashboard section. Your saved data is safe.
        </p>
        <div className="flex items-center justify-center gap-3">
          <button
            type="button"
            onClick={() => reset()}
            className="px-4 py-2 rounded-lg bg-stitch-primary text-on-primary text-sm font-medium hover:opacity-90 transition-opacity cursor-pointer"
          >
            Retry
          </button>
          <Link
            href="/dashboard"
            className="px-4 py-2 rounded-lg border border-outline-variant bg-surface-container-high text-on-surface text-sm font-medium hover:opacity-90 transition-opacity"
          >
            Go to Dashboard
          </Link>
        </div>
      </div>
    </div>
  );
}
