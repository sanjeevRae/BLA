"use client";

import { useState, type FormEvent } from "react";
import Link from "next/link";

import { forgotPasswordAction } from "@/app/(public)/forgot-password/actions";

const inputClass =
  "w-full rounded-md border border-border-control bg-card px-3 py-2 text-[13px] text-ink outline-none focus:border-primary";
const labelClass = "mb-1 block text-[11px] font-semibold uppercase tracking-[0.14em] text-ink-2";

/**
 * Forgot-password request. The response is always the same generic
 * message whether or not the account exists (no enumeration); the
 * reset link itself is emailed to the user, or delivered to an
 * administrator as fallback when email is unavailable.
 */
export function ForgotPasswordForm() {
  const [email, setEmail] = useState("");
  const [message, setMessage] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSubmitting(true);
    try {
      const result = await forgotPasswordAction({ email });
      setMessage(result.message);
    } catch {
      setMessage(
        "If an account exists for that email, a reset link has been sent. Please check your email, or ask your administrator if it does not arrive.",
      );
    } finally {
      setSubmitting(false);
    }
  }

  if (message !== null) {
    return (
      <div>
        <div
          role="status"
          className="rounded-md border border-border bg-primary-light px-3 py-2 text-[13px] text-ink"
        >
          {message}
        </div>
        <p className="mt-4 text-center text-[13px]">
          <Link href="/login" className="font-semibold text-primary hover:underline">
            Back to sign in
          </Link>
        </p>
      </div>
    );
  }

  return (
    <form onSubmit={onSubmit} noValidate>
      <div className="mb-5">
        <label htmlFor="email" className={labelClass}>
          Email
        </label>
        <input
          id="email"
          name="email"
          type="email"
          autoComplete="email"
          required
          value={email}
          onChange={(event) => setEmail(event.target.value)}
          className={inputClass}
          placeholder="you@company.com"
        />
      </div>
      <button
        type="submit"
        disabled={submitting}
        className="w-full rounded-md bg-primary px-3 py-2 text-[13px] font-semibold text-white disabled:opacity-60"
      >
        {submitting ? "Sending…" : "Send reset link"}
      </button>
      <p className="mt-4 text-center text-[13px]">
        <Link href="/login" className="font-semibold text-primary hover:underline">
          Back to sign in
        </Link>
      </p>
    </form>
  );
}
