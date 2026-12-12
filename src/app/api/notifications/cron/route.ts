export const dynamic = 'force-dynamic';
import { NextResponse } from "next/server";
import { processDueReminders, processDailySummaries } from "@/lib/notifications/reminder-processor";
import { verifyCronSecret } from "@/lib/security-server";

export async function GET(req: Request) {
  try {
    const authError = verifyCronSecret(req);
    if (authError) {
      return authError;
    }
    const url = new URL(req.url);

    const forceType = url.searchParams.get("forceType") as "MORNING_SUMMARY" | "MIDNIGHT_OVERVIEW" | "DAILY_OVERVIEW" | null;
    const testUserId = url.searchParams.get("userId") || undefined;
    if (forceType) {
      const summaryResult = await processDailySummaries({ userId: testUserId, forceType });
      return NextResponse.json({ success: true, summaryResult });
    }

    const result = await processDueReminders({ limit: 50 });

    return NextResponse.json({
      success: result.success,
      sentCount: result.sentCount,
      processedCount: result.processedCount,
      errors: result.errors,
    });
  } catch (error: unknown) {
    console.error("Cron error:", error);
    return NextResponse.json({ error: "Internal Server Error", details: error instanceof Error ? error.message : "Cron error" }, { status: 500 });
  }
}
