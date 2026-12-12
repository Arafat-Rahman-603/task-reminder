import mongoose, { Document, Schema } from 'mongoose';
import { applySoftDeleteMiddleware } from '@/lib/soft-delete';

export interface IVaultItem extends Document {
  userId: mongoose.Types.ObjectId;
  title: string;
  category: string;
  encryptedData: string;
  iv: string;
  salt: string;
  isCustomPassword?: boolean;
  customPasswordHash?: string;
  keyVersion?: number;
  imageUrl?: string;
  imageId?: string;
  attachments?: {
    url: string;
    publicId: string;
    resourceType?: string;
    originalFilename?: string;
  }[];
  notes?: string;
  website?: string;
  iconEmoji?: string;
  isDeleted?: boolean;
  deletedAt?: Date | null;
  purgeAt?: Date | null;
  deletedBy?: mongoose.Types.ObjectId;
  deletionBatchId?: string;
  createdAt: Date;
  updatedAt: Date;
}

const VaultItemSchema = new Schema<IVaultItem>({
  userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  title: { type: String, required: true },
  category: { type: String, default: 'Login' },
  encryptedData: { type: String, required: true },
  iv: { type: String, required: true },
  salt: { type: String, required: true },
  isCustomPassword: { type: Boolean, default: false },
  customPasswordHash: { type: String },
  keyVersion: { type: Number, default: 1 },
  imageUrl: { type: String },
  imageId: { type: String },
  attachments: [{
    url: { type: String, required: true },
    publicId: { type: String, required: true },
    resourceType: { type: String },
    originalFilename: { type: String }
  }],
  notes: { type: String, default: '' },
  website: { type: String, default: '' },
  iconEmoji: { type: String, default: '' },
}, {
  timestamps: true,
});

VaultItemSchema.index({ userId: 1, createdAt: -1 });

applySoftDeleteMiddleware(VaultItemSchema);

export default mongoose.models.VaultItem || mongoose.model<IVaultItem>('VaultItem', VaultItemSchema);
