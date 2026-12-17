import { randomInt } from "node:crypto";

import { luhnCheckDigit } from "./tracking-format";
export { TRACKING_ID_PATTERN, isValidTrackingId } from "./tracking-format";

/**
 * Public tracking IDs (docs/database-schema.md §4; docs/security-
 * architecture.md §7). The docs fix no literal format beyond
 * "the public tracking code", so Phase 3 defines:
 *
 *   BLA-<9 payload digits><1 check digit>     e.g. BLA-4839201756
 *
 * The payload is cryptographically random — deliberately NOT
 * sequential, so tracking codes cannot be enumerated — and the final
 * digit is a Luhn check digit over the payload, so a mistyped code is
 * rejected before any database lookup. Uniqueness is enforced by the
 * database constraint; the booking service retries on collision.
 */

export function generateTrackingId(): string {
  const payload = randomInt(0, 1_000_000_000).toString().padStart(9, "0");
  return `BLA-${payload}${luhnCheckDigit(payload)}`;
}
