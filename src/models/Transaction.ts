import mongoose, { Schema, Document, Types } from 'mongoose';
import { applySoftDeleteMiddleware } from '@/lib/soft-delete';

export type InvestmentTransactionAction = 'deposit' | 'return' | 'withdraw' | 'loss';

export interface ITransaction extends Document {
  userId: Types.ObjectId;
  amount: mongoose.Types.Decimal128;
  currency: string;
  date: Date;
  accountId: Types.ObjectId;
  toAccountId?: Types.ObjectId;
  categoryId?: Types.ObjectId;
  description: string;
  type: 'income' | 'expense' | 'transfer';
  investmentAction?: InvestmentTransactionAction;
  transferId?: Types.ObjectId; // Links the two sides of a transfer
  transferDirection?: 'out' | 'in';
  tags: string[];
  receiptUrl?: string;
  receiptPublicId?: string;
  attachments?: {
    url: string;
    publicId: string;
    resourceType?: string;
    originalFilename?: string;
  }[];
  isDeleted?: boolean;
  deletedAt?: Date | null;
  purgeAt?: Date | null;
  deletedBy?: Types.ObjectId;
  deletionBatchId?: string;
  originalState?: Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
}

const TransactionSchema: Schema = new Schema({
  userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  amount: { type: Schema.Types.Decimal128, required: true },
  currency: { type: String, default: 'BDT' },
  date: { type: Date, required: true },
  accountId: { type: Schema.Types.ObjectId, ref: 'Account', required: true, index: true },
  toAccountId: { type: Schema.Types.ObjectId, ref: 'Account' },
  categoryId: { type: Schema.Types.ObjectId, ref: 'Category' },
  description: { type: String, required: true },
  type: { 
    type: String, 
    enum: ['income', 'expense', 'transfer'], 
    required: true 
  },
  investmentAction: {
    type: String,
    enum: ['deposit', 'return', 'withdraw', 'loss'],
  },
  transferId: { type: Schema.Types.ObjectId },
  transferDirection: { type: String, enum: ['out', 'in'] },
  tags: { type: [String], default: [] },
  receiptUrl: { type: String },
  receiptPublicId: { type: String },
  attachments: [{
    url: { type: String, required: true },
    publicId: { type: String, required: true },
    resourceType: { type: String },
    originalFilename: { type: String }
  }],
}, { timestamps: true });

// Compound indexes for high-performance financial reads
TransactionSchema.index({ userId: 1, date: -1, createdAt: -1 });
TransactionSchema.index({ userId: 1, accountId: 1, date: -1 });
TransactionSchema.index({ userId: 1, type: 1, date: -1 });

applySoftDeleteMiddleware(TransactionSchema);

export default mongoose.models.Transaction || mongoose.model<ITransaction>('Transaction', TransactionSchema);
