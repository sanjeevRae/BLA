import bcrypt from "bcryptjs";
import { afterEach, describe, expect, it } from "vitest";

import {
  generateOtpCode,
  hashOtpCode,
  verifyOtpCode,
} from "@/lib/deliveries/otp";

/**
 * Performance audit C1: delivery OTPs are HMAC-SHA256 keyed by a
 * server secret instead of a per-package bcrypt cost-12 hash, with
 * legacy bcrypt hashes still verifiable.
 */

const ORIGINAL_SECRET = process.env.AUTH_SECRET;

afterEach(() => {
  if (ORIGINAL_SECRET === undefined) delete process.env.AUTH_SECRET;
  else process.env.AUTH_SECRET = ORIGINAL_SECRET;
  delete process.env.OTP_HMAC_SECRET;
});

describe("delivery OTP hashing (C1)", () => {
  it("generates 6-digit codes", () => {
    for (let i = 0; i < 50; i++) {
      expect(generateOtpCode()).toMatch(/^\d{6}$/);
    }
  });

  it("stores an HMAC hash, not bcrypt, and verifies it", async () => {
    process.env.AUTH_SECRET = "test-secret-for-otp-unit";
    const hash = await hashOtpCode("123456");
    expect(hash).toMatch(/^hmac-sha256:v1:[0-9a-f]{64}$/);
    expect(hash).not.toContain("123456");
    await expect(verifyOtpCode("123456", hash)).resolves.toBe(true);
    await expect(verifyOtpCode("123457", hash)).resolves.toBe(false);
    await expect(verifyOtpCode("0123456", hash)).resolves.toBe(false);
  });

  it("is deterministic for the same secret and differs across secrets", async () => {
    process.env.AUTH_SECRET = "secret-a";
    const a1 = await hashOtpCode("000001");
    const a2 = await hashOtpCode("000001");
    process.env.AUTH_SECRET = "secret-b";
    const b = await hashOtpCode("000001");
    expect(a1).toBe(a2);
    expect(b).not.toBe(a1);
    // A hash issued under another secret does not verify.
    await expect(verifyOtpCode("000001", a1)).resolves.toBe(false);
  });

  it("still verifies legacy bcrypt hashes", async () => {
    process.env.AUTH_SECRET = "test-secret-for-otp-unit";
    const legacy = await bcrypt.hash("654321", 4);
    expect(legacy.startsWith("$2")).toBe(true);
    await expect(verifyOtpCode("654321", legacy)).resolves.toBe(true);
    await expect(verifyOtpCode("654322", legacy)).resolves.toBe(false);
  });

  it("rejects malformed stored values instead of throwing", async () => {
    process.env.AUTH_SECRET = "test-secret-for-otp-unit";
    await expect(verifyOtpCode("123456", "")).resolves.toBe(false);
    await expect(verifyOtpCode("123456", "hmac-sha256:v1:zz")).resolves.toBe(false);
    await expect(verifyOtpCode("123456", "hmac-sha256:v1:abcd")).resolves.toBe(false);
    await expect(verifyOtpCode("123456", "plaintext")).resolves.toBe(false);
  });
});
