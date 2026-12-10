import type { NextRequest } from "next/server";
import { getServerSession } from "next-auth";
import { decode } from "next-auth/jwt";
import { authOptions } from "@/lib/auth";

export interface CommAuthSession {
  user: {
    id: string;
    name: string;
    email: string;
    isPlatformAdmin: boolean;
  };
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
    return {
      user: {
        id: String(webUser.id),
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
    return {
      user: {
        id: String(decoded.id),
        name: String(decoded.name || "Manageo User"),
        email: String(decoded.email || ""),
        isPlatformAdmin: Boolean(decoded.isPlatformAdmin),
      },
    };
  } catch {
    return null;
  }
}
