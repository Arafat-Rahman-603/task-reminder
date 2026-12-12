import { NextResponse } from "next/server";
import { getToken } from "next-auth/jwt";
import type { NextRequest } from "next/server";
import { isSupportedLanguage } from "@/lib/client-language";

export async function proxy(req: NextRequest) {
  // Fast path: Only decrypt/verify JWT if NextAuth session cookies (including chunked .0/.1) are present
  const hasSessionCookie = req.cookies
    .getAll()
    .some(
      (c) =>
        c.name === "next-auth.session-token" ||
        c.name.startsWith("next-auth.session-token.") ||
        c.name === "__Secure-next-auth.session-token" ||
        c.name.startsWith("__Secure-next-auth.session-token.")
    );

  const token = hasSessionCookie
    ? await getToken({ req, secret: process.env.NEXTAUTH_SECRET })
    : null;

  const { pathname, search } = req.nextUrl;

  // Protected authenticated route trees (defense-in-depth alongside Server Component checks)
  const isProtectedPath =
    pathname === "/dashboard" ||
    pathname.startsWith("/dashboard/") ||
    pathname === "/admin" ||
    pathname.startsWith("/admin/") ||
    pathname === "/workspaces" ||
    pathname.startsWith("/workspaces/");

  if (isProtectedPath && !token) {
    const loginUrl = new URL("/login", req.url);
    const fullTarget = `${pathname}${search}`;
    if (fullTarget.startsWith("/") && !fullTarget.startsWith("//")) {
      loginUrl.searchParams.set("callbackUrl", fullTarget);
    }
    return NextResponse.redirect(loginUrl);
  }

  // Public routes that should redirect to dashboard if authenticated
  const publicAuthRoutes = [
    "/",
    "/login",
    "/register",
    "/forgot-password",
    "/reset-password",
    "/en",
    "/en/login",
    "/en/register",
    "/en/forgot-password",
    "/en/reset-password",
  ];

  if (token && publicAuthRoutes.includes(pathname)) {
    return NextResponse.redirect(new URL("/dashboard", req.url));
  }

  // Internationalization Rewrite
  const isEnglishPath = pathname === "/en" || pathname.startsWith("/en/");

  const rewriteUrl = req.nextUrl.clone();
  let isRewrite = false;

  // Path-based routing: /en/* is rewritten onto the internal route tree.
  if (isEnglishPath) {
    const newPath = pathname.replace(/^\/en/, "") || "/";
    rewriteUrl.pathname = newPath;
    isRewrite = true;
  }

  // Validate cookie/token language against supported languages so malformed/non-EN cookies
  // never break downstream headers or metadata lookup.
  const rawCookieLang = req.cookies.get("NEXT_LOCALE")?.value;
  let lang: string = isEnglishPath
    ? "en"
    : isSupportedLanguage(rawCookieLang)
      ? rawCookieLang
      : "en";

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const tokenLang = (token as any)?.language;
  if (!isEnglishPath && token && isSupportedLanguage(tokenLang)) {
    lang = tokenLang;
  }

  const requestHeaders = new Headers(req.headers);
  requestHeaders.set("x-language", lang);
  // Internal (rewritten) path so server components can build canonical URLs and
  // structured data without re-deriving the /en prefix.
  requestHeaders.set("x-pathname", rewriteUrl.pathname);

  let response = NextResponse.next({
    request: {
      headers: requestHeaders,
    },
  });

  if (isRewrite) {
    response = NextResponse.rewrite(rewriteUrl, {
      request: {
        headers: requestHeaders,
      },
    });
  }

  // Only set the cookie if missing or changed, avoiding unnecessary Set-Cookie overhead and preserving cacheability.
  if (!isEnglishPath && rawCookieLang !== lang) {
    response.cookies.set("NEXT_LOCALE", lang, { path: "/", maxAge: 31536000, sameSite: "lax" });
  }

  return response;
}

export const config = {
  matcher: [
    /*
     * Match all request paths except for the ones starting with:
     * - api (API routes)
     * - _next/static (static files)
     * - _next/image (image optimization files)
     * - favicon.ico, logo.png, icons, manifest (static assets)
     */
    "/((?!api|_next/static|_next/image|\\.well-known|favicon|logo|icon|manifest|apple-icon|workbox|sw\\.js|.*\\.(?:ico|png|jpg|jpeg|svg|webp|gif|ttf|woff|woff2|json|txt|xml)$).*)",
  ],
};
