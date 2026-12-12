import mongoose, { Schema, Document, Types } from "mongoose";

export interface IUploadedAsset extends Document {
  publicId: string;
  ownerId: Types.ObjectId;
  folder: string;
  resourceType: string;
  sizeBytes?: number;
  createdAt: Date;
  updatedAt: Date;
}

const UploadedAssetSchema = new Schema<IUploadedAsset>(
  {
    publicId: { type: String, required: true, unique: true, trim: true },
    ownerId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    folder: { type: String, required: true, trim: true },
    resourceType: { type: String, default: "auto" },
    sizeBytes: { type: Number, default: 0 },
  },
  { timestamps: true }
);

export default mongoose.models.UploadedAsset ||
  mongoose.model<IUploadedAsset>("UploadedAsset", UploadedAssetSchema);
