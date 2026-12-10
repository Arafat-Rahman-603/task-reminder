import mongoose, { Schema, Document, Types } from "mongoose";

export interface IChatParticipant {
  userId: Types.ObjectId;
  role: "admin" | "member";
  joinedAt: Date;
  lastReadAt: Date;
  muted: boolean;
  pinned: boolean;
}

export interface IChatLastMessage {
  messageId: Types.ObjectId;
  senderId: Types.ObjectId;
  senderName: string;
  text: string;
  type: "text" | "attachment" | "call" | "system";
  createdAt: Date;
}

export type GroupPermissionScopeType = "everyone" | "admins_only" | "selected_members";

export interface IGroupPermissions {
  sendMessages: GroupPermissionScopeType;
  editGroupInfo: GroupPermissionScopeType;
  addMembers: GroupPermissionScopeType;
  startCalls: GroupPermissionScopeType;
  pinMessages: GroupPermissionScopeType;
  allowedSenders: Types.ObjectId[];
  allowedInfoEditors: Types.ObjectId[];
  allowedMemberAdders: Types.ObjectId[];
  allowedCallStarters: Types.ObjectId[];
  allowedMessagePinners: Types.ObjectId[];
}

export interface IChatConversation extends Document {
  type: "direct" | "group";
  directKey?: string;
  name?: string;
  description?: string;
  avatarColor?: string;
  workspaceId?: Types.ObjectId;
  isWorkspaceChannel?: boolean;
  groupPermissions?: IGroupPermissions;
  createdBy: Types.ObjectId;
  requestStatus: "pending" | "accepted" | "declined";
  requestedBy?: Types.ObjectId;
  requestMessageCount: number;
  participants: IChatParticipant[];
  lastMessage?: IChatLastMessage;
  lastMessageAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

const ChatParticipantSchema = new Schema<IChatParticipant>(
  {
    userId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    role: { type: String, enum: ["admin", "member"], default: "member" },
    joinedAt: { type: Date, default: Date.now },
    lastReadAt: { type: Date, default: Date.now },
    muted: { type: Boolean, default: false },
    pinned: { type: Boolean, default: false },
  },
  { _id: false }
);

const ChatLastMessageSchema = new Schema<IChatLastMessage>(
  {
    messageId: { type: Schema.Types.ObjectId, required: true },
    senderId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    senderName: { type: String, required: true },
    text: { type: String, default: "" },
    type: {
      type: String,
      enum: ["text", "attachment", "call", "system"],
      default: "text",
    },
    createdAt: { type: Date, default: Date.now },
  },
  { _id: false }
);

const ChatConversationSchema = new Schema<IChatConversation>(
  {
    type: { type: String, enum: ["direct", "group"], required: true, index: true },
    directKey: { type: String, unique: true, sparse: true },
    name: { type: String, trim: true, maxlength: 100 },
    description: { type: String, trim: true, maxlength: 300 },
    avatarColor: { type: String, default: "#6366f1" },
    workspaceId: { type: Schema.Types.ObjectId, ref: "Workspace", index: true },
    isWorkspaceChannel: { type: Boolean, default: false },
    groupPermissions: {
      sendMessages: {
        type: String,
        enum: ["everyone", "admins_only", "selected_members"],
        default: "everyone",
      },
      editGroupInfo: {
        type: String,
        enum: ["admins_only", "everyone", "selected_members"],
        default: "admins_only",
      },
      addMembers: {
        type: String,
        enum: ["admins_only", "everyone", "selected_members"],
        default: "admins_only",
      },
      startCalls: {
        type: String,
        enum: ["everyone", "admins_only", "selected_members"],
        default: "everyone",
      },
      pinMessages: {
        type: String,
        enum: ["admins_only", "everyone", "selected_members"],
        default: "admins_only",
      },
      allowedSenders: { type: [{ type: Schema.Types.ObjectId, ref: "User" }], default: [] },
      allowedInfoEditors: { type: [{ type: Schema.Types.ObjectId, ref: "User" }], default: [] },
      allowedMemberAdders: { type: [{ type: Schema.Types.ObjectId, ref: "User" }], default: [] },
      allowedCallStarters: { type: [{ type: Schema.Types.ObjectId, ref: "User" }], default: [] },
      allowedMessagePinners: { type: [{ type: Schema.Types.ObjectId, ref: "User" }], default: [] },
    },
    createdBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
    requestStatus: {
      type: String,
      enum: ["pending", "accepted", "declined"],
      default: "accepted",
      index: true,
    },
    requestedBy: { type: Schema.Types.ObjectId, ref: "User" },
    requestMessageCount: { type: Number, default: 0 },
    participants: { type: [ChatParticipantSchema], required: true },
    lastMessage: { type: ChatLastMessageSchema, default: undefined },
    lastMessageAt: { type: Date, default: Date.now, index: true },
  },
  { timestamps: true }
);

ChatConversationSchema.index({ "participants.userId": 1, lastMessageAt: -1 });
ChatConversationSchema.index({ workspaceId: 1, isWorkspaceChannel: 1 });

export function buildDirectConversationKey(userIdA: string, userIdB: string): string {
  return [userIdA, userIdB].sort().join(":");
}

export default mongoose.models.ChatConversation ||
  mongoose.model<IChatConversation>("ChatConversation", ChatConversationSchema);
