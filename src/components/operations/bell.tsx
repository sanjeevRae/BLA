"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";

import {
  listMyNotificationsAction,
  markAllNotificationsReadAction,
  markNotificationReadAction,
} from "@/server/actions/operations";

interface BellItem {
  id: string;
  title: string;
  body: string;
  category: string;
  readAt: string | null;
  createdAt: string;
}

/**
 * Notifications bell for the dashboard shells: unread badge +
 * dropdown with the caller's latest in-app notifications. All data
 * comes from the caller's own notification rows (the service scopes
 * by user) — recipient-addressed rows never appear here.
 */
export function NotificationsBell({
  initialCount, userId,
}: {
  userId?: string;
  /** Server-fetched unread count (shell renders it in parallel with
   *  warehouse options) — avoids a client round trip on first paint. */
  initialCount?: number;
} = {}) {
  const pathname = usePathname();
  const [count, setCount] = useState(initialCount ?? 0);
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<BellItem[]>([]);
  const [available, setAvailable] = useState(true);
  const boxRef = useRef<HTMLDivElement>(null);

  const basePath = pathname?.split("/").slice(0, 2).join("/") || "/admin";

  const revision = useRef(0);
  const pending = useRef<AbortController | null>(null);

  const loadItems = useCallback(async () => {
    const ticket = ++revision.current;
    const result = await listMyNotificationsAction({ pageSize: 10 });
    if (ticket !== revision.current) return;
    if (!result.success) {
      setAvailable(false);
      return;
    }
    setAvailable(true);
    setItems(result.data.items as BellItem[]);
    setCount(result.data.unreadCount);
  }, []);

  const firstPathnameRef = useRef(true);
  useEffect(() => {
    // Only poll a visible signed-in workspace. No setInterval backlog during
    // a slow request. Navigation, opening the bell and unmount cancel reads.
    if (open) return;
    let timer: number;
    let stopped = false;
    let failures = 0;
    function schedule() {
      window.clearTimeout(timer);
      if (!stopped && !document.hidden && navigator.onLine) {
        timer = window.setTimeout(refresh, Math.min(240_000, 60_000 * 2 ** failures));
      }
    }
    async function refresh() {
      if (stopped || document.hidden || !navigator.onLine || pending.current) return;
      if (document.documentElement.dataset.blaInterrupted) return schedule();
      const controller = new AbortController();
      pending.current = controller;
      const ticket = ++revision.current;
      const timeout = window.setTimeout(() => controller.abort(), 12_000);
      try {
        const response = await fetch("/api/notifications/unread-count", {
          cache: "no-store", signal: controller.signal,
          headers: userId ? { "X-BLA-Viewer": userId } : {},
        });
        if (!response.ok) throw new Error("Unavailable");
        const data = await response.json();
        if (!stopped && revision.current === ticket && Number.isSafeInteger(data.count)) setCount(data.count);
        failures = 0;
      } catch {
        failures++;
      } finally {
        window.clearTimeout(timeout);
        if (pending.current === controller) pending.current = null;
        schedule();
      }
    }
    function visible() {
      if (document.hidden || !navigator.onLine) {
        window.clearTimeout(timer);
        pending.current?.abort();
      } else void refresh();
    }
    if (firstPathnameRef.current && initialCount !== undefined) schedule();
    else void refresh();
    firstPathnameRef.current = false;
    window.addEventListener("online", visible);
    window.addEventListener("offline", visible);
    document.addEventListener("visibilitychange", visible);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      pending.current?.abort();
      pending.current = null;
      window.removeEventListener("online", visible);
      window.removeEventListener("offline", visible);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [pathname, initialCount, open, userId]);

  useEffect(() => {
    if (!open) return;
    function onClick(event: MouseEvent) {
      if (boxRef.current && !boxRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    }
    document.addEventListener("mousedown", onClick);
    return () => {
      document.removeEventListener("mousedown", onClick);
    };
  }, [open]);

  return (
    <div className="relative" ref={boxRef}>
      <button
        type="button"
        aria-label={count > 0 ? `Notifications, ${count} unread` : "Notifications"}
        aria-expanded={open}
        className="relative flex h-10 w-10 shrink-0 items-center justify-center rounded-full border border-border bg-card text-ink-2 shadow-card transition-colors hover:bg-surface-2 hover:text-ink"
        onClick={() => {
          if (!open) void loadItems().catch(() => setAvailable(false));
          setOpen(!open);
        }}
      >
        <svg
          aria-hidden="true"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
          className="h-5 w-5"
        >
          <path d="M18 8a6 6 0 0 0-12 0c0 7-3 8-3 8h18s-3-1-3-8" />
          <path d="M13.7 20a2 2 0 0 1-3.4 0" />
        </svg>
        {count > 0 ? (
          <span aria-live="polite" className="absolute -right-1 -top-1 flex min-h-5 min-w-5 items-center justify-center rounded-full bg-danger px-1 text-[10px] font-bold leading-none text-white ring-2 ring-card">
            {count > 99 ? "99+" : count}
          </span>
        ) : null}
      </button>
      {open ? (
        <div className="absolute right-0 z-50 mt-2 w-[min(360px,calc(100vw-2rem))] overflow-hidden rounded-2xl border border-border bg-card shadow-pop">
          <div className="flex items-center justify-between border-b border-line px-3 py-2">
            <span className="text-[13px] font-semibold text-ink">Notifications</span>
            <button
              type="button"
              className="text-[12px] font-medium text-slate2 underline"
              onClick={() => {
                void markAllNotificationsReadAction().then(loadItems).catch(() => setAvailable(false));
              }}
            >
              Mark all read
            </button>
          </div>
          {!available ? (
            <p role="alert" className="px-3 py-4 text-sm">Inbox unavailable. Reopen to retry.</p>
          ) : items.length === 0 ? (
            <p className="px-3 py-4 text-[13px] text-slate2">No notifications.</p>
          ) : (
            <ul className="max-h-[380px] overflow-y-auto">
              {items.map((n) => (
                <li key={n.id} className="border-b border-line/60 px-3 py-2">
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <div className="text-[13px] font-semibold text-ink">
                        {n.title}
                        {!n.readAt ? (
                          <span className="ml-2 text-[10px] font-bold text-red">NEW</span>
                        ) : null}
                      </div>
                      <p className="text-[12px] leading-snug text-slate2">{n.body}</p>
                      <div className="text-[11px] text-faint">
                        {n.category} · {new Date(n.createdAt).toLocaleString()}
                      </div>
                    </div>
                    {!n.readAt ? (
                      <button
                        type="button"
                        className="shrink-0 text-[12px] font-medium text-slate2 underline"
                        onClick={() => {
                          void markNotificationReadAction(n.id).then(loadItems).catch(() => setAvailable(false));
                        }}
                      >
                        Read
                      </button>
                    ) : null}
                  </div>
                </li>
              ))}
            </ul>
          )}
          <div className="px-3 py-2">
            <Link
              className="text-[12px] font-medium text-slate2 underline"
              href={`${basePath}/notifications`}
              onClick={() => setOpen(false)}
            >
              Open the full inbox &amp; preferences
            </Link>
          </div>
        </div>
      ) : null}
    </div>
  );
}
