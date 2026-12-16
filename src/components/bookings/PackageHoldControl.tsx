"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";

import {
  placePackageHoldAction,
  releasePackageHoldAction,
} from "@/server/actions/bookings";
import {
  ErrorBox,
  inputClass,
  labelClass,
  subtleButtonClass,
} from "@/components/warehouses/ui";

/**
 * Package hold control (package.hold). Rendered only for holders of
 * the permission; the service re-checks permission, warehouse scope,
 * exception state and lifecycle state, and requires a reason that is
 * written to the audit log and the package history.
 */
export function PackageHoldControl({
  orderId,
  packageId,
  trackingId,
  exceptionStatus,
  operationalStatus,
}: {
  orderId: string;
  packageId: string;
  trackingId: string;
  exceptionStatus: string;
  operationalStatus: string;
}) {
  const router = useRouter();
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const onHold = exceptionStatus === "ON_HOLD";
  const blockedByException = !onHold && exceptionStatus !== "NONE";

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    setNotice(null);
    const result = onHold
      ? await releasePackageHoldAction(orderId, packageId, reason)
      : await placePackageHoldAction(orderId, packageId, reason);
    setBusy(false);
    if (!result.success) {
      setError(result.error);
      return;
    }
    setReason("");
    setNotice(
      onHold
        ? `${trackingId} hold released. It can be dispatched or assigned again.`
        : `${trackingId} is on hold. It cannot be added to a transfer or assigned for delivery until released.`,
    );
    router.refresh();
  }

  if (blockedByException) {
    return (
      <p className="text-[13px] text-ink-2">
        Hold unavailable: this package has an active {exceptionStatus.replaceAll("_", " ")}{" "}
        exception. Resolve that first.
      </p>
    );
  }

  return (
    <form onSubmit={onSubmit} className="flex flex-wrap items-end gap-3">
      <div className="min-w-[220px] flex-1">
        <label htmlFor={`hold-reason-${packageId}`} className={labelClass}>
          {onHold ? "Release reason" : "Hold reason"} · {trackingId} ({operationalStatus.replaceAll("_", " ")})
        </label>
        <input
          id={`hold-reason-${packageId}`}
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          className={inputClass}
          placeholder={onHold ? "Why is the hold being released?" : "Why must this parcel not move?"}
          required
          minLength={3}
          maxLength={500}
        />
      </div>
      <button type="submit" disabled={busy} className={subtleButtonClass}>
        {busy ? "Saving…" : onHold ? "Release hold" : "Place hold"}
      </button>
      {notice ? <p className="w-full text-[13px] text-ink">{notice}</p> : null}
      {error ? (
        <div className="w-full">
          <ErrorBox message={error} />
        </div>
      ) : null}
    </form>
  );
}
