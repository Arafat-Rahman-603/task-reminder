import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getCommAuthSession } from "@/lib/comm/auth-helper";
import dbConnect from "@/lib/db";
import User from "@/models/User";
import { getBlockRelation, isValidObjectId } from "@/lib/comm/server-helpers";
import { checkCommRateLimit } from "@/lib/comm/rate-limit";

export const dynamic = "force-dynamic";

const UpdateKeySchema = z.object({
  publicKey: z.string().min(20).max(1024),
});

export async function GET(req: NextRequest) {
  try {
    const session = await getCommAuthSession(req);
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    await dbConnect();
    const myId = session.user.id;
    const requestedId = (req.nextUrl.searchParams.get("userId") || "").trim();
    const targetId = requestedId || myId;

    if (!isValidObjectId(targetId)) {
      return NextResponse.json({ error: "Invalid userId" }, { status: 400 });
    }

    if (targetId !== myId) {
      const block = await getBlockRelation(myId, targetId);
      if (block.anyBlocked) {
        return NextResponse.json({ error: "Unavailable" }, { status: 403 });
      }
    }

    const user = await User.findById(targetId)
      .select("e2eePublicKey e2eeKeyUpdatedAt isSuspended status")
      .lean();
    if (!user || user.isSuspended || user.status === "suspended") {
      return NextResponse.json({ error: "User unavailable" }, { status: 404 });
    }

    return NextResponse.json({
      userId: targetId,
      publicKey: user.e2eePublicKey || null,
      updatedAt: user.e2eeKeyUpdatedAt
        ? new Date(user.e2eeKeyUpdatedAt).toISOString()
        : null,
    });
  } catch (err) {
    console.error("[Comm E2EE Key GET] Error:", err);
    return NextResponse.json({ error: "Failed to load key" }, { status: 500 });
  }
}

export async function PUT(req: NextRequest) {
  try {
    const session = await getCommAuthSession(req);
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const myId = session.user.id;
    const rate = checkCommRateLimit(`e2ee-key:${myId}`, 20, 60_000);
    if (!rate.allowed) {
      return NextResponse.json({ error: "Too many key updates" }, { status: 429 });
    }

    const body = await req.json().catch(() => null);
    const parsed = UpdateKeySchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ error: "Invalid public key payload" }, { status: 400 });
    }

    let jwk: Record<string, unknown>;
    try {
      jwk = JSON.parse(parsed.data.publicKey) as Record<string, unknown>;
    } catch {
      return NextResponse.json({ error: "Public key must be valid JSON JWK" }, { status: 400 });
    }

    if (
      !jwk ||
      typeof jwk !== "object" ||
      Array.isArray(jwk) ||
      jwk.kty !== "EC" ||
      jwk.crv !== "P-256" ||
      typeof jwk.x !== "string" ||
      typeof jwk.y !== "string" ||
      "d" in jwk
    ) {
      return NextResponse.json(
        { error: "Only public ECDH P-256 JWK keys are permitted" },
        { status: 400 }
      );
    }

    const normalizedJwk = JSON.stringify({
      kty: jwk.kty,
      crv: jwk.crv,
      x: jwk.x,
      y: jwk.y,
    });

    await dbConnect();
    const now = new Date();
    await User.findByIdAndUpdate(myId, {
      $set: { e2eePublicKey: normalizedJwk, e2eeKeyUpdatedAt: now },
    });

    return NextResponse.json({
      success: true,
      publicKey: normalizedJwk,
      updatedAt: now.toISOString(),
    });
  } catch (err) {
    console.error("[Comm E2EE Key PUT] Error:", err);
    return NextResponse.json({ error: "Failed to save key" }, { status: 500 });
  }
}
