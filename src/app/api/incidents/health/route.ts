import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import dbConnect from "@/lib/db";
import User from "@/models/User";
import {
  checkSystemHealth,
  getOrCreateIncidentConfig,
  triggerIncidentAlert,
  verifyIncidentWebhookSecret,
} from "@/lib/incidents/incident-service";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  try {
    const hasSecret = verifyIncidentWebhookSecret(req.headers.get("authorization"));
    let isAdmin = false;

    if (!hasSecret) {
      const session = await getServerSession(authOptions);
      if (session?.user?.id) {
        await dbConnect();
        const u = (await User.findById(session.user.id)
          .select("isPlatformAdmin isSuspended accountStatus status")
          .lean()) as {
          isPlatformAdmin?: boolean;
          isSuspended?: boolean;
          accountStatus?: string;
          status?: string;
        } | null;
        isAdmin = Boolean(
          u?.isPlatformAdmin &&
            !u.isSuspended &&
            u.accountStatus !== "suspended" &&
            u.status !== "suspended"
        );
      }
    }

    const health = await checkSystemHealth();

    if (
      req.nextUrl.searchParams.get("autoAlert") === "1" &&
      (hasSecret || isAdmin) &&
      health.status !== "healthy"
    ) {
      const cfg = await getOrCreateIncidentConfig();
      const issues: string[] = [];
      if (!health.dbConnected) issues.push("MongoDB unreachable");
      if (health.heapUsedPct >= cfg.memoryThresholdPct) {
        issues.push(`Heap memory at ${health.heapUsedPct}% (${health.heapUsedMb}MB)`);
      }
      if (health.dbLatencyMs > cfg.dbLatencyThresholdMs) {
        issues.push(`DB latency elevated (${health.dbLatencyMs}ms)`);
      }

      if (issues.length > 0) {
        await triggerIncidentAlert({
          title:
            health.status === "critical"
              ? "Critical Server Health Degradation"
              : "High Resource / Latency Warning",
          severity: health.status === "critical" ? "critical" : "high",
          source: "health_check",
          summary: issues.join("; "),
          diagnosis: `Runtime health check detected: ${issues.join(", ")}.`,
          suggestedFix: !health.dbConnected
            ? "Check MongoDB URI connectivity and Atlas cluster health."
            : "Inspect active heavy queries or restart app worker if heap remains elevated.",
          route: "/api/incidents/health",
          metrics: health as unknown as Record<string, unknown>,
        });
      }
    }

    if (!hasSecret && !isAdmin) {
      return NextResponse.json(
        { ok: health.ok, status: health.status, checkedAt: health.checkedAt },
        { status: health.ok ? 200 : 503 }
      );
    }

    return NextResponse.json(health, { status: health.ok ? 200 : 503 });
  } catch (err) {
    console.error("GET /api/incidents/health error:", err);
    return NextResponse.json(
      { ok: false, status: "critical", error: "Health probe failed" },
      { status: 500 }
    );
  }
}
