import mongoose, { Schema, Document, Types } from "mongoose";

export interface ICallParticipantLog {
  userId: Types.ObjectId;
  joinedAt: Date;
  leftAt?: Date | null;
}

export interface ICallSession extends Document {
  roomCode: string;
  conversationId?: Types.ObjectId;
  workspaceId?: Types.ObjectId;
  title?: string;
  callCategory: "direct" | "professional";
  agenda?: string;
  mode: "audio" | "video";
  isGroup: boolean;
  hostId: Types.ObjectId;
  invitedUserIds: Types.ObjectId[];
  kickedUserIds: Types.ObjectId[];
  participantLogs: ICallParticipantLog[];
  status: "ringing" | "active" | "ended" | "missed" | "declined";
  isLocked: boolean;
  startedAt: Date;
  answeredAt?: Date | null;
  connectedAt?: Date | null;
  endedAt?: Date | null;
  durationSeconds?: number;
  createdAt: Date;
  updatedAt: Date;
}

const CallParticipantLogSchema = new Schema<ICallParticipantLog>(
  {
    userId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    joinedAt: { type: Date, default: Date.now },
    leftAt: { type: Date, default: null },
  },
  { _id: false }
);

const CallSessionSchema = new Schema<ICallSession>(
  {
    roomCode: { type: String, required: true, unique: true, index: true },
    conversationId: {
      type: Schema.Types.ObjectId,
      ref: "ChatConversation",
      index: true,
    },
    workspaceId: {
      type: Schema.Types.ObjectId,
      ref: "Workspace",
      index: true,
    },
    title: { type: String, trim: true, maxlength: 120 },
    callCategory: {
      type: String,
      enum: ["direct", "professional"],
      default: "direct",
    },
    agenda: { type: String, trim: true, maxlength: 280 },
    mode: { type: String, enum: ["audio", "video"], required: true, default: "video" },
    isGroup: { type: Boolean, default: false },
    hostId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    invitedUserIds: [{ type: Schema.Types.ObjectId, ref: "User" }],
    kickedUserIds: { type: [{ type: Schema.Types.ObjectId, ref: "User" }], default: [] },
    participantLogs: { type: [CallParticipantLogSchema], default: [] },
    status: {
      type: String,
      enum: ["ringing", "active", "ended", "missed", "declined"],
      default: "ringing",
      index: true,
    },
    isLocked: { type: Boolean, default: false },
    startedAt: { type: Date, default: Date.now },
    answeredAt: { type: Date, default: null },
    connectedAt: { type: Date, default: null },
    endedAt: { type: Date, default: null },
    durationSeconds: { type: Number, default: 0 },
  },
  { timestamps: true }
);

CallSessionSchema.index({ conversationId: 1, status: 1 });
CallSessionSchema.index({ invitedUserIds: 1, createdAt: -1 });

export default mongoose.models.CallSession ||
  mongoose.model<ICallSession>("CallSession", CallSessionSchema);
