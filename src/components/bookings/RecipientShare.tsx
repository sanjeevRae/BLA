"use client";

import { useSyncExternalStore } from "react";

import { normalizePhone } from "@/lib/bookings/phone";

/**
 * Recipient tracking share (OTP door flow).
 *
 * The delivery code is NEVER part of this message and is never shown
 * to the rider, vendor, or staff: the recipient reads it themselves
 * on the phone-verified tracking page once the parcel is out for
 * delivery, and shares it with the rider only at the door. This
 * component only shares the public tracking link plus those
 * instructions, through a free wa.me deep link (no SMS provider —
 * see docs/delivery-otp-and-sms.md).
 */

export function trackingUrlFor(baseUrl: string, trackingId: string): string {
  const base = baseUrl.replace(/\/+$/, "");
  return `${base}/track/${encodeURIComponent(trackingId)}`;
}

export function recipientShareMessage(args: {
  recipientName: string;
  trackingId: string;
  trackingUrl: string;
}): string {
  return [
    `Hello ${args.recipientName}, your BLA parcel ${args.trackingId} is on its way.`,
    `Track it here: ${args.trackingUrl}`,
    "When the parcel is out for delivery, open that link and enter your phone number to see your 6-digit delivery code.",
    "Give the code to the rider only when your parcel is at your door. Do not share it before that, and never share it by phone or message.",
  ].join("\n");
}

export function whatsAppShareHref(args: {
  recipientPhone: string;
  message: string;
}): string | null {
  const phone = normalizePhone(args.recipientPhone);
  if (phone.length < 10) return null;
  return `https://wa.me/${phone}?text=${encodeURIComponent(args.message)}`;
}

export function RecipientShare({
  recipientName,
  recipientPhone,
  trackingId,
  baseUrl,
}: {
  recipientName: string;
  recipientPhone: string;
  trackingId: string;
  /** Public base URL (AUTH_URL); falls back to the current origin. */
  baseUrl: string;
}) {
  const origin = useSyncExternalStore(
    () => () => {},
    () => window.location.origin,
    () => "",
  );
  const trackingUrl = trackingUrlFor(baseUrl || origin, trackingId);
  const href = whatsAppShareHref({
    recipientPhone,
    message: recipientShareMessage({ recipientName, trackingId, trackingUrl }),
  });
  if (!href) return null;
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      className="inline-flex min-h-[36px] items-center rounded-lg border border-border-control bg-card px-3 py-1.5 text-[12px] font-semibold text-ink shadow-card transition-colors hover:bg-surface-2"
    >
      WhatsApp tracking link to recipient
    </a>
  );
}
