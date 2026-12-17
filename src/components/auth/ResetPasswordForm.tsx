"use client";

import { useState, type FormEvent } from "react";
import Link from "next/link";

import { resetPasswordAction } from "@/app/(public)/reset-password/actions";

const inputClass =
  "w-full rounded-md border border-border-control bg-card px-3 py-2 text-[13px] text-ink outline-none focus:border-primary";
const labelClass = "mb-1 block text-[11px] font-semibold uppercase tracking-[0.14em] text-ink-2";

/**
 * Password reset redemption: the one-time token from the link plus a
 * new password. On success the action redirects to /login; every
 * existing session has been revoked by the service. MFA enrolment is
 * untouched — privileged accounts still face the TOTP challenge.
 */
export function ResetPasswordForm({ token }: { token: string }) {
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    if (newPassword !== confirmPassword) {
      setError("New password and confirmation do not match.");
      return;
    }
    setSubmitting(true);
    try {
      const result = await resetPasswordAction({ token, newPassword });
      if (result && !result.success) {
        setError(result.error);
        setSubmitting(false);
      }
      // On success the action redirects to /login.
    } catch {
      // A redirect thrown by the action surfaces as a navigation.
      setSubmitting(false);
    }
  }

  if (!token) {
    return (
      <div>
        <div
          role="alert"
          className="rounded-md border border-danger/30 bg-dangerbg px-3 py-2 text-[13px] text-danger"
        >
          This reset link is incomplete. Please request a new link.
        </div>
        <p className="mt-4 text-center text-[13px]">
          <Link href="/forgot-password" className="font-semibold text-primary hover:underline">
            Request a new reset link
          </Link>
        </p>
      </div>
    );
  }

  return (
    <form method="post" onSubmit={onSubmit} noValidate>
      <div className="mb-4">
        <label htmlFor="new-password" className={labelClass}>
          New password (min. 10 characters)
        </label>
        <input
          id="new-password"
          type="password"
          autoComplete="new-password"
          required
          value={newPassword}
          onChange={(e) => setNewPassword(e.target.value)}
          className={inputClass}
        />
      </div>
      <div className="mb-5">
        <label htmlFor="confirm-password" className={labelClass}>
          Confirm new password
        </label>
        <input
          id="confirm-password"
          type="password"
          autoComplete="new-password"
          required
          value={confirmPassword}
          onChange={(e) => setConfirmPassword(e.target.value)}
          className={inputClass}
        />
      </div>
      {error !== null && (
        <div
          role="alert"
          className="mb-4 rounded-md border border-danger/30 bg-dangerbg px-3 py-2 text-[13px] text-danger"
        >
          {error}
        </div>
      )}
      <button
        type="submit"
        disabled={submitting}
        className="w-full rounded-md bg-primary px-3 py-2 text-[13px] font-semibold text-white disabled:opacity-60"
      >
        {submitting ? "Saving…" : "Set new password"}
      </button>
      <p className="mt-4 text-center text-[13px]">
        <Link href="/forgot-password" className="font-semibold text-primary hover:underline">
          Request a new reset link
        </Link>
      </p>
    </form>
  );
}
