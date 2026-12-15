"use client";

import { useEffect, useRef } from "react";

/**
 * Live Operations polling scheduler (speed round 2).
 *
 * - Polls every `baseIntervalMs` ONLY while the document is visible;
 *   hidden tabs pause entirely and refresh immediately on return.
 * - ±10% jitter so many operators' browsers do not hit the API in
 *   lockstep.
 * - Exponential backoff on failure: interval doubles per consecutive
 *   failure, capped at 60s; a success resets to the base interval.
 * - Never overlaps: the next poll is scheduled only after the
 *   current one settles (the caller's own in-flight guard and the
 *   fetch timeout/retry in fetch-list.ts remain in force).
 *
 * `refresh` must resolve true on success, false on failure.
 */
export function useLivePolling(
  refresh: () => Promise<boolean>,
  baseIntervalMs: number,
): void {
  const refreshRef = useRef(refresh);
  useEffect(() => {
    refreshRef.current = refresh;
  }, [refresh]);

  useEffect(() => {
    let failures = 0;
    let timer: number | null = null;
    let cancelled = false;

    const runRefresh = async (): Promise<void> => {
      try {
        const ok = await refreshRef.current();
        failures = ok ? 0 : failures + 1;
      } catch {
        failures += 1;
      }
    };

    const schedule = (): void => {
      if (cancelled) return;
      if (timer !== null) window.clearTimeout(timer);
      const backoff = Math.min(
        60_000,
        baseIntervalMs * 2 ** Math.min(failures, 4),
      );
      const jitter = backoff * (0.9 + Math.random() * 0.2);
      timer = window.setTimeout(() => {
        if (document.visibilityState !== "visible") {
          schedule();
          return;
        }
        void runRefresh().finally(schedule);
      }, jitter);
    };

    const onVisibility = (): void => {
      if (document.visibilityState === "visible") {
        failures = 0;
        void runRefresh().finally(schedule);
      }
    };

    schedule();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      cancelled = true;
      if (timer !== null) window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [baseIntervalMs]);
}
