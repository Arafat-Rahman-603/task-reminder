import { NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import dbConnect from "@/lib/db";
import CustomSection from "@/models/custom/CustomSection";
import CustomField from "@/models/custom/CustomField";
import NavigationGroup from "@/models/NavigationGroup";
import { verifyWorkspaceAccess } from "@/lib/workspace";
import mongoose from "mongoose";
import { z } from "zod";

const createCustomSectionApiSchema = z.object({
  name: z.string().trim().min(1, "Section name is required").max(120),
  slug: z.string().trim().max(120).optional(),
  description: z.string().max(1000).optional(),
  group: z.string().trim().max(80).optional(),
  defaultView: z.string().max(40).optional(),
  layout: z.enum(["list", "table", "kanban", "gallery"]).optional(),
  fields: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(120),
        type: z.string().trim().min(1).max(40),
        required: z.boolean().optional(),
      })
    )
    .max(100)
    .optional(),
});

export async function POST(req: Request) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.user) {
      return NextResponse.json({ message: "Unauthorized" }, { status: 401 });
    }

    let rawBody: unknown;
    try {
      rawBody = await req.json();
    } catch {
      return NextResponse.json({ error: "Invalid JSON payload" }, { status: 400 });
    }

    const parsed = createCustomSectionApiSchema.safeParse(rawBody);
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0]?.message || "Invalid input" },
        { status: 400 }
      );
    }
    const data = parsed.data;
    await dbConnect();

    const userId = session.user.id;

    const { getActiveWorkspaceInfo } = await import('@/actions/workspace.actions');
    const workspaceInfo = await getActiveWorkspaceInfo();
    const activeWorkspace = workspaceInfo?.activeWorkspace;
    if (!activeWorkspace) {
      return NextResponse.json({ error: "No active workspace found" }, { status: 400 });
    }

    await verifyWorkspaceAccess(activeWorkspace._id.toString(), "member", "customSections", "manage");

    // Check plan limits (Free plan allows max 3 custom sections)
    const { PLAN_LIMITS } = await import("@/config/plans");
    const User = (await import("@/models/User")).default;
    const userDoc = await User.findById(userId).select("subscription").lean();

    const wsPlan = (activeWorkspace as { subscription?: { plan?: string } })?.subscription?.plan;
    const effectivePlan = (wsPlan && wsPlan !== "free")
      ? wsPlan
      : (userDoc?.subscription?.plan || "free");

    const limit = PLAN_LIMITS[effectivePlan as keyof typeof PLAN_LIMITS]?.maxCustomSections ?? 3;
    const currentSections = await CustomSection.countDocuments({
      $or: [
        { workspaceId: activeWorkspace._id },
        { userId, workspaceId: { $exists: false } }
      ]
    });

    if (currentSections >= limit) {
      return NextResponse.json({
        error: `Custom section limit reached for your plan (${currentSections}/${limit} sections used). Free plan allows up to 3 sections. Please upgrade to Pro for more.`
      }, { status: 403 });
    }

    // Create sanitized unique slug
    const rawSlugSource = (data.slug || data.name)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/(^-|-$)+/g, "");
    const baseSlug = rawSlugSource || "section";
    let slug = baseSlug;
    let suffix = 1;
    while (await CustomSection.exists({ workspaceId: activeWorkspace._id, slug })) {
      slug = `${baseSlug}-${suffix++}`;
    }

    // Map defaultView from old format to layout
    const layoutMap: Record<string, string> = {
      'Simple List': 'list',
      'Table': 'table',
      'Kanban': 'kanban',
      'Gallery': 'gallery'
    };
    
    const layout = (data.defaultView ? layoutMap[data.defaultView] : undefined) || data.layout || 'list';

    const newSection = new CustomSection({
      userId: new mongoose.Types.ObjectId(userId),
      workspaceId: activeWorkspace._id,
      name: data.name,
      slug,
      description: data.description || "",
      group: data.group || "My Sections",
      layout,
    });

    await newSection.save();

    // Now save fields
    if (data.fields && Array.isArray(data.fields)) {
      const typeMap: Record<string, string> = {
        'Text': 'text',
        'Long Text': 'longText',
        'Number': 'number',
        'Date': 'date',
        'Select': 'select',
        'Checkbox': 'checkbox',
        'text': 'text',
        'textarea': 'longText',
        'number': 'number',
        'date': 'date',
        'url': 'url',
        'email': 'email',
        'select': 'select',
      };

      const fieldDocs = data.fields.map((f, index: number) => ({
        sectionId: newSection._id,
        name: f.name,
        type: typeMap[f.type] || 'text',
        isRequired: Boolean(f.required),
        sortOrder: index
      }));

      await CustomField.insertMany(fieldDocs);
    }

    // Add to NavigationGroup if groups exist
    const groupName = newSection.group || "My Sections";
    let navGroup = await NavigationGroup.findOne({ userId, name: groupName });
    const groupCount = await NavigationGroup.countDocuments({ userId });
    
    if (!navGroup && groupCount > 0) {
      navGroup = new NavigationGroup({
        userId,
        name: groupName,
        sortOrder: groupCount,
        items: []
      });
    }
    
    if (navGroup) {
      navGroup.items.push({
        id: newSection.slug,
        type: 'custom',
        label: newSection.name,
        href: `/dashboard/custom/${newSection.slug}`,
        sortOrder: navGroup.items.length,
        isHidden: false
      });
      await navGroup.save();
    }

    return NextResponse.json({ message: "Section created", section: newSection });
  } catch (err: unknown) {
    const error = err as { code?: number };
    console.error("Custom Section Creation Error:", error);
    if (error.code === 11000) {
       return NextResponse.json({ error: "A section with this name already exists." }, { status: 400 });
    }
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
