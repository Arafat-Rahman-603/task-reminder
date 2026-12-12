"use server";

import { Types } from "mongoose";
import { z } from "zod";
import dbConnect from "@/lib/db";
import SupportTicket from "@/models/SupportTicket";
import Counter from "@/models/Counter";
import User from "@/models/User";
import AuditLog from "@/models/AuditLog";
import { Notification } from "@/models/Notification";
import WorkspaceMembership from "@/models/WorkspaceMembership";
import { sendEmail } from "@/lib/email/resend";
import { sendPushNotification as sendFirebasePush } from "@/lib/notifications/firebase-server";
import { sendPushNotification as sendOneSignalPush } from "@/lib/notifications/onesignal-server";
import { notifyUserViaSSE } from "@/lib/notifications/sse-service";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { escapeHtml, escapeRegex, sanitizeEmailSubject } from "@/lib/security-utils";
import { verifyPublicIdOwnership } from "@/lib/cloudinary-server";

const ticketAttachmentSchema = z.object({
  url: z.string().trim().min(1).max(2000),
  publicId: z.string().trim().min(1).max(500),
  originalFilename: z.string().trim().max(255).optional(),
});

const createTicketSchema = z.object({
  subject: z.string().trim().min(2, "Subject is required").max(200),
  category: z.enum(["billing", "technical", "account", "feature_request", "general"]).default("general"),
  priority: z.enum(["low", "medium", "high", "urgent"]).default("medium"),
  message: z.string().trim().min(1, "Message is required").max(10000),
  attachments: z.array(ticketAttachmentSchema).max(10).optional(),
});

const replyTicketSchema = z.object({
  message: z.string().trim().min(1, "Message cannot be empty").max(10000),
  attachments: z.array(ticketAttachmentSchema).max(10).optional(),
});

const directAgentEmailSchema = z.object({
  userId: z.string().trim().refine((id) => Types.ObjectId.isValid(id), "Invalid recipient ID"),
  subject: z.string().trim().min(1, "Subject is required").max(200),
  message: z.string().trim().min(1, "Message is required").max(10000),
});

function isUserSuspended(user: { isSuspended?: boolean; accountStatus?: string; status?: string } | null | undefined): boolean {
  if (!user) return true;
  return Boolean(
    user.isSuspended ||
      user.accountStatus === "suspended" ||
      user.status === "suspended"
  );
}

async function verifyTicketAttachments(
  attachments: { url: string; publicId: string; originalFilename?: string }[] | undefined,
  userId: string
) {
  if (!attachments || attachments.length === 0) return [];
  for (const att of attachments) {
    const owned = await verifyPublicIdOwnership(userId, att.publicId);
    if (!owned) {
      throw new Error("Unauthorized attachment reference");
    }
  }
  return attachments;
}

async function generateTicketNumber(): Promise<string> {
  const existingCount = await SupportTicket.countDocuments();
  let counter = await Counter.findByIdAndUpdate(
    "support_ticket",
    { $inc: { seq: 1 } },
    { upsert: true, returnDocument: "after" }
  ).lean();
  const currentSeq = (counter as { seq?: number } | null)?.seq || 1;
  if (existingCount > 0 && currentSeq <= existingCount) {
    counter = await Counter.findByIdAndUpdate(
      "support_ticket",
      { $inc: { seq: existingCount } },
      { returnDocument: "after" }
    ).lean();
  }
  const finalSeq = (counter as { seq?: number } | null)?.seq || existingCount + 1;
  return `TICK-${1000 + finalSeq}`;
}

async function requireUserSession() {
  const session = await getServerSession(authOptions);
  if (!session || !session.user) {
    throw new Error("Unauthorized: Authentication required");
  }
  const userId = session.user.id;
  await dbConnect();
  const user = await User.findById(userId);
  if (!user) throw new Error("User not found");
  if (isUserSuspended(user)) {
    throw new Error("Your account has been suspended by administration.");
  }
  return { user, session };
}

async function requireSupportOrAdminSession() {
  const session = await getServerSession(authOptions);
  if (!session || !session.user) {
    throw new Error("Unauthorized: Authentication required");
  }
  // @ts-ignore
  const userId = session.user.id;
  await dbConnect();
  const user = await User.findById(userId);
  if (!user) throw new Error("User not found");
  if (isUserSuspended(user)) {
    throw new Error("Your account has been suspended by administration.");
  }
  if (!user.isPlatformAdmin && !user.isSupportTeam) {
    throw new Error("Unauthorized: Support team access required");
  }
  return { user, session };
}

// 1. Create a Support Ticket (User)
export async function createSupportTicket(data: {
  subject: string;
  category: "billing" | "technical" | "account" | "feature_request" | "general";
  priority: "low" | "medium" | "high" | "urgent";
  message: string;
  attachments?: { url: string; publicId: string; originalFilename?: string }[];
}) {
  const { user } = await requireUserSession();
  const parsed = createTicketSchema.parse(data);
  await dbConnect();

  const verifiedAttachments = await verifyTicketAttachments(
    parsed.attachments,
    user._id.toString()
  );
  const ticketNumber = await generateTicketNumber();

  const ticket = await SupportTicket.create({
    ticketNumber,
    userId: user._id,
    subject: parsed.subject,
    category: parsed.category,
    priority: parsed.priority,
    status: "open",
    userHasUnread: false,
    staffHasUnread: true,
    messages: [
      {
        senderId: user._id,
        senderName: user.name || "Customer",
        senderRole: user.isPlatformAdmin ? "admin" : "user",
        message: parsed.message,
        attachments: verifiedAttachments,
        createdAt: new Date(),
      },
    ],
    lastReplyAt: new Date(),
  });

  // Notify Support Team and Admins via In-App, SSE, and Web Push
  try {
    const agents = await User.find({
      $or: [{ isPlatformAdmin: true }, { isSupportTeam: true }],
    }).select("_id email name");

    for (const agent of agents) {
      const notif = await Notification.create({
        userId: agent._id,
        type: "SUPPORT_REPLY",
        title: `New Support Ticket [${ticketNumber}]`,
        body: `${user.name} opened ticket: "${data.subject}" (Priority: ${data.priority.toUpperCase()})`,
        message: `${user.name} opened ticket: "${data.subject}" (Priority: ${data.priority.toUpperCase()})`,
        url: `/dashboard/support/agent`,
        link: `/dashboard/support/agent`,
        status: "SENT",
        sentAt: new Date(),
        isRead: false,
      });

      try {
        notifyUserViaSSE(agent._id.toString(), {
          type: "support_new_ticket",
          notificationId: notif._id.toString(),
          title: `New Support Ticket [${ticketNumber}]`,
          message: `${user.name}: "${data.subject}"`,
        });
      } catch {}

      try {
        await sendFirebasePush({
          userId: agent._id.toString(),
          title: `New Support Ticket [${ticketNumber}]`,
          body: `${user.name}: "${data.subject}" (Priority: ${data.priority.toUpperCase()})`,
          url: `/dashboard/support/agent`,
          type: "support_new_ticket",
          entityId: ticket._id.toString(),
        });
      } catch {}
    }
  } catch {
    // Non-blocking
  }

  return { success: true, ticketNumber, ticketId: ticket._id.toString() };
}

// 2. Get User's Own Support Tickets
export async function getUserSupportTickets() {
  const { user } = await requireUserSession();
  await dbConnect();

  const tickets = await SupportTicket.find({ userId: user._id })
    .populate("assignedTo", "name email avatarUrl avatarPublicId image isSupportTeam isPlatformAdmin")
    .sort({ lastReplyAt: -1 })
    .lean();

  return JSON.parse(JSON.stringify(tickets));
}

// 3. Get Support Ticket Details (User or Agent)
export async function getTicketDetails(ticketId: string) {
  if (!Types.ObjectId.isValid(ticketId)) {
    throw new Error("Invalid ticket ID");
  }
  const session = await getServerSession(authOptions);
  if (!session || !session.user) throw new Error("Unauthorized");
  // @ts-ignore
  const currentUserId = session.user.id;
  await dbConnect();

  const currentUser = await User.findById(currentUserId);
  if (!currentUser) throw new Error("User not found");
  if (isUserSuspended(currentUser)) {
    throw new Error("Your account has been suspended by administration.");
  }

  const ticket = await SupportTicket.findById(ticketId)
    .populate("userId", "name email avatarUrl avatarPublicId image accountType")
    .populate("assignedTo", "name email avatarUrl avatarPublicId image isSupportTeam isPlatformAdmin")
    .lean();

  if (!ticket) throw new Error("Ticket not found");

  // Verify access: user must be the ticket owner OR support agent/admin
  const isOwner = ticket.userId?._id?.toString() === currentUserId;
  const isStaff = currentUser.isPlatformAdmin || currentUser.isSupportTeam;

  if (!isOwner && !isStaff) {
    throw new Error("Access denied: You do not have permission to view this ticket");
  }

  return JSON.parse(JSON.stringify(ticket));
}

// 4. Reply to a Support Ticket
export async function replyToSupportTicket(
  ticketId: string,
  dataOrMessage:
    | string
    | {
        message: string;
        attachments?: { url: string; publicId: string; originalFilename?: string }[];
      }
) {
  if (!Types.ObjectId.isValid(ticketId)) {
    throw new Error("Invalid ticket ID");
  }
  const rawData =
    typeof dataOrMessage === "string"
      ? { message: dataOrMessage, attachments: [] }
      : dataOrMessage;
  const data = replyTicketSchema.parse(rawData);

  const session = await getServerSession(authOptions);
  if (!session || !session.user) throw new Error("Unauthorized");
  // @ts-ignore
  const currentUserId = session.user.id;
  await dbConnect();

  const currentUser = await User.findById(currentUserId);
  if (!currentUser) throw new Error("User not found");
  if (isUserSuspended(currentUser)) {
    throw new Error("Your account has been suspended by administration.");
  }

  const verifiedAttachments = await verifyTicketAttachments(data.attachments, currentUserId);

  const ticket = await SupportTicket.findById(ticketId).populate("userId").populate("assignedTo");
  if (!ticket) throw new Error("Ticket not found");

  const isOwner = ticket.userId?._id?.toString() === currentUserId;
  const isStaff = currentUser.isPlatformAdmin || currentUser.isSupportTeam;

  if (!isOwner && !isStaff) {
    throw new Error("Access denied");
  }

  const senderRole = currentUser.isPlatformAdmin
    ? "admin"
    : currentUser.isSupportTeam
    ? "support"
    : "user";

  ticket.messages.push({
    senderId: currentUser._id,
    senderName: currentUser.name || (isStaff ? "Support Specialist" : "User"),
    senderRole,
    message: data.message,
    attachments: verifiedAttachments,
    createdAt: new Date(),
  });

  ticket.lastReplyAt = new Date();

  // If staff replies, move to in_progress if open and set userHasUnread = true
  if (isStaff) {
    ticket.userHasUnread = true;
    ticket.staffHasUnread = false;
    if (ticket.status === "open") {
      ticket.status = "in_progress";
    }
  } else {
    ticket.staffHasUnread = true;
    ticket.userHasUnread = false;
    if (ticket.status === "resolved" || ticket.status === "closed") {
      ticket.status = "open"; // Re-open if user replies
    }
  }

  await ticket.save();

  // Multi-Channel Notification: In-App, SSE, and PWA Web Push
  try {
    if (isStaff) {
      const recipientId = ticket.userId._id
        ? ticket.userId._id.toString()
        : ticket.userId.toString();

      // 1. In-App Notification Record
      const notif = await Notification.create({
        userId: recipientId,
        type: "SUPPORT_REPLY",
        title: `Reply on Support Ticket [${ticket.ticketNumber}]`,
        body: `${currentUser.name || "Support Specialist"} has replied: "${data.message.substring(0, 80)}..."`,
        message: `${currentUser.name || "Support Specialist"} has replied: "${data.message.substring(0, 80)}..."`,
        url: `/dashboard/support`,
        link: `/dashboard/support`,
        status: "SENT",
        sentAt: new Date(),
        isRead: false,
      });

      // 2. Real-time SSE Broadcast (instant UI refresh without polling)
      try {
        notifyUserViaSSE(recipientId, {
          type: "support_reply",
          notificationId: notif._id.toString(),
          title: `Reply on Ticket [${ticket.ticketNumber}]`,
          message: `${currentUser.name || "Support Specialist"}: "${data.message.substring(0, 80)}"`,
          link: `/dashboard/support`,
        });
      } catch {}

      // 3. Native PWA & Web Push (Firebase FCM)
      try {
        await sendFirebasePush({
          userId: recipientId,
          title: `Support Reply [${ticket.ticketNumber}]`,
          body: `${currentUser.name || "Support Specialist"}: "${data.message.substring(0, 100)}"`,
          url: `/dashboard/support`,
          type: "support_reply",
          entityId: ticket._id.toString(),
        });
      } catch {}

      // 4. OneSignal Push Notification
      try {
        await sendOneSignalPush({
          userId: recipientId,
          title: `Support Reply [${ticket.ticketNumber}]`,
          body: `${currentUser.name || "Support Specialist"}: "${data.message.substring(0, 100)}"`,
          url: `/dashboard/support`,
          type: "support_reply",
          entityId: ticket._id.toString(),
        });
      } catch {}

      // 5. Transactional Email via Resend
      if (ticket.userId.email) {
        const safeTicketNum = escapeHtml(ticket.ticketNumber || "");
        const safeSubject = escapeHtml(ticket.subject || "");
        const safeSender = escapeHtml(currentUser.name || "Support Specialist");
        const safeMsg = escapeHtml(data.message);
        await sendEmail({
          to: ticket.userId.email,
          subject: sanitizeEmailSubject(`Update on Ticket ${ticket.ticketNumber}: ${ticket.subject}`),
          htmlContent: `<div style="font-family: sans-serif; padding: 20px;">
            <h3>Update on Ticket #${safeTicketNum}</h3>
            <p><strong>Subject:</strong> ${safeSubject}</p>
            <p><strong>Response from ${safeSender}:</strong></p>
            <div style="background: #f1f5f9; padding: 16px; border-radius: 8px; border-left: 4px solid #0284c7; margin: 16px 0;">
              <p style="white-space: pre-wrap; margin: 0;">${safeMsg}</p>
            </div>
            <p><a href="${process.env.NEXTAUTH_URL || 'https://manageo.app'}/dashboard/support" style="display: inline-block; padding: 10px 18px; background: #0284c7; color: white; text-decoration: none; border-radius: 6px; font-weight: bold;">View Support Desk</a></p>
          </div>`,
        });
      }
    } else {
      // Customer replied -> notify assigned agent or all active support staff
      const targetAgentId = ticket.assignedTo?._id
        ? ticket.assignedTo._id.toString()
        : ticket.assignedTo?.toString();

      const agentsToNotify: string[] = targetAgentId
        ? [targetAgentId]
        : (
            await User.find({
              $or: [{ isPlatformAdmin: true }, { isSupportTeam: true }],
            }).select("_id")
          ).map((u) => u._id.toString());

      for (const agentId of agentsToNotify) {
        const notif = await Notification.create({
          userId: agentId,
          type: "SUPPORT_REPLY",
          title: `Customer replied on Ticket [${ticket.ticketNumber}]`,
          body: `${currentUser.name} replied on "${ticket.subject}"`,
          message: `${currentUser.name} replied on "${ticket.subject}"`,
          url: `/dashboard/support/agent`,
          link: `/dashboard/support/agent`,
          status: "SENT",
          sentAt: new Date(),
          isRead: false,
        });

        try {
          notifyUserViaSSE(agentId, {
            type: "support_customer_reply",
            notificationId: notif._id.toString(),
            title: `Reply on [${ticket.ticketNumber}]`,
            message: `${currentUser.name}: "${data.message.substring(0, 80)}"`,
            link: `/dashboard/support/agent`,
          });
        } catch {}

        try {
          await sendFirebasePush({
            userId: agentId,
            title: `Customer Reply: [${ticket.ticketNumber}]`,
            body: `${currentUser.name}: "${data.message.substring(0, 100)}"`,
            url: `/dashboard/support/agent`,
            type: "support_customer_reply",
            entityId: ticket._id.toString(),
          });
        } catch {}
      }
    }
  } catch {
    // Non-blocking
  }

  return { success: true, ticket: JSON.parse(JSON.stringify(ticket)) };
}

// 5. Admin / Staff: Get All Tickets with Metrics & Filters
export async function getAdminSupportTickets(filters?: {
  status?: string;
  priority?: string;
  category?: string;
  assignedTo?: string;
  search?: string;
}) {
  await requireSupportOrAdminSession();
  await dbConnect();

  const query: Record<string, unknown> = {};
  if (filters?.status && filters.status !== "all") query.status = filters.status;
  if (filters?.priority && filters.priority !== "all") query.priority = filters.priority;
  if (filters?.category && filters.category !== "all") query.category = filters.category;
  if (filters?.assignedTo && filters.assignedTo !== "all") {
    if (filters.assignedTo === "unassigned") {
      query.assignedTo = { $exists: false };
    } else if (Types.ObjectId.isValid(filters.assignedTo)) {
      query.assignedTo = filters.assignedTo;
    }
  }
  if (filters?.search && filters.search.trim()) {
    const safeSearch = escapeRegex(filters.search.trim());
    query.$or = [
      { ticketNumber: { $regex: safeSearch, $options: "i" } },
      { subject: { $regex: safeSearch, $options: "i" } },
    ];
  }

  const [tickets, totalCount, openCount, inProgressCount, resolvedCount] = await Promise.all([
    SupportTicket.find(query)
      .populate("userId", "name email avatarUrl avatarPublicId image accountType")
      .populate("assignedTo", "name email avatarUrl avatarPublicId image isSupportTeam isPlatformAdmin")
      .sort({ lastReplyAt: -1 })
      .lean(),
    SupportTicket.countDocuments(),
    SupportTicket.countDocuments({ status: "open" }),
    SupportTicket.countDocuments({ status: "in_progress" }),
    SupportTicket.countDocuments({ status: "resolved" }),
  ]);

  return {
    tickets: JSON.parse(JSON.stringify(tickets)),
    metrics: {
      total: totalCount,
      open: openCount,
      inProgress: inProgressCount,
      resolved: resolvedCount,
    },
  };
}

// 6. Admin: Assign Ticket to Support Agent
export async function assignSupportTicket(ticketId: string, agentId: string | null) {
  if (!Types.ObjectId.isValid(ticketId)) {
    throw new Error("Invalid ticket ID");
  }
  if (agentId && !Types.ObjectId.isValid(agentId)) {
    throw new Error("Invalid agent ID");
  }
  const { user: currentAdmin } = await requireSupportOrAdminSession();
  await dbConnect();

  const ticket = await SupportTicket.findById(ticketId);
  if (!ticket) throw new Error("Ticket not found");

  if (agentId) {
    const agent = await User.findById(agentId);
    if (!agent) throw new Error("Agent user not found");
    if (isUserSuspended(agent) || (!agent.isPlatformAdmin && !agent.isSupportTeam)) {
      throw new Error("Target user is not an active support agent");
    }
    ticket.assignedTo = agent._id;
    if (ticket.status === "open") ticket.status = "in_progress";

    // Notify assigned agent
    try {
      await Notification.create({
        userId: agent._id,
        type: "SYSTEM_ALERT",
        title: `Ticket Assigned: [${ticket.ticketNumber}]`,
        message: `You were assigned to support ticket "${ticket.subject}" by ${currentAdmin.name}`,
        link: `/admin?tab=support&ticketId=${ticket._id}`,
        isRead: false,
      });
    } catch {}
  } else {
    ticket.assignedTo = undefined;
  }

  await ticket.save();

  try {
    await AuditLog.create({
      userId: currentAdmin._id,
      action: "UPDATE",
      entityType: "SupportTicket",
      entityId: ticket._id,
      details: { action: "ASSIGN_AGENT", agentId, ticketNumber: ticket.ticketNumber },
    });
  } catch {}

  return { success: true };
}

// 7. Update Ticket Status (Open, In Progress, Resolved, Closed)
export async function updateTicketStatus(
  ticketId: string,
  status: "open" | "in_progress" | "resolved" | "closed"
) {
  if (!Types.ObjectId.isValid(ticketId)) {
    throw new Error("Invalid ticket ID");
  }
  const validStatus = z.enum(["open", "in_progress", "resolved", "closed"]).parse(status);

  const session = await getServerSession(authOptions);
  if (!session || !session.user) {
    throw new Error("Unauthorized: Authentication required");
  }
  // @ts-ignore
  const currentUserId = session.user.id;
  await dbConnect();

  const currentUser = await User.findById(currentUserId);
  if (!currentUser || isUserSuspended(currentUser)) {
    throw new Error("Unauthorized");
  }

  const ticket = await SupportTicket.findById(ticketId).populate("userId");
  if (!ticket) throw new Error("Ticket not found");

  const isStaff = Boolean(currentUser.isPlatformAdmin || currentUser.isSupportTeam);
  const isOwner = ticket.userId?._id?.toString() === currentUserId;
  const ownerAllowed = isOwner && (validStatus === "resolved" || validStatus === "closed");

  if (!isStaff && !ownerAllowed) {
    throw new Error("Unauthorized: Insufficient permissions to update ticket status");
  }

  ticket.status = validStatus;
  if (validStatus === "resolved") ticket.resolvedAt = new Date();
  if (validStatus === "closed") ticket.closedAt = new Date();
  await ticket.save();

  // Notify User of resolution
  try {
    if (ticket.userId?._id && (validStatus === "resolved" || validStatus === "closed") && isStaff) {
      await Notification.create({
        userId: ticket.userId._id,
        type: "SYSTEM_ALERT",
        title: `Ticket ${validStatus === "resolved" ? "Resolved" : "Closed"}: [${ticket.ticketNumber}]`,
        message: `Your ticket "${ticket.subject}" has been marked as ${validStatus}. Thank you for using Manageo Support.`,
        link: `/dashboard/support`,
        isRead: false,
      });
    }
  } catch {}

  return { success: true, status: validStatus };
}

// 8. Get Support Agents List for Assignment Dropdowns
export async function getSupportAgentsList() {
  await requireSupportOrAdminSession();
  await dbConnect();

  const agents = await User.find({
    $or: [{ isPlatformAdmin: true }, { isSupportTeam: true }],
  })
    .select("_id name email avatarUrl isSupportTeam isPlatformAdmin")
    .sort({ name: 1 })
    .lean();

  return JSON.parse(JSON.stringify(agents));
}

// 9. Support Agent Operations Center: Complete Dashboard Data
export async function getSupportAgentDashboardData() {
  const { user } = await requireSupportOrAdminSession();
  await dbConnect();

  const [
    tickets,
    totalCount,
    openCount,
    inProgressCount,
    resolvedCount,
    closedCount,
    myAssignedCount,
    myOpenCount,
    unassignedCount,
    totalCustomersCount,
    agents,
  ] = await Promise.all([
    SupportTicket.find()
      .populate("userId", "name email avatarUrl avatarPublicId image accountType subscription")
      .populate("assignedTo", "name email avatarUrl avatarPublicId image isSupportTeam isPlatformAdmin")
      .sort({ lastReplyAt: -1 })
      .lean(),
    SupportTicket.countDocuments(),
    SupportTicket.countDocuments({ status: "open" }),
    SupportTicket.countDocuments({ status: "in_progress" }),
    SupportTicket.countDocuments({ status: "resolved" }),
    SupportTicket.countDocuments({ status: "closed" }),
    SupportTicket.countDocuments({ assignedTo: user._id }),
    SupportTicket.countDocuments({
      assignedTo: user._id,
      status: { $in: ["open", "in_progress"] },
    }),
    SupportTicket.countDocuments({
      $or: [{ assignedTo: { $exists: false } }, { assignedTo: null }],
    }),
    User.countDocuments({
      isPlatformAdmin: { $ne: true },
      isSupportTeam: { $ne: true },
    }),
    User.find({
      $or: [{ isPlatformAdmin: true }, { isSupportTeam: true }],
    })
      .select("_id name email avatarUrl isSupportTeam isPlatformAdmin")
      .sort({ name: 1 })
      .lean(),
  ]);

  return {
    currentAgent: {
      _id: user._id.toString(),
      name: user.name,
      email: user.email,
      isPlatformAdmin: !!user.isPlatformAdmin,
      isSupportTeam: !!user.isSupportTeam,
    },
    metrics: {
      total: totalCount,
      open: openCount,
      inProgress: inProgressCount,
      resolved: resolvedCount,
      closed: closedCount,
      myAssigned: myAssignedCount,
      myOpen: myOpenCount,
      unassigned: unassignedCount,
      totalCustomers: totalCustomersCount,
    },
    tickets: JSON.parse(JSON.stringify(tickets)),
    agents: JSON.parse(JSON.stringify(agents)),
  };
}

// 10. Support Agent: Customer Directory with Workspaces and Ticket History
export async function getSupportCustomerDirectory(filters?: {
  search?: string;
  plan?: string;
}) {
  await requireSupportOrAdminSession();
  await dbConnect();

  const query: Record<string, unknown> = {};
  if (filters?.search && filters.search.trim()) {
    const s = escapeRegex(filters.search.trim());
    query.$or = [
      { name: { $regex: s, $options: "i" } },
      { email: { $regex: s, $options: "i" } },
    ];
  }
  if (filters?.plan && filters.plan !== "all") {
    if (filters.plan === "free") {
      query["subscription.plan"] = { $in: ["free", null, ""] };
    } else {
      query["subscription.plan"] = filters.plan;
    }
  }

  const users = await User.find(query)
    .select(
      "name email avatarUrl avatarPublicId image accountType subscription createdAt isSuspended isPlatformAdmin isSupportTeam"
    )
    .sort({ createdAt: -1 })
    .limit(100)
    .lean();

  const userIds = users.map((u) => u._id);

  // Get ticket counts per user
  const ticketCounts = await SupportTicket.aggregate([
    { $match: { userId: { $in: userIds } } },
    {
      $group: {
        _id: "$userId",
        totalTickets: { $sum: 1 },
        openTickets: {
          $sum: {
            $cond: [{ $in: ["$status", ["open", "in_progress"]] }, 1, 0],
          },
        },
      },
    },
  ]);

  const ticketCountMap = new Map(
    ticketCounts.map((tc: { _id: { toString(): string }; totalTickets: number; openTickets: number }) => [
      tc._id.toString(),
      { total: tc.totalTickets, open: tc.openTickets },
    ])
  );

  // Get workspaces for these users
  const memberships = await WorkspaceMembership.find({ userId: { $in: userIds } })
    .populate("workspaceId", "name type")
    .lean();

  interface UserWsItem { workspaceId?: string; name?: string; type?: string; role: string; }
  const workspaceMap = new Map<string, UserWsItem[]>();
  for (const m of memberships) {
    const uid = m.userId.toString();
    const ws = m.workspaceId as { _id?: { toString(): string }; name?: string; type?: string } | null;
    if (ws) {
      const list = workspaceMap.get(uid) || [];
      list.push({
        workspaceId: ws._id?.toString(),
        name: ws.name,
        type: ws.type,
        role: m.role || "member",
      });
      workspaceMap.set(uid, list);
    }
  }

  const result = users.map((u) => {
    const uid = u._id.toString();
    const stats = ticketCountMap.get(uid) || { total: 0, open: 0 };
    const ws = workspaceMap.get(uid) || [];
    return {
      _id: uid,
      name: u.name,
      email: u.email,
      avatarUrl: u.avatarUrl || null,
      avatarPublicId: (u as unknown as { avatarPublicId?: string }).avatarPublicId || null,
      image: (u as unknown as { image?: string }).image || null,
      accountType: u.accountType || "individual",
      plan: u.subscription?.plan || "free",
      createdAt: u.createdAt,
      isSuspended: !!u.isSuspended,
      isPlatformAdmin: !!u.isPlatformAdmin,
      isSupportTeam: !!u.isSupportTeam,
      totalTickets: stats.total,
      openTickets: stats.open,
      workspaces: ws,
    };
  });

  return JSON.parse(JSON.stringify(result));
}

// 11. Support Agent: Claim Ticket (One-click Assign to Self)
export async function claimSupportTicket(ticketId: string) {
  if (!Types.ObjectId.isValid(ticketId)) {
    throw new Error("Invalid ticket ID");
  }
  const { user } = await requireSupportOrAdminSession();
  await dbConnect();

  const ticket = await SupportTicket.findById(ticketId);
  if (!ticket) throw new Error("Ticket not found");

  ticket.assignedTo = user._id;
  if (ticket.status === "open") {
    ticket.status = "in_progress";
  }
  await ticket.save();

  try {
    await AuditLog.create({
      userId: user._id,
      action: "UPDATE",
      entityType: "SupportTicket",
      entityId: ticket._id,
      details: { action: "CLAIM_TICKET", ticketNumber: ticket.ticketNumber },
    });
  } catch {}

  return { success: true };
}

// 12. Support Agent: Send Direct Message / Email to Customer
export async function sendDirectAgentEmail(data: {
  userId: string;
  subject: string;
  message: string;
}) {
  const { user } = await requireSupportOrAdminSession();
  const parsed = directAgentEmailSchema.parse(data);
  await dbConnect();

  const recipient = await User.findById(parsed.userId);
  if (!recipient || !recipient.email) throw new Error("Recipient user or email not found");

  try {
    const safeRecipName = escapeHtml(recipient.name || "Customer");
    const safeMsg = escapeHtml(parsed.message);
    const safeAgentName = escapeHtml(user.name || "Support Specialist");
    const safeAgentEmail = escapeHtml(user.email || "");
    await sendEmail({
      to: recipient.email,
      subject: sanitizeEmailSubject(`[Manageo Support] ${parsed.subject}`),
      htmlContent: `<div style="font-family: sans-serif; padding: 20px; line-height: 1.6;">
        <h3 style="color: #0284c7; margin-top: 0;">Message from Manageo Support Specialist</h3>
        <p>Hello <strong>${safeRecipName}</strong>,</p>
        <div style="background: #0f172a; color: #f8fafc; padding: 16px; border-radius: 8px; border-left: 4px solid #38bdf8; margin: 16px 0;">
          <p style="white-space: pre-wrap; margin: 0;">${safeMsg}</p>
        </div>
        <p style="color: #64748b; font-size: 13px;">Specialist: <strong>${safeAgentName}</strong> (${safeAgentEmail})</p>
        <p><a href="${process.env.NEXTAUTH_URL || "https://manageo.app"}/dashboard/support" style="display: inline-block; padding: 10px 18px; background: #0284c7; color: white; text-decoration: none; border-radius: 6px; font-weight: bold;">Access Support Desk</a></p>
      </div>`,
    });
  } catch {
    // Non-blocking email
  }

  try {
    await Notification.create({
      userId: recipient._id,
      type: "SYSTEM_ALERT",
      title: `Support Message: ${parsed.subject}`,
      message: `${user.name} (Support) sent you an official update: "${parsed.message.substring(0, 100)}..."`,
      link: `/dashboard/support`,
      isRead: false,
    });
  } catch {}

  return { success: true };
}

// 13. Customer: Mark Ticket as Read (Clears Red Unread Badge)
export async function markTicketReadByUser(ticketId: string) {
  if (!Types.ObjectId.isValid(ticketId)) {
    throw new Error("Invalid ticket ID");
  }
  const { user } = await requireUserSession();
  await dbConnect();

  await SupportTicket.updateOne(
    { _id: ticketId, userId: user._id },
    { $set: { userHasUnread: false } }
  );

  return { success: true };
}

// 14. Support Specialist / Admin: Mark Ticket Read by Staff
export async function markTicketReadByStaff(ticketId: string) {
  if (!Types.ObjectId.isValid(ticketId)) {
    throw new Error("Invalid ticket ID");
  }
  await requireSupportOrAdminSession();
  await dbConnect();

  await SupportTicket.updateOne(
    { _id: ticketId },
    { $set: { staffHasUnread: false } }
  );

  return { success: true };
}

// 15. Real-time Unread Support Ticket Counts for Nav Badges
export async function getUnreadSupportCounts() {
  const session = await getServerSession(authOptions);
  if (!session || !session.user) {
    return { unreadSupportCount: 0, staffUnreadSupportCount: 0 };
  }
  // @ts-ignore
  const userId = session.user.id;
  await dbConnect();

  const user = await User.findById(userId).select("isPlatformAdmin isSupportTeam isSuspended accountStatus status");
  if (!user || isUserSuspended(user)) return { unreadSupportCount: 0, staffUnreadSupportCount: 0 };

  const [unreadSupportCount, staffUnreadSupportCount] = await Promise.all([
    SupportTicket.countDocuments({ userId: user._id, userHasUnread: true }),
    user.isPlatformAdmin || user.isSupportTeam
      ? SupportTicket.countDocuments({
          staffHasUnread: true,
          status: { $in: ["open", "in_progress"] },
        })
      : 0,
  ]);

  return {
    unreadSupportCount,
    staffUnreadSupportCount,
  };
}


