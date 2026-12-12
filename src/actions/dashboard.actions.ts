"use server";

import dbConnect from "@/lib/db";
import DashboardBlock from "@/models/custom/DashboardBlock";
import CustomSection from "@/models/custom/CustomSection";
import { verifyWorkspaceAccess } from "@/lib/workspace";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { revalidatePath } from "next/cache";
import { Types } from "mongoose";
import { z } from "zod";

const serializeDoc = (doc: unknown) => JSON.parse(JSON.stringify(doc));

const SYSTEM_DASHBOARD_KEYS = new Set(["ideas_dashboard", "tasks_dashboard", "overview_dashboard"]);

const blockTypeEnum = z.enum([
  "stat",
  "progress",
  "status_summary",
  "chart",
  "record_list",
  "record_table",
  "recent",
  "text",
  "divider",
  "spacer",
]);

const createBlockSchema = z.object({
  type: blockTypeEnum,
  title: z.string().max(200).optional(),
  config: z.record(z.string(), z.unknown()).optional(),
  order: z.number().int().min(0).max(10000).optional(),
  width: z.enum(["compact", "half", "full"]).optional(),
  isActive: z.boolean().optional(),
});

const updateBlockSchema = createBlockSchema.partial();

async function assertDashboardSectionAccess(sectionId: string, workspaceId: string) {
  if (!sectionId || typeof sectionId !== "string") {
    throw new Error("Invalid dashboard section ID");
  }
  if (SYSTEM_DASHBOARD_KEYS.has(sectionId)) {
    return;
  }
  if (!Types.ObjectId.isValid(sectionId)) {
    throw new Error("Invalid dashboard section ID");
  }
  const exists = await CustomSection.exists({ _id: sectionId, workspaceId });
  if (!exists) {
    throw new Error("Dashboard section not found in active workspace");
  }
}

export async function getDashboardBlocks(sectionId: string) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) return { blocks: [] };

    await dbConnect();
    const { getActiveWorkspaceInfo } = await import('@/actions/workspace.actions');
    const workspaceInfo = await getActiveWorkspaceInfo();
    const activeWorkspace = workspaceInfo?.activeWorkspace;
    if (!activeWorkspace) return { blocks: [] };

    await verifyWorkspaceAccess(activeWorkspace._id.toString(), "viewer");
    await assertDashboardSectionAccess(sectionId, activeWorkspace._id.toString());

    const blocks = await DashboardBlock.find({ sectionId, workspaceId: activeWorkspace._id, isActive: true })
      .sort({ order: 1 })
      .lean();

    return { blocks: blocks.map(serializeDoc) };
  } catch {
    return { blocks: [] };
  }
}

export async function createDashboardBlock(sectionId: string, data: Record<string, unknown>) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) throw new Error("Unauthorized");
    const validated = createBlockSchema.parse(data);

    await dbConnect();
    const userId = session.user.id;
    const { getActiveWorkspaceInfo } = await import('@/actions/workspace.actions');
    const workspaceInfo = await getActiveWorkspaceInfo();
    const activeWorkspace = workspaceInfo?.activeWorkspace;
    if (!activeWorkspace) throw new Error("No active workspace");

    await verifyWorkspaceAccess(activeWorkspace._id.toString(), "member", "customSections", "manage");
    await assertDashboardSectionAccess(sectionId, activeWorkspace._id.toString());

    const block = await DashboardBlock.create({
      type: validated.type,
      title: validated.title,
      config: validated.config ?? {},
      order: validated.order ?? 0,
      width: validated.width ?? "full",
      isActive: validated.isActive ?? true,
      sectionId,
      userId,
      workspaceId: activeWorkspace._id,
    });

    revalidatePath("/dashboard", "layout");
    return { success: true, block: serializeDoc(block) };
  } catch (error: unknown) {
    const err = error as Error;
    return { success: false, error: err.message };
  }
}

export async function updateDashboardBlock(blockId: string, data: Record<string, unknown>) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) throw new Error("Unauthorized");
    if (!Types.ObjectId.isValid(blockId)) throw new Error("Invalid block ID");
    const validated = updateBlockSchema.parse(data);

    await dbConnect();
    const { getActiveWorkspaceInfo } = await import('@/actions/workspace.actions');
    const workspaceInfo = await getActiveWorkspaceInfo();
    const activeWorkspace = workspaceInfo?.activeWorkspace;
    if (!activeWorkspace) throw new Error("No active workspace");

    await verifyWorkspaceAccess(activeWorkspace._id.toString(), "member", "customSections", "manage");

    const block = await DashboardBlock.findOneAndUpdate(
      { _id: blockId, workspaceId: activeWorkspace._id },
      { $set: validated },
      { returnDocument: 'after' }
    ).lean();

    if (!block) throw new Error("Block not found");

    revalidatePath("/dashboard", "layout");
    return { success: true, block: serializeDoc(block) };
  } catch (error: unknown) {
    const err = error as Error;
    return { success: false, error: err.message };
  }
}

export async function deleteDashboardBlock(blockId: string) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) throw new Error("Unauthorized");
    if (!Types.ObjectId.isValid(blockId)) throw new Error("Invalid block ID");
    await dbConnect();
    const { getActiveWorkspaceInfo } = await import('@/actions/workspace.actions');
    const workspaceInfo = await getActiveWorkspaceInfo();
    const activeWorkspace = workspaceInfo?.activeWorkspace;
    if (!activeWorkspace) throw new Error("No active workspace");

    await verifyWorkspaceAccess(activeWorkspace._id.toString(), "member", "customSections", "manage");

    await DashboardBlock.findOneAndDelete({ _id: blockId, workspaceId: activeWorkspace._id });

    revalidatePath("/dashboard", "layout");
    return { success: true };
  } catch (error: unknown) {
    const err = error as Error;
    return { success: false, error: err.message };
  }
}

export async function reorderDashboardBlocks(sectionId: string, blockIds: string[]) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) throw new Error("Unauthorized");
    const validIds = z.array(z.string()).max(200).parse(blockIds);
    await dbConnect();
    const { getActiveWorkspaceInfo } = await import('@/actions/workspace.actions');
    const workspaceInfo = await getActiveWorkspaceInfo();
    const activeWorkspace = workspaceInfo?.activeWorkspace;
    if (!activeWorkspace) throw new Error("No active workspace");

    await verifyWorkspaceAccess(activeWorkspace._id.toString(), "member", "customSections", "manage");
    await assertDashboardSectionAccess(sectionId, activeWorkspace._id.toString());

    const updates = validIds
      .filter((id) => Types.ObjectId.isValid(id))
      .map((id, index) => ({
        updateOne: {
          filter: { _id: id, sectionId, workspaceId: activeWorkspace._id },
          update: { $set: { order: index } },
        },
      }));

    if (updates.length > 0) {
      await DashboardBlock.bulkWrite(updates);
    }

    revalidatePath("/dashboard", "layout");
    return { success: true };
  } catch (error: unknown) {
    const err = error as Error;
    return { success: false, error: err.message };
  }
}


