import crypto from "crypto";
import mongoose from "mongoose";
import dbConnect from "@/lib/db";
import IncidentAlert, { IIncidentAlert } from "@/models/IncidentAlert";
import IncidentWatchConfig, { IIncidentWatchConfig } from "@/models/IncidentWatchConfig";
import User from "@/models/User";
import { Notification } from "@/models/Notification";
import { getConnectedSSEUserIds, publishCommEventToMany } from "@/lib/notifications/sse-service";
import type { AiIncidentCallDTO } from "@/lib/comm/types";

export interface SystemHealthSnapshot {
  ok: boolean;
  status: "healthy" | "degraded" | "critical";
  dbConnected: boolean;
  dbLatencyMs: number;
  heapUsedMb: number;
  heapTotalMb: number;
  heapUsedPct: number;
  rssMb: number;
  uptimeSeconds: number;
  activeSseUsers: number;
  checkedAt: string;
}

export async function getOrCreateIncidentConfig(): Promise<IIncidentWatchConfig> {
  await dbConnect();
  let config = await IncidentWatchConfig.findOne({ key: "default" });
  if (!config) {
    config = await IncidentWatchConfig.create({ key: "default" });
  }
  return config;
}

export async function checkSystemHealth(
  configOverride?: Pick<IIncidentWatchConfig, "memoryThresholdPct" | "dbLatencyThresholdMs">
): Promise<SystemHealthSnapshot> {
  const mem = process.memoryUsage();
  const heapUsedMb = Math.round((mem.heapUsed / (1024 * 1024)) * 10) / 10;
  const heapTotalMb = Math.max(1, Math.round((mem.heapTotal / (1024 * 1024)) * 10) / 10);
  const heapUsedPct = Math.round((mem.heapUsed / Math.max(1, mem.heapTotal)) * 100);
  const rssMb = Math.round((mem.rss / (1024 * 1024)) * 10) / 10;
  const uptimeSeconds = Math.round(process.uptime());

  let dbConnected = false;
  let dbLatencyMs = 0;
  try {
    const start = Date.now();
    await dbConnect();
    if (mongoose.connection.readyState === 1 && mongoose.connection.db) {
      await mongoose.connection.db.admin().ping();
      dbConnected = true;
    }
    dbLatencyMs = Date.now() - start;
  } catch {
    dbConnected = false;
    dbLatencyMs = -1;
  }

  let memThreshold = configOverride?.memoryThresholdPct ?? 85;
  let dbThreshold = configOverride?.dbLatencyThresholdMs ?? 1500;
  if (!configOverride && dbConnected) {
    try {
      const cfg = await IncidentWatchConfig.findOne({ key: "default" })
        .select("memoryThresholdPct dbLatencyThresholdMs")
        .lean();
      if (cfg) {
        memThreshold = cfg.memoryThresholdPct ?? memThreshold;
        dbThreshold = cfg.dbLatencyThresholdMs ?? dbThreshold;
      }
    } catch {
      // ignore
    }
  }

  let status: SystemHealthSnapshot["status"] = "healthy";
  if (!dbConnected || heapUsedPct >= Math.min(98, memThreshold + 10) || (dbLatencyMs >= 0 && dbLatencyMs > dbThreshold * 2)) {
    status = "critical";
  } else if (heapUsedPct >= memThreshold || (dbLatencyMs >= 0 && dbLatencyMs > dbThreshold)) {
    status = "degraded";
  }

  return {
    ok: dbConnected && status !== "critical",
    status,
    dbConnected,
    dbLatencyMs,
    heapUsedMb,
    heapTotalMb,
    heapUsedPct,
    rssMb,
    uptimeSeconds,
    activeSseUsers: getConnectedSSEUserIds().length,
    checkedAt: new Date().toISOString(),
  };
}

export async function resolveIncidentRecipients(
  config: Pick<IIncidentWatchConfig, "includePlatformAdmins" | "recipientUserIds">
): Promise<string[]> {
  const ids = new Set<string>(
    (config.recipientUserIds || []).map((id) => id.toString())
  );

  if (config.includePlatformAdmins) {
    const admins = await User.find({
      isPlatformAdmin: true,
      isSuspended: { $ne: true },
      status: { $ne: "suspended" },
    })
      .select("_id")
      .lean();
    for (const a of admins) {
      ids.add(a._id.toString());
    }
  }

  if (ids.size === 0) return [];
  const activeUsers = await User.find({
    _id: { $in: Array.from(ids).map((id) => new mongoose.Types.ObjectId(id)) },
    isSuspended: { $ne: true },
    status: { $ne: "suspended" },
  })
    .select("_id")
    .lean();

  return activeUsers.map((u) => u._id.toString());
}

export function buildSpokenIncidentBriefing(
  incident: {
    title: string;
    severity: "critical" | "high" | "warning";
    summary: string;
    diagnosis?: string;
    suggestedFix?: string;
    route?: string;
  },
  lang: "en-US" | "bn-BD"
): string {
  if (lang === "bn-BD") {
    const sevLabel =
      incident.severity === "critical"
        ? "জরুরি ক্রিটিক্যাল"
        : incident.severity === "high"
          ? "গুরুত্বপূর্ণ"
          : "সতর্কতামূলক";
    const routePart = incident.route ? ` রুট ${incident.route}-এ সমস্যা ধরা পড়েছে।` : "";
    const fixPart = incident.suggestedFix
      ? ` করণীয়: ${incident.suggestedFix}`
      : "";
    return `ম্যানেজিও এআই সিস্টেম অ্যালার্ট। একটি ${sevLabel} সমস্যা পাওয়া গেছে: ${incident.title}। ${incident.summary}${routePart}${fixPart}`;
  }

  const routePart = incident.route ? ` Affected route: ${incident.route}.` : "";
  const fixPart = incident.suggestedFix
    ? ` Recommended action: ${incident.suggestedFix}`
    : "";
  return `Manageo AI Watchdog Alert. Severity ${incident.severity}. ${incident.title}. ${incident.summary}${routePart}${fixPart}`;
}

export async function triggerIncidentAlert(input: {
  title: string;
  severity: "critical" | "high" | "warning";
  source: "health_check" | "server_error" | "client_error" | "script" | "manual";
  summary: string;
  diagnosis?: string;
  suggestedFix?: string;
  route?: string;
  metrics?: Record<string, unknown>;
  fingerprint?: string;
  forceCall?: boolean;
}): Promise<{
  incident: IIncidentAlert;
  notifiedCount: number;
  deduplicated: boolean;
}> {
  await dbConnect();
  const config = await getOrCreateIncidentConfig();
  const fingerprint =
    input.fingerprint ||
    crypto
      .createHash("sha256")
      .update(`${input.source}:${input.route || ""}:${input.title}`)
      .digest("hex")
      .slice(0, 24);

  const cooldownCutoff = new Date(Date.now() - (config.cooldownSeconds || 300) * 1000);
  if (!input.forceCall) {
    const existing = await IncidentAlert.findOne({
      fingerprint,
      status: { $ne: "resolved" },
      lastOccurredAt: { $gte: cooldownCutoff },
    });

    if (existing) {
      existing.occurrences += 1;
      existing.lastOccurredAt = new Date();
      existing.summary = input.summary;
      if (input.metrics) existing.metrics = input.metrics;
      await existing.save();
      return { incident: existing, notifiedCount: 0, deduplicated: true };
    }
  }

  const recipientIds = await resolveIncidentRecipients(config);
  const recipientObjIds = recipientIds.map((id) => new mongoose.Types.ObjectId(id));

  const incident = await IncidentAlert.create({
    title: input.title.slice(0, 180),
    severity: input.severity,
    source: input.source,
    summary: input.summary.slice(0, 1200),
    diagnosis: (input.diagnosis || input.summary).slice(0, 1200),
    suggestedFix: (
      input.suggestedFix || "Inspect /admin System Diagnostics and server logs."
    ).slice(0, 1200),
    route: input.route,
    metrics: input.metrics || {},
    status: "active",
    fingerprint,
    occurrences: 1,
    notifiedUserIds: recipientObjIds,
    lastOccurredAt: new Date(),
  });

  if (recipientIds.length > 0) {
    await Notification.insertMany(
      recipientObjIds.map((uid) => ({
        userId: uid,
        type: "SYSTEM_ALERT",
        title: `AI Alert (${input.severity.toUpperCase()}): ${incident.title}`,
        body: incident.summary,
        url: "/admin",
        entityType: "SYSTEM",
        entityId: incident._id.toString(),
        status: "SENT",
        metadata: { incidentId: incident._id.toString(), severity: input.severity },
      }))
    ).catch((err) => console.warn("[IncidentAlert] Notification insert warning:", err));
  }

  const shouldCall =
    config.enabled &&
    (input.forceCall || config.autoCallSeverities.includes(input.severity));

  if (shouldCall && recipientIds.length > 0) {
    const dto: AiIncidentCallDTO = {
      incidentId: incident._id.toString(),
      title: incident.title,
      severity: incident.severity,
      source: incident.source,
      summary: incident.summary,
      diagnosis: incident.diagnosis,
      suggestedFix: incident.suggestedFix,
      route: incident.route,
      metrics: incident.metrics as Record<string, unknown>,
      spokenBriefing: buildSpokenIncidentBriefing(incident, config.voiceLang),
      voiceLang: config.voiceLang,
      occurrences: incident.occurrences,
      createdAt: incident.createdAt.toISOString(),
    };

    publishCommEventToMany(recipientIds, {
      type: "ai:incident_call",
      incident: dto,
    });
  }

  return {
    incident,
    notifiedCount: shouldCall ? recipientIds.length : 0,
    deduplicated: false,
  };
}

export function verifyIncidentWebhookSecret(authHeader: string | null): boolean {
  const configured = (process.env.INCIDENT_WEBHOOK_SECRET || "").trim();
  if (!configured || !authHeader) return false;
  const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : authHeader.trim();
  const a = Buffer.from(token);
  const b = Buffer.from(configured);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}
