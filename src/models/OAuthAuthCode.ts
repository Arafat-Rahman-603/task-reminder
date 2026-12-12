import mongoose, { Schema, Document, Model } from "mongoose";
import type { IMcpKeyScopes } from "@/models/McpApiKey";

export interface IOAuthAuthCode extends Document {
  codeHash: string;
  clientId: string;
  userId: mongoose.Types.ObjectId;
  workspaceId: mongoose.Types.ObjectId;
  redirectUri: string;
  codeChallenge: string;
  codeChallengeMethod: "S256";
  scopes: IMcpKeyScopes;
  scopeString: string;
  resource?: string;
  consumedAt?: Date | null;
  expiresAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

const OAuthAuthCodeSchema = new Schema<IOAuthAuthCode>(
  {
    codeHash: { type: String, required: true, unique: true },
    clientId: { type: String, required: true, index: true },
    userId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    workspaceId: {
      type: Schema.Types.ObjectId,
      ref: "Workspace",
      required: true,
      index: true,
    },
    redirectUri: { type: String, required: true },
    codeChallenge: { type: String, required: true },
    codeChallengeMethod: {
      type: String,
      enum: ["S256"],
      default: "S256",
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
    consumedAt: { type: Date, default: null },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true }
);

OAuthAuthCodeSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const OAuthAuthCode: Model<IOAuthAuthCode> =
  mongoose.models.OAuthAuthCode ||
  mongoose.model<IOAuthAuthCode>("OAuthAuthCode", OAuthAuthCodeSchema);
