import { createHash, createHmac, randomInt, timingSafeEqual } from "node:crypto";

import bcrypt from "bcryptjs";

/**
 * Delivery OTP primitives (docs/delivery-workflow.md §6/§10,
 * docs/database-schema.md §8 ProofOfDelivery). The code is a 6-digit
 * numeric challenge generated per package at pickup; ONLY its keyed
 * hash is ever stored (DeliveryAssignment.otpCodeHash, copied onto
 * the ProofOfDelivery as evidence at confirmation). The plaintext
 * code is returned exactly once, by the pickup operation, so the
 * caller can deliver it to the recipient — in production that is the
 * notification channel (Phase 8); it is never written to a log, an
 * audit row, or a tracking event.
 *
 * Hashing (performance audit C1): the previous bcrypt cost-12 hash
 * ran once PER PACKAGE in pickup loops, dominating batch pickup
 * latency. A 6-digit code has only 10^6 possibilities, so a slow
 * password hash bought little against an attacker who already has
 * the database — what protects the code at rest is a server-side
 * secret they do not have. New hashes are therefore HMAC-SHA256
 * keyed by a key derived from AUTH_SECRET (or a dedicated
 * OTP_HMAC_SECRET when set), stored as `hmac-sha256:v1:<hex>`, and
 * verified in constant time. Legacy bcrypt hashes (stored values
 * starting with `$2`) still verify via bcrypt, so in-flight
 * assignments issued before this change keep working until they
 * expire or are regenerated.
 */

export const OTP_CODE_LENGTH = 6;

const HMAC_PREFIX = "hmac-sha256:v1:";

/**
 * Domain-separated key derived from the server secret, so the raw
 * AUTH_SECRET is never used directly as an HMAC key for OTPs and a
 * future dedicated OTP_HMAC_SECRET can be rotated independently.
 */
function otpHmacKey(): Buffer {
  const secret = process.env.OTP_HMAC_SECRET?.trim() || process.env.AUTH_SECRET?.trim();
  if (!secret) {
    if (process.env.NODE_ENV === "production") {
      // Fail closed: without a server secret an HMAC of a 6-digit
      // code is trivially reversible from a leaked database.
      throw new Error(
        "AUTH_SECRET (or OTP_HMAC_SECRET) is not set — delivery OTP hashing is unavailable.",
      );
    }
    // Dev/test only: integration suites drive the delivery services
    // without loading .env.local into process.env. Production never
    // reaches this branch (see above).
    return createHash("sha256").update("bla:delivery-otp:v1:dev-only-fallback").digest();
  }
  return createHash("sha256").update(`bla:delivery-otp:v1:${secret}`).digest();
}

function hmacOtpCode(code: string): Buffer {
  return createHmac("sha256", otpHmacKey()).update(code, "utf8").digest();
}

export function generateOtpCode(): string {
  return randomInt(0, 10 ** OTP_CODE_LENGTH)
    .toString()
    .padStart(OTP_CODE_LENGTH, "0");
}

export async function hashOtpCode(code: string): Promise<string> {
  return `${HMAC_PREFIX}${hmacOtpCode(code).toString("hex")}`;
}

export async function verifyOtpCode(code: string, hash: string): Promise<boolean> {
  if (hash.startsWith("$2")) {
    // Legacy bcrypt hash issued before the HMAC switch.
    return bcrypt.compare(code, hash);
  }
  if (!hash.startsWith(HMAC_PREFIX)) return false;
  const stored = Buffer.from(hash.slice(HMAC_PREFIX.length), "hex");
  const expected = hmacOtpCode(code);
  // timingSafeEqual throws on length mismatch — a malformed stored
  // value is simply not a match.
  return stored.length === expected.length && timingSafeEqual(stored, expected);
}
