import "server-only";

import { randomUUID } from "node:crypto";
import { AuthorizationError } from "@/lib/auth/actor";
import { ConflictError, DomainValidationError, NotFoundError, RateLimitError } from "@/lib/errors";

/** Keep database errors and customer data out of HTTP responses and diagnostics. */
export class BookingUnavailable extends Error {
  constructor(error: unknown) {
    const ref = randomUUID().slice(0, 8);
    const raw = error && typeof error === "object" && "code" in error ? error.code : null;
    const code = typeof raw === "string" && /^P\d{4}$/.test(raw) ? raw : "UNEXPECTED";
    const message = ["P2021", "P2022"].includes(code)
      ? "Booking setup is incomplete. Contact an administrator."
      : ["P2024", "P2028", "P2034", "P1001", "P1002"].includes(code)
        ? "Booking timed out. Retry this form without changing the details."
        : "Check your bookings. If missing, retry this same form.";
    super(`${message} Reference ${ref}.`);
    console.error("Booking request failed", { ref, code });
  }
}

export async function submitBookingRequest<T>(run: () => Promise<T>): Promise<T> {
  const started = Date.now();
  try {
    return await run();
  } catch (error) {
    if (error instanceof AuthorizationError || error instanceof ConflictError ||
        error instanceof DomainValidationError || error instanceof NotFoundError ||
        error instanceof RateLimitError || error instanceof BookingUnavailable) throw error;
    throw new BookingUnavailable(error);
  } finally {
    const elapsedMs = Date.now() - started;
    if (elapsedMs >= 5000) console.warn("Slow booking request", { elapsedMs });
  }
}
