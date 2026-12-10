import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import mongoose from "mongoose";
import { authOptions } from "@/lib/auth";
import dbConnect from "@/lib/db";
import User from "@/models/User";
import Workspace from "@/models/Workspace";
import WorkspaceMembership from "@/models/WorkspaceMembership";
import UpgradeRequest from "@/models/UpgradeRequest";
import { ensurePersonalWorkspace } from "@/lib/workspace";
import { sendEmail } from "@/lib/email/resend";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    await dbConnect();
    const userObjId = new mongoose.Types.ObjectId(session.user.id);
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

export async function POST(req: Request) {
  try {
    const {
      name,
      email,
      company,
      plan,
      customDetails,
      price,
      priceNum,
      billingCycle,
    } = await req.json();

    if (!name || !email) {
      return NextResponse.json(
        { error: "Name and email are required" },
        { status: 400 }
      );
    }

    await dbConnect();

    const session = await getServerSession(authOptions);
    const sessionUserId = (session?.user as { id?: string } | undefined)?.id;
    const user = sessionUserId
      ? await User.findById(sessionUserId)
      : await User.findOne({ email: email.toLowerCase().trim() });

    let workspaceId: mongoose.Types.ObjectId | null = null;
    if (user) {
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
    }

    let finalPrice = price || "$0";
    let finalPriceNum = typeof priceNum === "number" ? priceNum : 0;

    if (!finalPriceNum && customDetails?.estimatedPrice) {
      finalPriceNum = parseFloat(customDetails.estimatedPrice);
      finalPrice = `$${finalPriceNum.toFixed(2)}`;
    } else if (!finalPriceNum && plan) {
      const pLower = String(plan).toLowerCase();
      if (pLower.includes("pro") || pLower.includes("professional")) {
        finalPrice = "$3.69";
        finalPriceNum = 3.69;
      } else if (pLower.includes("enterprise")) {
        finalPrice = "$49.00";
        finalPriceNum = 49.0;
      } else if (String(plan).includes("$")) {
        const match = String(plan).match(/\$([0-9.]+)/);
        if (match) {
          finalPriceNum = parseFloat(match[1]);
          finalPrice = `$${finalPriceNum.toFixed(2)}`;
        }
      }
    }

    const requestedPlanName = String(plan || "pro").trim();

    if (user && workspaceId) {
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
    }

    let createdRequest = null;
    if (user && workspaceId) {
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

    const receiverEmail =
      process.env.CONTACT_RECEIVER_EMAIL ||
      process.env.RESEND_SENDER_EMAIL ||
      "axiomixs@gmail.com";

    const htmlContent = `
      <h2>New Subscription Upgrade Request</h2>
      <p>A user has requested an upgrade on Manageo:</p>
      <ul>
        <li><strong>Name:</strong> ${name}</li>
        <li><strong>Email:</strong> ${email}</li>
        <li><strong>Company:</strong> ${company || "N/A"}</li>
        <li><strong>Requested Plan:</strong> ${requestedPlanName}</li>
        ${customDetails ? `<li><strong>Custom Details:</strong> ${JSON.stringify(customDetails)}</li>` : ""}
      </ul>
      <p>You can review and approve this directly from the Manageo Admin Panel.</p>
    `;

    if (receiverEmail) {
      await sendEmail({
        to: receiverEmail,
        subject: `Upgrade Request: ${requestedPlanName} from ${name}`,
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
      { error: error instanceof Error ? error.message : "Internal server error" },
      { status: 500 }
    );
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const id = req.nextUrl.searchParams.get("id") || "";
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return NextResponse.json({ error: "Invalid request ID" }, { status: 400 });
    }

    await dbConnect();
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
