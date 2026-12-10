import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import mongoose from "mongoose";
import { z } from "zod";
import { authOptions } from "@/lib/auth";
import dbConnect from "@/lib/db";
import IncidentAlert from "@/models/IncidentAlert";
import User from "@/models/User";
import { publishCommEventToMany } from "@/lib/notifications/sse-service";

export const dynamic = "force-dynamic";

const UpdateIncidentSchema = z.object({
  action: z.enum(["acknowledge", "resolve"]),
});

export async function PATCH(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { id } = await context.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return NextResponse.json({ error: "Invalid incident ID" }, { status: 400 });
    }

    const body = await req.json().catch(() => null);
    const parsed = UpdateIncidentSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ error: "Invalid action" }, { status: 400 });
    }

    await dbConnect();
    const userId = session.user.id;
    const [user, incident] = await Promise.all([
      User.findById(userId).select("isPlatformAdmin").lean(),
      IncidentAlert.findById(id),
    ]);

    if (!incident) {
      return NextResponse.json({ error: "Incident not found" }, { status: 404 });
    }

    const isAdmin = Boolean(user?.isPlatformAdmin);
    const isNotified = incident.notifiedUserIds.some(
      (uid: mongoose.Types.ObjectId) => uid.toString() === userId
    );
    if (!isAdmin && !isNotified) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    const now = new Date();
    const nextStatus = parsed.data.action === "resolve" ? "resolved" : "acknowledged";
    incident.status = nextStatus;
    if (!incident.acknowledgedBy) {
      incident.acknowledgedBy = new mongoose.Types.ObjectId(userId);
      incident.acknowledgedAt = now;
    }
    if (nextStatus === "resolved") {
      incident.resolvedAt = now;
    }
    await incident.save();

    const recipientIds = incident.notifiedUserIds.map((uid: mongoose.Types.ObjectId) =>
      uid.toString()
    );
    publishCommEventToMany(recipientIds, {
      type: "ai:incident_resolved",
      incidentId: incident._id.toString(),
      status: nextStatus,
    });

    return NextResponse.json({ incident: JSON.parse(JSON.stringify(incident)) });
  } catch (err) {
    console.error("PATCH /api/incidents/[id] error:", err);
    return NextResponse.json({ error: "Failed to update incident" }, { status: 500 });
  }
}
