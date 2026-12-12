import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import mongoose from "mongoose";
import { z } from "zod";
import { authOptions } from "@/lib/auth";
import dbConnect from "@/lib/db";
import User from "@/models/User";
import { getOrCreateIncidentConfig } from "@/lib/incidents/incident-service";

export const dynamic = "force-dynamic";

const UpdateConfigSchema = z.object({
  enabled: z.boolean().optional(),
  includePlatformAdmins: z.boolean().optional(),
  recipientUserIds: z.array(z.string()).max(30).optional(),
  autoCallSeverities: z
    .array(z.enum(["critical", "high", "warning"]))
    .min(1)
    .optional(),
  cooldownSeconds: z.number().int().min(15).max(86400).optional(),
  voiceLang: z.enum(["en-US", "bn-BD"]).optional(),
  memoryThresholdPct: z.number().int().min(50).max(99).optional(),
  dbLatencyThresholdMs: z.number().int().min(200).max(20000).optional(),
});

async function requirePlatformAdmin() {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) return { ok: false as const, status: 401 };
  await dbConnect();
  const user = (await User.findById(session.user.id)
    .select("isPlatformAdmin isSuspended accountStatus status")
    .lean()) as {
    isPlatformAdmin?: boolean;
    isSuspended?: boolean;
    accountStatus?: string;
    status?: string;
  } | null;
  if (
    !user?.isPlatformAdmin ||
    user.isSuspended ||
    user.accountStatus === "suspended" ||
    user.status === "suspended"
  ) {
    return { ok: false as const, status: 403 };
  }
  return { ok: true as const, userId: session.user.id };
}

export async function GET() {
  try {
    const auth = await requirePlatformAdmin();
    if (!auth.ok) {
      return NextResponse.json(
        { error: auth.status === 401 ? "Unauthorized" : "Admin access required" },
        { status: auth.status }
      );
    }

    const config = await getOrCreateIncidentConfig();
    return NextResponse.json({ config: JSON.parse(JSON.stringify(config)) });
  } catch (err) {
    console.error("GET /api/incidents/config error:", err);
    return NextResponse.json({ error: "Failed to load watchdog config" }, { status: 500 });
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const auth = await requirePlatformAdmin();
    if (!auth.ok) {
      return NextResponse.json(
        { error: auth.status === 401 ? "Unauthorized" : "Admin access required" },
        { status: auth.status }
      );
    }

    const body = await req.json().catch(() => null);
    const parsed = UpdateConfigSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0]?.message || "Invalid config" },
        { status: 400 }
      );
    }

    const config = await getOrCreateIncidentConfig();
    const d = parsed.data;

    if (typeof d.enabled === "boolean") config.enabled = d.enabled;
    if (typeof d.includePlatformAdmins === "boolean") {
      config.includePlatformAdmins = d.includePlatformAdmins;
    }
    if (Array.isArray(d.recipientUserIds)) {
      const validIds = d.recipientUserIds.filter((id) =>
        mongoose.Types.ObjectId.isValid(id)
      );
      config.recipientUserIds = Array.from(new Set(validIds)).map(
        (id) => new mongoose.Types.ObjectId(id)
      );
    }
    if (d.autoCallSeverities) config.autoCallSeverities = d.autoCallSeverities;
    if (typeof d.cooldownSeconds === "number") config.cooldownSeconds = d.cooldownSeconds;
    if (d.voiceLang) config.voiceLang = d.voiceLang;
    if (typeof d.memoryThresholdPct === "number") {
      config.memoryThresholdPct = d.memoryThresholdPct;
    }
    if (typeof d.dbLatencyThresholdMs === "number") {
      config.dbLatencyThresholdMs = d.dbLatencyThresholdMs;
    }

    await config.save();
    return NextResponse.json({ config: JSON.parse(JSON.stringify(config)) });
  } catch (err) {
    console.error("PATCH /api/incidents/config error:", err);
    return NextResponse.json({ error: "Failed to save watchdog config" }, { status: 500 });
  }
}
