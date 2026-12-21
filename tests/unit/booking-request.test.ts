import { expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { submitBookingRequest } from "@/server/booking-request";
import { apiErrorResponse } from "@/server/api-errors";

it("reports a transaction timeout with a safe reference and no customer details", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const error = await submitBookingRequest(async () => {
      throw Object.assign(new Error("private customer data"), { code: "P2028" });
    }).catch(e => e);
    const response = apiErrorResponse(error);
    expect(response.status).toBe(503);
    const text = await response.text();
    expect(text).toContain("Retry this form");
    expect(text).not.toContain("private");
    expect(JSON.stringify(log.mock.calls)).not.toContain("private");
  } finally {
    log.mockRestore();
  }
});
