import mongoose, { Schema, Document, Types } from "mongoose";

export interface IIncidentWatchConfig extends Document {
  key: string;
  enabled: boolean;
  includePlatformAdmins: boolean;
  recipientUserIds: Types.ObjectId[];
  autoCallSeverities: Array<"critical" | "high" | "warning">;
  cooldownSeconds: number;
  voiceLang: "en-US" | "bn-BD";
  memoryThresholdPct: number;
  dbLatencyThresholdMs: number;
  createdAt: Date;
  updatedAt: Date;
}

const IncidentWatchConfigSchema = new Schema<IIncidentWatchConfig>(
  {
    key: { type: String, default: "default", unique: true },
    enabled: { type: Boolean, default: true },
    includePlatformAdmins: { type: Boolean, default: true },
    recipientUserIds: [{ type: Schema.Types.ObjectId, ref: "User" }],
    autoCallSeverities: {
      type: [String],
      enum: ["critical", "high", "warning"],
      default: ["critical", "high"],
    },
    cooldownSeconds: { type: Number, default: 300, min: 15, max: 86400 },
    voiceLang: { type: String, enum: ["en-US", "bn-BD"], default: "en-US" },
    memoryThresholdPct: { type: Number, default: 85, min: 50, max: 99 },
    dbLatencyThresholdMs: { type: Number, default: 1500, min: 200, max: 20000 },
  },
  { timestamps: true }
);

export default mongoose.models.IncidentWatchConfig ||
  mongoose.model<IIncidentWatchConfig>("IncidentWatchConfig", IncidentWatchConfigSchema);
