import { describe, expect, it } from "vitest";

import nextConfig from "@/next.config";

// The 5 security headers on `/:path*` are pinned verbatim (keys, values,
// order — CSP string exact): Phase B adds a Cache-Control entry for template
// art and must not disturb them.
const SECURITY_ENTRY = {
  source: "/:path*",
  headers: [
    { key: "X-Content-Type-Options", value: "nosniff" },
    { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
    { key: "X-Frame-Options", value: "DENY" },
    {
      key: "Permissions-Policy",
      value: "camera=(), microphone=(), geolocation=()",
    },
    {
      key: "Content-Security-Policy",
      value: "frame-ancestors 'none'; object-src 'none'; base-uri 'self'",
    },
  ],
};

describe("template art cache headers", () => {
  it("serves /templates art with a long-lived Cache-Control after the security entry", async () => {
    const headers = await nextConfig.headers?.();
    expect(headers).toBeDefined();

    const securityIndex = headers!.findIndex((entry) => entry.source === "/:path*");
    const templatesIndex = headers!.findIndex(
      (entry) => entry.source === "/templates/:path*",
    );

    expect(securityIndex).toBeGreaterThanOrEqual(0);
    expect(templatesIndex).toBeGreaterThan(securityIndex);
    // Exactly one header on the templates entry — no `immutable` (the
    // filenames are unhashed), and nothing else rides along.
    expect(headers![templatesIndex]!.headers).toEqual([
      {
        key: "Cache-Control",
        value: "public, max-age=86400, stale-while-revalidate=604800",
      },
    ]);
  });

  it("keeps the security entry byte-identical", async () => {
    const headers = await nextConfig.headers?.();
    expect(headers).toBeDefined();
    expect(headers![0]).toEqual(SECURITY_ENTRY);
  });
});
