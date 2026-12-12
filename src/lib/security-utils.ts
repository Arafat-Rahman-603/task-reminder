export function escapeHtml(input: unknown): string {
  const str = typeof input === "string" ? input : String(input ?? "");
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function escapeRegex(input: string, maxLength = 100): string {
  const safe = String(input ?? "").trim().slice(0, maxLength);
  return safe.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function sanitizeEmailSubject(subject: unknown): string {
  return String(subject ?? "")
    .replace(/[\r\n]+/g, " ")
    .trim()
    .slice(0, 200);
}

export function sanitizeHref(
  rawUrl: string | null | undefined,
  options?: { allowMailto?: boolean }
): string | null {
  if (typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  // Reject ASCII control chars or backslashes that normalize into protocol-relative redirects
  if (/[\x00-\x1f\x7f]/.test(trimmed)) return null;

  // Safe relative path (must start with single `/` and NOT `//` or `/\`)
  if (trimmed.startsWith("/")) {
    if (trimmed.startsWith("//") || trimmed.startsWith("/\\")) {
      return null;
    }
    return trimmed;
  }

  // Relative anchor
  if (trimmed.startsWith("#")) {
    return trimmed;
  }

  try {
    const parsed = new URL(trimmed);
    const protocol = parsed.protocol.toLowerCase();
    if (protocol === "https:" || protocol === "http:") {
      return parsed.toString();
    }
    if (options?.allowMailto && protocol === "mailto:") {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

export function sanitizeCallbackUrl(
  rawUrl: string | null | undefined,
  fallback = "/dashboard"
): string {
  if (typeof rawUrl !== "string") return fallback;
  const trimmed = rawUrl.trim();
  if (!trimmed.startsWith("/")) return fallback;
  if (trimmed.startsWith("//") || trimmed.startsWith("/\\")) return fallback;
  if (/[\x00-\x1f\x7f]/.test(trimmed)) return fallback;
  const firstSlash = trimmed.indexOf("/", 1);
  const firstSegment = firstSlash === -1 ? trimmed : trimmed.slice(0, firstSlash);
  if (firstSegment.includes(":")) return fallback;
  return trimmed;
}

export function isValidPublicId(publicId: unknown): boolean {
  if (typeof publicId !== "string") return false;
  const trimmed = publicId.trim();
  if (!trimmed || trimmed.length > 512) return false;
  if (trimmed.startsWith("/") || trimmed.includes("\\")) return false;
  if (trimmed.includes("?") || trimmed.includes("#")) return false;
  if (/[\x00-\x1f\x7f\s]/.test(trimmed)) return false;
  const segments = trimmed.split("/");
  if (segments.some((seg) => !seg || seg === "." || seg === "..")) {
    return false;
  }
  return true;
}
