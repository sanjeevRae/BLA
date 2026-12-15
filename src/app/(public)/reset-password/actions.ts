"use server";

import { headers } from "next/headers";
import { redirect } from "next/navigation";

import { getClientIp } from "@/lib/auth/client-ip";
import { DomainValidationError } from "@/lib/errors";
import { resetPassword } from "@/server/services/password-reset";
import type { ActionResult } from "@/server/actions/warehouses";

/**
 * Public reset redemption: the one-time token is the credential. On
 * success every session has been revoked and the user signs in fresh
 * at /login (MFA challenge still applies to privileged accounts).
 */
export async function resetPasswordAction(input: {
  token: string;
  newPassword: string;
}): Promise<ActionResult<never>> {
  try {
    const headerStore = await headers();
    await resetPassword(input, {
      ipAddress: getClientIp(headerStore),
      userAgent: headerStore.get("user-agent"),
    });
  } catch (error) {
    if (error instanceof DomainValidationError) {
      return { success: false, error: error.message };
    }
    throw error;
  }
  redirect("/login?reset=1");
}
