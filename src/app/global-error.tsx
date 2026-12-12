"use client";

import { useEffect } from "react";

export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error("Global root error:", error);
  }, [error]);

  return (
    <html lang="en">
      <body className="min-h-dvh flex items-center justify-center bg-slate-950 text-slate-100 p-4">
        <div className="max-w-md w-full rounded-2xl border border-slate-800 bg-slate-900 p-6 text-center shadow-xl">
          <h2 className="text-lg font-semibold mb-2">Application Error</h2>
          <p className="text-sm text-slate-300 mb-5">
            A critical rendering error occurred. Please try again or reload the page.
          </p>
          <button
            type="button"
            onClick={() => reset()}
            className="px-4 py-2 rounded-lg bg-sky-600 text-white text-sm font-medium hover:bg-sky-500 transition-colors cursor-pointer"
          >
            Reload View
          </button>
        </div>
      </body>
    </html>
  );
}
