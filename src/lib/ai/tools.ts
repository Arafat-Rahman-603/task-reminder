import crypto from "crypto";
import mongoose from "mongoose";
import { z } from "zod";
import dbConnect from "@/lib/db";
import { calculateNewBalance, toCents, toDecimal } from "@/lib/finance";
import { executeInTransaction } from "@/lib/db-transaction";
import "@/models/Workspace";
import WorkspaceMembership from "@/models/WorkspaceMembership";
import Task from "@/models/Task";
import Idea from "@/models/Idea";
import NoteGroup from "@/models/NoteGroup";
import Note from "@/models/Note";
import Routine from "@/models/Routine";
import Account from "@/models/Account";
import Category from "@/models/Category";
import Transaction from "@/models/Transaction";
import Investment from "@/models/Investment";
import InvestmentTransaction from "@/models/InvestmentTransaction";
import FinancialReminder from "@/models/FinancialReminder";
import Invoice from "@/models/Invoice";
import CustomSection from "@/models/custom/CustomSection";
import CustomRecord from "@/models/custom/CustomRecord";
import DocumentModel from "@/models/Document";
import TrashItem from "@/models/TrashItem";
import type { IMcpKeyScopes } from "@/models/McpApiKey";
import { isModuleAllowedForScopes, type McpModuleScopeKey } from "@/lib/mcp-scopes";
import { computeMoneyOverviewMetrics, type AnalyticsAccount, type AnalyticsInvestment, type AnalyticsInvestmentTx, type AnalyticsTransaction } from "@/lib/money-analytics";
import { invalidateKnowledgeCache, retrieveHybridContext } from "@/lib/ai/rag";
import { buildVisibilityMongoFilter, canUserEditItem } from "@/lib/itemPermissions";

export type PermissionMode = "review" | "default_approved" | "turbo";
export type ToolMutability = "read" | "write" | "delete";

export interface ToolExecutionContext {
  userId: string;
  workspaceId: string;
  source: "assistant" | "mcp";
  allowedScopes?: Partial<IMcpKeyScopes>;
}

export interface ManageoToolDefinition {
  name: string;
  description: string;
  mutability: ToolMutability;
  module?: McpModuleScopeKey | "workspace";
  isFinance?: boolean;
  parameters: Record<string, unknown>;
  schema: z.ZodTypeAny;
  execute: (args: Record<string, unknown>, ctx: ToolExecutionContext) => Promise<unknown>;
}

const TOOL_MODULE_BY_NAME: Record<string, McpModuleScopeKey | "workspace"> = {
  get_workspace_overview: "workspace",
  list_workspaces: "workspace",
  list_tasks: "tasks",
  create_task: "tasks",
  update_task: "tasks",
  delete_task: "tasks",
  list_ideas: "ideas",
  create_idea: "ideas",
  update_idea: "ideas",
  delete_idea: "ideas",
  list_notes: "notes",
  create_note: "notes",
  update_note: "notes",
  delete_note: "notes",
  list_routines: "routines",
  create_routine: "routines",
  update_routine: "routines",
  delete_routine: "routines",
  list_finance_summary: "finance",
  create_account: "finance",
  create_transaction: "finance",
  delete_transaction: "finance",
  list_investments: "finance",
  create_investment: "finance",
  record_investment_transaction: "finance",
  list_financial_reminders: "finance",
  create_financial_reminder: "finance",
  update_financial_reminder: "finance",
  list_invoices: "finance",
  list_custom_sections: "customSections",
  create_custom_record: "customSections",
  list_custom_records: "customSections",
  update_custom_record: "customSections",
  delete_custom_record: "customSections",
  list_documents: "documents",
  list_trash_items: "trash",
  restore_trash_item: "trash",
  search_workspace_knowledge: "workspace",
};

export function getToolModule(tool: ManageoToolDefinition): McpModuleScopeKey | "workspace" {
  return tool.module || TOOL_MODULE_BY_NAME[tool.name] || "workspace";
}

function getRagEntityModule(entityType: string): McpModuleScopeKey | "workspace" {
  switch (String(entityType || "").toLowerCase()) {
    case "task":
      return "tasks";
    case "idea":
      return "ideas";
    case "note":
      return "notes";
    case "routine":
      return "routines";
    case "custom_record":
    case "customrecord":
      return "customSections";
    case "account":
    case "transaction":
    case "financial_reminder":
    case "financialreminder":
      return "finance";
    default:
      return "workspace";
  }
}

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

const ROLE_WEIGHT: Record<string, number> = {
  viewer: 1,
  member: 2,
  admin: 3,
  owner: 4,
};

/**
 * Determines whether a tool call requires explicit user confirmation
 * under the active Manageo permission policy.
 */
export function shouldRequireApproval(
  mutability: ToolMutability,
  mode: PermissionMode
): boolean {
  if (mode === "turbo") return false;
  if (mode === "review") return mutability === "write" || mutability === "delete";
  // default_approved: auto-approve reads & writes, ask approval before deletes
  return mutability === "delete";
}

export function getToolScopeRequirement(tool: ManageoToolDefinition): "read" | "write" | "delete" {
  if (tool.mutability === "delete") return "delete";
  if (tool.mutability === "write") return "write";
  return "read";
}

function makeSlug(text: string): string {
  const base = text
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  const suffix = crypto.randomBytes(3).toString("hex");
  return `${base || "item"}-${suffix}`;
}

function parseValidDateOrThrow(raw: unknown, fieldLabel: string): Date {
  const d = new Date(String(raw));
  if (Number.isNaN(d.getTime())) {
    throw new Error(`Invalid ${fieldLabel}`);
  }
  return d;
}

import { hasModulePermission, IWorkspacePermissions } from "@/lib/workspacePermissions";
import { canUserEditItem } from "@/lib/itemPermissions";

async function resolveWorkspaceContext(
  ctx: ToolExecutionContext,
  requestedWorkspaceId?: string,
  minRole: "viewer" | "member" | "admin" | "owner" = "viewer"
): Promise<{
  workspaceId: mongoose.Types.ObjectId;
  role: string;
  permissions?: IWorkspacePermissions;
  name: string;
  type: string;
}> {
  const requested = requestedWorkspaceId?.trim();
  if (ctx.source === "mcp" && requested && requested !== ctx.workspaceId) {
    throw new Error("MCP credentials are strictly bound to a single workspace");
  }
  const targetId = requested || ctx.workspaceId;
  if (!mongoose.Types.ObjectId.isValid(targetId)) {
    throw new Error("Invalid workspaceId");
  }

  const membership = await WorkspaceMembership.findOne({
    userId: new mongoose.Types.ObjectId(ctx.userId),
    workspaceId: new mongoose.Types.ObjectId(targetId),
    status: { $ne: "suspended" },
  })
    .populate("workspaceId")
    .lean();

  if (!membership || !membership.workspaceId) {
    throw new Error("Workspace access denied or workspace not found");
  }

  const ws = membership.workspaceId as unknown as {
    _id: mongoose.Types.ObjectId;
    name: string;
    type: string;
    isArchived?: boolean;
  };
  if (ws.isArchived) {
    throw new Error("Workspace is archived");
  }

  const role = String(membership.role || "viewer");
  if ((ROLE_WEIGHT[role] ?? 0) < ROLE_WEIGHT[minRole]) {
    throw new Error(`Insufficient workspace role (${role}); requires ${minRole}`);
  }

  return {
    workspaceId: ws._id,
    role,
    permissions: membership.permissions as IWorkspacePermissions | undefined,
    name: ws.name,
    type: ws.type,
  };
}

function assertToolModulePermission(
  ws: { role: string; permissions?: IWorkspacePermissions },
  module: keyof IWorkspacePermissions,
  action: string
) {
  if (!hasModulePermission(ws, module, action)) {
    throw new Error(`Insufficient workspace module permission (${module}.${action})`);
  }
}

function normalizeId(val: unknown): string {
  if (!val) return "";
  return typeof val === "string" ? val : String(val);
}

function decimalToNumber(val: unknown): number {
  if (val == null) return 0;
  const num = parseFloat(val.toString());
  return Number.isFinite(num) ? num : 0;
}

function isObjectId(id: string): boolean {
  return mongoose.Types.ObjectId.isValid(id);
}

async function softDeleteEntity(params: {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  model: mongoose.Model<any>;
  entityType: string;
  moduleName: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  item: any;
  userId: string;
  workspaceId?: string;
  customTitle?: string;
}) {
  const now = new Date();
  const purgeAt = new Date(now.getTime() + SEVEN_DAYS_MS);
  const batchId = new mongoose.Types.ObjectId().toString();
  const userObjId = new mongoose.Types.ObjectId(params.userId);
  const wsObjId = params.workspaceId
    ? new mongoose.Types.ObjectId(params.workspaceId)
    : params.item.workspaceId || new mongoose.Types.ObjectId(params.userId);

  const title =
    params.customTitle ||
    params.item.title ||
    params.item.name ||
    params.item.description ||
    `${params.entityType} Item`;

  await params.model.updateOne(
    { _id: params.item._id },
    {
      $set: {
        isDeleted: true,
        deletedAt: now,
        purgeAt,
        deletedBy: userObjId,
        deletionBatchId: batchId,
      },
    }
  );

  await TrashItem.create({
    userId: userObjId,
    workspaceId: wsObjId,
    entityType: params.entityType,
    entityId: params.item._id,
    title,
    module: params.moduleName,
    deletedAt: now,
    purgeAt,
    deletedBy: userObjId,
    deletionBatchId: batchId,
    status: "active",
    attachments: [],
    metadata: {},
  });

  return { deletedId: normalizeId(params.item._id), title, purgeAt: purgeAt.toISOString() };
}

export const MANAGEO_TOOLS: ManageoToolDefinition[] = [
  // =========================================================================
  // 1. OVERVIEW & WORKSPACES
  // =========================================================================
  {
    name: "get_workspace_overview",
    description:
      "Get a summary of the user's active Manageo workspace including pending tasks, active routines, ideas count, notes count, custom sections, and personal account balances.",
    mutability: "read",
    parameters: {
      type: "object",
      properties: {
        workspaceId: {
          type: "string",
          description: "Optional workspace ID to inspect instead of the active default.",
        },
      },
    },
    schema: z.object({
      workspaceId: z.string().optional(),
    }),
    execute: async (args, ctx) => {
      const ws = await resolveWorkspaceContext(ctx, args.workspaceId as string | undefined, "viewer");
      const userObjId = new mongoose.Types.ObjectId(ctx.userId);
      const allowTasks = isModuleAllowedForScopes(ctx.allowedScopes, "tasks");
      const allowIdeas = isModuleAllowedForScopes(ctx.allowedScopes, "ideas");
      const allowNotes = isModuleAllowedForScopes(ctx.allowedScopes, "notes");
      const allowRoutines = isModuleAllowedForScopes(ctx.allowedScopes, "routines");
      const allowCustom = isModuleAllowedForScopes(ctx.allowedScopes, "customSections");
      const allowDocs = isModuleAllowedForScopes(ctx.allowedScopes, "documents");
      const includeFinance = isModuleAllowedForScopes(ctx.allowedScopes, "finance");

      const [
        totalTasks,
        pendingTasks,
        completedTasks,
        ideasCount,
        notesCount,
        routinesCount,
        customSectionsCount,
        documentsCount,
        accounts,
        upcomingReminders,
      ] = await Promise.all([
        allowTasks ? Task.countDocuments({ workspaceId: ws.workspaceId }) : Promise.resolve(0),
        allowTasks
          ? Task.countDocuments({
              workspaceId: ws.workspaceId,
              status: { $nin: ["Completed", "Done", "Cancelled"] },
            })
          : Promise.resolve(0),
        allowTasks
          ? Task.countDocuments({
              workspaceId: ws.workspaceId,
              status: { $in: ["Completed", "Done"] },
            })
          : Promise.resolve(0),
        allowIdeas ? Idea.countDocuments({ $and: [{ workspaceId: ws.workspaceId }, buildVisibilityMongoFilter(ctx.userId, ws.role)] }) : Promise.resolve(0),
        allowNotes ? Note.countDocuments({ $and: [{ workspaceId: ws.workspaceId }, buildVisibilityMongoFilter(ctx.userId, ws.role)] }) : Promise.resolve(0),
        allowRoutines ? Routine.countDocuments({ workspaceId: ws.workspaceId }) : Promise.resolve(0),
        allowCustom
          ? CustomSection.countDocuments({ workspaceId: ws.workspaceId })
          : Promise.resolve(0),
        allowDocs ? DocumentModel.countDocuments({ userId: userObjId }) : Promise.resolve(0),
        includeFinance ? Account.find({ userId: userObjId }).lean() : Promise.resolve([]),
        includeFinance
          ? FinancialReminder.countDocuments({ userId: userObjId, status: "active" })
          : Promise.resolve(0),
      ]);

      return {
        workspace: {
          id: normalizeId(ws.workspaceId),
          name: ws.name,
          type: ws.type,
          role: ws.role,
        },
        counts: {
          totalTasks,
          pendingTasks,
          completedTasks,
          ideasCount,
          notesCount,
          routinesCount,
          customSectionsCount,
          documentsCount,
          activeFinancialReminders: upcomingReminders,
        },
        ...(includeFinance
          ? {
              accounts: accounts.map((a) => ({
                id: normalizeId(a._id),
                name: a.name,
                type: a.type,
                currency: a.currency,
                balance: decimalToNumber(a.balance),
              })),
            }
          : {}),
      };
    },
  },
  {
    name: "list_workspaces",
    description: "List all workspaces (personal and team) that the authenticated user belongs to.",
    mutability: "read",
    parameters: { type: "object", properties: {} },
    schema: z.object({}),
    execute: async (_args, ctx) => {
      const memberships = await WorkspaceMembership.find({
        userId: new mongoose.Types.ObjectId(ctx.userId),
        status: { $ne: "suspended" },
      })
        .populate("workspaceId")
        .lean();

      const items = memberships
        .filter((m) => m.workspaceId && !(m.workspaceId as unknown as { isArchived?: boolean }).isArchived)
        .map((m) => {
          const w = m.workspaceId as unknown as {
            _id: mongoose.Types.ObjectId;
            name: string;
            type: string;
          };
          return {
            id: normalizeId(w._id),
            name: w.name,
            type: w.type,
            role: m.role,
            isActiveDefault: normalizeId(w._id) === ctx.workspaceId,
          };
        });
      return { workspaces: items };
    },
  },

  // =========================================================================
  // 2. TASKS
  // =========================================================================
  {
    name: "list_tasks",
    description:
      "List tasks in the workspace. Can filter by status, priority, or search query string.",
    mutability: "read",
    parameters: {
      type: "object",
      properties: {
        workspaceId: { type: "string" },
        status: { type: "string", description: "Filter by exact status, e.g. 'To Do', 'In Progress', 'Completed', 'Inbox'." },
        priority: { type: "string", enum: ["Low", "Medium", "High", "Urgent"] },
        search: { type: "string", description: "Substring search on task title or description." },
        limit: { type: "number", description: "Max tasks to return (default 30, max 100)." },
      },
    },
    schema: z.object({
      workspaceId: z.string().optional(),
      status: z.string().optional(),
      priority: z.enum(["Low", "Medium", "High", "Urgent"]).optional(),
      search: z.string().optional(),
      limit: z.number().int().min(1).max(100).optional(),
    }),
    execute: async (args, ctx) => {
      const ws = await resolveWorkspaceContext(ctx, args.workspaceId as string | undefined, "viewer");
      const query: Record<string, unknown> = { workspaceId: ws.workspaceId };
      if (args.status) query.status = args.status;
      if (args.priority) query.priority = args.priority;
      if (args.search) {
        const rx = new RegExp(String(args.search).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
        query.$or = [{ title: rx }, { description: rx }, { tags: rx }];
      }
      const limit = Number(args.limit) || 30;
      const tasks = await Task.find(query).sort({ createdAt: -1 }).limit(limit).lean();
      return {
        tasks: tasks.map((t) => ({
          id: normalizeId(t._id),
          slug: t.slug,
          title: t.title,
          description: t.description || "",
          status: t.status,
          priority: t.priority,
          dueDate: t.dueDate ? new Date(t.dueDate).toISOString() : null,
          dueTime: t.dueTime || null,
          tags: t.tags || [],
          createdAt: t.createdAt ? new Date(t.createdAt).toISOString() : null,
        })),
      };
    },
  },
  {
    name: "create_task",
    description: "Create a new task in the Manageo workspace.",
    mutability: "write",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: "Task title (required)." },
        description: { type: "string" },
        notes: { type: "string" },
        status: {
          type: "string",
          enum: [
            "Inbox",
            "Planned",
            "In Progress",
            "Completed",
            "Cancelled",
            "Backlog",
            "To Do",
            "In Review",
            "Done",
            "Blocked",
            "Problem/Error",
          ],
        },
        priority: { type: "string", enum: ["Low", "Medium", "High", "Urgent"] },
        dueDate: { type: "string", description: "ISO 8601 date string, e.g. '2026-12-01'." },
        dueTime: { type: "string", description: "Optional HH:mm time string." },
        tags: { type: "array", items: { type: "string" } },
        workspaceId: { type: "string" },
      },
      required: ["title"],
    },
    schema: z.object({
      title: z.string().trim().min(1).max(200),
      description: z.string().max(4000).optional(),
      notes: z.string().max(10000).optional(),
      status: z
        .enum([
          "Inbox",
          "Planned",
          "In Progress",
          "Completed",
          "Cancelled",
          "Backlog",
          "To Do",
          "In Review",
          "Done",
          "Blocked",
          "Problem/Error",
        ])
        .optional(),
      priority: z.enum(["Low", "Medium", "High", "Urgent"]).optional(),
      dueDate: z.string().optional(),
      dueTime: z.string().optional(),
      tags: z.array(z.string()).optional(),
      workspaceId: z.string().optional(),
    }),
    execute: async (args, ctx) => {
      const ws = await resolveWorkspaceContext(ctx, args.workspaceId as string | undefined, "member");
      const status = (args.status as string) || "To Do";
      const completedAt = status === "Completed" || status === "Done" ? new Date() : null;
      const task = await Task.create({
        userId: new mongoose.Types.ObjectId(ctx.userId),
        workspaceId: ws.workspaceId,
        slug: makeSlug(String(args.title)),
        title: String(args.title).trim(),
        description: args.description ? String(args.description) : undefined,
        notes: args.notes ? String(args.notes) : undefined,
        status,
        priority: (args.priority as string) || "Medium",
        dueDate: args.dueDate ? new Date(String(args.dueDate)) : undefined,
        dueTime: args.dueTime ? String(args.dueTime) : undefined,
        tags: Array.isArray(args.tags) ? args.tags : [],
        completedAt,
      });

      return {
        task: {
          id: normalizeId(task._id),
          slug: task.slug,
          title: task.title,
          status: task.status,
          priority: task.priority,
          dueDate: task.dueDate ? task.dueDate.toISOString() : null,
        },
      };
    },
  },
  {
    name: "update_task",
    description: "Update an existing task's title, description, status, priority, dueDate, or tags by task ID or slug.",
    mutability: "write",
    parameters: {
      type: "object",
      properties: {
        taskId: { type: "string", description: "MongoDB task ID or slug." },
        title: { type: "string" },
        description: { type: "string" },
        notes: { type: "string" },
        status: {
          type: "string",
          enum: [
            "Inbox",
            "Planned",
            "In Progress",
            "Completed",
            "Cancelled",
            "Backlog",
            "To Do",
            "In Review",
            "Done",
            "Blocked",
            "Problem/Error",
          ],
        },
        priority: { type: "string", enum: ["Low", "Medium", "High", "Urgent"] },
        dueDate: { type: "string", description: "ISO 8601 date string or empty string to clear." },
        dueTime: { type: "string" },
        tags: { type: "array", items: { type: "string" } },
        workspaceId: { type: "string" },
      },
      required: ["taskId"],
    },
    schema: z.object({
      taskId: z.string().min(1),
      title: z.string().trim().min(1).max(200).optional(),
      description: z.string().max(4000).optional(),
      notes: z.string().max(10000).optional(),
      status: z
        .enum([
          "Inbox",
          "Planned",
          "In Progress",
          "Completed",
          "Cancelled",
          "Backlog",
          "To Do",
          "In Review",
          "Done",
          "Blocked",
          "Problem/Error",
        ])
        .optional(),
      priority: z.enum(["Low", "Medium", "High", "Urgent"]).optional(),
      dueDate: z.string().optional(),
      dueTime: z.string().optional(),
      tags: z.array(z.string()).optional(),
      workspaceId: z.string().optional(),
    }),
    execute: async (args, ctx) => {
      const ws = await resolveWorkspaceContext(ctx, args.workspaceId as string | undefined, "member");
      assertToolModulePermission(ws, "tasks", "edit");
      const key = String(args.taskId).trim();
      const filter = isObjectId(key)
        ? { _id: key, workspaceId: ws.workspaceId }
        : { slug: key, workspaceId: ws.workspaceId };

      const updates: Record<string, unknown> = {};
      if (args.title !== undefined) updates.title = String(args.title).trim();
      if (args.description !== undefined) updates.description = String(args.description);
      if (args.notes !== undefined) updates.notes = String(args.notes);
      if (args.status !== undefined) {
        updates.status = args.status;
        updates.completedAt =
          args.status === "Completed" || args.status === "Done" ? new Date() : null;
      }
      if (args.priority !== undefined) updates.priority = args.priority;
      if (args.dueDate !== undefined) {
        updates.dueDate = args.dueDate ? parseValidDateOrThrow(args.dueDate, "dueDate") : null;
      }
      if (args.dueTime !== undefined) updates.dueTime = String(args.dueTime);
      if (args.tags !== undefined) updates.tags = args.tags;

      const updated = await Task.findOneAndUpdate(filter, { $set: updates }, { returnDocument: "after" }).lean();
      if (!updated) throw new Error("Task not found in active workspace");

      return {
        task: {
          id: normalizeId(updated._id),
          slug: updated.slug,
          title: updated.title,
          status: updated.status,
          priority: updated.priority,
          dueDate: updated.dueDate ? new Date(updated.dueDate).toISOString() : null,
        },
      };
    },
  },
  {
    name: "delete_task",
    description: "Soft-delete a task (moves it to the 7-day Trash) by task ID or slug.",
    mutability: "delete",
    parameters: {
      type: "object",
      properties: {
        taskId: { type: "string", description: "MongoDB task ID or slug." },
        workspaceId: { type: "string" },
      },
      required: ["taskId"],
    },
    schema: z.object({
      taskId: z.string().min(1),
      workspaceId: z.string().optional(),
    }),
    execute: async (args, ctx) => {
      const ws = await resolveWorkspaceContext(ctx, args.workspaceId as string | undefined, "member");
      const key = String(args.taskId).trim();
      const filter = isObjectId(key)
        ? { _id: key, workspaceId: ws.workspaceId }
        : { slug: key, workspaceId: ws.workspaceId };
      const task = await Task.findOne(filter).lean();
      if (!task) throw new Error("Task not found in active workspace");
      return softDeleteEntity({
        model: Task,
        entityType: "Task",
        moduleName: "Tasks & Projects",
        item: task,
        userId: ctx.userId,
        workspaceId: normalizeId(ws.workspaceId),
      });
    },
  },

  // =========================================================================
  // 3. IDEAS
  // =========================================================================
  {
    name: "list_ideas",
    description: "List ideas in the active workspace with optional status or search filtering.",
    mutability: "read",
    parameters: {
      type: "object",
      properties: {
        workspaceId: { type: "string" },
        status: { type: "string" },
        search: { type: "string" },
        limit: { type: "number" },
      },
    },
    schema: z.object({
      workspaceId: z.string().optional(),
      status: z.string().optional(),
      search: z.string().optional(),
      limit: z.number().int().min(1).max(100).optional(),
    }),
    execute: async (args, ctx) => {
      const ws = await resolveWorkspaceContext(ctx, args.workspaceId as string | undefined, "viewer");
      const clauses: Record<string, unknown>[] = [
        { workspaceId: ws.workspaceId },
        buildVisibilityMongoFilter(ctx.userId, ws.role),
      ];
      if (args.status) clauses.push({ status: args.status });
      if (args.search) {
        const rx = new RegExp(String(args.search).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
        clauses.push({ $or: [{ title: rx }, { description: rx }, { content: rx }] });
      }
      const ideas = await Idea.find({ $and: clauses })
        .sort({ createdAt: -1 })
        .limit(Number(args.limit) || 30)
        .lean();
      return {
        ideas: ideas.map((i) => ({
          id: normalizeId(i._id),
          slug: i.slug,
          title: i.title,
          description: i.description || "",
          status: i.status,
          priority: i.priority,
          tags: i.tags || [],
        })),
      };
    },
  },
  {
    name: "create_idea",
    description: "Create a new idea in the Manageo workspace.",
    mutability: "write",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string" },
        description: { type: "string" },
        content: { type: "string", description: "Rich markdown details of the idea." },
        status: {
          type: "string",
          enum: ["Inbox", "Exploring", "Planned", "In Progress", "On Hold", "Completed", "Archived"],
        },
        priority: { type: "string", enum: ["Low", "Medium", "High"] },
        tags: { type: "array", items: { type: "string" } },
        workspaceId: { type: "string" },
      },
      required: ["title"],
    },
    schema: z.object({
      title: z.string().trim().min(1).max(200),
      description: z.string().max(4000).optional(),
      content: z.string().max(20000).optional(),
      status: z
        .enum(["Inbox", "Exploring", "Planned", "In Progress", "On Hold", "Completed", "Archived"])
        .optional(),
      priority: z.enum(["Low", "Medium", "High"]).optional(),
      tags: z.array(z.string()).optional(),
      workspaceId: z.string().optional(),
    }),
    execute: async (args, ctx) => {
      const ws = await resolveWorkspaceContext(ctx, args.workspaceId as string | undefined, "member");
      const idea = await Idea.create({
        userId: new mongoose.Types.ObjectId(ctx.userId),
        workspaceId: ws.workspaceId,
        slug: makeSlug(String(args.title)),
        title: String(args.title).trim(),
        description: args.description ? String(args.description) : undefined,
        content: args.content ? String(args.content) : "",
        status: (args.status as string) || "Inbox",
        priority: (args.priority as string) || "Medium",
        tags: Array.isArray(args.tags) ? args.tags : [],
      });
      return {
        idea: {
          id: normalizeId(idea._id),
          slug: idea.slug,
          title: idea.title,
          status: idea.status,
          priority: idea.priority,
        },
      };
    },
  },
  {
    name: "update_idea",
    description: "Update an existing idea by ID or slug.",
    mutability: "write",
    parameters: {
      type: "object",
      properties: {
        ideaId: { type: "string" },
        title: { type: "string" },
        description: { type: "string" },
        content: { type: "string" },
        status: {
          type: "string",
          enum: ["Inbox", "Exploring", "Planned", "In Progress", "On Hold", "Completed", "Archived"],
        },
        priority: { type: "string", enum: ["Low", "Medium", "High"] },
        tags: { type: "array", items: { type: "string" } },
        workspaceId: { type: "string" },
      },
      required: ["ideaId"],
    },
    schema: z.object({
      ideaId: z.string().min(1),
      title: z.string().trim().min(1).max(200).optional(),
      description: z.string().max(4000).optional(),
      content: z.string().max(20000).optional(),
      status: z
        .enum(["Inbox", "Exploring", "Planned", "In Progress", "On Hold", "Completed", "Archived"])
        .optional(),
      priority: z.enum(["Low", "Medium", "High"]).optional(),
      tags: z.array(z.string()).optional(),
      workspaceId: z.string().optional(),
    }),
    execute: async (args, ctx) => {
      const ws = await resolveWorkspaceContext(ctx, args.workspaceId as string | undefined, "member");
      const key = String(args.ideaId).trim();
      const filter = isObjectId(key)
        ? { _id: key, workspaceId: ws.workspaceId }
        : { slug: key, workspaceId: ws.workspaceId };
      const existingIdea = await Idea.findOne(filter).lean();
      if (!existingIdea) throw new Error("Idea not found");
      if (!canUserEditItem({ item: existingIdea, userId: ctx.userId, userRole: ws.role })) {
        throw new Error("Permission denied: you cannot edit this idea");
      }
      const updates: Record<string, unknown> = {};
      if (args.title !== undefined) updates.title = String(args.title).trim();
      if (args.description !== undefined) updates.description = String(args.description);
      if (args.content !== undefined) updates.content = String(args.content);
      if (args.status !== undefined) updates.status = args.status;
      if (args.priority !== undefined) updates.priority = args.priority;
      if (args.tags !== undefined) updates.tags = args.tags;

      const updated = await Idea.findOneAndUpdate(filter, { $set: updates }, { returnDocument: "after" }).lean();
      if (!updated) throw new Error("Idea not found");
      return {
        idea: {
          id: normalizeId(updated._id),
          slug: updated.slug,
          title: updated.title,
          status: updated.status,
          priority: updated.priority,
        },
      };
    },
  },
  {
    name: "delete_idea",
    description: "Soft-delete an idea (moves to 7-day Trash) by ID or slug.",
    mutability: "delete",
    parameters: {
      type: "object",
      properties: {
        ideaId: { type: "string" },
        workspaceId: { type: "string" },
      },
      required: ["ideaId"],
    },
    schema: z.object({
      ideaId: z.string().min(1),
      workspaceId: z.string().optional(),
    }),
    execute: async (args, ctx) => {
      const ws = await resolveWorkspaceContext(ctx, args.workspaceId as string | undefined, "member");
      const key = String(args.ideaId).trim();
      const filter = isObjectId(key)
        ? { _id: key, workspaceId: ws.workspaceId }
        : { slug: key, workspaceId: ws.workspaceId };
      const idea = await Idea.findOne(filter).lean();
      if (!idea) throw new Error("Idea not found");
      if (!canUserEditItem({ item: idea, userId: ctx.userId, userRole: ws.role })) {
        throw new Error("Permission denied: you cannot delete this idea");
      }
      return softDeleteEntity({
        model: Idea,
        entityType: "Idea",
        moduleName: "Ideas",
        item: idea,
        userId: ctx.userId,
        workspaceId: normalizeId(ws.workspaceId),
      });
    },
  },

  // =========================================================================
  // 4. NOTE GROUPS & NOTES
  // =========================================================================
  {
    name: "list_notes",
    description: "List note groups (notebooks) and notes in the workspace.",
    mutability: "read",
    parameters: {
      type: "object",
      properties: {
        groupId: { type: "string", description: "Optional NoteGroup ID filter." },
        search: { type: "string" },
        workspaceId: { type: "string" },
        limit: { type: "number" },
      },
    },
    schema: z.object({
      groupId: z.string().optional(),
      search: z.string().optional(),
      workspaceId: z.string().optional(),
      limit: z.number().int().min(1).max(100).optional(),
    }),
    execute: async (args, ctx) => {
      const ws = await resolveWorkspaceContext(ctx, args.workspaceId as string | undefined, "viewer");
      const groups = await NoteGroup.find({ workspaceId: ws.workspaceId }).lean();
      const clauses: Record<string, unknown>[] = [
        { workspaceId: ws.workspaceId },
        buildVisibilityMongoFilter(ctx.userId, ws.role),
      ];
      if (args.groupId && isObjectId(String(args.groupId))) {
        clauses.push({ groupId: new mongoose.Types.ObjectId(String(args.groupId)) });
      }
      if (args.search) {
        const rx = new RegExp(String(args.search).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
        clauses.push({ $or: [{ title: rx }, { content: rx }] });
      }
      const notes = await Note.find({ $and: clauses })
        .sort({ updatedAt: -1 })
        .limit(Number(args.limit) || 30)
        .lean();

      return {
        groups: groups.map((g) => ({
          id: normalizeId(g._id),
          name: g.name,
          slug: g.slug,
        })),
        notes: notes.map((n) => ({
          id: normalizeId(n._id),
          groupId: normalizeId(n.groupId),
          title: n.title,
          slug: n.slug,
          date: n.date ? new Date(n.date).toISOString() : null,
          content: n.content || "",
        })),
      };
    },
  },
  {
    name: "create_note",
    description:
      "Create a new note in the Manageo workspace. Automatically creates or picks a notebook (NoteGroup) if groupId/groupName is provided or omitted.",
    mutability: "write",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string" },
        content: { type: "string" },
        groupId: { type: "string" },
        groupName: { type: "string", description: "Optional notebook name if groupId is unknown; creates one if missing." },
        workspaceId: { type: "string" },
      },
      required: ["title"],
    },
    schema: z.object({
      title: z.string().trim().min(1).max(200),
      content: z.string().max(50000).optional(),
      groupId: z.string().optional(),
      groupName: z.string().trim().max(100).optional(),
      workspaceId: z.string().optional(),
    }),
    execute: async (args, ctx) => {
      const ws = await resolveWorkspaceContext(ctx, args.workspaceId as string | undefined, "member");
      const userObjId = new mongoose.Types.ObjectId(ctx.userId);
      let group = null;

      if (args.groupId && isObjectId(String(args.groupId))) {
        group = await NoteGroup.findOne({ _id: args.groupId, workspaceId: ws.workspaceId });
      }
      if (!group && args.groupName) {
        group = await NoteGroup.findOne({
          workspaceId: ws.workspaceId,
          name: { $regex: new RegExp(`^${String(args.groupName).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i") },
        });
        if (!group) {
          group = await NoteGroup.create({
            userId: userObjId,
            workspaceId: ws.workspaceId,
            name: String(args.groupName).trim(),
            slug: makeSlug(String(args.groupName)),
          });
        }
      }
      if (!group) {
        group = await NoteGroup.findOne({ workspaceId: ws.workspaceId }).sort({ createdAt: 1 });
      }
      if (!group) {
        group = await NoteGroup.create({
          userId: userObjId,
          workspaceId: ws.workspaceId,
          name: "General",
          slug: makeSlug("general"),
        });
      }

      const note = await Note.create({
        userId: userObjId,
        workspaceId: ws.workspaceId,
        groupId: group._id,
        title: String(args.title).trim(),
        slug: makeSlug(String(args.title)),
        date: new Date(),
        content: args.content ? String(args.content) : "",
      });

      return {
        note: {
          id: normalizeId(note._id),
          groupId: normalizeId(group._id),
          groupName: group.name,
          title: note.title,
          slug: note.slug,
        },
      };
    },
  },
  {
    name: "update_note",
    description: "Update an existing note's title or content by ID or slug.",
    mutability: "write",
    parameters: {
      type: "object",
      properties: {
        noteId: { type: "string" },
        title: { type: "string" },
        content: { type: "string" },
        workspaceId: { type: "string" },
      },
      required: ["noteId"],
    },
    schema: z.object({
      noteId: z.string().min(1),
      title: z.string().trim().min(1).max(200).optional(),
      content: z.string().max(50000).optional(),
      workspaceId: z.string().optional(),
    }),
    execute: async (args, ctx) => {
      const ws = await resolveWorkspaceContext(ctx, args.workspaceId as string | undefined, "member");
      const key = String(args.noteId).trim();
      const filter = isObjectId(key)
        ? { _id: key, workspaceId: ws.workspaceId }
        : { slug: key, workspaceId: ws.workspaceId };
      const existingNote = await Note.findOne(filter).lean();
      if (!existingNote) throw new Error("Note not found");
      if (!canUserEditItem({ item: existingNote, userId: ctx.userId, userRole: ws.role })) {
        throw new Error("Permission denied: you cannot edit this note");
      }
      const updates: Record<string, unknown> = {};
      if (args.title !== undefined) updates.title = String(args.title).trim();
      if (args.content !== undefined) updates.content = String(args.content);
      const updated = await Note.findOneAndUpdate(filter, { $set: updates }, { returnDocument: "after" }).lean();
      if (!updated) throw new Error("Note not found");
      return {
        note: {
          id: normalizeId(updated._id),
          title: updated.title,
          slug: updated.slug,
        },
      };
    },
  },
  {
    name: "delete_note",
    description: "Soft-delete a note (moves to 7-day Trash) by ID or slug.",
    mutability: "delete",
    parameters: {
      type: "object",
      properties: {
        noteId: { type: "string" },
        workspaceId: { type: "string" },
      },
      required: ["noteId"],
    },
    schema: z.object({
      noteId: z.string().min(1),
      workspaceId: z.string().optional(),
    }),
    execute: async (args, ctx) => {
      const ws = await resolveWorkspaceContext(ctx, args.workspaceId as string | undefined, "member");
      const key = String(args.noteId).trim();
      const filter = isObjectId(key)
        ? { _id: key, workspaceId: ws.workspaceId }
        : { slug: key, workspaceId: ws.workspaceId };
      const note = await Note.findOne(filter).lean();
      if (!note) throw new Error("Note not found");
      if (!canUserEditItem({ item: note, userId: ctx.userId, userRole: ws.role })) {
        throw new Error("Permission denied: you cannot delete this note");
      }
      return softDeleteEntity({
        model: Note,
        entityType: "Note",
        moduleName: "Notes",
        item: note,
        userId: ctx.userId,
        workspaceId: normalizeId(ws.workspaceId),
      });
    },
  },

  // =========================================================================
  // 5. ROUTINES
  // =========================================================================
  {
    name: "list_routines",
    description: "List daily/weekly routines in the active workspace.",
    mutability: "read",
    parameters: {
      type: "object",
      properties: {
        workspaceId: { type: "string" },
      },
    },
    schema: z.object({
      workspaceId: z.string().optional(),
    }),
    execute: async (args, ctx) => {
      const ws = await resolveWorkspaceContext(ctx, args.workspaceId as string | undefined, "viewer");
      const routines = await Routine.find({ workspaceId: ws.workspaceId })
        .sort({ createdAt: -1 })
        .lean();
      return {
        routines: routines.map((r) => ({
          id: normalizeId(r._id),
          name: r.name,
          description: r.description || "",
          schedule: r.schedule || [],
          startTime: r.startTime || null,
          endTime: r.endTime || null,
          recurrence: r.recurrence || "daily",
          isActive: Boolean(r.isActive),
          items: r.items || [],
        })),
      };
    },
  },
  {
    name: "create_routine",
    description: "Create a new routine with optional schedule days and checklist steps.",
    mutability: "write",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string" },
        description: { type: "string" },
        startTime: { type: "string", description: "HH:mm" },
        endTime: { type: "string", description: "HH:mm" },
        recurrence: { type: "string", description: "'daily', 'weekly', 'custom'" },
        schedule: { type: "array", items: { type: "string" } },
        items: {
          type: "array",
          items: {
            type: "object",
            properties: {
              title: { type: "string" },
              durationMinutes: { type: "number" },
            },
          },
        },
        workspaceId: { type: "string" },
      },
      required: ["name"],
    },
    schema: z.object({
      name: z.string().trim().min(1).max(200),
      description: z.string().max(2000).optional(),
      startTime: z.string().optional(),
      endTime: z.string().optional(),
      recurrence: z.string().optional(),
      schedule: z.array(z.string()).optional(),
      items: z
        .array(
          z.object({
            title: z.string().min(1),
            durationMinutes: z.number().optional(),
          })
        )
        .optional(),
      workspaceId: z.string().optional(),
    }),
    execute: async (args, ctx) => {
      const ws = await resolveWorkspaceContext(ctx, args.workspaceId as string | undefined, "member");
      const routine = await Routine.create({
        userId: new mongoose.Types.ObjectId(ctx.userId),
        workspaceId: ws.workspaceId,
        name: String(args.name).trim(),
        description: args.description ? String(args.description) : undefined,
        startTime: args.startTime ? String(args.startTime) : undefined,
        endTime: args.endTime ? String(args.endTime) : undefined,
        recurrence: (args.recurrence as string) || "daily",
        schedule: Array.isArray(args.schedule) ? args.schedule : ["Daily"],
        items: Array.isArray(args.items) ? args.items : [],
        isActive: true,
      });
      return {
        routine: {
          id: normalizeId(routine._id),
          name: routine.name,
          recurrence: routine.recurrence,
          isActive: routine.isActive,
        },
      };
    },
  },
  {
    name: "update_routine",
    description: "Update an existing routine's name, schedule, time, checklist items, or active status by ID.",
    mutability: "write",
    module: "routines",
    parameters: {
      type: "object",
      properties: {
        routineId: { type: "string" },
        name: { type: "string" },
        description: { type: "string" },
        startTime: { type: "string" },
        endTime: { type: "string" },
        recurrence: { type: "string" },
        schedule: { type: "array", items: { type: "string" } },
        isActive: { type: "boolean" },
        items: {
          type: "array",
          items: {
            type: "object",
            properties: {
              title: { type: "string" },
              durationMinutes: { type: "number" },
              completed: { type: "boolean" },
            },
          },
        },
        workspaceId: { type: "string" },
      },
      required: ["routineId"],
    },
    schema: z.object({
      routineId: z.string().min(1),
      name: z.string().trim().min(1).max(200).optional(),
      description: z.string().max(2000).optional(),
      startTime: z.string().optional(),
      endTime: z.string().optional(),
      recurrence: z.string().optional(),
      schedule: z.array(z.string()).optional(),
      isActive: z.boolean().optional(),
      items: z
        .array(
          z.object({
            title: z.string().min(1),
            durationMinutes: z.number().optional(),
            completed: z.boolean().optional(),
          })
        )
        .optional(),
      workspaceId: z.string().optional(),
    }),
    execute: async (args, ctx) => {
      const ws = await resolveWorkspaceContext(ctx, args.workspaceId as string | undefined, "member");
      assertToolModulePermission(ws, "routines", "manage");
      if (!isObjectId(String(args.routineId))) throw new Error("Invalid routineId");

      const updates: Record<string, unknown> = {};
      if (args.name !== undefined) updates.name = String(args.name).trim();
      if (args.description !== undefined) updates.description = String(args.description);
      if (args.startTime !== undefined) updates.startTime = String(args.startTime);
      if (args.endTime !== undefined) updates.endTime = String(args.endTime);
      if (args.recurrence !== undefined) updates.recurrence = String(args.recurrence);
      if (args.schedule !== undefined) updates.schedule = args.schedule;
      if (args.isActive !== undefined) updates.isActive = Boolean(args.isActive);
      if (args.items !== undefined) updates.items = args.items;

      const updated = await Routine.findOneAndUpdate(
        { _id: args.routineId, workspaceId: ws.workspaceId },
        { $set: updates },
        { returnDocument: "after" }
      ).lean();
      if (!updated) throw new Error("Routine not found");

      return {
        routine: {
          id: normalizeId(updated._id),
          name: updated.name,
          recurrence: updated.recurrence,
          isActive: Boolean(updated.isActive),
        },
      };
    },
  },
  {
    name: "delete_routine",
    description: "Soft-delete a routine (moves to 7-day Trash) by ID.",
    mutability: "delete",
    parameters: {
      type: "object",
      properties: {
        routineId: { type: "string" },
        workspaceId: { type: "string" },
      },
      required: ["routineId"],
    },
    schema: z.object({
      routineId: z.string().min(1),
      workspaceId: z.string().optional(),
    }),
    execute: async (args, ctx) => {
      const ws = await resolveWorkspaceContext(ctx, args.workspaceId as string | undefined, "member");
      if (!isObjectId(String(args.routineId))) throw new Error("Invalid routineId");
      const routine = await Routine.findOne({
        _id: args.routineId,
        workspaceId: ws.workspaceId,
      }).lean();
      if (!routine) throw new Error("Routine not found");
      return softDeleteEntity({
        model: Routine,
        entityType: "Routine",
        moduleName: "Routines",
        item: routine,
        userId: ctx.userId,
        workspaceId: normalizeId(ws.workspaceId),
      });
    },
  },

  // =========================================================================
  // 6. FINANCE (PERSONAL USER-SCOPED ONLY)
  // =========================================================================
  {
    name: "list_finance_summary",
    description:
      "List the user's financial accounts, categories, recent transactions, and active financial reminders.",
    mutability: "read",
    isFinance: true,
    parameters: {
      type: "object",
      properties: {
        limit: { type: "number", description: "Max recent transactions (default 20, max 100)." },
      },
    },
    schema: z.object({
      limit: z.number().int().min(1).max(100).optional(),
    }),
    execute: async (args, ctx) => {
      const userObjId = new mongoose.Types.ObjectId(ctx.userId);
      const [accounts, categories, transactions, reminders, investments, investmentTxs] =
        await Promise.all([
          Account.find({ userId: userObjId }).sort({ createdAt: 1 }).lean(),
          Category.find({ userId: userObjId }).lean(),
          Transaction.find({ userId: userObjId })
            .sort({ date: -1, createdAt: -1 })
            .limit(Number(args.limit) || 30)
            .populate("accountId", "name type currency")
            .lean(),
          FinancialReminder.find({ userId: userObjId, status: "active" })
            .sort({ dueDate: 1 })
            .limit(20)
            .lean(),
          Investment.find({ userId: userObjId }).sort({ createdAt: -1 }).lean(),
          InvestmentTransaction.find({ userId: userObjId })
            .sort({ date: -1 })
            .limit(50)
            .lean(),
        ]);

      const serializedAccounts: AnalyticsAccount[] = accounts.map((a) => ({
        _id: normalizeId(a._id),
        name: a.name,
        type: a.type,
        currency: a.currency,
        balance: decimalToNumber(a.balance),
      }));
      const serializedTxs: AnalyticsTransaction[] = transactions.map((tx) => {
        const popAcc = tx.accountId as unknown as {
          _id?: mongoose.Types.ObjectId;
          name?: string;
          type?: string;
          currency?: string;
        } | null;
        return {
          _id: normalizeId(tx._id),
          type: tx.type,
          investmentAction: tx.investmentAction,
          amount: decimalToNumber(tx.amount),
          currency: tx.currency,
          description: tx.description,
          accountId: popAcc?._id
            ? {
                _id: normalizeId(popAcc._id),
                name: popAcc.name || "Account",
                type: popAcc.type,
                currency: popAcc.currency,
              }
            : normalizeId(tx.accountId),
          date: tx.date ? new Date(tx.date).toISOString() : new Date().toISOString(),
        };
      });
      const serializedInvestments: AnalyticsInvestment[] = investments.map((inv) => ({
        _id: normalizeId(inv._id),
        assetName: inv.assetName,
        assetType: inv.assetType,
        quantity: decimalToNumber(inv.quantity),
        averageCost: decimalToNumber(inv.averageCost),
        currentPrice: decimalToNumber(inv.currentPrice),
        currency: inv.currency,
      }));
      const serializedInvTxs: AnalyticsInvestmentTx[] = investmentTxs.map((itx) => ({
        _id: normalizeId(itx._id),
        investmentId: normalizeId(itx.investmentId),
        type: itx.type,
        quantity: decimalToNumber(itx.quantity),
        unitPrice: decimalToNumber(itx.unitPrice),
        fees: decimalToNumber(itx.fees),
        amount: decimalToNumber(itx.amount),
        currency: itx.currency,
        date: itx.date ? new Date(itx.date).toISOString() : new Date().toISOString(),
      }));

      const analytics = computeMoneyOverviewMetrics({
        accounts: serializedAccounts,
        transactions: serializedTxs,
        investments: serializedInvestments,
        investmentTransactions: serializedInvTxs,
      });

      return {
        overview: {
          primaryCurrency: analytics.primaryCurrency,
          netWorth: analytics.netWorth,
          liquidCashTotal: analytics.liquidCashTotal,
          investmentPortfolioTotal: analytics.totalPortfolioValue,
          liquidCashflow: {
            income: analytics.liquidIncome,
            expense: analytics.liquidExpense,
            net: analytics.netCashflow,
            savingsRatePercent: analytics.savingsRatePercent,
            note: "Excludes investment accounts and inter-account transfers",
          },
          investmentsSummary: {
            investmentAccountsTotal: analytics.investmentAccountsTotal,
            holdingsCurrentValue: analytics.holdingsCurrentValue,
            capitalDeposited: analytics.investmentCapitalDeposited,
            netReturn: analytics.totalInvestmentNetReturn,
            roiPercent: analytics.investmentRoiPercent,
          },
        },
        accounts: serializedAccounts.map((a) => ({
          id: a._id,
          name: a.name,
          type: a.type,
          currency: a.currency,
          balance: a.balance,
        })),
        investments: serializedInvestments.map((inv) => ({
          id: inv._id,
          assetName: inv.assetName,
          assetType: inv.assetType,
          quantity: inv.quantity,
          averageCost: inv.averageCost,
          currentPrice: inv.currentPrice,
          currency: inv.currency,
        })),
        categories: categories.map((c) => ({
          id: normalizeId(c._id),
          name: c.name,
          type: c.type,
        })),
        recentTransactions: serializedTxs.map((tx) => ({
          id: tx._id,
          type: tx.type,
          investmentAction: tx.investmentAction || null,
          amount: tx.amount,
          currency: tx.currency,
          description: tx.description,
          accountId: typeof tx.accountId === "string" ? tx.accountId : tx.accountId._id,
          date: tx.date,
        })),
        reminders: reminders.map((r) => ({
          id: normalizeId(r._id),
          title: r.title,
          category: r.category,
          amount: decimalToNumber(r.amount),
          currency: r.currency,
          dueDate: r.dueDate ? new Date(r.dueDate).toISOString() : null,
        })),
      };
    },
  },
  {
    name: "create_transaction",
    description:
      "Record a personal income or expense transaction and atomically update the target account balance using Manageo's balance ledger engine.",
    mutability: "write",
    isFinance: true,
    parameters: {
      type: "object",
      properties: {
        accountId: { type: "string", description: "Target Account ID." },
        type: { type: "string", enum: ["income", "expense"] },
        amount: { type: "number", description: "Positive numeric amount." },
        description: { type: "string" },
        categoryId: { type: "string" },
        categoryName: { type: "string", description: "Optional category name (auto-matched or created)." },
        date: { type: "string", description: "Optional ISO date string." },
        tags: { type: "array", items: { type: "string" } },
      },
      required: ["accountId", "type", "amount", "description"],
    },
    schema: z.object({
      accountId: z.string().min(1),
      type: z.enum(["income", "expense"]),
      amount: z.number().positive(),
      description: z.string().trim().min(1).max(500),
      categoryId: z.string().optional(),
      categoryName: z.string().optional(),
      date: z.string().optional(),
      tags: z.array(z.string()).optional(),
    }),
    execute: async (args, ctx) => {
      const userObjId = new mongoose.Types.ObjectId(ctx.userId);
      if (!isObjectId(String(args.accountId))) throw new Error("Invalid accountId");

      const amountNum = Number(args.amount);
      const txType = args.type as "income" | "expense";

      let resolvedCategoryId: mongoose.Types.ObjectId | undefined;
      if (args.categoryId && isObjectId(String(args.categoryId))) {
        const cat = await Category.findOne({ _id: args.categoryId, userId: userObjId });
        if (cat) resolvedCategoryId = cat._id;
      } else if (args.categoryName) {
        let cat = await Category.findOne({
          userId: userObjId,
          type: txType,
          name: { $regex: new RegExp(`^${String(args.categoryName).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i") },
        });
        if (!cat) {
          cat = await Category.create({
            userId: userObjId,
            name: String(args.categoryName).trim(),
            type: txType,
          });
        }
        resolvedCategoryId = cat._id;
      }
      if (!resolvedCategoryId) {
        let fallbackCat = await Category.findOne({ userId: userObjId, type: txType });
        if (!fallbackCat) {
          fallbackCat = await Category.create({
            userId: userObjId,
            name: txType === "income" ? "General Income" : "General Expense",
            type: txType,
          });
        }
        resolvedCategoryId = fallbackCat._id;
      }

      const result = await executeInTransaction(async (dbSession) => {
        const account = await Account.findOne({ _id: args.accountId, userId: userObjId }).session(
          dbSession
        );
        if (!account) throw new Error("Account not found");

        const currentBalance = decimalToNumber(account.balance);
        const newBalance = calculateNewBalance(currentBalance, amountNum, txType);

        account.balance = mongoose.Types.Decimal128.fromString(newBalance.toString());
        await account.save({ session: dbSession ?? undefined });

        const [tx] = await Transaction.create(
          [
            {
              userId: userObjId,
              amount: mongoose.Types.Decimal128.fromString(amountNum.toString()),
              currency: account.currency,
              date: args.date ? parseValidDateOrThrow(args.date, "date") : new Date(),
              accountId: account._id,
              categoryId: resolvedCategoryId,
              description: String(args.description).trim(),
              type: txType,
              tags: Array.isArray(args.tags) ? args.tags : [],
            },
          ],
          { session: dbSession ?? undefined }
        );

        return {
          transaction: {
            id: normalizeId(tx._id),
            type: tx.type,
            amount: amountNum,
            currency: account.currency,
            description: tx.description,
            date: tx.date.toISOString(),
          },
          account: {
            id: normalizeId(account._id),
            name: account.name,
            previousBalance: currentBalance,
            newBalance,
          },
        };
      });

      return result;
    },
  },
  {
    name: "delete_transaction",
    description:
      "Soft-delete a financial transaction (moves to 7-day Trash) and reverse its effect on the account balance.",
    mutability: "delete",
    isFinance: true,
    parameters: {
      type: "object",
      properties: {
        transactionId: { type: "string" },
      },
      required: ["transactionId"],
    },
    schema: z.object({
      transactionId: z.string().min(1),
    }),
    execute: async (args, ctx) => {
      const userObjId = new mongoose.Types.ObjectId(ctx.userId);
      if (!isObjectId(String(args.transactionId))) throw new Error("Invalid transactionId");
      const tx = await Transaction.findOne({ _id: args.transactionId, userId: userObjId });
      if (!tx) throw new Error("Transaction not found");
      if (tx.type === "transfer") {
        throw new Error("Delete transfer transactions directly in Money UI to handle paired accounts");
      }

      const txAmount = decimalToNumber(tx.amount);
      const reverseType: "income" | "expense" = tx.type === "income" ? "expense" : "income";

      return executeInTransaction(async (dbSession) => {
        const account = await Account.findOne({ _id: tx.accountId, userId: userObjId }).session(
          dbSession
        );
        let newBalance = null;
        if (account) {
          const currentBalance = decimalToNumber(account.balance);
          newBalance = calculateNewBalance(currentBalance, txAmount, reverseType);
          account.balance = mongoose.Types.Decimal128.fromString(newBalance.toString());
          await account.save({ session: dbSession ?? undefined });
        }

        const now = new Date();
        const purgeAt = new Date(now.getTime() + SEVEN_DAYS_MS);
        const batchId = new mongoose.Types.ObjectId().toString();
        await Transaction.updateOne(
          { _id: tx._id },
          {
            $set: {
              isDeleted: true,
              deletedAt: now,
              purgeAt,
              deletedBy: userObjId,
              deletionBatchId: batchId,
            },
          },
          { session: dbSession ?? undefined }
        );

        await TrashItem.create(
          [
            {
              userId: userObjId,
              entityType: "Transaction",
              entityId: tx._id,
              title: tx.description || "Transaction",
              module: "Finance",
              deletedAt: now,
              purgeAt,
              deletedBy: userObjId,
              deletionBatchId: batchId,
              status: "active",
              attachments: [],
              metadata: {
                amount: txAmount.toString(),
                type: tx.type,
                accountId: normalizeId(tx.accountId),
              },
            },
          ],
          { session: dbSession ?? undefined }
        );

        return {
          deletedId: normalizeId(tx._id),
          reversedAmount: txAmount,
          newAccountBalance: newBalance,
        };
      });
    },
  },
  {
    name: "create_financial_reminder",
    description: "Create a bill, subscription, or financial reminder for the authenticated user.",
    mutability: "write",
    isFinance: true,
    parameters: {
      type: "object",
      properties: {
        title: { type: "string" },
        category: {
          type: "string",
          enum: ["subscription", "utility", "loan", "credit_card", "rent", "insurance", "other"],
        },
        amount: { type: "number" },
        currency: { type: "string" },
        dueDate: { type: "string", description: "ISO 8601 date string." },
        recurrence: { type: "string", enum: ["none", "weekly", "monthly", "yearly"] },
        notes: { type: "string" },
      },
      required: ["title", "amount", "dueDate"],
    },
    schema: z.object({
      title: z.string().trim().min(1).max(200),
      category: z
        .enum(["subscription", "utility", "loan", "credit_card", "rent", "insurance", "other"])
        .optional(),
      amount: z.number().nonnegative(),
      currency: z.string().optional(),
      dueDate: z.string().min(1),
      recurrence: z.enum(["none", "weekly", "monthly", "yearly"]).optional(),
      notes: z.string().optional(),
    }),
    execute: async (args, ctx) => {
      const due = parseValidDateOrThrow(args.dueDate, "dueDate");
      const reminder = await FinancialReminder.create({
        userId: new mongoose.Types.ObjectId(ctx.userId),
        title: String(args.title).trim(),
        category: (args.category as string) || "other",
        amount: Number(args.amount),
        currency: (args.currency as string) || "USD",
        dueDate: due,
        nextDueDate: due,
        recurrence: (args.recurrence as string) || "none",
        notes: args.notes ? String(args.notes) : undefined,
        status: "active",
      });
      return {
        reminder: {
          id: normalizeId(reminder._id),
          title: reminder.title,
          amount: decimalToNumber(reminder.amount),
          currency: reminder.currency,
          dueDate: reminder.dueDate.toISOString(),
        },
      };
    },
  },
  {
    name: "create_account",
    description: "Create a personal cash, checking, savings, mobile banking, credit, or investment account.",
    mutability: "write",
    module: "finance",
    isFinance: true,
    parameters: {
      type: "object",
      properties: {
        name: { type: "string" },
        type: {
          type: "string",
          enum: ["cash", "checking", "savings", "mobile", "investment", "credit"],
        },
        currency: { type: "string", description: "e.g. 'BDT', 'USD', 'EUR'" },
        balance: { type: "number", description: "Starting balance (default 0)." },
      },
      required: ["name", "type"],
    },
    schema: z.object({
      name: z.string().trim().min(1).max(120),
      type: z.enum(["cash", "checking", "savings", "mobile", "investment", "credit"]),
      currency: z.string().trim().min(1).max(10).optional(),
      balance: z.number().optional(),
    }),
    execute: async (args, ctx) => {
      const userObjId = new mongoose.Types.ObjectId(ctx.userId);
      const startBalance = Number(args.balance ?? 0);
      const account = await Account.create({
        userId: userObjId,
        name: String(args.name).trim(),
        type: args.type,
        currency: (args.currency as string) || "BDT",
        balance: startBalance.toString(),
      });
      return {
        account: {
          id: normalizeId(account._id),
          name: account.name,
          type: account.type,
          currency: account.currency,
          balance: decimalToNumber(account.balance),
        },
      };
    },
  },
  {
    name: "list_investments",
    description:
      "List the user's investment asset holdings (stocks, ETFs, crypto, mutual funds, bonds) and investment accounts with ROI metrics.",
    mutability: "read",
    module: "finance",
    isFinance: true,
    parameters: { type: "object", properties: {} },
    schema: z.object({}),
    execute: async (_args, ctx) => {
      const userObjId = new mongoose.Types.ObjectId(ctx.userId);
      const [holdings, accounts, invTxs] = await Promise.all([
        Investment.find({ userId: userObjId }).sort({ createdAt: -1 }).lean(),
        Account.find({ userId: userObjId, type: "investment" }).lean(),
        InvestmentTransaction.find({ userId: userObjId }).sort({ date: -1 }).limit(30).lean(),
      ]);

      return {
        investmentAccounts: accounts.map((a) => ({
          id: normalizeId(a._id),
          name: a.name,
          currency: a.currency,
          balance: decimalToNumber(a.balance),
        })),
        holdings: holdings.map((h) => {
          const qty = decimalToNumber(h.quantity);
          const avg = decimalToNumber(h.averageCost);
          const cur = decimalToNumber(h.currentPrice);
          const costBasis = toDecimal(Math.round(qty * avg * 100));
          const marketValue = toDecimal(Math.round(qty * cur * 100));
          const gainLoss = toDecimal(toCents(marketValue) - toCents(costBasis));
          const roiPercent = costBasis > 0 ? Math.round((gainLoss / costBasis) * 1000) / 10 : 0;
          return {
            id: normalizeId(h._id),
            assetName: h.assetName,
            assetType: h.assetType,
            quantity: qty,
            averageCost: avg,
            currentPrice: cur,
            costBasis,
            marketValue,
            gainLoss,
            roiPercent,
            currency: h.currency,
          };
        }),
        recentActivity: invTxs.map((t) => ({
          id: normalizeId(t._id),
          investmentId: normalizeId(t.investmentId),
          type: t.type,
          quantity: decimalToNumber(t.quantity),
          unitPrice: decimalToNumber(t.unitPrice),
          amount: decimalToNumber(t.amount),
          currency: t.currency,
          date: t.date ? new Date(t.date).toISOString() : null,
          notes: t.notes || "",
        })),
      };
    },
  },
  {
    name: "create_investment",
    description:
      "Create an investment holding (Stock, ETF, Mutual Fund, Crypto, Bond) and optionally deduct cost from an account.",
    mutability: "write",
    module: "finance",
    isFinance: true,
    parameters: {
      type: "object",
      properties: {
        assetName: { type: "string" },
        assetType: {
          type: "string",
          enum: ["Stock", "Bond", "Crypto", "Mutual Fund", "ETF", "Other"],
        },
        quantity: { type: "number" },
        averageCost: { type: "number" },
        currentPrice: { type: "number" },
        currency: { type: "string" },
        sourceAccountId: { type: "string", description: "Optional cash account ID to deduct cost from." },
      },
      required: ["assetName", "quantity", "averageCost"],
    },
    schema: z.object({
      assetName: z.string().trim().min(1).max(120),
      assetType: z.enum(["Stock", "Bond", "Crypto", "Mutual Fund", "ETF", "Other"]).optional(),
      quantity: z.number().positive(),
      averageCost: z.number().nonnegative(),
      currentPrice: z.number().nonnegative().optional(),
      currency: z.string().optional(),
      sourceAccountId: z.string().optional(),
    }),
    execute: async (args, ctx) => {
      const userObjId = new mongoose.Types.ObjectId(ctx.userId);
      const qty = Number(args.quantity);
      const avg = Number(args.averageCost);
      const cur = args.currentPrice !== undefined ? Number(args.currentPrice) : avg;
      const totalCost = toDecimal(Math.round(qty * avg * 100));

      let linkedAccId: mongoose.Types.ObjectId | undefined;
      if (args.sourceAccountId && isObjectId(String(args.sourceAccountId))) {
        const account = await Account.findOne({ _id: args.sourceAccountId, userId: userObjId });
        if (!account) throw new Error("Source account not found");
        const bal = decimalToNumber(account.balance);
        account.balance = mongoose.Types.Decimal128.fromString(
          calculateNewBalance(bal, totalCost, "expense").toString()
        );
        await account.save();
        linkedAccId = account._id;
      }

      const holding = await Investment.create({
        userId: userObjId,
        assetName: String(args.assetName).trim(),
        assetType: (args.assetType as string) || "Stock",
        quantity: qty.toString(),
        averageCost: avg.toString(),
        currentPrice: cur.toString(),
        currency: (args.currency as string) || "BDT",
      });

      await InvestmentTransaction.create({
        userId: userObjId,
        investmentId: holding._id,
        ...(linkedAccId ? { accountId: linkedAccId } : {}),
        type: "BUY",
        quantity: qty.toString(),
        unitPrice: avg.toString(),
        fees: "0",
        amount: totalCost.toString(),
        currency: holding.currency,
        date: new Date(),
        notes: "Created via AI/MCP tool",
      });

      return {
        holding: {
          id: normalizeId(holding._id),
          assetName: holding.assetName,
          assetType: holding.assetType,
          quantity: qty,
          averageCost: avg,
          currentPrice: cur,
          currency: holding.currency,
        },
      };
    },
  },
  {
    name: "record_investment_transaction",
    description:
      "Record a BUY, SELL, DIVIDEND, FEE, or UPDATE_PRICE action on an existing investment holding.",
    mutability: "write",
    module: "finance",
    isFinance: true,
    parameters: {
      type: "object",
      properties: {
        investmentId: { type: "string" },
        action: { type: "string", enum: ["BUY", "SELL", "DIVIDEND", "FEE", "UPDATE_PRICE"] },
        quantity: { type: "number" },
        price: { type: "number", description: "Unit price, market price, or dividend/fee amount." },
        fee: { type: "number" },
        notes: { type: "string" },
      },
      required: ["investmentId", "action", "price"],
    },
    schema: z.object({
      investmentId: z.string().min(1),
      action: z.enum(["BUY", "SELL", "DIVIDEND", "FEE", "UPDATE_PRICE"]),
      quantity: z.number().nonnegative().optional(),
      price: z.number().nonnegative(),
      fee: z.number().nonnegative().optional(),
      notes: z.string().max(400).optional(),
    }),
    execute: async (args, ctx) => {
      const userObjId = new mongoose.Types.ObjectId(ctx.userId);
      if (!isObjectId(String(args.investmentId))) throw new Error("Invalid investmentId");

      const holding = await Investment.findOne({ _id: args.investmentId, userId: userObjId });
      if (!holding) throw new Error("Investment holding not found");

      const action = String(args.action);
      const price = Number(args.price);
      const qty = Number(args.quantity ?? 1);
      const fee = Number(args.fee ?? 0);

      if (action === "UPDATE_PRICE") {
        holding.currentPrice = mongoose.Types.Decimal128.fromString(price.toString());
        await holding.save();
        return {
          holding: {
            id: normalizeId(holding._id),
            assetName: holding.assetName,
            currentPrice: price,
          },
        };
      }

      const prevQty = decimalToNumber(holding.quantity);
      const prevAvg = decimalToNumber(holding.averageCost);
      let amount = 0;

      if (action === "BUY") {
        if (qty <= 0) throw new Error("BUY requires positive quantity");
        amount = toDecimal(Math.round(qty * price * 100) + toCents(fee));
        const newQty = prevQty + qty;
        const newAvg = newQty > 0 ? (prevQty * prevAvg + qty * price) / newQty : price;
        holding.quantity = mongoose.Types.Decimal128.fromString(Number(newQty.toFixed(6)).toString());
        holding.averageCost = mongoose.Types.Decimal128.fromString(Number(newAvg.toFixed(4)).toString());
        holding.currentPrice = mongoose.Types.Decimal128.fromString(price.toString());
      } else if (action === "SELL") {
        if (qty <= 0 || qty > prevQty + 1e-8) {
          throw new Error("SELL quantity exceeds holding quantity");
        }
        amount = toDecimal(Math.max(0, Math.round(qty * price * 100) - toCents(fee)));
        const newQty = Math.max(0, prevQty - qty);
        holding.quantity = mongoose.Types.Decimal128.fromString(Number(newQty.toFixed(6)).toString());
        if (price > 0) {
          holding.currentPrice = mongoose.Types.Decimal128.fromString(price.toString());
        }
      } else if (action === "DIVIDEND") {
        amount = toDecimal(Math.max(0, toCents(price * qty) - toCents(fee)));
      } else if (action === "FEE") {
        amount = toDecimal(toCents(fee > 0 ? fee : price));
      }

      await holding.save();
      const itx = await InvestmentTransaction.create({
        userId: userObjId,
        investmentId: holding._id,
        type: action,
        quantity: qty.toString(),
        unitPrice: price.toString(),
        fees: fee.toString(),
        amount: amount.toString(),
        currency: holding.currency || "BDT",
        date: new Date(),
        notes: args.notes ? String(args.notes) : undefined,
      });

      return {
        holding: {
          id: normalizeId(holding._id),
          assetName: holding.assetName,
          quantity: decimalToNumber(holding.quantity),
          averageCost: decimalToNumber(holding.averageCost),
          currentPrice: decimalToNumber(holding.currentPrice),
        },
        transactionId: normalizeId(itx._id),
        amount,
      };
    },
  },
  {
    name: "list_financial_reminders",
    description: "List financial reminders, recurring bills, EMIs, and investment reminders.",
    mutability: "read",
    module: "finance",
    isFinance: true,
    parameters: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["active", "paused", "completed", "cancelled"] },
      },
    },
    schema: z.object({
      status: z.enum(["active", "paused", "completed", "cancelled"]).optional(),
    }),
    execute: async (args, ctx) => {
      const query: Record<string, unknown> = {
        userId: new mongoose.Types.ObjectId(ctx.userId),
      };
      if (args.status) query.status = args.status;
      const reminders = await FinancialReminder.find(query)
        .sort({ dueDate: 1 })
        .limit(50)
        .lean();
      return {
        reminders: reminders.map((r) => ({
          id: normalizeId(r._id),
          title: r.title,
          category: r.category,
          amount: decimalToNumber(r.amount),
          currency: r.currency,
          status: r.status,
          dueDate: r.dueDate ? new Date(r.dueDate).toISOString() : null,
          recurrence: r.recurrence,
        })),
      };
    },
  },
  {
    name: "update_financial_reminder",
    description: "Update a financial reminder's status (e.g., mark completed/paused), amount, or dueDate.",
    mutability: "write",
    module: "finance",
    isFinance: true,
    parameters: {
      type: "object",
      properties: {
        reminderId: { type: "string" },
        status: { type: "string", enum: ["active", "paused", "completed", "cancelled"] },
        amount: { type: "number" },
        dueDate: { type: "string" },
        notes: { type: "string" },
      },
      required: ["reminderId"],
    },
    schema: z.object({
      reminderId: z.string().min(1),
      status: z.enum(["active", "paused", "completed", "cancelled"]).optional(),
      amount: z.number().nonnegative().optional(),
      dueDate: z.string().optional(),
      notes: z.string().max(1000).optional(),
    }),
    execute: async (args, ctx) => {
      if (!isObjectId(String(args.reminderId))) throw new Error("Invalid reminderId");
      const updates: Record<string, unknown> = {};
      if (args.status !== undefined) updates.status = args.status;
      if (args.amount !== undefined) updates.amount = Number(args.amount);
      if (args.dueDate !== undefined) {
        const d = parseValidDateOrThrow(args.dueDate, "dueDate");
        updates.dueDate = d;
        updates.nextDueDate = d;
      }
      if (args.notes !== undefined) updates.notes = String(args.notes);

      const updated = await FinancialReminder.findOneAndUpdate(
        { _id: args.reminderId, userId: new mongoose.Types.ObjectId(ctx.userId) },
        { $set: updates },
        { returnDocument: "after" }
      ).lean();
      if (!updated) throw new Error("Financial reminder not found");
      return {
        reminder: {
          id: normalizeId(updated._id),
          title: updated.title,
          status: updated.status,
          amount: decimalToNumber(updated.amount),
          dueDate: updated.dueDate ? new Date(updated.dueDate).toISOString() : null,
        },
      };
    },
  },
  {
    name: "list_invoices",
    description: "List the user's generated invoices and payment statuses.",
    mutability: "read",
    module: "finance",
    isFinance: true,
    parameters: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["draft", "issued", "paid", "voided"] },
        limit: { type: "number" },
      },
    },
    schema: z.object({
      status: z.enum(["draft", "issued", "paid", "voided"]).optional(),
      limit: z.number().int().min(1).max(100).optional(),
    }),
    execute: async (args, ctx) => {
      const query: Record<string, unknown> = {
        userId: new mongoose.Types.ObjectId(ctx.userId),
      };
      if (args.status) query.status = args.status;
      const invoices = await Invoice.find(query)
        .sort({ createdAt: -1 })
        .limit(Number(args.limit) || 30)
        .lean();
      return {
        invoices: invoices.map((inv) => ({
          id: normalizeId(inv._id),
          invoiceNumber: inv.invoiceNumber,
          clientName: inv.clientName,
          status: inv.status,
          totalAmount: decimalToNumber(inv.totalAmount),
          currency: inv.currency,
          issueDate: inv.issueDate ? new Date(inv.issueDate).toISOString() : null,
          dueDate: inv.dueDate ? new Date(inv.dueDate).toISOString() : null,
        })),
      };
    },
  },

  // =========================================================================
  // 7. CUSTOM SECTIONS & RECORDS
  // =========================================================================
  {
    name: "list_custom_sections",
    description: "List user-defined custom databases (CustomSections) and optionally records inside a section.",
    mutability: "read",
    parameters: {
      type: "object",
      properties: {
        sectionId: { type: "string", description: "Optional CustomSection ID to include its records." },
        workspaceId: { type: "string" },
      },
    },
    schema: z.object({
      sectionId: z.string().optional(),
      workspaceId: z.string().optional(),
    }),
    execute: async (args, ctx) => {
      const ws = await resolveWorkspaceContext(ctx, args.workspaceId as string | undefined, "viewer");
      const sections = await CustomSection.find({ workspaceId: ws.workspaceId }).lean();
      let records: unknown[] = [];
      if (args.sectionId && isObjectId(String(args.sectionId))) {
        const docs = await CustomRecord.find({
          workspaceId: ws.workspaceId,
          sectionId: new mongoose.Types.ObjectId(String(args.sectionId)),
        })
          .sort({ createdAt: -1 })
          .limit(50)
          .lean();
        records = docs.map((r) => ({
          id: normalizeId(r._id),
          title: r.title,
          slug: r.slug,
          data: r.data instanceof Map ? Object.fromEntries(r.data.entries()) : r.data || {},
        }));
      }
      return {
        sections: sections.map((s) => ({
          id: normalizeId(s._id),
          name: s.name,
          slug: s.slug,
          layout: s.layout,
        })),
        records,
      };
    },
  },
  {
    name: "create_custom_record",
    description: "Create a new record inside an existing CustomSection.",
    mutability: "write",
    parameters: {
      type: "object",
      properties: {
        sectionId: { type: "string" },
        title: { type: "string" },
        data: { type: "object", additionalProperties: true },
        workspaceId: { type: "string" },
      },
      required: ["sectionId", "title"],
    },
    schema: z.object({
      sectionId: z.string().min(1),
      title: z.string().trim().min(1).max(200),
      data: z.record(z.string(), z.unknown()).optional(),
      workspaceId: z.string().optional(),
    }),
    execute: async (args, ctx) => {
      const ws = await resolveWorkspaceContext(ctx, args.workspaceId as string | undefined, "member");
      if (!isObjectId(String(args.sectionId))) throw new Error("Invalid sectionId");
      const section = await CustomSection.findOne({
        _id: args.sectionId,
        workspaceId: ws.workspaceId,
      }).lean();
      if (!section) throw new Error("CustomSection not found");

      const rec = await CustomRecord.create({
        sectionId: section._id,
        userId: new mongoose.Types.ObjectId(ctx.userId),
        workspaceId: ws.workspaceId,
        title: String(args.title).trim(),
        slug: makeSlug(String(args.title)),
        date: new Date(),
        data: args.data || {},
      });
      return {
        record: {
          id: normalizeId(rec._id),
          title: rec.title,
          slug: rec.slug,
          sectionId: normalizeId(section._id),
        },
      };
    },
  },
  {
    name: "list_custom_records",
    description: "List records inside a CustomSection with optional text search.",
    mutability: "read",
    module: "customSections",
    parameters: {
      type: "object",
      properties: {
        sectionId: { type: "string" },
        search: { type: "string" },
        limit: { type: "number" },
        workspaceId: { type: "string" },
      },
      required: ["sectionId"],
    },
    schema: z.object({
      sectionId: z.string().min(1),
      search: z.string().optional(),
      limit: z.number().int().min(1).max(100).optional(),
      workspaceId: z.string().optional(),
    }),
    execute: async (args, ctx) => {
      const ws = await resolveWorkspaceContext(ctx, args.workspaceId as string | undefined, "viewer");
      if (!isObjectId(String(args.sectionId))) throw new Error("Invalid sectionId");
      const query: Record<string, unknown> = {
        workspaceId: ws.workspaceId,
        sectionId: new mongoose.Types.ObjectId(String(args.sectionId)),
      };
      if (args.search) {
        const rx = new RegExp(String(args.search).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
        query.title = rx;
      }
      const docs = await CustomRecord.find(query)
        .sort({ createdAt: -1 })
        .limit(Number(args.limit) || 40)
        .lean();
      return {
        records: docs.map((r) => ({
          id: normalizeId(r._id),
          title: r.title,
          slug: r.slug,
          data: r.data instanceof Map ? Object.fromEntries(r.data.entries()) : r.data || {},
        })),
      };
    },
  },
  {
    name: "update_custom_record",
    description: "Update a CustomRecord's title or data fields by ID.",
    mutability: "write",
    module: "customSections",
    parameters: {
      type: "object",
      properties: {
        recordId: { type: "string" },
        title: { type: "string" },
        data: { type: "object", additionalProperties: true },
        workspaceId: { type: "string" },
      },
      required: ["recordId"],
    },
    schema: z.object({
      recordId: z.string().min(1),
      title: z.string().trim().min(1).max(200).optional(),
      data: z.record(z.string(), z.unknown()).optional(),
      workspaceId: z.string().optional(),
    }),
    execute: async (args, ctx) => {
      const ws = await resolveWorkspaceContext(ctx, args.workspaceId as string | undefined, "member");
      if (!isObjectId(String(args.recordId))) throw new Error("Invalid recordId");

      const existing = await CustomRecord.findOne({
        _id: args.recordId,
        workspaceId: ws.workspaceId,
      });
      if (!existing) throw new Error("CustomRecord not found");

      if (args.title !== undefined) existing.title = String(args.title).trim();
      if (args.data && typeof args.data === "object") {
        const current =
          existing.data instanceof Map
            ? Object.fromEntries(existing.data.entries())
            : ((existing.data as Record<string, unknown>) || {});
        existing.data = { ...current, ...(args.data as Record<string, unknown>) };
      }
      await existing.save();

      return {
        record: {
          id: normalizeId(existing._id),
          title: existing.title,
          slug: existing.slug,
        },
      };
    },
  },
  {
    name: "delete_custom_record",
    description: "Soft-delete a CustomRecord (moves to 7-day Trash) by ID.",
    mutability: "delete",
    module: "customSections",
    parameters: {
      type: "object",
      properties: {
        recordId: { type: "string" },
        workspaceId: { type: "string" },
      },
      required: ["recordId"],
    },
    schema: z.object({
      recordId: z.string().min(1),
      workspaceId: z.string().optional(),
    }),
    execute: async (args, ctx) => {
      const ws = await resolveWorkspaceContext(ctx, args.workspaceId as string | undefined, "member");
      if (!isObjectId(String(args.recordId))) throw new Error("Invalid recordId");
      const rec = await CustomRecord.findOne({
        _id: args.recordId,
        workspaceId: ws.workspaceId,
      }).lean();
      if (!rec) throw new Error("CustomRecord not found");
      return softDeleteEntity({
        model: CustomRecord,
        entityType: "CustomRecord",
        moduleName: "Custom Sections",
        item: rec,
        userId: ctx.userId,
        workspaceId: normalizeId(ws.workspaceId),
      });
    },
  },

  // =========================================================================
  // 8. DOCUMENTS & TRASH
  // =========================================================================
  {
    name: "list_documents",
    description: "List metadata for uploaded Documents in the active workspace.",
    mutability: "read",
    parameters: {
      type: "object",
      properties: {
        workspaceId: { type: "string" },
        limit: { type: "number" },
      },
    },
    schema: z.object({
      workspaceId: z.string().optional(),
      limit: z.number().int().min(1).max(100).optional(),
    }),
    execute: async (args, ctx) => {
      await resolveWorkspaceContext(ctx, args.workspaceId as string | undefined, "viewer");
      const docs = await DocumentModel.find({ userId: new mongoose.Types.ObjectId(ctx.userId) })
        .sort({ createdAt: -1 })
        .limit(Number(args.limit) || 30)
        .lean();
      return {
        documents: docs.map((d) => ({
          id: normalizeId(d._id),
          title: d.title,
          mimeType: d.mimeType,
          sizeBytes: d.sizeBytes,
          fileType: d.mimeType,
          fileSize: d.sizeBytes,
          publicId: d.publicId,
          assetUrl: d.publicId ? `/api/assets/${d.publicId}` : d.fileUrl,
          createdAt: d.createdAt ? new Date(d.createdAt).toISOString() : null,
        })),
      };
    },
  },
  {
    name: "list_trash_items",
    description: "List non-Vault soft-deleted items currently in the 7-day Trash bin.",
    mutability: "read",
    module: "trash",
    parameters: {
      type: "object",
      properties: {
        workspaceId: { type: "string" },
      },
    },
    schema: z.object({
      workspaceId: z.string().optional(),
    }),
    execute: async (args, ctx) => {
      const ws = await resolveWorkspaceContext(ctx, args.workspaceId as string | undefined, "viewer");
      const personalOnlyTypes = [
        "Transaction",
        "Account",
        "Debt",
        "Investment",
        "FinancialReminder",
        "Invoice",
        "Document",
      ];
      const financeTypes = ["Transaction", "Account", "Debt", "Investment", "FinancialReminder", "Invoice"];
      const allowFinance = isModuleAllowedForScopes(ctx.allowedScopes, "finance");
      const items = await TrashItem.find({
        status: "active",
        entityType: {
          $nin: allowFinance ? ["VaultItem"] : ["VaultItem", ...financeTypes],
        },
        $or: [
          { workspaceId: ws.workspaceId, entityType: { $nin: personalOnlyTypes } },
          { userId: new mongoose.Types.ObjectId(ctx.userId), entityType: { $in: personalOnlyTypes } },
        ],
      })
        .sort({ deletedAt: -1 })
        .limit(40)
        .lean();
      return {
        trashItems: items.map((i) => ({
          id: normalizeId(i._id),
          entityId: normalizeId(i.entityId),
          entityType: i.entityType,
          module: i.module,
          title: i.title,
          deletedAt: i.deletedAt ? new Date(i.deletedAt).toISOString() : null,
          purgeAt: i.purgeAt ? new Date(i.purgeAt).toISOString() : null,
        })),
      };
    },
  },
  {
    name: "restore_trash_item",
    description:
      "Restore a soft-deleted non-Vault item (Task, Idea, Note, Routine, CustomRecord, Document) from Trash back to active status.",
    mutability: "write",
    module: "trash",
    parameters: {
      type: "object",
      properties: {
        trashItemId: { type: "string", description: "TrashItem ID or entityId to restore." },
        workspaceId: { type: "string" },
      },
      required: ["trashItemId"],
    },
    schema: z.object({
      trashItemId: z.string().min(1),
      workspaceId: z.string().optional(),
    }),
    execute: async (args, ctx) => {
      const ws = await resolveWorkspaceContext(ctx, args.workspaceId as string | undefined, "member");
      if (!isObjectId(String(args.trashItemId))) throw new Error("Invalid trashItemId");

      const personalOnlyTypes = new Set([
        "Transaction",
        "Account",
        "Debt",
        "Investment",
        "FinancialReminder",
        "Invoice",
        "Document",
      ]);
      const personalOnlyList = Array.from(personalOnlyTypes);

      const trashDoc = await TrashItem.findOne({
        status: "active",
        $and: [
          { $or: [{ _id: args.trashItemId }, { entityId: args.trashItemId }] },
          {
            $or: [
              { workspaceId: ws.workspaceId, entityType: { $nin: personalOnlyList } },
              { userId: new mongoose.Types.ObjectId(ctx.userId), entityType: { $in: personalOnlyList } },
            ],
          },
        ],
      });
      if (!trashDoc) throw new Error("Active Trash item not found");

      if (String(trashDoc.entityType).toLowerCase().includes("vault")) {
        throw new Error("Vault items are excluded from AI & MCP access");
      }
      if (personalOnlyTypes.has(trashDoc.entityType)) {
        if (String(trashDoc.userId) !== ctx.userId) {
          throw new Error("Access denied to personal trash item");
        }
        if (trashDoc.entityType !== "Document" && !isModuleAllowedForScopes(ctx.allowedScopes, "finance")) {
          throw new Error("Finance scope is required to restore financial items");
        }
      }

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const modelMap: Record<string, mongoose.Model<any>> = {
        Task,
        Idea,
        Note,
        NoteGroup,
        Routine,
        CustomSection,
        CustomRecord,
        Document: DocumentModel,
        Investment,
        Account,
        FinancialReminder,
        Invoice,
      };
      const targetModel = modelMap[trashDoc.entityType];
      if (!targetModel) {
        throw new Error(
          `Direct AI/MCP restore is not enabled for ${trashDoc.entityType}; restore it from the Trash page.`
        );
      }

      if (trashDoc.entityType === "Note" || trashDoc.entityType === "Idea") {
        const entity = await targetModel
          .findOne({ _id: trashDoc.entityId })
          .setOptions({ includeDeleted: true })
          .lean();
        if (entity && !canUserEditItem({ item: entity, userId: ctx.userId, userRole: ws.role })) {
          throw new Error("You do not have permission to restore this item");
        }
      }

      const claimed = await TrashItem.findOneAndUpdate(
        { _id: trashDoc._id, status: "active" },
        { $set: { status: "restored" } },
        { returnDocument: "after" }
      );
      if (!claimed) {
        throw new Error("Trash item is already being restored or purged");
      }

      await targetModel.updateOne(
        { _id: trashDoc.entityId },
        {
          $set: { isDeleted: false },
          $unset: { deletedAt: 1, purgeAt: 1, deletedBy: 1, deletionBatchId: 1 },
        },
        { includeDeleted: true } as { includeDeleted?: boolean }
      );

      return {
        restored: {
          trashItemId: normalizeId(trashDoc._id),
          entityId: normalizeId(trashDoc.entityId),
          entityType: trashDoc.entityType,
          title: trashDoc.title,
        },
      };
    },
  },
  {
    name: "search_workspace_knowledge",
    description:
      "Semantically search across tasks, notes, ideas, routines, custom records, and personal finance (excluding Vault) using Manageo's hybrid vector + BM25 RAG index.",
    mutability: "read",
    module: "workspace",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Natural language search query." },
        topK: { type: "number", description: "Max results (default 8, max 20)." },
        workspaceId: { type: "string" },
      },
      required: ["query"],
    },
    schema: z.object({
      query: z.string().trim().min(1).max(400),
      topK: z.number().int().min(1).max(20).optional(),
      workspaceId: z.string().optional(),
    }),
    execute: async (args, ctx) => {
      const ws = await resolveWorkspaceContext(ctx, args.workspaceId as string | undefined, "viewer");
      const includeFinance = isModuleAllowedForScopes(ctx.allowedScopes, "finance");
      const rawHits = await retrieveHybridContext({
        userId: ctx.userId,
        workspaceId: normalizeId(ws.workspaceId),
        query: String(args.query),
        topK: Number(args.topK) || 8,
        includeFinance,
      });
      const hits = ctx.allowedScopes
        ? rawHits.filter((h) => isModuleAllowedForScopes(ctx.allowedScopes, getRagEntityModule(h.entityType)))
        : rawHits;
      return { hits };
    },
  },
];

export function findManageoTool(name: string): ManageoToolDefinition | undefined {
  return MANAGEO_TOOLS.find((t) => t.name === name);
}

export function getAllowedToolsForScopes(scopes?: Partial<IMcpKeyScopes>): ManageoToolDefinition[] {
  if (!scopes) return MANAGEO_TOOLS;
  return MANAGEO_TOOLS.filter((tool) => {
    const reqScope = getToolScopeRequirement(tool);
    if (scopes[reqScope] === false) return false;
    if (tool.isFinance && scopes.finance === false) return false;
    const mod = getToolModule(tool);
    if (!isModuleAllowedForScopes(scopes, mod)) return false;
    return true;
  });
}

export function toOpenAiFunctionTools(tools: ManageoToolDefinition[] = MANAGEO_TOOLS) {
  return tools.map((t) => ({
    type: "function" as const,
    function: {
      name: t.name,
      description: `${t.description} [Mutability: ${t.mutability}]`,
      parameters: t.parameters,
    },
  }));
}

export function toGeminiFunctionTools(tools: ManageoToolDefinition[] = MANAGEO_TOOLS) {
  return tools.map((t) => ({
    type: "function" as const,
    name: t.name,
    description: `${t.description} [Mutability: ${t.mutability}]`,
    parameters: t.parameters,
  }));
}

export function toLiveFunctionDeclarations(tools: ManageoToolDefinition[] = MANAGEO_TOOLS) {
  return tools.map((t) => ({
    name: t.name,
    description: `${t.description} [Mutability: ${t.mutability}]`,
    parametersJsonSchema: t.parameters,
  }));
}

export function toMcpToolsList(scopes?: Partial<IMcpKeyScopes>) {
  return getAllowedToolsForScopes(scopes).map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: t.parameters,
    annotations: {
      readOnlyHint: t.mutability === "read",
      destructiveHint: t.mutability === "delete",
      idempotentHint: t.mutability === "read",
    },
  }));
}

export async function executeManageoTool(
  toolName: string,
  rawArgs: unknown,
  ctx: ToolExecutionContext
): Promise<{ ok: true; data: unknown } | { ok: false; error: string }> {
  const tool = findManageoTool(toolName);
  if (!tool) {
    return { ok: false, error: `Unknown tool: ${toolName}` };
  }

  if (ctx.allowedScopes) {
    const reqScope = getToolScopeRequirement(tool);
    if (ctx.allowedScopes[reqScope] === false) {
      return { ok: false, error: `API key lacks '${reqScope}' scope required for ${toolName}` };
    }
    if (tool.isFinance && ctx.allowedScopes.finance === false) {
      return { ok: false, error: `API key lacks 'finance' scope required for ${toolName}` };
    }
    const mod = getToolModule(tool);
    if (mod !== "workspace" && !isModuleAllowedForScopes(ctx.allowedScopes, mod)) {
      return {
        ok: false,
        error: `MCP connection restricts access to the '${mod}' module required for ${toolName}`,
      };
    }
  }

  const parsed = tool.schema.safeParse(rawArgs ?? {});
  if (!parsed.success) {
    return {
      ok: false,
      error: `Invalid arguments for ${toolName}: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
    };
  }

  try {
    await dbConnect();
    const mod = getToolModule(tool);
    if (mod === "tasks" || mod === "routines" || mod === "customSections") {
      const targetWs =
        typeof (parsed.data as Record<string, unknown>)?.workspaceId === "string"
          ? String((parsed.data as Record<string, unknown>).workspaceId)
          : ctx.workspaceId;
      const wsAccess = await resolveWorkspaceContext(
        ctx,
        targetWs,
        tool.mutability === "read" ? "viewer" : "member"
      );
      const actionMap: Record<"tasks" | "routines" | "customSections", Record<ToolMutability, string>> = {
        tasks: { read: "view", write: tool.name.startsWith("create_") ? "create" : "edit", delete: "delete" },
        routines: { read: "view", write: "manage", delete: "manage" },
        customSections: { read: "view", write: "manage", delete: "manage" },
      };
      assertToolModulePermission(wsAccess, mod, actionMap[mod][tool.mutability]);
    }
    const data = await tool.execute(parsed.data as Record<string, unknown>, ctx);
    if (tool.mutability !== "read") {
      const targetWs =
        typeof (parsed.data as Record<string, unknown>)?.workspaceId === "string"
          ? String((parsed.data as Record<string, unknown>).workspaceId)
          : ctx.workspaceId;
      invalidateKnowledgeCache(ctx.userId, targetWs);
    }
    return { ok: true, data };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : "Tool execution failed";
    return { ok: false, error: message };
  }
}
