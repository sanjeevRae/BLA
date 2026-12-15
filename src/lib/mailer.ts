import "server-only";

import nodemailer, { type Transporter } from "nodemailer";

/**
 * Outbound SMTP mailer (Meena, 2026-12-15: "setup SMTP permanent and
 * secure").
 *
 * Configuration is environment-only:
 *   SMTP_HOST   (default smtp.zoho.com)
 *   SMTP_PORT   (default 465)
 *   SMTP_SECURE (default: true on port 465, otherwise STARTTLS required)
 *   SMTP_USER   mailbox login, e.g. info@chitratech.com.np
 *   SMTP_PASS   mailbox App Password (never the account password)
 *   SMTP_FROM   e.g. "BLA Logistics <info@chitratech.com.np>"
 *
 * If SMTP_USER or SMTP_PASS is missing the mailer is DISABLED:
 * sendMail returns false and never throws, so request flows (forgot
 * password) fall back to admin notification instead of crashing.
 *
 * TLS is mandatory on every path: implicit TLS on 465, or
 * requireTLS (STARTTLS, fail if the server will not upgrade) on any
 * other port. There is no plaintext fallback.
 */

export interface SendMailInput {
  to: string;
  subject: string;
  text: string;
  html?: string;
}

let transporter: Transporter | null | undefined;

function getTransporter(): Transporter | null {
  if (transporter !== undefined) return transporter;
  const user = process.env.SMTP_USER?.trim();
  const pass = process.env.SMTP_PASS;
  if (!user || !pass) {
    transporter = null;
    return transporter;
  }
  const port = Number(process.env.SMTP_PORT ?? "465") || 465;
  const secureEnv = process.env.SMTP_SECURE?.trim().toLowerCase();
  const secure =
    secureEnv === "true" ? true : secureEnv === "false" ? false : port === 465;
  transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST?.trim() || "smtp.zoho.com",
    port,
    secure,
    // On a non-implicit-TLS port, STARTTLS is required — the send
    // fails rather than ever going out in plaintext.
    requireTLS: !secure,
    auth: { user, pass },
    tls: { minVersion: "TLSv1.2" },
  });
  return transporter;
}

/** True when SMTP credentials are configured. */
export function isMailerConfigured(): boolean {
  return getTransporter() !== null;
}

/**
 * Send one email. Returns true on success, false when the mailer is
 * disabled or the send fails. Never throws and never logs credentials
 * or message content (reset links carry live tokens).
 */
export async function sendMail(input: SendMailInput): Promise<boolean> {
  const transport = getTransporter();
  if (!transport) return false;
  try {
    await transport.sendMail({
      from:
        process.env.SMTP_FROM?.trim() ||
        `BLA Logistics <${process.env.SMTP_USER?.trim()}>`,
      to: input.to,
      subject: input.subject,
      text: input.text,
      html: input.html,
    });
    return true;
  } catch (error) {
    // Log the failure class only — nodemailer errors can echo server
    // responses, and the body may contain a live reset token.
    console.error(
      "[mailer] send failed:",
      error instanceof Error ? error.name : "unknown error",
    );
    return false;
  }
}

/** Test hook: drop the cached transporter so env changes take effect. */
export function resetMailerForTests(): void {
  transporter = undefined;
}
