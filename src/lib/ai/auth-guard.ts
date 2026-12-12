import mongoose from "mongoose";
import dbConnect from "@/lib/db";
import User from "@/models/User";

/**
 * Returns true if the user exists and is not suspended.
 * Fail-closed on invalid ObjectIds or missing records.
 */
export async function isActiveAiUser(userId: string): Promise<boolean> {
  if (!userId || !mongoose.Types.ObjectId.isValid(userId)) {
    return false;
  }
  await dbConnect();
  const u = (await User.findById(userId)
    .select("isSuspended accountStatus status")
    .lean()) as {
    isSuspended?: boolean;
    accountStatus?: string;
    status?: string;
  } | null;
  if (!u) return false;
  return !(
    u.isSuspended ||
    u.accountStatus === "suspended" ||
    u.status === "suspended"
  );
}
