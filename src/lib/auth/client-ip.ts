/**
 * Client IP derivation for login throttling and audit records.
 *
 * The IP is read from the header named by the TRUSTED_IP_HEADER env var
 * (default `x-forwarded-for`), falling back to `x-real-ip`.
 *
 * For `x-forwarded-for` the LAST entry is used (M-S1): each proxy
 * APPENDS the peer it received the request from, so the last entry is
 * the one appended by the nearest trusted proxy, while earlier entries
 * are client-supplied and spoofable (a client can prepend a victim's
 * IP to burn their per-IP throttle budget or poison forensics).
 *
 * TRUST ASSUMPTION: a forwarding header is only meaningful when the
 * deployment sits behind a proxy/platform that appends/overwrites it
 * with the real peer address (Vercel does this for `x-forwarded-for`).
 * On any other topology the value is client-spoofable and must be
 * treated as untrusted input — it keys the per-IP login throttle and
 * lands in LoginAttempt/AuditLog forensics, so a deployment that
 * cannot guarantee the header must not rely on either. See
 * docs/deployment-guide.md.
 */

interface HeaderReader {
  get(name: string): string | null;
}

export function getClientIp(headers: HeaderReader): string | null {
  const trustedHeader =
    process.env.TRUSTED_IP_HEADER?.trim().toLowerCase() || "x-forwarded-for";

  const trustedValue = headers.get(trustedHeader);
  if (trustedValue) {
    const entries = trustedValue
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean);
    // x-forwarded-for: last (proxy-appended) entry; single-value
    // trusted headers (e.g. cf-connecting-ip): the value itself.
    const picked =
      trustedHeader === "x-forwarded-for" ? entries[entries.length - 1] : entries[0];
    if (picked) return picked;
  }

  if (trustedHeader !== "x-real-ip") {
    const realIp = headers.get("x-real-ip")?.trim();
    if (realIp) return realIp;
  }

  return null;
}
