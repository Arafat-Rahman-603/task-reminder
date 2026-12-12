import { NextResponse } from "next/server";
import mongoose from "mongoose";
import { getCommAuthSession } from "@/lib/comm/auth-helper";
import dbConnect from "@/lib/db";
import User from "@/models/User";
import Task from "@/models/Task";
import Note from "@/models/Note";
import Idea from "@/models/Idea";
import Transaction from "@/models/Transaction";
import VaultItem from "@/models/VaultItem";
import Invoice from "@/models/Invoice";
import Document from "@/models/Document";
import CustomRecord from "@/models/custom/CustomRecord";
import WorkspaceMembership from "@/models/WorkspaceMembership";
import UploadedAsset from "@/models/UploadedAsset";
import { verifyWorkspaceAccess } from "@/lib/workspace";
import { canUserViewItem, type WorkspaceItemRole } from "@/lib/itemPermissions";
import { generateSignedAssetUrl } from "@/lib/cloudinary-url";
import { normalizeAssetResourceType } from "@/lib/media-utils";
import { isValidPublicId } from "@/lib/security-utils";

const SENSITIVE_NON_AVATAR_PREFIXES = [
  "manageo/vault/",
  "manageo/documents/",
  "manageo/invoices/",
  "manageo/transactions/",
  "manageo/money/",
  "manageo/receipts/",
  "manageo/support/",
  "manageo/chat/",
];

function objectContainsExactPublicId(value: unknown, targetPublicId: string, depth = 0): boolean {
  if (depth > 6 || value == null) return false;
  if (typeof value === "string") {
    return value === targetPublicId;
  }
  if (Array.isArray(value)) {
    return value.some((item) => objectContainsExactPublicId(item, targetPublicId, depth + 1));
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (typeof record.publicId === "string" && record.publicId === targetPublicId) {
      return true;
    }
    return Object.values(record).some((val) =>
      objectContainsExactPublicId(val, targetPublicId, depth + 1)
    );
  }
  return false;
}

export async function GET(request: Request, context: { params: Promise<{ publicId: string[] }> }) {
  const session = await getCommAuthSession(request);
  if (!session || !session.user) {
    return new NextResponse("Unauthorized", { status: 401 });
  }

  const { searchParams } = new URL(request.url);
  const resolvedParams = await context.params;
  const publicId = resolvedParams.publicId
    .map((segment) => {
      try {
        return decodeURIComponent(segment);
      } catch {
        return segment;
      }
    })
    .join("/");

  if (!publicId || !isValidPublicId(publicId)) {
    return new NextResponse("Invalid or missing publicId", { status: 400 });
  }

  const normalizedResourceType = normalizeAssetResourceType(
    searchParams.get("resourceType"),
    publicId
  );

  await dbConnect();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const userId = (session.user as any).id;
  let isAuthorized = false;

  // 1. Avatars (Readable by authenticated users, never for sensitive asset prefixes)
  const isSensitivePrefix = SENSITIVE_NON_AVATAR_PREFIXES.some((prefix) =>
    publicId.startsWith(prefix)
  );
  if (!isSensitivePrefix && (await User.exists({ avatarPublicId: publicId }))) {
    isAuthorized = true;
  }

  // 1b. Personal custom ringtones (strictly owner-only)
  if (
    !isAuthorized &&
    (await User.exists({
      _id: userId,
      "preferences.commSettings.customRingtonePublicId": publicId,
    }))
  ) {
    isAuthorized = true;
  }

  // 2. Personal Vault, Finance & Cloud Documents (owner-only, fail-closed on foreign match)
  if (!isAuthorized) {
    if (
      await VaultItem.exists({
        $or: [{ imageId: publicId }, { "attachments.publicId": publicId }],
        userId,
      })
    ) {
      isAuthorized = true;
    } else if (
      await Transaction.exists({
        $or: [{ receiptPublicId: publicId }, { "attachments.publicId": publicId }],
        userId,
      })
    ) {
      isAuthorized = true;
    } else if (await Invoice.exists({ pdfPublicId: publicId, userId })) {
      isAuthorized = true;
    } else if (await Document.exists({ publicId, userId })) {
      isAuthorized = true;
    } else {
      const [foreignVault, foreignTx, foreignInvoice, foreignDoc] = await Promise.all([
        VaultItem.exists({ $or: [{ imageId: publicId }, { "attachments.publicId": publicId }] }),
        Transaction.exists({
          $or: [{ receiptPublicId: publicId }, { "attachments.publicId": publicId }],
        }),
        Invoice.exists({ pdfPublicId: publicId }),
        Document.exists({ publicId }),
      ]);
      if (foreignVault || foreignTx || foreignInvoice || foreignDoc) {
        return new NextResponse("Forbidden: You do not have permission to access this asset.", {
          status: 403,
        });
      }
    }
  }

  // 3. Workspace-scoped Models (Tasks, Notes, Ideas)
  if (!isAuthorized) {
    for (const model of [Task, Note, Idea]) {
      const record = (await model
        .findOne({ "attachments.publicId": publicId })
        .select("workspaceId userId visibility visibleToMembers")
        .lean()) as {
        workspaceId?: unknown;
        userId?: unknown;
        visibility?: "workspace" | "private" | "restricted";
        visibleToMembers?: Array<{ toString(): string }>;
      } | null;

      if (record) {
        if (record.workspaceId) {
          let role: WorkspaceItemRole = "viewer";
          try {
            const access = (await verifyWorkspaceAccess(
              String(record.workspaceId),
              "viewer"
            )) as { membership?: { role?: WorkspaceItemRole }; role?: WorkspaceItemRole } | undefined;
            const resolvedRole = access?.membership?.role || access?.role;
            if (resolvedRole) role = resolvedRole;
          } catch {
            // Fallback for Bearer mobile clients where getServerSession is absent
            const membership = (await WorkspaceMembership.findOne({
              workspaceId: record.workspaceId,
              userId,
              status: { $ne: "suspended" },
            })
              .select("role")
              .lean()) as { role?: WorkspaceItemRole } | null;
            if (!membership) {
              return new NextResponse(
                "Forbidden: You do not have permission to access this asset.",
                { status: 403 }
              );
            }
            role = membership.role || "viewer";
          }

          if (model === Note || model === Idea) {
            const canView = canUserViewItem({
              item: {
                userId: record.userId ? String(record.userId) : undefined,
                visibility: record.visibility,
                visibleToMembers: record.visibleToMembers,
              },
              userId: String(userId),
              userRole: role,
            });
            if (!canView) {
              return new NextResponse(
                "Forbidden: You do not have permission to access this asset.",
                { status: 403 }
              );
            }
          }

          isAuthorized = true;
          break;
        }

        if (record.userId && String(record.userId) === String(userId)) {
          isAuthorized = true;
          break;
        }

        return new NextResponse("Forbidden: You do not have permission to access this asset.", {
          status: 403,
        });
      }
    }
  }

  // 4. Custom Records (active memberships only; exact attachment publicId matching)
  if (!isAuthorized) {
    const memberships = await WorkspaceMembership.find({
      userId,
      status: { $ne: "suspended" },
    })
      .select("workspaceId")
      .lean();
    const workspaceIds = memberships
      .map((m: { workspaceId?: unknown }) => m.workspaceId)
      .filter(Boolean);
    if (workspaceIds.length > 0) {
      const customRecords = await CustomRecord.find({ workspaceId: { $in: workspaceIds } })
        .select("data")
        .lean();
      for (const cr of customRecords) {
        if (objectContainsExactPublicId(cr.data, publicId)) {
          isAuthorized = true;
          break;
        }
      }
    }
  }

  // 4b. Support ticket attachments (owner or active support/admin staff)
  if (!isAuthorized) {
    try {
      const SupportTicket = (await import("@/models/SupportTicket")).default;
      const canQuerySupport =
        mongoose.connection.readyState === 1 ||
        Boolean((SupportTicket?.exists as unknown as { mock?: unknown })?.mock);
      if (canQuerySupport) {
        if (await SupportTicket.exists({ "messages.attachments.publicId": publicId, userId })) {
          isAuthorized = true;
        } else {
          const currentUser = (await User.findById(userId)
            .select("isPlatformAdmin isSupportTeam isSuspended status")
            .lean()) as {
            isPlatformAdmin?: boolean;
            isSupportTeam?: boolean;
            isSuspended?: boolean;
            status?: string;
          } | null;
          if (
            currentUser &&
            !currentUser.isSuspended &&
            currentUser.status !== "suspended" &&
            (currentUser.isPlatformAdmin || currentUser.isSupportTeam) &&
            (await SupportTicket.exists({ "messages.attachments.publicId": publicId }))
          ) {
            isAuthorized = true;
          }
        }
      }
    } catch {
      // Ignore if SupportTicket model is not available in isolated unit tests
    }
  }

  // 4c. Chat message attachments (scoped strictly to conversation participants; block viewOnce re-fetch)
  if (!isAuthorized) {
    try {
      const ChatMessage = (await import("@/models/ChatMessage")).default;
      const ChatConversation = (await import("@/models/ChatConversation")).default;
      const canQueryChat =
        mongoose.connection.readyState === 1 ||
        Boolean((ChatMessage?.findOne as unknown as { mock?: unknown })?.mock);
      if (canQueryChat) {
        const chatMsg = (await ChatMessage.findOne({
          "attachments.publicId": publicId,
          isDeleted: { $ne: true },
        })
          .select("conversationId viewOnce")
          .lean()) as { conversationId?: unknown; viewOnce?: boolean } | null;
        if (chatMsg?.conversationId) {
          if (chatMsg.viewOnce) {
            return new NextResponse(
              "Forbidden: View-once media must be opened via the view-once endpoint.",
              { status: 403 }
            );
          }
          const isMember = await ChatConversation.exists({
            _id: chatMsg.conversationId,
            "participants.userId": userId,
          });
          if (isMember) {
            isAuthorized = true;
          } else {
            return new NextResponse(
              "Forbidden: You do not have permission to access this asset.",
              { status: 403 }
            );
          }
        }
      }
    } catch {
      // Ignore if ChatMessage/ChatConversation model is unavailable in isolated unit tests
    }
  }

  // 5. Draft / in-flight uploads owned strictly by the uploading user
  if (!isAuthorized) {
    try {
      const canQueryUploads =
        mongoose.connection.readyState === 1 ||
        Boolean((UploadedAsset?.exists as unknown as { mock?: unknown })?.mock);
      if (canQueryUploads && (await UploadedAsset.exists({ publicId, ownerId: userId }))) {
        isAuthorized = true;
      }
    } catch {
      // Ignore if UploadedAsset unavailable in isolated unit tests
    }
  }

  if (!isAuthorized) {
    return new NextResponse("Forbidden: You do not have permission to access this asset.", {
      status: 403,
    });
  }

  const signedUrl = generateSignedAssetUrl(publicId, normalizedResourceType, "authenticated");
  if (!signedUrl) {
    return new NextResponse("Failed to generate signed URL", { status: 500 });
  }

  const res = NextResponse.redirect(signedUrl);
  res.headers.set("Cache-Control", "no-store, max-age=0");
  return res;
}
