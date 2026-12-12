"use server";

import dbConnect from "@/lib/db";
import NavigationGroup from "@/models/NavigationGroup";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { revalidatePath } from "next/cache";
import { Types } from "mongoose";
import { z } from "zod";
import { executeInTransaction } from "@/lib/db-transaction";
import { sanitizeHref } from "@/lib/security-utils";

const serializeDoc = (doc: unknown) => JSON.parse(JSON.stringify(doc));

const createGroupSchema = z.object({
  name: z.string().trim().min(1, "Group name is required").max(80),
});

const batchGroupSchema = z
  .array(
    z.object({
      name: z.string().trim().min(1).max(80),
      isCollapsed: z.boolean().optional(),
      items: z
        .array(
          z.object({
            id: z.string().trim().min(1).max(120),
            type: z.string().trim().max(40).optional(),
            label: z.string().trim().min(1).max(120),
            href: z.string().trim().min(1).max(500),
            isHidden: z.boolean().optional(),
          })
        )
        .max(100),
    })
  )
  .max(50);

// Create a new empty group
export async function createNavGroup(name: string) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) throw new Error("Unauthorized");
    const parsed = createGroupSchema.parse({ name });
    await dbConnect();
    const userId = session.user.id;

    const count = await NavigationGroup.countDocuments({ userId });

    const newGroup = await NavigationGroup.create({
      userId,
      name: parsed.name,
      sortOrder: count,
      items: []
    });

    revalidatePath("/dashboard");
    return { success: true, group: serializeDoc(newGroup) };
  } catch (error: unknown) {
    const err = error as Error;
    return { success: false, error: err.message };
  }
}

interface NavGroupInputItem { id: string; type?: string; label: string; href: string; isHidden?: boolean; }
interface NavGroupInput { name: string; isCollapsed?: boolean; items: NavGroupInputItem[]; }
export async function updateNavGroupsBatch(groups: NavGroupInput[]) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) throw new Error("Unauthorized");
    const parsed = batchGroupSchema.parse(groups);
    await dbConnect();
    const userId = session.user.id;

    const newGroups = parsed.map((g, i) => ({
      userId,
      name: g.name,
      sortOrder: i,
      isCollapsed: g.isCollapsed || false,
      items: g.items.map((item, itemIdx: number) => ({
        id: item.id,
        type: item.type,
        label: item.label,
        href: sanitizeHref(item.href) || "/dashboard",
        sortOrder: itemIdx,
        isHidden: item.isHidden || false,
      })),
    }));

    await executeInTransaction(
      async (dbSession) => {
        const opts = dbSession ? { session: dbSession } : undefined;
        await NavigationGroup.deleteMany({ userId }, opts);
        if (newGroups.length > 0) {
          await NavigationGroup.insertMany(newGroups, opts);
        }
      },
      { requireTransactions: false }
    );

    revalidatePath("/dashboard");
    return { success: true };
  } catch (error: unknown) {
    const err = error as Error;
    return { success: false, error: err.message };
  }
}

export async function deleteNavGroup(groupId: string) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) throw new Error("Unauthorized");
    if (!Types.ObjectId.isValid(groupId)) throw new Error("Invalid group ID");
    await dbConnect();
    const userId = session.user.id;

    await NavigationGroup.findOneAndDelete({ _id: groupId, userId });

    revalidatePath("/dashboard");
    return { success: true };
  } catch (error: unknown) {
    const err = error as Error;
    return { success: false, error: err.message };
  }
}

export async function resetNavGroups() {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) throw new Error("Unauthorized");
    await dbConnect();
    const userId = session.user.id;

    await NavigationGroup.deleteMany({ userId });

    revalidatePath("/dashboard");
    return { success: true };
  } catch (error: unknown) {
    const err = error as Error;
    return { success: false, error: err.message };
  }
}
