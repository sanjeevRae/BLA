import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));
vi.mock("@/lib/db/prisma", () => ({ prisma: {} }));

import { getClientIp } from "@/lib/auth/client-ip";
import { sessionCookieName, sessionCookieNames } from "@/lib/auth/session-cookie";

function headers(map: Record<string, string>) {
  return { get: (name: string) => map[name] ?? null };
}

afterEach(() => {
  vi.unstubAllEnvs();
  delete process.env.TRUSTED_IP_HEADER;
});

describe("M-S1 getClientIp", () => {
  it("uses the LAST x-forwarded-for entry (proxy-appended), not the spoofable first", () => {
    expect(
      getClientIp(headers({ "x-forwarded-for": "203.0.113.9, 198.51.100.2, 10.0.0.8" })),
    ).toBe("10.0.0.8");
  });

  it("single entry and whitespace/empty entries", () => {
    expect(getClientIp(headers({ "x-forwarded-for": " 10.0.0.8 " }))).toBe("10.0.0.8");
    expect(getClientIp(headers({ "x-forwarded-for": "203.0.113.9,, 10.0.0.8," }))).toBe(
      "10.0.0.8",
    );
  });

  it("falls back to x-real-ip, then null", () => {
    expect(getClientIp(headers({ "x-real-ip": "192.0.2.1" }))).toBe("192.0.2.1");
    expect(getClientIp(headers({}))).toBeNull();
  });

  it("a non-x-forwarded-for trusted header is taken as a single value", () => {
    process.env.TRUSTED_IP_HEADER = "cf-connecting-ip";
    expect(
      getClientIp(
        headers({ "cf-connecting-ip": "192.0.2.7", "x-forwarded-for": "203.0.113.9" }),
      ),
    ).toBe("192.0.2.7");
  });
});

describe("M-S3 session cookie Secure derivation", () => {
  it("production always gets the __Secure- cookie, even with http/unset AUTH_URL", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("AUTH_URL", "http://example.com");
    expect(sessionCookieName()).toBe("__Secure-authjs.session-token");
    vi.stubEnv("AUTH_URL", "");
    expect(sessionCookieName()).toBe("__Secure-authjs.session-token");
  });

  it("https AUTH_URL opts in outside production; plain http dev stays plain", () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("AUTH_URL", "https://example.com");
    expect(sessionCookieName()).toBe("__Secure-authjs.session-token");
    vi.stubEnv("AUTH_URL", "http://localhost:3000");
    expect(sessionCookieName()).toBe("authjs.session-token");
  });

  it("sessionCookieNames lists current first, then the other derivation", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("AUTH_URL", "http://example.com");
    expect(sessionCookieNames()).toEqual([
      "__Secure-authjs.session-token",
      "authjs.session-token",
    ]);
  });
});
