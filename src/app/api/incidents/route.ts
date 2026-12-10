import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { z } from "zod";
import { authOptions } from "@/lib/auth";
import dbConnect from "@/lib/db";
import IncidentAlert from "@/models/IncidentAlert";
import User from "@/models/User";
import { checkCommRateLimit } from "@/lib/comm/rate-limit";
import {
  checkSystemHealth,
  getOrCreateIncidentConfig,
  triggerIncidentAlert,
  verifyIncidentWebhookSecret,
} from "@/lib/incidents/incident-service";

export const dynamic = "force-dynamic";

const CreateIncidentSchema = z.object({
  title: z.string().trim().min(2).max(180),
  severity: z.enum(["critical", "high", "warning"]).optional().default("high"),
  source: z
    .enum(["health_check", "server_error", "client_error", "script", "manual"])
    .optional()
    .default("manual"),
  summary: z.string().trim().min(2).max(1200),
  diagnosis: z.string().trim().max(1200).optional(),
  suggestedFix: z.string().trim().max(1200).optional(),
  route: z.string().trim().max(240).optional(),
  metrics: z.record(z.string(), z.unknown()).optional(),
  forceCall: z.boolean().optional().default(false),
});

export async function GET() {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    await dbConnect();
    const userId = session.user.id;
    const [user, config] = await Promise.all([
      User.findById(userId).select("isPlatformAdmin").lean(),
      getOrCreateIncidentConfig(),
    ]);

    const isAdmin = Boolean(user?.isPlatformAdmin);
    const isAddedResponder = (config.recipientUserIds || []).some(
      (id) => id.toString() === userId
    );
    if (!isAdmin && !isAddedResponder) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    const [incidents, health] = await Promise.all([
      IncidentAlert.find({}).sort({ lastOccurredAt: -1 }).limit(30).lean(),
      checkSystemHealth(config),
    ]);

    return NextResponse.json({
      incidents: JSON.parse(JSON.stringify(incidents)),
      config: JSON.parse(JSON.stringify(config)),
      health,
    });
  } catch (err) {
    console.error("GET /api/incidents error:", err);
    return NextResponse.json({ error: "Failed to load incidents" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const hasSecret = verifyIncidentWebhookSecret(req.headers.get("authorization"));
    let isAdmin = false;
    let sessionUserId: string | null = null;

    if (!hasSecret) {
      const session = await getServerSession(authOptions);
      if (!session?.user?.id) {
        return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
      }
      sessionUserId = session.user.id;
      await dbConnect();
      const u = await User.findById(sessionUserId).select("isPlatformAdmin").lean();
      isAdmin = Boolean(u?.isPlatformAdmin);
    }

    const body = await req.json().catch(() => null);
    const parsed = CreateIncidentSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0]?.message || "Invalid incident payload" },
        { status: 400 }
      );
    }

    // Standard authenticated users can only report fatal client_error crashes (strictly rate-limited)
    if (!hasSecret && !isAdmin) {
      if (parsed.data.source !== "client_error") {
        return NextResponse.json(
          { error: "Only administrators or watchdog scripts can raise server incidents" },
          { status: 403 }
        );
      }
      const rate = checkCommRateLimit(`incident-client:${sessionUserId}`, 3, 300_000);
      if (!rate.allowed) {
        return NextResponse.json(
          { error: "Too many crash reports. Please try again later." },
          { status: 429 }
        );
      }
    }

    const result = await triggerIncidentAlert({
      title: parsed.data.title,
      severity: parsed.data.severity,
      source: parsed.data.source,
      summary: parsed.data.summary,
      diagnosis: parsed.data.diagnosis,
      suggestedFix: parsed.data.suggestedFix,
      route: parsed.data.route,
      metrics: parsed.data.metrics,
      forceCall: hasSecret || isAdmin ? parsed.data.forceCall : false,
    });

    return NextResponse.json(
      {
        incident: JSON.parse(JSON.stringify(result.incident)),
        notifiedCount: result.notifiedCount,
        deduplicated: result.deduplicated,
      },
      { status: 201 }
    );
  } catch (err) {
    console.error("POST /api/incidents error:", err);
    return NextResponse.json({ error: "Failed to record incident" }, { status: 500 });
  }
}
