"use server";

import dbConnect from "@/lib/db";
import Invoice from "@/models/Invoice";
import Transaction from "@/models/Transaction";
import Counter from "@/models/Counter";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import crypto from "crypto";
import { z } from "zod";
import mongoose from "mongoose";
import { toCents, toDecimal } from "@/lib/finance";
import { deleteImage } from "@/lib/cloudinary-server";

const createInvoiceSchema = z.object({
  transactionId: z.string().trim().optional(),
  clientName: z.string().trim().min(1, "Client name is required").max(200),
  clientEmail: z.string().trim().email("Invalid client email").max(254).optional().or(z.literal("")),
  clientAddress: z.string().trim().max(500).optional(),
  items: z
    .array(
      z.object({
        description: z.string().trim().min(1, "Item description is required").max(300),
        quantity: z.number().finite().positive("Quantity must be positive").max(1_000_000),
        unitPrice: z.number().finite().nonnegative("Unit price cannot be negative").max(1_000_000_000),
      })
    )
    .min(1, "At least one invoice item is required")
    .max(200),
  taxRate: z.number().finite().min(0).max(100).optional().default(0),
  discountAmount: z.number().finite().nonnegative().max(1_000_000_000).optional().default(0),
  currency: z.string().trim().min(1).max(10).optional().default("BDT"),
  notes: z.string().trim().max(2000).optional(),
});

export async function createInvoice(data: {
  transactionId?: string;
  clientName: string;
  clientEmail?: string;
  clientAddress?: string;
  items: { description: string; quantity: number; unitPrice: number }[];
  taxRate?: number;
  discountAmount?: number;
  currency?: string;
  notes?: string;
}) {
  const session = await getServerSession(authOptions);
  if (!session || !session.user) throw new Error("Unauthorized");
  // @ts-ignore
  const userId = session.user.id;

  const validated = createInvoiceSchema.parse(data);
  await dbConnect();

  if (validated.transactionId) {
    if (!mongoose.Types.ObjectId.isValid(validated.transactionId)) {
      throw new Error("Invalid transactionId");
    }
    const tx = await Transaction.findOne({ _id: validated.transactionId, userId });
    if (!tx) throw new Error("Transaction not found or unauthorized");
  }

  // Generate unique sequential invoice number
  const counter = await Counter.findByIdAndUpdate(
    { _id: "invoiceNumber" },
    { $inc: { seq: 1 } },
    { returnDocument: "after", upsert: true }
  );
  const invoiceNumber = `INV-${String(counter.seq).padStart(5, "0")}`;

  // Server-side financial calculations using integer cents
  let subtotalCents = 0;
  const items = validated.items.map((item) => {
    const lineCents = Math.round(item.quantity * toCents(item.unitPrice));
    subtotalCents += lineCents;
    return {
      description: item.description,
      quantity: item.quantity,
      unitPrice: toDecimal(toCents(item.unitPrice)),
      amount: toDecimal(lineCents),
    };
  });

  const taxRate = validated.taxRate ?? 0;
  const taxCents = Math.round((subtotalCents * taxRate) / 100);
  const discountCents = toCents(validated.discountAmount ?? 0);
  const totalCents = subtotalCents + taxCents - discountCents;

  if (!Number.isFinite(totalCents) || totalCents < 0) {
    throw new Error("Total amount cannot be negative or invalid");
  }

  // Opaque QR token
  const qrVerificationToken = crypto.randomBytes(32).toString("hex");

  const invoice = await Invoice.create({
    userId,
    transactionId: validated.transactionId || undefined,
    invoiceNumber,
    issueDate: new Date(),
    clientName: validated.clientName,
    clientEmail: validated.clientEmail || undefined,
    clientAddress: validated.clientAddress,
    items,
    subtotal: toDecimal(subtotalCents),
    taxRate,
    taxAmount: toDecimal(taxCents),
    discountAmount: toDecimal(discountCents),
    totalAmount: toDecimal(totalCents),
    currency: validated.currency || "BDT",
    notes: validated.notes,
    qrVerificationToken,
  });

  return { success: true, invoice: JSON.parse(JSON.stringify(invoice)) };
}

export async function getInvoices() {
  const session = await getServerSession(authOptions);
  if (!session || !session.user) throw new Error("Unauthorized");
  // @ts-ignore
  const userId = session.user.id;
  await dbConnect();

  const invoices = await Invoice.find({ userId }).sort({ createdAt: -1 }).lean();
  return JSON.parse(JSON.stringify(invoices));
}

export async function getInvoiceByNumber(invoiceNumber: string) {
  const session = await getServerSession(authOptions);
  if (!session || !session.user) throw new Error("Unauthorized");
  // @ts-ignore
  const userId = session.user.id;
  await dbConnect();

  const invoice = await Invoice.findOne({ invoiceNumber, userId }).lean();
  if (!invoice) throw new Error("Invoice not found");
  return JSON.parse(JSON.stringify(invoice));
}

export async function issueInvoice(id: string) {
  const session = await getServerSession(authOptions);
  if (!session || !session.user) throw new Error("Unauthorized");
  // @ts-ignore
  const userId = session.user.id;
  if (!mongoose.Types.ObjectId.isValid(id)) throw new Error("Invalid invoice ID");
  await dbConnect();

  const existing = await Invoice.findOne({ _id: id, userId, status: "draft" }).select("pdfPublicId").lean() as {
    pdfPublicId?: string;
  } | null;
  if (!existing) throw new Error("Invoice not found or cannot be issued");

  const invoice = await Invoice.findOneAndUpdate(
    { _id: id, userId, status: "draft" },
    { $set: { status: "issued" }, $unset: { pdfPublicId: 1 } },
    { returnDocument: "after" }
  );
  if (!invoice) throw new Error("Invoice not found or cannot be issued");

  if (existing.pdfPublicId) {
    deleteImage(existing.pdfPublicId).catch(console.error);
  }
  return { success: true };
}

export async function voidInvoice(id: string) {
  const session = await getServerSession(authOptions);
  if (!session || !session.user) throw new Error("Unauthorized");
  // @ts-ignore
  const userId = session.user.id;
  if (!mongoose.Types.ObjectId.isValid(id)) throw new Error("Invalid invoice ID");
  await dbConnect();

  const existing = await Invoice.findOne({ _id: id, userId, status: { $in: ["draft", "issued"] } })
    .select("pdfPublicId")
    .lean() as { pdfPublicId?: string } | null;
  if (!existing) throw new Error("Invoice not found or cannot be voided");

  const invoice = await Invoice.findOneAndUpdate(
    { _id: id, userId, status: { $in: ["draft", "issued"] } },
    { $set: { status: "voided" }, $unset: { pdfPublicId: 1 } },
    { returnDocument: "after" }
  );
  if (!invoice) throw new Error("Invoice not found or cannot be voided");

  if (existing.pdfPublicId) {
    deleteImage(existing.pdfPublicId).catch(console.error);
  }
  return { success: true };
}
