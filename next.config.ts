import type { NextConfig } from "next";

const securityHeaders = [
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "X-DNS-Prefetch-Control", value: "on" },
  {
    key: "Strict-Transport-Security",
    value: "max-age=63072000; includeSubDomains; preload",
  },
  {
    key: "Permissions-Policy",
    value: "camera=(self), microphone=(self), geolocation=(), payment=()",
  },
  {
    key: "Content-Security-Policy",
    value: [
      "default-src 'self'",
      "base-uri 'self'",
      "form-action 'self'",
      "frame-ancestors 'none'",
      "object-src 'none'",
      "img-src 'self' data: blob: https://res.cloudinary.com https://lh3.googleusercontent.com https://www.gstatic.com https://translate.googleapis.com",
      "media-src 'self' blob: https://res.cloudinary.com",
      "script-src 'self' 'unsafe-inline' 'unsafe-eval' https://translate.google.com https://translate.googleapis.com https://translate-pa.googleapis.com https://cdn.onesignal.com https://www.gstatic.com",
      "style-src 'self' 'unsafe-inline' https://translate.googleapis.com https://fonts.googleapis.com",
      "font-src 'self' data: https://fonts.gstatic.com",
      "connect-src 'self' https: wss:",
      "frame-src 'self' https://res.cloudinary.com",
      "worker-src 'self' blob:",
    ].join("; "),
  },
];

const nextConfig: NextConfig = {
  poweredByHeader: false,
  compress: true,
  serverExternalPackages: ["@andresaya/edge-tts", "ws"],
  experimental: {
    serverActions: {
      bodySizeLimit: "50mb",
    },
  },
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: securityHeaders,
      },
    ];
  },
  env: {
    NEXTAUTH_URL: process.env.NEXTAUTH_URL || "http://localhost:3000",
  },
  webpack: (config, { webpack, isServer }) => {
    if (!isServer) {
      config.resolve = {
        ...config.resolve,
        fallback: {
          ...config.resolve?.fallback,
          fs: false,
          net: false,
          tls: false,
          child_process: false,
        },
      };
    }
    const defineVars: Record<string, string> = {
      "process.env.NEXTAUTH_URL": JSON.stringify(
        process.env.NEXTAUTH_URL || "http://localhost:3000"
      ),
      "process.env.VERCEL_URL": JSON.stringify(
        process.env.VERCEL_URL || ""
      ),
    };
    if (isServer) {
      defineVars["process.env.NEXTAUTH_URL_INTERNAL"] = JSON.stringify(
        process.env.NEXTAUTH_URL_INTERNAL || process.env.NEXTAUTH_URL || "http://localhost:3000"
      );
    }
    config.plugins.push(new webpack.DefinePlugin(defineVars));
    return config;
  },
};

export default nextConfig;
