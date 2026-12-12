export const dynamic = 'force-dynamic';
import { NextResponse } from "next/server";
import dbConnect from "@/lib/db";
import ChatConversation from "@/models/ChatConversation";
import ChatMessage from "@/models/ChatMessage";
import { destroyCloudinaryAttachments } from "@/lib/comm/cloudinary-cleanup";
import { purgeExpiredTrash } from "@/lib/trash-service";
import { verifyCronSecret } from "@/lib/security-server";

export async function GET(req: Request) {
  try {
    const authError = verifyCronSecret(req);
    if (authError) {
      return authError;
    }

    const result = await purgeExpiredTrash(100, process.env.CRON_SECRET);

    // Also purge expired 24-hour disappearing chat messages & clean up their Cloudinary attachments
    let expiredMessagesPurged = 0;
    try {
      await dbConnect();
      const now = new Date();
      const expiredMsgs = await ChatMessage.find({
        expiresAt: { $ne: null, $lte: now },
      })
        .select("_id attachments")
        .limit(200)
        .lean();

      if (expiredMsgs.length > 0) {
        const atts = expiredMsgs.flatMap((m) => m.attachments || []);
        if (atts.length > 0) {
          await destroyCloudinaryAttachments(atts).catch(() => {});
        }
        const expiredIds = expiredMsgs.map((m) => m._id);
        await ChatConversation.updateMany(
          { "lastMessage.messageId": { $in: expiredIds } },
          { $set: { "lastMessage.text": "Disappearing message expired" } }
        ).catch(() => {});
        const delRes = await ChatMessage.deleteMany({
          _id: { $in: expiredIds },
        });
        expiredMessagesPurged = delRes.deletedCount || 0;
      }
    } catch (msgErr) {
      console.warn("Disappearing message purge warning:", msgErr);
    }

    return NextResponse.json({
      success: result.success,
      purgedCount: result.purgedCount,
      expiredMessagesPurged,
      errors: result.errors,
      timestamp: new Date().toISOString(),
    });
  } catch (error: unknown) {
    console.error("Trash purge cron error:", error);
    return NextResponse.json({ error: "Internal Server Error", details: error instanceof Error ? error.message : "Unknown error" }, { status: 500 });
  }
}
