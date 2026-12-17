"use server";

import { headers } from "next/headers";
import { after } from "next/server";

import { getClientIp } from "@/lib/auth/client-ip";
import {
  PASSWORD_RESET_GENERIC_MESSAGE,
  requestPasswordReset,
} from "@/server/services/password-reset";

/**
 * Public forgot-password request. Always returns the same generic
 * message — account existence, account status and rate limiting are
 * never revealed to the caller.
 */
export async function forgotPasswordAction(input: {
  email: string;
}): Promise<{ message: string }> {
  const headerStore = await headers();
  const meta = {
    ipAddress: getClientIp(headerStore),
    userAgent: headerStore.get("user-agent"),
  };
  // Account lookup and SMTP latency must not reveal whether the user exists.
  after(async () => {
    try {
      await requestPasswordReset(input, meta);
    } catch {
      console.error("Password reset processing failed");
    }
  });
  return { message: PASSWORD_RESET_GENERIC_MESSAGE };
}
