"use server";

import dbConnect from "@/lib/db";
import WorkspaceMembership from "@/models/WorkspaceMembership";
import Task from "@/models/Task";
import { verifyWorkspaceAccess } from "@/lib/workspace";
import { getDefaultPermissions, Role, IWorkspacePermissions } from "@/lib/workspacePermissions";
import { Types } from "mongoose";

export interface MemberPerformanceMetric {
  userId: string;
  name: string;
  email: string;
  avatarUrl: string | null;
  role: string;
  customRoleName: string | null;
  assignedCount: number;
  completedCount: number;
  pendingCount: number;
  cancelledCount: number;
  completionRate: number;
  onTimeCompletedCount: number;
  lateCompletedCount: number;
  currentlyOverdueCount: number;
  onTimeRate: number | null;
  avgCompletionHours: number | null;
  productivityStatus: "Top Performer" | "On Track" | "Needs Attention" | "No Tasks";
  tasks: Array<{
    _id: string;
    title: string;
    slug: string;
    status: string;
    priority: string;
    dueDate?: string | null;
    completedAt?: string | null;
    performanceStatus: "on_time" | "late" | "overdue" | "pending" | "cancelled";
  }>;
}

export interface WorkspacePerformanceSummary {
  totalTasks: number;
  totalCompleted: number;
  totalPending: number;
  totalCancelled: number;
  overallCompletionRate: number;
  totalOnTime: number;
  totalLate: number;
  overallOnTimeRate: number;
  totalCurrentlyOverdue: number;
  activeMembersCount: number;
  topPerformerName: string | null;
  members: MemberPerformanceMetric[];
}

interface AnalyticsTask {
  _id: { toString(): string };
  title: string;
  slug: string;
  status?: string;
  priority?: string;
  dueDate?: Date | string;
  completedAt?: Date | string;
  createdAt?: Date | string;
  updatedAt?: Date | string;
  assigneeId?: { toString(): string } | null;
}

interface AnalyticsMemberDoc {
  userId?: {
    _id?: { toString(): string };
    email?: string;
    avatarPublicId?: string;
    avatarUrl?: string;
    image?: string;
    name?: string;
  };
  role?: string;
  customRoleName?: string | null;
}

const isTaskDone = (s?: string) => s === "Completed" || s === "Done";
const isTaskCancelled = (s?: string) => s === "Cancelled";

function evaluateTaskPerformance(
  t: AnalyticsTask,
  now: Date
): "on_time" | "late" | "overdue" | "pending" | "cancelled" {
  if (isTaskCancelled(t.status)) return "cancelled";

  const hasDueDate = !!t.dueDate;
  const done = isTaskDone(t.status);

  if (done) {
    if (!hasDueDate) return "on_time";
    const finishTime = t.completedAt
      ? new Date(t.completedAt).getTime()
      : new Date(t.updatedAt || 0).getTime();
    const dueDateTime = new Date(t.dueDate!);
    dueDateTime.setHours(23, 59, 59, 999);
    return finishTime <= dueDateTime.getTime() ? "on_time" : "late";
  }

  if (hasDueDate) {
    const dueDateTime = new Date(t.dueDate!);
    dueDateTime.setHours(23, 59, 59, 999);
    if (dueDateTime.getTime() < now.getTime()) {
      return "overdue";
    }
  }

  return "pending";
}

function computeMemberMetric(
  m: AnalyticsMemberDoc,
  tasks: AnalyticsTask[],
  now: Date
) {
  const u = m.userId;
  const uId: string = u?._id?.toString() || (m.userId ? String(m.userId) : "");
  const resolvedAvatar =
    (u?.avatarPublicId ? `/api/assets/${u.avatarPublicId}?resourceType=image` : u?.avatarUrl || u?.image) ||
    null;

  const assignedTasks = tasks.filter((t) => t.assigneeId && t.assigneeId.toString() === uId);

  let onTimeCount = 0;
  let lateCount = 0;
  let overdueCount = 0;
  let completedCount = 0;
  let pendingCount = 0;
  let cancelledCount = 0;
  let totalCompletionHours = 0;
  let tasksWithHoursCount = 0;

  const memberTasksDetail: MemberPerformanceMetric["tasks"] = [];

  assignedTasks.forEach((t) => {
    const perfStatus = evaluateTaskPerformance(t, now);
    if (perfStatus === "on_time") onTimeCount++;
    if (perfStatus === "late") lateCount++;
    if (perfStatus === "overdue") overdueCount++;
    if (perfStatus === "cancelled") cancelledCount++;
    if (isTaskDone(t.status)) completedCount++;
    if (!isTaskDone(t.status) && !isTaskCancelled(t.status)) pendingCount++;

    if (isTaskDone(t.status) && t.createdAt && (t.completedAt || t.updatedAt)) {
      const finishedAt = new Date((t.completedAt || t.updatedAt)!).getTime();
      const startedAt = new Date(t.createdAt!).getTime();
      const diffHours = Math.max(0, (finishedAt - startedAt) / (1000 * 60 * 60));
      totalCompletionHours += diffHours;
      tasksWithHoursCount++;
    }

    memberTasksDetail.push({
      _id: t._id.toString(),
      title: t.title,
      slug: t.slug,
      status: t.status || "Pending",
      priority: t.priority || "Medium",
      dueDate: t.dueDate ? new Date(t.dueDate).toISOString() : null,
      completedAt: t.completedAt ? new Date(t.completedAt).toISOString() : null,
      performanceStatus: perfStatus,
    });
  });

  const evaluatedCompleted = onTimeCount + lateCount;
  const onTimeRate =
    evaluatedCompleted > 0
      ? Math.round((onTimeCount / evaluatedCompleted) * 100)
      : completedCount > 0
      ? 100
      : null;

  const completionRate =
    assignedTasks.length > 0 ? Math.round((completedCount / assignedTasks.length) * 100) : 0;

  const avgHours =
    tasksWithHoursCount > 0 ? Math.round((totalCompletionHours / tasksWithHoursCount) * 10) / 10 : null;

  let productivityStatus: "Top Performer" | "On Track" | "Needs Attention" | "No Tasks" = "On Track";
  if (assignedTasks.length === 0) {
    productivityStatus = "No Tasks";
  } else if (overdueCount >= 2 || (onTimeRate !== null && onTimeRate < 60)) {
    productivityStatus = "Needs Attention";
  } else if (onTimeRate !== null && onTimeRate >= 85 && overdueCount === 0 && completedCount >= 2) {
    productivityStatus = "Top Performer";
  }

  const metric: MemberPerformanceMetric = {
    userId: uId || "",
    name: u?.name || "Team Member",
    email: u?.email || "",
    avatarUrl: resolvedAvatar,
    role: m.role || "member",
    customRoleName: typeof m.customRoleName === "string" ? m.customRoleName : null,
    assignedCount: assignedTasks.length,
    completedCount,
    pendingCount,
    cancelledCount,
    completionRate,
    onTimeCompletedCount: onTimeCount,
    lateCompletedCount: lateCount,
    currentlyOverdueCount: overdueCount,
    onTimeRate,
    avgCompletionHours: avgHours,
    productivityStatus,
    tasks: memberTasksDetail,
  };

  return { metric, onTimeCount, lateCount, overdueCount, completedCount, pendingCount, cancelledCount };
}

export async function getWorkspaceMemberPerformance(
  workspaceId: string,
  timeRange: "7d" | "30d" | "all" = "all"
): Promise<{ success: boolean; data?: WorkspacePerformanceSummary; error?: string }> {
  try {
    await verifyWorkspaceAccess(workspaceId, "admin");
    await dbConnect();

    // Date range filter
    const dateFilter: Record<string, unknown> = { workspaceId };
    const now = new Date();
    if (timeRange === "7d") {
      const past7d = new Date();
      past7d.setDate(past7d.getDate() - 7);
      dateFilter.createdAt = { $gte: past7d };
    } else if (timeRange === "30d") {
      const past30d = new Date();
      past30d.setDate(past30d.getDate() - 30);
      dateFilter.createdAt = { $gte: past30d };
    }

    // Query active members of the workspace
    const rawMembers = await WorkspaceMembership.find({ workspaceId, status: "active" })
      .populate("userId", "name email image avatarUrl avatarPublicId")
      .lean();

    // Query tasks
    const rawTasks = await Task.find(dateFilter)
      .select("title slug status priority dueDate completedAt createdAt updatedAt assigneeId")
      .sort({ createdAt: -1 })
      .lean();
    const tasks = rawTasks as unknown as AnalyticsTask[];

    let totalOnTimeAll = 0;
    let totalLateAll = 0;
    let totalOverdueAll = 0;
    let totalCompletedAll = 0;
    let totalPendingAll = 0;
    let totalCancelledAll = 0;

    const memberMetrics: MemberPerformanceMetric[] = (rawMembers as unknown as AnalyticsMemberDoc[]).map((m) => {
      const { metric, onTimeCount, lateCount, overdueCount, completedCount, pendingCount, cancelledCount } =
        computeMemberMetric(m, tasks, now);
      totalOnTimeAll += onTimeCount;
      totalLateAll += lateCount;
      totalOverdueAll += overdueCount;
      totalCompletedAll += completedCount;
      totalPendingAll += pendingCount;
      totalCancelledAll += cancelledCount;
      return metric;
    });

    // Also include Unassigned tasks if any exist
    const unassignedTasks = tasks.filter((t) => !t.assigneeId);
    if (unassignedTasks.length > 0) {
      let unassignedDone = 0;
      let unassignedPending = 0;
      let unassignedOverdue = 0;
      let unassignedCancelled = 0;

      unassignedTasks.forEach((t) => {
        const perfStatus = evaluateTaskPerformance(t, now);
        if (perfStatus === "overdue") unassignedOverdue++;
        if (isTaskCancelled(t.status)) unassignedCancelled++;
        if (isTaskDone(t.status)) unassignedDone++;
        if (!isTaskDone(t.status) && !isTaskCancelled(t.status)) unassignedPending++;
      });

      totalOverdueAll += unassignedOverdue;
      totalCompletedAll += unassignedDone;
      totalPendingAll += unassignedPending;
      totalCancelledAll += unassignedCancelled;
    }

    // Sort members by completedCount desc, then onTimeRate desc
    memberMetrics.sort((a, b) => {
      if (b.completedCount !== a.completedCount) return b.completedCount - a.completedCount;
      return (b.onTimeRate || 0) - (a.onTimeRate || 0);
    });

    const evaluatedAllCompleted = totalOnTimeAll + totalLateAll;
    const overallOnTimeRate = evaluatedAllCompleted > 0
      ? Math.round((totalOnTimeAll / evaluatedAllCompleted) * 100)
      : (totalCompletedAll > 0 ? 100 : 0);

    const overallCompletionRate = tasks.length > 0
      ? Math.round((totalCompletedAll / tasks.length) * 100)
      : 0;

    const topPerformer = memberMetrics.find(m => m.productivityStatus === "Top Performer" && m.completedCount >= 2);

    return {
      success: true,
      data: {
        totalTasks: tasks.length,
        totalCompleted: totalCompletedAll,
        totalPending: totalPendingAll,
        totalCancelled: totalCancelledAll,
        overallCompletionRate,
        totalOnTime: totalOnTimeAll,
        totalLate: totalLateAll,
        overallOnTimeRate,
        totalCurrentlyOverdue: totalOverdueAll,
        activeMembersCount: rawMembers.length,
        topPerformerName: topPerformer?.name || (memberMetrics[0]?.completedCount > 0 ? memberMetrics[0].name : null),
        members: memberMetrics,
      }
    };
  } catch (error: unknown) {
    const err = error as Error;
    console.error("Error in getWorkspaceMemberPerformance:", error);
    return { success: false, error: err.message || "Failed to calculate workspace performance" };
  }
}

export async function getSingleMemberPerformance(
  workspaceId: string,
  targetUserId: string
): Promise<{
  success: boolean;
  data?: {
    member: MemberPerformanceMetric;
    joinedAt: string;
    status: string;
    workspaceName: string;
    permissions?: Record<string, unknown> | IWorkspacePermissions;
    permissionSource?: string;
  };
  error?: string;
}> {
  try {
    if (!Types.ObjectId.isValid(targetUserId)) {
      return { success: false, error: "Invalid member user ID" };
    }

    const { membership: callerMembership, user } = await verifyWorkspaceAccess(workspaceId, "viewer");
    const currentUserId = user.id;

    if (
      targetUserId !== currentUserId &&
      !["owner", "admin"].includes(callerMembership.role)
    ) {
      return {
        success: false,
        error: "Unauthorized: Only workspace owners and admins can view other members' performance metrics",
      };
    }

    const targetMembership: Record<string, unknown> & {
      userId?: AnalyticsMemberDoc["userId"];
      role?: string;
      customRoleId?: { name?: string; permissions?: Record<string, unknown> };
      customRoleName?: string | null;
      permissions?: Record<string, unknown>;
      createdAt?: Date;
      status?: string;
      workspaceId?: { name?: string };
    } | null = await WorkspaceMembership.findOne({ workspaceId, userId: targetUserId })
      .populate("userId", "name email image avatarUrl avatarPublicId")
      .populate("workspaceId", "name type")
      .populate("customRoleId")
      .lean();

    if (!targetMembership || targetMembership.status === "suspended") {
      return { success: false, error: "Member not found in this workspace" };
    }

    const rawTasks = await Task.find({ workspaceId, assigneeId: targetUserId })
      .select("title slug status priority dueDate completedAt createdAt updatedAt assigneeId")
      .sort({ createdAt: -1 })
      .lean();

    const { metric: matchedMember } = computeMemberMetric(
      {
        userId: targetMembership.userId,
        role: targetMembership.role,
        customRoleName: targetMembership.customRoleName || targetMembership.customRoleId?.name || null,
      },
      rawTasks as unknown as AnalyticsTask[],
      new Date()
    );

    const effectiveRole = (targetMembership?.role as Role) || "member";
    const effectivePermissions = 
      targetMembership?.customRoleId?.permissions ||
      targetMembership?.permissions ||
      getDefaultPermissions(effectiveRole);

    const permissionSource = targetMembership?.customRoleId?.name
      ? `Custom Role (${targetMembership.customRoleId.name})`
      : targetMembership?.permissions && Object.keys(targetMembership.permissions).length > 0
      ? "Individual Overrides"
      : `Default ${effectiveRole.toUpperCase()} Policy`;

    return {
      success: true,
      data: {
        member: matchedMember,
        joinedAt: targetMembership?.createdAt ? new Date(targetMembership.createdAt).toISOString() : new Date().toISOString(),
        status: targetMembership?.status || "active",
        workspaceName: targetMembership?.workspaceId?.name || "Workspace",
        permissions: effectivePermissions,
        permissionSource,
      }
    };
  } catch (err: unknown) {
    const error = err as Error;
    console.error("Error in getSingleMemberPerformance:", err);
    return { success: false, error: error.message || "Failed to load member details" };
  }
}

