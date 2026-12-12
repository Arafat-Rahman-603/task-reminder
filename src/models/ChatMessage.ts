import mongoose, { Schema, Document, Types } from "mongoose";

export interface IChatAttachment {
  url: string;
  publicId: string;
  resourceType?: string;
  originalFilename?: string;
}

export interface IChatReplyPreview {
  messageId: Types.ObjectId;
  senderName: string;
  preview: string;
}

export interface IChatReaction {
  emoji: string;
  userIds: Types.ObjectId[];
}

export interface IChatReadReceipt {
  userId: Types.ObjectId;
  readAt: Date;
}

export interface IChatCallMetadata {
  callId: string;
  roomCode?: string;
  mode: "audio" | "video";
  status: "ringing" | "active" | "ended" | "missed" | "declined";
  durationSeconds?: number;
  participantCount?: number;
}

export interface IChatMessageEncryption {
  alg: "ECDH-P256-AES256GCM";
  iv: string;
  senderPublicKey: string;
  keyVersion?: number;
}

export interface IChatMessage extends Document {
  conversationId: Types.ObjectId;
  senderId: Types.ObjectId;
  type: "text" | "attachment" | "call" | "system";
  content: string;
  encryptedContent?: string;
  encryption?: IChatMessageEncryption;
  expiresAt?: Date | null;
  attachments: IChatAttachment[];
  replyTo?: IChatReplyPreview;
  reactions: IChatReaction[];
  readBy: IChatReadReceipt[];
  callMetadata?: IChatCallMetadata;
  editedAt?: Date | null;
  pinnedAt?: Date | null;
  pinnedBy?: Types.ObjectId | null;
  viewOnce?: boolean;
  viewOnceOpenedBy?: Types.ObjectId[];
  isDeleted: boolean;
  deletedAt?: Date | null;
  deletedForUserIds: Types.ObjectId[];
  createdAt: Date;
  updatedAt: Date;
}

const ChatAttachmentSchema = new Schema<IChatAttachment>(
  {
    url: { type: String, required: true },
    publicId: { type: String, required: true },
    resourceType: { type: String },
    originalFilename: { type: String },
  },
  { _id: false }
);

const ChatReplyPreviewSchema = new Schema<IChatReplyPreview>(
  {
    messageId: { type: Schema.Types.ObjectId, required: true },
    senderName: { type: String, required: true },
    preview: { type: String, default: "" },
  },
  { _id: false }
);

const ChatReactionSchema = new Schema<IChatReaction>(
  {
    emoji: { type: String, required: true, maxlength: 16 },
    userIds: [{ type: Schema.Types.ObjectId, ref: "User" }],
  },
  { _id: false }
);

const ChatReadReceiptSchema = new Schema<IChatReadReceipt>(
  {
    userId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    readAt: { type: Date, default: Date.now },
  },
  { _id: false }
);

const ChatCallMetadataSchema = new Schema<IChatCallMetadata>(
  {
    callId: { type: String, required: true },
    roomCode: { type: String },
    mode: { type: String, enum: ["audio", "video"], default: "video" },
    status: {
      type: String,
      enum: ["ringing", "active", "ended", "missed", "declined"],
      default: "ringing",
    },
    durationSeconds: { type: Number },
    participantCount: { type: Number },
  },
  { _id: false }
);

const ChatMessageSchema = new Schema<IChatMessage>(
  {
    conversationId: {
      type: Schema.Types.ObjectId,
      ref: "ChatConversation",
      required: true,
      index: true,
    },
    senderId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    type: {
      type: String,
      enum: ["text", "attachment", "call", "system"],
      default: "text",
    },
    content: { type: String, default: "", maxlength: 5000 },
    encryptedContent: { type: String, default: undefined, maxlength: 16000 },
    encryption: {
      type: {
        alg: { type: String, enum: ["ECDH-P256-AES256GCM"] },
        iv: { type: String },
        senderPublicKey: { type: String },
        keyVersion: { type: Number, default: 1 },
      },
      default: undefined,
      _id: false,
    },
    expiresAt: { type: Date, default: null },
    attachments: { type: [ChatAttachmentSchema], default: [] },
    replyTo: { type: ChatReplyPreviewSchema, default: undefined },
    reactions: { type: [ChatReactionSchema], default: [] },
    readBy: { type: [ChatReadReceiptSchema], default: [] },
    callMetadata: { type: ChatCallMetadataSchema, default: undefined },
    editedAt: { type: Date, default: null },
    pinnedAt: { type: Date, default: null },
    pinnedBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
    viewOnce: { type: Boolean, default: false },
    viewOnceOpenedBy: {
      type: [{ type: Schema.Types.ObjectId, ref: "User" }],
      default: [],
    },
    isDeleted: { type: Boolean, default: false },
    deletedAt: { type: Date, default: null },
    deletedForUserIds: {
      type: [{ type: Schema.Types.ObjectId, ref: "User" }],
      default: [],
    },
  },
  { timestamps: true }
);

ChatMessageSchema.index({ conversationId: 1, createdAt: -1 });
ChatMessageSchema.index({ conversationId: 1, pinnedAt: -1 });
ChatMessageSchema.index({ "callMetadata.callId": 1 }, { sparse: true });
ChatMessageSchema.index({ expiresAt: 1 }, { sparse: true });

export default mongoose.models.ChatMessage ||
  mongoose.model<IChatMessage>("ChatMessage", ChatMessageSchema);
