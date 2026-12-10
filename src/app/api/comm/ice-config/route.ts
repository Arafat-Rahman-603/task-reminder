import crypto from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { getCommAuthSession } from "@/lib/comm/auth-helper";

export const dynamic = "force-dynamic";

function parseCommaUrls(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((u) => u.trim())
    .filter(Boolean);
}

function serverHasTurn(servers: RTCIceServer[]): boolean {
  return servers.some((s) => {
    const urls = Array.isArray(s.urls) ? s.urls : [s.urls];
    return urls.some((u) => typeof u === "string" && /^turns?:/i.test(u));
  });
}

export async function GET(req: NextRequest) {
  try {
    const session = await getCommAuthSession(req);
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const iceServers: RTCIceServer[] = [
      {
        urls: [
          "stun:stun.l.google.com:19302",
          "stun:stun.cloudflare.com:3478",
        ],
      },
    ];

    // 1. Public NEXT_PUBLIC_TURN_* fallback if set
    const publicTurnUrls = parseCommaUrls(process.env.NEXT_PUBLIC_TURN_URL);
    if (publicTurnUrls.length > 0) {
      iceServers.push({
        urls: publicTurnUrls.length === 1 ? publicTurnUrls[0] : publicTurnUrls,
        ...(process.env.NEXT_PUBLIC_TURN_USERNAME
          ? { username: process.env.NEXT_PUBLIC_TURN_USERNAME }
          : {}),
        ...(process.env.NEXT_PUBLIC_TURN_CREDENTIAL
          ? { credential: process.env.NEXT_PUBLIC_TURN_CREDENTIAL }
          : {}),
      });
    }

    // 2. Server-only static TURN credentials (TURN_URLS / TURN_URL)
    const staticTurnUrls = parseCommaUrls(
      process.env.TURN_URLS || process.env.TURN_URL
    );
    if (staticTurnUrls.length > 0) {
      iceServers.push({
        urls: staticTurnUrls.length === 1 ? staticTurnUrls[0] : staticTurnUrls,
        ...(process.env.TURN_USERNAME
          ? { username: process.env.TURN_USERNAME }
          : {}),
        ...(process.env.TURN_CREDENTIAL
          ? { credential: process.env.TURN_CREDENTIAL }
          : {}),
      });
    }

    // 3. Self-hosted Coturn REST ephemeral HMAC-SHA1 credentials (RFC 5766)
    const coturnUrls = parseCommaUrls(process.env.COTURN_URLS);
    const coturnSecret = process.env.COTURN_SECRET;
    if (coturnUrls.length > 0 && coturnSecret) {
      const expiry = Math.floor(Date.now() / 1000) + 43_200;
      const username = `${expiry}:${session.user.id}`;
      const credential = crypto
        .createHmac("sha1", coturnSecret)
        .update(username)
        .digest("base64");

      iceServers.push({
        urls: coturnUrls.length === 1 ? coturnUrls[0] : coturnUrls,
        username,
        credential,
      });
    }

    // 4. Optional Cloudflare Calls TURN dynamic credentials
    const cfTokenId = process.env.CLOUDFLARE_TURN_TOKEN_ID;
    const cfApiToken = process.env.CLOUDFLARE_TURN_API_TOKEN;
    if (cfTokenId && cfApiToken) {
      try {
        const res = await fetch(
          `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(
            cfTokenId
          )}/credentials/generate-ice-servers`,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${cfApiToken}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ ttl: 43_200 }),
            signal: AbortSignal.timeout(3500),
          }
        );
        if (res.ok) {
          const data = (await res.json()) as { iceServers?: RTCIceServer[] };
          if (Array.isArray(data.iceServers)) {
            iceServers.push(...data.iceServers);
          }
        }
      } catch {
        // Fallback safely to STUN/other TURN servers
      }
    }

    // 5. Optional Metered.ca TURN dynamic credentials
    const meteredAppName = process.env.METERED_APP_NAME;
    const meteredApiKey = process.env.METERED_API_KEY;
    if (meteredAppName && meteredApiKey) {
      try {
        const res = await fetch(
          `https://${encodeURIComponent(
            meteredAppName
          )}.metered.live/api/v1/turn/credentials?apiKey=${encodeURIComponent(
            meteredApiKey
          )}`,
          {
            method: "GET",
            signal: AbortSignal.timeout(3500),
          }
        );
        if (res.ok) {
          const data = (await res.json()) as RTCIceServer[];
          if (Array.isArray(data)) {
            iceServers.push(...data);
          }
        }
      } catch {
        // Fallback safely to STUN/other TURN servers
      }
    }

    return NextResponse.json(
      {
        iceServers,
        hasTurn: serverHasTurn(iceServers),
        ttlSeconds: 3600,
      },
      {
        headers: { "Cache-Control": "no-store" },
      }
    );
  } catch (error) {
    console.error("GET /api/comm/ice-config error:", error);
    return NextResponse.json(
      { error: "Failed to load ICE configuration" },
      { status: 500 }
    );
  }
}
