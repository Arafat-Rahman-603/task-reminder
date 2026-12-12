import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import mongoose from "mongoose";
import { z } from "zod";
import { authOptions } from "@/lib/auth";
import dbConnect from "@/lib/db";
import User from "@/models/User";
import Workspace from "@/models/Workspace";
import WorkspaceMembership from "@/models/WorkspaceMembership";
import UpgradeRequest from "@/models/UpgradeRequest";
import ContactMessage from "@/models/ContactMessage";
import PlatformPlan from "@/models/PlatformPlan";
import CustomizerConfig from "@/models/CustomizerConfig";
import { ensurePersonalWorkspace } from "@/lib/workspace";
import { sendEmail } from "@/lib/email/resend";
import { escapeHtml, sanitizeEmailSubject } from "@/lib/security-utils";
import { checkCommRateLimit, getClientIp } from "@/lib/comm/rate-limit";

export const dynamic = "force-dynamic";

const customDetailsSchema = z
  .object({
    sections: z.coerce.number().int().min(1).max(1000).optional(),
    members: z.coerce.number().int().min(1).max(1000).optional(),
    storageGB: z.coerce.number().min(1).max(10000).optional(),
    customSections: z.coerce.number().int().min(1).max(1000).optional(),
  })
  .passthrough()
  .optional();

const upgradeRequestPostSchema = z.object({
  name: z.string().trim().min(1, "Name is required").max(120),
  email: z.string().trim().email("Valid email is required").max(254),
  company: z.string().trim().max(160).optional().or(z.literal("")),
  plan: z.string().trim().min(1).max(120).optional(),
  billingCycle: z.enum(["monthly", "annual", "yearly", "custom"]).optional(),
  customDetails: customDetailsSchema,
});

function isUserSuspended(user: { isSuspended?: boolean; accountStatus?: string; status?: string } | null | undefined) {
  if (!user) return true;
  return Boolean(
    user.isSuspended ||
      user.accountStatus === "suspended" ||
      user.status === "suspended"
  );
}

async function computeServerPlanPrice(
  requestedPlanName: string,
  customDetails?: z.infer<typeof customDetailsSchema>
): Promise<{ finalPrice: string; finalPriceNum: number }> {
  const lower = requestedPlanName.toLowerCase();

  // Tailored / Customizer pricing computed strictly from DB CustomizerConfig
  if (
    customDetails &&
    (customDetails.sections !== undefined ||
      customDetails.customSections !== undefined ||
      customDetails.members !== undefined ||
      customDetails.storageGB !== undefined)
  ) {
    const cfg = (await CustomizerConfig.findOne({ key: "default" }).lean()) as
      | {
          basePrice?: number;
          baseIncludedSections?: number;
          pricePerSection?: number;
          baseIncludedMembers?: number;
          pricePerMember?: number;
          baseIncludedStorageGB?: number;
          pricePerGBStorage?: number;
        }
      | null;
    const basePrice = Number(cfg?.basePrice ?? 4.99);
    const baseSections = Number(cfg?.baseIncludedSections ?? 3);
    const perSection = Number(cfg?.pricePerSection ?? 0.4);
    const baseMembers = Number(cfg?.baseIncludedMembers ?? 1);
    const perMember = Number(cfg?.pricePerMember ?? 1.5);
    const baseStorage = Number(cfg?.baseIncludedStorageGB ?? 1);
    const perStorage = Number(cfg?.pricePerGBStorage ?? 0.25);

    const sections = Number(customDetails.sections ?? customDetails.customSections ?? baseSections);
    const members = Number(customDetails.members ?? baseMembers);
    const storageGB = Number(customDetails.storageGB ?? baseStorage);

    const extraSectionsCost = Math.max(0, sections - baseSections) * perSection;
    const extraMembersCost = Math.max(0, members - baseMembers) * perMember;
    const extraStorageCost = Math.max(0, storageGB - baseStorage) * perStorage;
    const total = Math.max(0, basePrice + extraSectionsCost + extraMembersCost + extraStorageCost);

    const rounded = Number.isFinite(total) ? Number(total.toFixed(2)) : 4.99;
    return { finalPriceNum: rounded, finalPrice: `$${rounded.toFixed(2)}` };
  }

  // Exact match in PlatformPlan DB by slug or name
  const plans = await PlatformPlan.find({ isActive: true }).lean();
  const matchedPlan = plans.find(
    (p: { slug?: string; name?: string }) =>
      p.slug?.toLowerCase() === lower || p.name?.toLowerCase() === lower
  );
  if (matchedPlan && typeof matchedPlan.priceNum === "number" && Number.isFinite(matchedPlan.priceNum)) {
    const num = Math.max(0, matchedPlan.priceNum);
    return { finalPriceNum: num, finalPrice: matchedPlan.price || `$${num.toFixed(2)}` };
  }

  if (lower.includes("enterprise")) {
    return { finalPriceNum: 49.0, finalPrice: "$49.00" };
  }
  if (lower.includes("pro") || lower.includes("professional")) {
    return { finalPriceNum: 3.69, finalPrice: "$3.69" };
  }
  if (lower === "free" || lower === "personal") {
    return { finalPriceNum: 0, finalPrice: "$0" };
  }
  return { finalPriceNum: 0, finalPrice: "$0" };
}

export async function GET() {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id || !mongoose.Types.ObjectId.isValid(session.user.id)) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    await dbConnect();
    const userObjId = new mongoose.Types.ObjectId(session.user.id);
    const user = await User.findById(userObjId).select("isSuspended accountStatus status").lean();
    if (!user || isUserSuspended(user)) {
      return NextResponse.json({ error: "Account suspended or unavailable" }, { status: 403 });
    }

    const requests = await UpgradeRequest.find({ requestedBy: userObjId })
      .sort({ createdAt: -1 })
      .limit(15)
      .lean();

    return NextResponse.json({
      requests: JSON.parse(JSON.stringify(requests)),
    });
  } catch (error: unknown) {
    console.error("Error in GET /api/upgrade-request:", error);
    return NextResponse.json(
      { error: "Failed to load upgrade requests" },
      { status: 500 }
    );
  }
}

export async function POST(req: NextRequest) {
  try {
    const clientIp = getClientIp(req);
    const ipLimit = await checkCommRateLimit(`upgrade-req:ip:${clientIp}`, 10, 10 * 60 * 1000);
    if (!ipLimit.allowed) {
      return NextResponse.json(
        { error: "Too many upgrade requests. Please try again later." },
        { status: 429 }
      );
    }

    const body = await req.json();
    const parsed = upgradeRequestPostSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0]?.message || "Invalid request payload" },
        { status: 400 }
      );
    }

    const { name, email, company, plan, customDetails, billingCycle } = parsed.data;
    const normalizedEmail = email.toLowerCase();

    const emailLimit = await checkCommRateLimit(`upgrade-req:email:${normalizedEmail}`, 5, 10 * 60 * 1000);
    if (!emailLimit.allowed) {
      return NextResponse.json(
        { error: "Too many upgrade requests for this email. Please wait." },
        { status: 429 }
      );
    }

    await dbConnect();

    const requestedPlanName = (plan || "pro").trim();
    const { finalPrice, finalPriceNum } = await computeServerPlanPrice(requestedPlanName, customDetails);

    const session = await getServerSession(authOptions);
    const sessionUserId = (session?.user as { id?: string } | undefined)?.id;

    let createdRequest: Record<string, unknown> | null = null;

    if (sessionUserId && mongoose.Types.ObjectId.isValid(sessionUserId)) {
      const user = await User.findById(sessionUserId);
      if (!user || isUserSuspended(user)) {
        return NextResponse.json({ error: "Account suspended or unavailable" }, { status: 403 });
      }

      let workspaceId: mongoose.Types.ObjectId | null = null;
      const owned = await Workspace.findOne({ ownerId: user._id }).select("_id").lean();
      if (owned) {
        workspaceId = owned._id as mongoose.Types.ObjectId;
      } else {
        const membership = await WorkspaceMembership.findOne({
          userId: user._id,
          status: { $ne: "suspended" },
        })
          .select("workspaceId")
          .lean();
        if (membership?.workspaceId) {
          workspaceId = membership.workspaceId as mongoose.Types.ObjectId;
        } else {
          const personal = await ensurePersonalWorkspace(user._id.toString());
          workspaceId = personal._id as mongoose.Types.ObjectId;
        }
      }

      if (workspaceId) {
        const existingPending = await UpgradeRequest.findOne({
          requestedBy: user._id,
          status: "pending",
        }).lean();

        if (
          existingPending &&
          String(existingPending.requestedPlan).trim().toLowerCase() ===
            requestedPlanName.toLowerCase()
        ) {
          return NextResponse.json(
            {
              error:
                "You already have a pending upgrade request for this plan. Review it below or cancel it to submit an updated request.",
            },
            { status: 409 }
          );
        }

        const doc = await UpgradeRequest.create({
          workspaceId,
          requestedBy: user._id,
          requestedPlan: requestedPlanName,
          price: finalPrice,
          priceNum: finalPriceNum,
          billingCycle: billingCycle || "monthly",
          status: "pending",
          adminNotes: customDetails
            ? `Company: ${company || "N/A"} | Custom Specs: ${JSON.stringify(customDetails)}`
            : `Company: ${company || "N/A"}`,
        });
        createdRequest = JSON.parse(JSON.stringify(doc.toObject()));
      }
    } else {
      // Unauthenticated public lead inquiry: do NOT look up users by email or mutate any user/workspace records.
      await ContactMessage.create({
        name,
        email: normalizedEmail,
        subject: `Plan Upgrade Inquiry: ${requestedPlanName} (${finalPrice})`,
        message: [
          `Company: ${company || "N/A"}`,
          `Requested Plan: ${requestedPlanName}`,
          `Estimated Server Price: ${finalPrice}`,
          customDetails ? `Custom Details: ${JSON.stringify(customDetails)}` : "",
        ]
          .filter(Boolean)
          .join("\n"),
        status: "unread",
      });
    }

    const receiverEmail =
      process.env.CONTACT_RECEIVER_EMAIL ||
      process.env.RESEND_SENDER_EMAIL ||
      "axiomixs@gmail.com";

    const safeName = escapeHtml(name);
    const safeEmail = escapeHtml(email);
    const safeCompany = escapeHtml(company || "N/A");
    const safePlan = escapeHtml(requestedPlanName);
    const safePrice = escapeHtml(finalPrice);
    const safeCustomDetails = customDetails ? escapeHtml(JSON.stringify(customDetails)) : "";

    const htmlContent = `
      <h2>New Subscription Upgrade Request</h2>
      <p>A user has requested an upgrade on Manageo:</p>
      <ul>
        <li><strong>Name:</strong> ${safeName}</li>
        <li><strong>Email:</strong> ${safeEmail}</li>
        <li><strong>Company:</strong> ${safeCompany}</li>
        <li><strong>Requested Plan:</strong> ${safePlan}</li>
        <li><strong>Server Price:</strong> ${safePrice}</li>
        ${safeCustomDetails ? `<li><strong>Custom Details:</strong> ${safeCustomDetails}</li>` : ""}
      </ul>
      <p>You can review and approve this directly from the Manageo Admin Panel.</p>
    `;

    if (receiverEmail) {
      await sendEmail({
        to: receiverEmail,
        subject: sanitizeEmailSubject(`Upgrade Request: ${requestedPlanName} from ${name}`),
        htmlContent,
      }).catch((err) => {
        console.error("Failed to forward upgrade email:", err);
      });
    }

    return NextResponse.json(
      {
        message: "Upgrade request submitted successfully! Admin will review.",
        ...(createdRequest ? { request: createdRequest } : {}),
      },
      { status: 200 }
    );
  } catch (error: unknown) {
    console.error("Error in upgrade-request API:", error);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id || !mongoose.Types.ObjectId.isValid(session.user.id)) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const id = req.nextUrl.searchParams.get("id") || "";
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return NextResponse.json({ error: "Invalid request ID" }, { status: 400 });
    }

    await dbConnect();
    const user = await User.findById(session.user.id).select("isSuspended accountStatus status").lean();
    if (!user || isUserSuspended(user)) {
      return NextResponse.json({ error: "Account suspended or unavailable" }, { status: 403 });
    }

    const deleted = await UpgradeRequest.findOneAndDelete({
      _id: new mongoose.Types.ObjectId(id),
      requestedBy: new mongoose.Types.ObjectId(session.user.id),
      status: "pending",
    }).lean();

    if (!deleted) {
      return NextResponse.json(
        { error: "Pending upgrade request not found" },
        { status: 404 }
      );
    }

    return NextResponse.json({ deleted: true, id });
  } catch (error: unknown) {
    console.error("Error in DELETE /api/upgrade-request:", error);
    return NextResponse.json(
      { error: "Failed to cancel upgrade request" },
      { status: 500 }
    );
  }
}
