import type { NextConfig } from "next";

/**
 * Global security headers (docs/security-architecture.md §7), applied to
 * every route. The old backend set none of these.
 *
 * CSP notes: the policy is 'self' plus the two external origins the app
 * actually uses — MapTiler (map tiles + geocoding API) and Cloudinary
 * (delivery-proof / document media). 'unsafe-inline' appears only in
 * script-src/style-src: Next.js App Router injects inline bootstrap and
 * RSC payload scripts, and React renders inline style attributes; without
 * a nonce pipeline those require it. No 'unsafe-eval' anywhere.
 */
const contentSecurityPolicy = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https://res.cloudinary.com https://api.maptiler.com https://tile.openstreetmap.org",
  "media-src 'self' https://res.cloudinary.com",
  "connect-src 'self' https://api.maptiler.com",
  "font-src 'self' data:",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

const securityHeaders = [
  {
    key: "Strict-Transport-Security",
    value: "max-age=31536000; includeSubDomains",
  },
  { key: "Content-Security-Policy", value: contentSecurityPolicy },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  // Camera (proof-of-delivery capture) and geolocation (driver GPS) are
  // legitimate app features, restricted to the app itself; the microphone
  // is never used and is disabled outright.
  {
    key: "Permissions-Policy",
    value: "camera=(self), microphone=(), geolocation=(self)",
  },
];

const nextConfig: NextConfig = {
  // Standalone output for the Docker image (see Dockerfile).
  output: "standalone",
  // Native exports and signing files are never dependencies of the web server.
  outputFileTracingExcludes: { "/*": ["./apps/mobile/**/*"] },
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          ...securityHeaders,
          // Speed round 2: tell nginx not to buffer HTML/RSC
          // responses, so loading.tsx skeletons and streamed
          // dashboard sections reach the browser immediately
          // instead of after the slowest query (EU VPS, far DB).
          { key: "X-Accel-Buffering", value: "no" },
        ],
      },
      {
        // Hashed build assets are immutable; cache them for a year
        // at browser + any CDN. Next sets this itself in some
        // modes — explicit here so the Docker/nginx path keeps it.
        source: "/_next/static/:path*",
        headers: [
          {
            key: "Cache-Control",
            value: "public, max-age=31536000, immutable",
          },
        ],
      },
    ];
  },
};

export default nextConfig;
