import { NextRequest, NextResponse } from "next/server";
import dbConnect from "@/lib/db";
import Invoice from "@/models/Invoice";
import { checkCommRateLimit, getClientIp } from "@/lib/comm/rate-limit";

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ token: string }> }
) {
  try {
    const clientIp = getClientIp(req);
    const rate = checkCommRateLimit(`invoice-verify:${clientIp}`, 60, 60_000);
    if (!rate.allowed) {
      return NextResponse.json({ error: "Too many verification requests" }, { status: 429 });
    }

    const { token } = await params;
    if (!token || !/^[0-9a-f]{64}$/i.test(token.trim())) {
      return NextResponse.json({ error: "Invalid verification token format" }, { status: 400 });
    }

    await dbConnect();

    const invoice = await Invoice.findOne({
      qrVerificationToken: token.trim(),
      status: { $ne: "draft" },
    }).lean();

    if (!invoice) {
      return NextResponse.json({ error: "Invoice not found or invalid token" }, { status: 404 });
    }

    // Minimal public verification payload
    const payload = {
      invoiceNumber: invoice.invoiceNumber,
      status: invoice.status,
      issueDate: invoice.issueDate,
      clientName: invoice.clientName,
      totalAmount: invoice.totalAmount?.toString(),
      currency: invoice.currency,
    };

    const res = NextResponse.json(payload);
    res.headers.set("Cache-Control", "no-store, max-age=0");
    return res;
  } catch (error) {
    console.error("Verification error:", error);
    return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
  }
}
