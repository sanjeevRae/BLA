"use server";

import { headers } from "next/headers";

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
  try {
    return await requestPasswordReset(
      { email: input.email },
      {
        ipAddress: getClientIp(headerStore),
        userAgent: headerStore.get("user-agent"),
      },
    );
  } catch {
    // Even an internal failure keeps the generic shape; the audit
    // trail and server logs carry the detail, not the response.
    return { message: PASSWORD_RESET_GENERIC_MESSAGE };
  }
}
