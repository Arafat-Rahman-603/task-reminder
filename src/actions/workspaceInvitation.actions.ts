"use server";

import dbConnect from "@/lib/db";
import WorkspaceInvitation from "@/models/WorkspaceInvitation";
import WorkspaceMembership from "@/models/WorkspaceMembership";
import Workspace from "@/models/Workspace";
import User from "@/models/User";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import crypto from "crypto";
import { cookies } from "next/headers";
import { Types } from "mongoose";
import { z } from "zod";
import { verifyWorkspaceAccess } from "@/lib/workspace";
import { escapeHtml, sanitizeEmailSubject } from "@/lib/security-utils";

const createInvitationSchema = z.object({
  workspaceId: z.string().min(1),
  role: z.enum(["admin", "member", "viewer"]).default("member"),
  email: z.string().trim().email().max(254).optional(),
  permissions: z.record(z.string(), z.unknown()).optional(),
  customRoleId: z.string().optional(),
  customRoleName: z.string().max(80).optional(),
  maxUses: z.number().int().min(1).max(1000).optional(),
  expiresInDays: z.number().finite().min(1).max(90).optional(),
});

// Returns a secure random token and its hash
function generateToken() {
  const token = crypto.randomBytes(32).toString('hex');
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  return { token, tokenHash };
}

export async function createInvitation(data: { 
  workspaceId: string; 
  role: 'admin' | 'member' | 'viewer'; 
  email?: string;
  permissions?: Record<string, unknown>;
  customRoleId?: string;
  customRoleName?: string;
  maxUses?: number; 
  expiresInDays?: number 
}) {
  const validated = createInvitationSchema.parse(data);
  const { membership: callerMembership, user: sessionUser, workspace } = await verifyWorkspaceAccess(
    validated.workspaceId,
    "admin",
    "members",
    "manage"
  );
  const userId = (sessionUser as { id: string }).id;

  if (workspace.type === "personal" || workspace.isArchived) {
    throw new Error("Cannot create invitations for a personal or archived workspace");
  }

  const { token, tokenHash } = generateToken();
  const expiresAt = new Date();
  expiresAt.setDate(expiresAt.getDate() + (validated.expiresInDays || 7));

  const normalizedEmail = validated.email ? validated.email.trim().toLowerCase() : undefined;

  let assignedRole: "admin" | "member" | "viewer" = validated.role;
  let customRoleId = validated.customRoleId && Types.ObjectId.isValid(validated.customRoleId)
    ? new Types.ObjectId(validated.customRoleId)
    : null;
  let customRoleName = validated.customRoleName || null;
  let assignedPermissions = validated.permissions || null;

  if (validated.customRoleId) {
    if (!Types.ObjectId.isValid(validated.customRoleId)) {
      throw new Error("Invalid custom role ID");
    }
    const WorkspaceRole = (await import("@/models/WorkspaceRole")).default;
    const roleDoc = await WorkspaceRole.findOne({ _id: validated.customRoleId, workspaceId: validated.workspaceId });
    if (!roleDoc) {
      throw new Error("Custom role not found in this workspace");
    }
    if (!["admin", "member", "viewer"].includes(roleDoc.baseRole)) {
      throw new Error("Invalid custom role baseRole");
    }
    if (callerMembership.role !== "owner" && roleDoc.baseRole === "admin") {
      throw new Error("Only the workspace owner can assign admin-tier roles");
    }
    assignedRole = roleDoc.baseRole as "admin" | "member" | "viewer";
    customRoleId = roleDoc._id;
    customRoleName = roleDoc.name;
    assignedPermissions = roleDoc.permissions;
  } else if (callerMembership.role !== "owner" && assignedRole === "admin") {
    throw new Error("Only the workspace owner can invite users with admin role");
  }

  // Non-owners cannot grant settings.manage via invitation
  if (
    callerMembership.role !== "owner" &&
    assignedPermissions &&
    typeof (assignedPermissions as Record<string, Record<string, unknown>>).settings?.manage === "boolean" &&
    (assignedPermissions as Record<string, Record<string, unknown>>).settings.manage === true
  ) {
    throw new Error("Only the workspace owner can grant workspace settings management permissions");
  }

  const invitation = await WorkspaceInvitation.create({
    workspaceId: validated.workspaceId,
    tokenHash,
    email: normalizedEmail,
    role: assignedRole,
    customRoleId,
    customRoleName,
    permissions: assignedPermissions,
    expiresAt,
    createdBy: userId,
    maxUses: validated.maxUses || 1,
    uses: 0,
    isRevoked: false,
  });

  try {
    const { default: AuditLog } = await import("@/models/AuditLog");
    await AuditLog.create({
      userId,
      workspaceId: validated.workspaceId,
      action: "INVITE_CREATE",
      entityType: "WorkspaceInvitation",
      entityId: invitation._id,
      details: { role: assignedRole, email: normalizedEmail, expiresAt, maxUses: validated.maxUses || 1 }
    });
  } catch {
    // Audit log error shouldn't block invite creation
  }

  let emailSent = false;
  if (normalizedEmail) {
    try {
      const { sendEmail } = await import("@/lib/email/resend");
      const workspaceName = workspace?.name || "Team Workspace";

      const inviter = await User.findById(userId).select("name email");
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const inviterName = inviter?.name || (sessionUser as any).name || "A workspace administrator";

      const baseUrl = process.env.NEXTAUTH_URL || process.env.NEXT_PUBLIC_APP_URL || "https://manageo.axiomixs.com";
      const inviteUrl = `${baseUrl.replace(/\/$/, "")}/invite/${token}`;
      const roleDisplay = customRoleName || assignedRole.toUpperCase();

      const safeWs = escapeHtml(workspaceName);
      const safeInviter = escapeHtml(inviterName);
      const safeRole = escapeHtml(roleDisplay);
      const safeEmail = escapeHtml(normalizedEmail);

      emailSent = await sendEmail({
        to: normalizedEmail,
        subject: sanitizeEmailSubject(`You've been invited to join ${workspaceName} on Manageo`),
        htmlContent: `
          <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 540px; margin: 0 auto; background-color: #030712; color: #e2e8f0; padding: 40px 24px; border-radius: 16px; border: 1px solid #1e293b;">
            <div style="text-align: center; margin-bottom: 24px;">
              <span style="display: inline-block; color: #7dd3fc; font-size: 24px; font-weight: 800; letter-spacing: 2px;">MANAGEO</span>
              <p style="color: #64748b; font-size: 12px; margin: 4px 0 0 0; text-transform: uppercase; letter-spacing: 1px;">Workspace Invitation</p>
            </div>
            
            <div style="background-color: #0c1322; border: 1px solid #1e293b; border-radius: 14px; padding: 32px 24px; text-align: center;">
              <div style="width: 56px; height: 56px; background-color: rgba(56, 189, 248, 0.1); border: 1px solid rgba(56, 189, 248, 0.2); border-radius: 16px; margin: 0 auto 16px auto; display: flex; align-items: center; justify-content: center;">
                <span style="font-size: 28px;">🤝</span>
              </div>

              <h2 style="color: #ffffff; font-size: 22px; font-weight: 700; margin: 0 0 12px 0;">Join ${safeWs}</h2>
              <p style="color: #94a3b8; font-size: 14px; line-height: 1.6; margin: 0 0 24px 0;">
                <strong style="color: #ffffff;">${safeInviter}</strong> has invited you to collaborate in the <strong style="color: #ffffff;">${safeWs}</strong> workspace on Manageo as a <strong style="color: #38bdf8;">${safeRole}</strong>.
              </p>

              <div style="margin: 28px 0;">
                <a href="${inviteUrl}" style="background-color: #38bdf8; color: #000000; font-size: 14px; font-weight: 700; text-decoration: none; padding: 14px 32px; border-radius: 12px; display: inline-block; box-shadow: 0 4px 14px rgba(56, 189, 248, 0.35);">
                  Accept Invitation & Join
                </a>
              </div>

              <p style="color: #64748b; font-size: 12px; line-height: 1.5; margin: 0 0 16px 0;">
                Or copy and paste this link into your browser:<br/>
                <a href="${inviteUrl}" style="color: #38bdf8; word-break: break-all; text-decoration: underline;">${inviteUrl}</a>
              </p>

              <div style="background-color: rgba(2, 132, 199, 0.08); border: 1px solid rgba(2, 132, 199, 0.25); border-radius: 10px; padding: 12px 16px; margin: 24px 0 0 0; text-align: left;">
                <p style="color: #38bdf8; font-size: 12px; font-weight: 700; margin: 0 0 4px 0;">📬 Invitation Delivery Notice</p>
                <p style="color: #94a3b8; font-size: 11px; line-height: 1.45; margin: 0;">
                  This invitation was generated specifically for <strong>${safeEmail}</strong> and expires in ${validated.expiresInDays || 7} days. If you don't see this in your inbox, please check your <strong>Spam or Junk folder</strong>.
                </p>
              </div>
            </div>

            <div style="text-align: center; margin-top: 24px; color: #475569; font-size: 11px;">
              &copy; ${new Date().getFullYear()} Manageo. All rights reserved.
            </div>
          </div>
        `,
      });
    } catch (emailErr) {
      console.error("Failed to send workspace invitation email:", emailErr);
    }
  }

  return { success: true, token, invitationId: invitation._id.toString(), emailSent };
}

export async function resendWorkspaceInvitation(invitationId: string) {
  await dbConnect();
  if (!Types.ObjectId.isValid(invitationId)) throw new Error("Invalid invitation ID");

  const invitation = await WorkspaceInvitation.findById(invitationId);
  if (!invitation) throw new Error("Invitation not found");
  if (invitation.isRevoked) throw new Error("This invitation has been revoked");

  const { user: sessionUser, workspace } = await verifyWorkspaceAccess(
    invitation.workspaceId.toString(),
    "admin",
    "members",
    "manage"
  );
  const userId = (sessionUser as { id: string }).id;

  if (!invitation.email) {
    throw new Error("Cannot resend email for a general invitation link without a recipient email");
  }

  const { token, tokenHash } = generateToken();
  invitation.tokenHash = tokenHash;
  const newExpiresAt = new Date();
  newExpiresAt.setDate(newExpiresAt.getDate() + 7);
  invitation.expiresAt = newExpiresAt;
  await invitation.save();

  let emailSent = false;
  try {
    const { sendEmail } = await import("@/lib/email/resend");
    const workspaceName = workspace?.name || "Team Workspace";

    const inviter = await User.findById(userId).select("name email");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const inviterName = inviter?.name || (sessionUser as any).name || "A workspace administrator";

    const baseUrl = process.env.NEXTAUTH_URL || process.env.NEXT_PUBLIC_APP_URL || "https://manageo.axiomixs.com";
    const inviteUrl = `${baseUrl.replace(/\/$/, "")}/invite/${token}`;
    const roleDisplay = invitation.customRoleName || invitation.role.toUpperCase();

    const safeWs = escapeHtml(workspaceName);
    const safeInviter = escapeHtml(inviterName);
    const safeRole = escapeHtml(roleDisplay);

    emailSent = await sendEmail({
      to: invitation.email,
      subject: sanitizeEmailSubject(`Reminder: You've been invited to join ${workspaceName} on Manageo`),
      htmlContent: `
        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 540px; margin: 0 auto; background-color: #030712; color: #e2e8f0; padding: 40px 24px; border-radius: 16px; border: 1px solid #1e293b;">
          <div style="text-align: center; margin-bottom: 24px;">
            <span style="display: inline-block; color: #7dd3fc; font-size: 24px; font-weight: 800; letter-spacing: 2px;">MANAGEO</span>
            <p style="color: #64748b; font-size: 12px; margin: 4px 0 0 0; text-transform: uppercase; letter-spacing: 1px;">Workspace Invitation Reminder</p>
          </div>
          
          <div style="background-color: #0c1322; border: 1px solid #1e293b; border-radius: 14px; padding: 32px 24px; text-align: center;">
            <div style="width: 56px; height: 56px; background-color: rgba(56, 189, 248, 0.1); border: 1px solid rgba(56, 189, 248, 0.2); border-radius: 16px; margin: 0 auto 16px auto; display: flex; align-items: center; justify-content: center;">
              <span style="font-size: 28px;">📬</span>
            </div>

            <h2 style="color: #ffffff; font-size: 22px; font-weight: 700; margin: 0 0 12px 0;">Invitation to join ${safeWs}</h2>
            <p style="color: #94a3b8; font-size: 14px; line-height: 1.6; margin: 0 0 24px 0;">
              This is a friendly reminder that <strong style="color: #ffffff;">${safeInviter}</strong> has invited you to collaborate in <strong style="color: #ffffff;">${safeWs}</strong> as a <strong style="color: #38bdf8;">${safeRole}</strong>.
            </p>

            <div style="margin: 28px 0;">
              <a href="${inviteUrl}" style="background-color: #38bdf8; color: #000000; font-size: 14px; font-weight: 700; text-decoration: none; padding: 14px 32px; border-radius: 12px; display: inline-block; box-shadow: 0 4px 14px rgba(56, 189, 248, 0.35);">
                Accept Invitation & Join
              </a>
            </div>

            <p style="color: #64748b; font-size: 12px; line-height: 1.5; margin: 0 0 16px 0;">
              Or use this link directly:<br/>
              <a href="${inviteUrl}" style="color: #38bdf8; word-break: break-all; text-decoration: underline;">${inviteUrl}</a>
            </p>

            <div style="background-color: rgba(2, 132, 199, 0.08); border: 1px solid rgba(2, 132, 199, 0.25); border-radius: 10px; padding: 12px 16px; margin: 24px 0 0 0; text-align: left;">
              <p style="color: #38bdf8; font-size: 12px; font-weight: 700; margin: 0 0 4px 0;">⏳ Invitation Security</p>
              <p style="color: #94a3b8; font-size: 11px; line-height: 1.45; margin: 0;">
                This invitation expires in 7 days. If you miss it in your inbox, please check your <strong>Spam or Junk folder</strong>.
              </p>
            </div>
          </div>

          <div style="text-align: center; margin-top: 24px; color: #475569; font-size: 11px;">
            &copy; ${new Date().getFullYear()} Manageo. All rights reserved.
          </div>
        </div>
      `,
    });
  } catch (emailErr) {
    console.error("Failed to resend workspace invitation email:", emailErr);
  }

  return { success: true, token, emailSent };
}

export interface InvitationDetailsResult {
  valid: boolean;
  reason?: 'NOT_FOUND' | 'EXPIRED' | 'MAX_USES_REACHED' | 'REVOKED';
  invitation?: {
    role: string;
    expiresAt: string;
    intendedEmail?: string | null;
    email?: string | null;
    permissions?: Record<string, unknown> | null;
  };
  workspace?: {
    id: string;
    name: string;
    type: string;
    description?: string;
    memberCount: number;
  };
  inviter?: {
    name: string;
    email: string | null;
  };
  userState?: {
    isLoggedIn: boolean;
    user: {
      name?: string | null;
      email?: string | null;
    } | null;
    isMember: boolean;
    currentRole: string | null;
    emailMismatch?: boolean;
    intendedEmail?: string | null;
  };
}

export async function getInvitationDetails(token: string): Promise<InvitationDetailsResult> {
  if (!token || typeof token !== "string") {
    return { valid: false, reason: "NOT_FOUND" };
  }

  await dbConnect();

  // Ensure Workspace and User models are registered for populate
  void Workspace;
  void User;

  const tokenHash = crypto.createHash('sha256').update(token.trim()).digest('hex');

  const invitation = await WorkspaceInvitation.findOne({ tokenHash })
    .populate('workspaceId', 'name type description isArchived')
    .populate('createdBy', 'name email')
    .lean();

  interface PopulatedInviteWs {
    _id?: { toString(): string };
    name?: string;
    type?: string;
    description?: string;
    isArchived?: boolean;
  }
  const ws = invitation?.workspaceId as unknown as PopulatedInviteWs;

  if (!invitation || !ws || ws.isArchived) {
    return { valid: false, reason: "NOT_FOUND" };
  }

  if (invitation.isRevoked) {
    return {
      valid: false,
      reason: "REVOKED",
      workspace: {
        id: ws._id?.toString() || "",
        name: ws.name || "Workspace",
        type: ws.type || "team",
        memberCount: 0,
      }
    };
  }

  if (invitation.expiresAt && new Date(invitation.expiresAt) < new Date()) {
    return { 
      valid: false, 
      reason: "EXPIRED",
      workspace: {
        id: ws._id?.toString() || "",
        name: ws.name || "Workspace",
        type: ws.type || "team",
        memberCount: 0,
      }
    };
  }

  if (invitation.maxUses && invitation.uses >= invitation.maxUses) {
    return { 
      valid: false, 
      reason: "MAX_USES_REACHED",
      workspace: {
        id: ws._id?.toString() || "",
        name: ws.name || "Workspace",
        type: ws.type || "team",
        memberCount: 0,
      }
    };
  }

  const session = await getServerSession(authOptions);
  const currentUserId = session?.user?.id;
  const currentUserEmail = session?.user?.email?.toLowerCase();

  const wsId = ws._id || invitation.workspaceId;
  const memberCount = await WorkspaceMembership.countDocuments({ workspaceId: wsId });

  let isMember = false;
  let currentRole: string | null = null;

  if (currentUserId) {
    const membership = await WorkspaceMembership.findOne({ workspaceId: wsId, userId: currentUserId }).lean();
    if (membership && membership.status !== "suspended") {
      isMember = true;
      currentRole = membership.role;
    }
  }

  const emailMismatch = !!(
    invitation.email &&
    currentUserEmail &&
    invitation.email.toLowerCase() !== currentUserEmail
  );

  return {
    valid: true,
    invitation: {
      role: invitation.role,
      expiresAt: invitation.expiresAt.toISOString(),
      intendedEmail: invitation.email || null,
      email: invitation.email || null,
      permissions: invitation.permissions || null,
    },
    workspace: {
      id: wsId.toString(),
      name: ws.name || "Workspace",
      type: ws.type || "team",
      description: ws.description,
      memberCount,
    },
    inviter: {
      name: (invitation.createdBy as { name?: string })?.name || "A team member",
      email: null,
    },
    userState: {
      isLoggedIn: !!currentUserId,
      user: session?.user ? {
        name: session.user.name,
        email: session.user.email,
      } : null,
      isMember,
      currentRole,
      emailMismatch,
      intendedEmail: invitation.email || null,
    }
  };
}

export async function acceptInvitation(token: string): Promise<{ success: boolean; workspaceId?: string; error?: string; message?: string }> {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) {
      return { success: false, error: "Unauthorized: Please log in to accept this invitation." };
    }
    const userId = session.user.id;
    const userEmail = session.user.email?.toLowerCase();

    await dbConnect();

    const tokenHash = crypto.createHash('sha256').update(token.trim()).digest('hex');
    
    const invitation = await WorkspaceInvitation.findOne({ tokenHash });
    if (!invitation) {
      return { success: false, error: "Invalid or expired invitation." };
    }

    if (invitation.isRevoked) {
      return { success: false, error: "This invitation has been revoked by the workspace owner." };
    }

    if (invitation.maxUses && invitation.uses >= invitation.maxUses) {
      return { success: false, error: "Invitation usage limit reached." };
    }

    if (invitation.expiresAt < new Date()) {
      return { success: false, error: "Invitation has expired." };
    }

    // Strict email check if invitation was bound to a specific recipient email
    if (invitation.email && invitation.email.toLowerCase() !== userEmail) {
      return { 
        success: false, 
        error: `This invitation was sent specifically to ${invitation.email}. You are currently signed in as ${userEmail}.` 
      };
    }

    // Verify workspace is active and not archived
    const workspace = await Workspace.findById(invitation.workspaceId);
    if (!workspace || workspace.isArchived || workspace.type === "personal") {
      return { success: false, error: "This workspace is no longer active." };
    }

    // Check if already a member (never auto-reactivate a suspended member!)
    const existing = await WorkspaceMembership.findOne({ workspaceId: invitation.workspaceId, userId });
    if (existing) {
      if (existing.status === "suspended") {
        return {
          success: false,
          error: "Your membership in this workspace is suspended. Contact a workspace administrator to restore access.",
        };
      }
      (await cookies()).set("activeWorkspaceId", invitation.workspaceId.toString(), { path: "/", httpOnly: true, sameSite: "lax" });
      return { success: true, workspaceId: invitation.workspaceId.toString(), message: "You are already a member of this workspace." };
    }

    // Check plan limits
    const currentMembers = await WorkspaceMembership.countDocuments({ workspaceId: invitation.workspaceId, status: "active" });
    const { PLAN_LIMITS } = await import("@/config/plans");
    const plan = workspace?.subscription?.plan || "free";
    // @ts-ignore
    const limit = PLAN_LIMITS[plan]?.maxMembers || 5;
    if (currentMembers >= limit) {
      return { success: false, error: "Workspace member limit reached for current plan." };
    }

    // Atomically claim one invitation use before creating membership to prevent TOCTOU race bypass
    const now = new Date();
    const claimedInvite = await WorkspaceInvitation.findOneAndUpdate(
      {
        _id: invitation._id,
        isRevoked: { $ne: true },
        expiresAt: { $gt: now },
        $or: [{ maxUses: null }, { $expr: { $lt: ["$uses", "$maxUses"] } }],
      },
      {
        $inc: { uses: 1 },
        $set: { acceptedAt: now, acceptedBy: userId },
      },
      { returnDocument: "after" }
    );
    if (!claimedInvite) {
      return { success: false, error: "Invitation usage limit reached or expired." };
    }

    // Never allow privilege escalation to owner via invite
    const safeRole = claimedInvite.role === "admin" || claimedInvite.role === "viewer" ? claimedInvite.role : "member";

    try {
      await WorkspaceMembership.create({
        workspaceId: claimedInvite.workspaceId,
        userId,
        role: safeRole,
        customRoleId: claimedInvite.customRoleId || null,
        customRoleName: claimedInvite.customRoleName || null,
        permissions: claimedInvite.permissions || null,
        status: "active",
        joinedAt: now,
      });
    } catch (memberCreateErr) {
      await WorkspaceInvitation.updateOne({ _id: claimedInvite._id }, { $inc: { uses: -1 } }).catch(() => {});
      throw memberCreateErr;
    }

    // Audit log
    try {
      const { default: AuditLog } = await import("@/models/AuditLog");
      await AuditLog.create({
        userId,
        workspaceId: invitation.workspaceId,
        action: "INVITE_ACCEPT",
        entityType: "WorkspaceMembership",
        details: { role: invitation.role, acceptedByEmail: userEmail }
      });
    } catch {
      // Ignore audit log error
    }

    try {
      const { Notification } = await import("@/models/Notification");
      if (workspace) {
        await Notification.create({
          userId: workspace.ownerId,
          type: "WORKSPACE_INVITE",
          title: "New Workspace Member",
          body: `${session.user.name || session.user.email} has joined your workspace: ${workspace.name}`,
          entityType: "SYSTEM",
        });
      }
    } catch {
      // Ignore notification errors
    }

    (await cookies()).set("activeWorkspaceId", invitation.workspaceId.toString(), { path: "/", httpOnly: true, sameSite: "lax" });

    return { success: true, workspaceId: invitation.workspaceId.toString() };
  } catch (err: unknown) {
    const error = err as Error;
    return { success: false, error: error.message || "Failed to accept invitation." };
  }
}

export async function switchAndOpenWorkspace(workspaceId: string) {
  const session = await getServerSession(authOptions);
  if (!session || !session.user) return { success: false, error: "Unauthorized" };
  const userId = session.user.id;

  await dbConnect();
  const membership = await WorkspaceMembership.findOne({ workspaceId, userId, status: "active" });
  if (!membership) {
    return { success: false, error: "Not a member of this workspace" };
  }

  (await cookies()).set("activeWorkspaceId", workspaceId, { path: "/", httpOnly: true, sameSite: "lax" });
  return { success: true };
}

export async function getActiveInvitations(workspaceId: string) {
  try {
    await verifyWorkspaceAccess(workspaceId, "admin", "members", "manage");
  } catch {
    return [];
  }

  const invites = await WorkspaceInvitation.find({ 
    workspaceId,
    isRevoked: { $ne: true },
    expiresAt: { $gt: new Date() },
    $expr: {
      $or: [
        { $eq: ["$maxUses", null] },
        { $lt: ["$uses", "$maxUses"] }
      ]
    }
  }).select("-tokenHash").populate('createdBy', 'name email').sort({ createdAt: -1 }).lean();

  return JSON.parse(JSON.stringify(invites));
}

export async function revokeInvitation(invitationId: string, _workspaceId?: string) {
  await dbConnect();
  if (!Types.ObjectId.isValid(invitationId)) throw new Error("Invalid invitation ID");

  const invite = await WorkspaceInvitation.findById(invitationId);
  if (!invite) throw new Error("Invitation not found");

  const { user: sessionUser } = await verifyWorkspaceAccess(
    invite.workspaceId.toString(),
    "admin",
    "members",
    "manage"
  );
  const userId = (sessionUser as { id: string }).id;

  invite.isRevoked = true;
  invite.revokedAt = new Date();
  invite.revokedBy = userId;
  await invite.save();

  try {
    const { default: AuditLog } = await import("@/models/AuditLog");
    await AuditLog.create({
      userId,
      workspaceId: invite.workspaceId,
      action: "INVITE_REVOKE",
      entityType: "WorkspaceInvitation",
      entityId: invite._id,
      details: { role: invite.role, email: invite.email }
    });
  } catch {
    // Ignore audit log error
  }

  return { success: true };
}
