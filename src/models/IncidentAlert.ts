import mongoose, { Schema, Document, Types } from "mongoose";

export interface IIncidentAlert extends Document {
  title: string;
  severity: "critical" | "high" | "warning";
  source: "health_check" | "server_error" | "client_error" | "script" | "manual";
  summary: string;
  diagnosis: string;
  suggestedFix: string;
  route?: string;
  metrics?: Record<string, unknown>;
  status: "active" | "acknowledged" | "resolved";
  fingerprint: string;
  occurrences: number;
  notifiedUserIds: Types.ObjectId[];
  acknowledgedBy?: Types.ObjectId | null;
  acknowledgedAt?: Date | null;
  resolvedAt?: Date | null;
  lastOccurredAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

const IncidentAlertSchema = new Schema<IIncidentAlert>(
  {
    title: { type: String, required: true, trim: true, maxlength: 180 },
    severity: {
      type: String,
      enum: ["critical", "high", "warning"],
      required: true,
      default: "high",
      index: true,
    },
    source: {
      type: String,
      enum: ["health_check", "server_error", "client_error", "script", "manual"],
      default: "server_error",
    },
    summary: { type: String, required: true, maxlength: 1200 },
    diagnosis: { type: String, default: "", maxlength: 1200 },
    suggestedFix: { type: String, default: "", maxlength: 1200 },
    route: { type: String, trim: true, maxlength: 240 },
    metrics: { type: Schema.Types.Mixed, default: {} },
    status: {
      type: String,
      enum: ["active", "acknowledged", "resolved"],
      default: "active",
      index: true,
    },
    fingerprint: { type: String, required: true, index: true },
    occurrences: { type: Number, default: 1 },
    notifiedUserIds: [{ type: Schema.Types.ObjectId, ref: "User" }],
    acknowledgedBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
    acknowledgedAt: { type: Date, default: null },
    resolvedAt: { type: Date, default: null },
    lastOccurredAt: { type: Date, default: Date.now },
  },
  { timestamps: true }
);

IncidentAlertSchema.index({ fingerprint: 1, status: 1, lastOccurredAt: -1 });
IncidentAlertSchema.index({ createdAt: -1 });

export default mongoose.models.IncidentAlert ||
  mongoose.model<IIncidentAlert>("IncidentAlert", IncidentAlertSchema);
