import crypto from "crypto";
import dns from "dns";
import net from "net";
import { NextResponse } from "next/server";

export function timingSafeStringEqual(a: string, b: string): boolean {
  const hashA = crypto.createHash("sha256").update(String(a), "utf8").digest();
  const hashB = crypto.createHash("sha256").update(String(b), "utf8").digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

export function verifyCronSecret(req: Request): NextResponse | null {
  const cronSecret = (process.env.CRON_SECRET || "").trim();
  if (!cronSecret) {
    return NextResponse.json(
      { error: "Cron authorization is not configured on the server" },
      { status: 500 }
    );
  }

  const authHeader = (req.headers.get("authorization") || "").trim();
  if (!authHeader.startsWith("Bearer ")) {
    return NextResponse.json({ error: "Unauthorized cron" }, { status: 401 });
  }

  const token = authHeader.slice(7).trim();
  if (!token || !timingSafeStringEqual(token, cronSecret)) {
    return NextResponse.json({ error: "Unauthorized cron" }, { status: 401 });
  }

  return null;
}

export function generateSecureOtp(): string {
  return crypto.randomInt(100000, 1000000).toString();
}

function getOtpHmacKey(): string {
  const secret = (process.env.NEXTAUTH_SECRET || "").trim();
  if (!secret) {
    throw new Error("CRITICAL SECURITY ERROR: NEXTAUTH_SECRET is required for OTP verification.");
  }
  return secret;
}

export function hashOtpToken(otp: string, identifier: string): string {
  const normalizedId = identifier.trim().toLowerCase();
  const normalizedOtp = otp.trim();
  return crypto
    .createHmac("sha256", getOtpHmacKey())
    .update(`otp:v1:${normalizedId}:${normalizedOtp}`)
    .digest("hex");
}

export function verifyOtpToken(
  otp: string,
  identifier: string,
  storedToken: string
): boolean {
  const normalizedOtp = otp.trim();
  if (!normalizedOtp || !storedToken) return false;

  // Support both HMAC-SHA256 tokens (64 hex chars) and legacy 6-digit tokens during transition
  if (/^[0-9a-f]{64}$/i.test(storedToken)) {
    const expected = hashOtpToken(normalizedOtp, identifier);
    return timingSafeStringEqual(expected, storedToken.toLowerCase());
  }

  return timingSafeStringEqual(normalizedOtp, storedToken);
}

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    const num = Number(part);
    if (num < 0 || num > 255) return null;
    value = ((value << 8) | num) >>> 0;
  }
  return value;
}

export function isPrivateOrBlockedIp(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase();
  if (!ip) return true;

  const zoneIdx = ip.indexOf("%");
  const cleanIp = zoneIdx === -1 ? ip : ip.slice(0, zoneIdx);

  // Handle IPv4-mapped IPv6 addresses like ::ffff:127.0.0.1 or ::ffff:7f00:1
  if (cleanIp.startsWith("::ffff:")) {
    const mapped = cleanIp.slice(7);
    if (net.isIPv4(mapped)) {
      return isPrivateOrBlockedIp(mapped);
    }
    const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(mapped);
    if (hexMatch) {
      const hi = parseInt(hexMatch[1], 16);
      const lo = parseInt(hexMatch[2], 16);
      const v4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      return isPrivateOrBlockedIp(v4);
    }
  }

  if (net.isIPv4(cleanIp)) {
    const ipInt = ipv4ToInt(cleanIp);
    if (ipInt === null) return true;

    const first = (ipInt >>> 24) & 0xff;
    const second = (ipInt >>> 16) & 0xff;

    // 0.0.0.0/8 (this network)
    if (first === 0) return true;
    // 10.0.0.0/8 (RFC1918)
    if (first === 10) return true;
    // 100.64.0.0/10 (CGNAT / Alibaba metadata 100.100.100.200)
    if (first === 100 && second >= 64 && second <= 127) return true;
    // 127.0.0.0/8 (loopback)
    if (first === 127) return true;
    // 169.254.0.0/16 (link-local / cloud IMDS)
    if (first === 169 && second === 254) return true;
    // 172.16.0.0/12 (RFC1918)
    if (first === 172 && second >= 16 && second <= 31) return true;
    // 192.0.0.0/24, 192.0.2.0/24 (IETF / TEST-NET)
    if (first === 192 && second === 0) return true;
    // 192.168.0.0/16 (RFC1918)
    if (first === 192 && second === 168) return true;
    // 198.18.0.0/15 (benchmarking)
    if (first === 198 && (second === 18 || second === 19)) return true;
    // 224.0.0.0/4+ (multicast, reserved, broadcast)
    if (first >= 224) return true;

    return false;
  }

  if (net.isIPv6(cleanIp)) {
    if (cleanIp === "::" || cleanIp === "::1") return true;
    // Unspecified / loopback / ULA / Link-local / Multicast / EC2 IPv6 metadata
    if (cleanIp.startsWith("fc") || cleanIp.startsWith("fd")) return true; // fc00::/7
    if (
      cleanIp.startsWith("fe8") ||
      cleanIp.startsWith("fe9") ||
      cleanIp.startsWith("fea") ||
      cleanIp.startsWith("feb")
    ) {
      return true; // fe80::/10
    }
    if (cleanIp.startsWith("ff")) return true; // ff00::/8 multicast
    if (cleanIp === "100::" || cleanIp.startsWith("100::")) return true;
    return false;
  }

  return true;
}

export async function assertSafeOutboundUrl(
  rawUrl: string,
  options?: { allowLocalIfEnv?: boolean; requireHttps?: boolean }
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error("Invalid URL format");
  }

  if (parsed.username || parsed.password) {
    throw new Error("URLs with embedded credentials are not allowed");
  }

  const protocol = parsed.protocol.toLowerCase();
  if (options?.requireHttps) {
    if (protocol !== "https:") {
      throw new Error("Only https:// URLs are allowed");
    }
  } else if (protocol !== "https:" && protocol !== "http:") {
    throw new Error("Only http:// or https:// URLs are allowed");
  }

  const allowLocal = Boolean(
    options?.allowLocalIfEnv && process.env.ALLOW_LOCAL_LLM_URLS === "true"
  );

  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!hostname) {
    throw new Error("URL hostname is missing");
  }

  if (
    hostname === "metadata.google.internal" ||
    hostname === "metadata.goog" ||
    hostname.endsWith(".internal")
  ) {
    throw new Error("Access to internal metadata hostnames is blocked");
  }

  // Always block cloud metadata IP even when local LLM env is enabled
  if (hostname === "169.254.169.254" || hostname === "100.100.100.200") {
    throw new Error("Access to cloud metadata endpoints is blocked");
  }

  if (!allowLocal && (hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".local"))) {
    throw new Error("Localhost URLs are not permitted");
  }

  // Literal IP check (covers hex/octal/int variants parsed by URL into canonical IPv4/IPv6)
  const lowerHost = hostname.toLowerCase();
  const isMetadataIp = (ip: string) => {
    const clean = ip.toLowerCase().replace(/^\[|\]$/g, "");
    const ipv4Mapped = clean.startsWith("::ffff:") ? clean.slice(7) : clean;
    return (
      ipv4Mapped.startsWith("169.254.") ||
      ipv4Mapped === "100.100.100.200" ||
      clean === "fd00:ec2::254" ||
      clean.startsWith("fe80:")
    );
  };

  if (net.isIP(hostname)) {
    if (!allowLocal && isPrivateOrBlockedIp(hostname)) {
      throw new Error("Private or internal IP addresses are blocked");
    }
    if (allowLocal && isMetadataIp(lowerHost)) {
      throw new Error("Link-local metadata IP addresses are blocked");
    }
    return parsed;
  }

  // Resolve DNS and inspect all returned IP addresses
  const records = await dns.promises.lookup(hostname, { all: true });
  if (!records || records.length === 0) {
    throw new Error("Could not resolve target hostname");
  }

  for (const record of records) {
    if (!allowLocal && isPrivateOrBlockedIp(record.address)) {
      throw new Error("Hostname resolves to a blocked internal or private IP address");
    }
    if (allowLocal && isMetadataIp(record.address)) {
      throw new Error("Hostname resolves to a blocked metadata IP address");
    }
  }

  return parsed;
}
