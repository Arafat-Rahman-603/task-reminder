import type { NextRequest } from "next/server";
import { getServerSession } from "next-auth";
import { decode } from "next-auth/jwt";
import { authOptions } from "@/lib/auth";
import mongoose from "mongoose";
import dbConnect from "@/lib/db";
import User from "@/models/User";

export interface CommAuthSession {
  user: {
    id: string;
    name: string;
    email: string;
    isPlatformAdmin: boolean;
  };
}

async function isActiveCommUser(userId: string): Promise<boolean> {
  if (!mongoose.Types.ObjectId.isValid(userId)) return false;
  if (mongoose.connection.readyState !== 1) {
    try {
      await dbConnect();
    } catch {
      return false;
    }
  }
  const u = (await User.findById(userId)
    .select("isSuspended accountStatus status")
    .lean()) as { isSuspended?: boolean; accountStatus?: string; status?: string } | null;
  if (!u) return false;
  return !(u.isSuspended || u.accountStatus === "suspended" || u.status === "suspended");
}

/**
 * Resolves the authenticated Manageo user from either NextAuth web session cookies
 * or a Bearer JWT issued by POST /api/comm/mobile-auth (used by the Expo companion app).
 */
export async function getCommAuthSession(
  req?: NextRequest | Request
): Promise<CommAuthSession | null> {
  const session = await getServerSession(authOptions);
  const webUser = session?.user as
    | { id?: string; name?: string | null; email?: string | null; isPlatformAdmin?: boolean }
    | undefined;
  if (webUser?.id) {
    const uid = String(webUser.id);
    if (!(await isActiveCommUser(uid))) return null;
    return {
      user: {
        id: uid,
        name: String(webUser.name || "Manageo User"),
        email: String(webUser.email || ""),
        isPlatformAdmin: Boolean(webUser.isPlatformAdmin),
      },
    };
  }

  if (!req) return null;
  const authHeader = req.headers.get("authorization") || req.headers.get("Authorization");
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return null;
  }

  const rawToken = authHeader.slice("Bearer ".length).trim();
  if (!rawToken) return null;

  const secret = process.env.NEXTAUTH_SECRET;
  if (!secret) return null;

  try {
    const decoded = await decode({ token: rawToken, secret });
    if (!decoded || !decoded.id) return null;
    const uid = String(decoded.id);
    if (!(await isActiveCommUser(uid))) return null;
    return {
      user: {
        id: uid,
        name: String(decoded.name || "Manageo User"),
        email: String(decoded.email || ""),
        isPlatformAdmin: Boolean(decoded.isPlatformAdmin),
      },
    };
  } catch {
    return null;
  }
}
