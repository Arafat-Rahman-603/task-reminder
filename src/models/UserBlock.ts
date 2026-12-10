import mongoose, { Schema, Document, Types } from "mongoose";

export interface IUserBlock extends Document {
  blockerId: Types.ObjectId;
  blockedId: Types.ObjectId;
  reason?: string;
  createdAt: Date;
}

const UserBlockSchema = new Schema<IUserBlock>(
  {
    blockerId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    blockedId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    reason: { type: String, trim: true, maxlength: 240 },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

UserBlockSchema.index({ blockerId: 1, blockedId: 1 }, { unique: true });

export default mongoose.models.UserBlock ||
  mongoose.model<IUserBlock>("UserBlock", UserBlockSchema);
