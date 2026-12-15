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
  initialCount,
}: {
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

  const refreshCount = useCallback(async () => {
    try {
      const res = await fetch("/api/notifications/unread-count");
      if (!res.ok) return;
      const data = (await res.json()) as { count: number };
      setCount(data.count);
    } catch {
      // chrome only — never break the shell
    }
  }, []);

  const loadItems = useCallback(async () => {
    const result = await listMyNotificationsAction({ pageSize: 10 });
    if (!result.success) {
      setAvailable(false);
      return;
    }
    setItems(result.data.items as BellItem[]);
    setCount(result.data.unreadCount);
  }, []);

  const firstPathnameRef = useRef(true);
  useEffect(() => {
    // First paint already carries the server-fetched count; only
    // refresh on subsequent navigations.
    if (firstPathnameRef.current) {
      firstPathnameRef.current = false;
      if (initialCount !== undefined) return;
    }
    let cancelled = false;
    fetch("/api/notifications/unread-count")
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { count: number } | null) => {
        if (!cancelled && data) setCount(data.count);
      })
      .catch(() => {
        // chrome only — never break the shell
      });
    return () => {
      cancelled = true;
    };
  }, [pathname, initialCount]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    listMyNotificationsAction({ pageSize: 10 })
      .then((result) => {
        if (cancelled) return;
        if (!result.success) {
          setAvailable(false);
          return;
        }
        setItems(result.data.items as BellItem[]);
        setCount(result.data.unreadCount);
      })
      .catch(() => {
        // chrome only
      });
    function onClick(event: MouseEvent) {
      if (boxRef.current && !boxRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    }
    document.addEventListener("mousedown", onClick);
    return () => {
      cancelled = true;
      document.removeEventListener("mousedown", onClick);
    };
  }, [open ]);

  if (!available && count === 0) return null;

  return (
    <div className="relative" ref={boxRef}>
      <button
        type="button"
        aria-label={count > 0 ? `Notifications, ${count} unread` : "Notifications"}
        aria-expanded={open}
        className="relative flex h-10 w-10 shrink-0 items-center justify-center rounded-full border border-border bg-card text-ink-2 shadow-card transition-colors hover:bg-surface-2 hover:text-ink"
        onClick={() => setOpen((v) => !v)}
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
          <span className="absolute -right-1 -top-1 flex min-h-5 min-w-5 items-center justify-center rounded-full bg-danger px-1 text-[10px] font-bold leading-none text-white ring-2 ring-card">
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
                void markAllNotificationsReadAction().then(() => {
                  void loadItems();
                  void refreshCount();
                });
              }}
            >
              Mark all read
            </button>
          </div>
          {items.length === 0 ? (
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
                          void markNotificationReadAction(n.id).then(() => {
                            void loadItems();
                            void refreshCount();
                          });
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
