import mongoose, { Schema, Document, Model } from "mongoose";
import type { IMcpKeyScopes } from "@/models/McpApiKey";

export interface IOAuthAccessToken extends Document {
  tokenHash: string;
  refreshTokenHash?: string | null;
  clientId: string;
  userId: mongoose.Types.ObjectId;
  workspaceId: mongoose.Types.ObjectId;
  scopes: IMcpKeyScopes;
  scopeString: string;
  resource?: string;
  revokedAt?: Date | null;
  expiresAt: Date;
  refreshExpiresAt: Date;
  lastUsedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const OAuthAccessTokenSchema = new Schema<IOAuthAccessToken>(
  {
    tokenHash: { type: String, required: true, unique: true },
    refreshTokenHash: {
      type: String,
      unique: true,
      sparse: true,
      default: undefined,
    },
    clientId: { type: String, required: true, index: true },
    userId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    workspaceId: {
      type: Schema.Types.ObjectId,
      ref: "Workspace",
      required: true,
      index: true,
    },
    scopes: {
      read: { type: Boolean, default: true },
      write: { type: Boolean, default: true },
      delete: { type: Boolean, default: false },
      finance: { type: Boolean, default: false },
      modules: {
        tasks: { type: Boolean, default: true },
        routines: { type: Boolean, default: true },
        notes: { type: Boolean, default: true },
        ideas: { type: Boolean, default: true },
        finance: { type: Boolean, default: false },
        customSections: { type: Boolean, default: true },
        documents: { type: Boolean, default: true },
        trash: { type: Boolean, default: true },
      },
    },
    scopeString: { type: String, required: true },
    resource: { type: String },
    revokedAt: { type: Date, default: null },
    expiresAt: { type: Date, required: true, index: true },
    refreshExpiresAt: { type: Date, required: true },
    lastUsedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

OAuthAccessTokenSchema.index({ refreshExpiresAt: 1 }, { expireAfterSeconds: 0 });

export const OAuthAccessToken: Model<IOAuthAccessToken> =
  mongoose.models.OAuthAccessToken ||
  mongoose.model<IOAuthAccessToken>("OAuthAccessToken", OAuthAccessTokenSchema);
