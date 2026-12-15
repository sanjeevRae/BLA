"use client";

import Link from "next/link";

// prefetch={false} on every shell link (speed round 4): with ~15
// nav items, Next prefetched every section on dashboard load; each
// prefetch is a full server render against a far-away database and
// the storm saturated connection_limit=10, starving the page the
// user actually clicked. Navigation still shows the instant
// loading.tsx skeleton.
import { usePathname } from "next/navigation";

import type { NavGroupView } from "@/lib/navigation/registry";
import { NavIcon } from "@/components/layout/icons";

/**
 * The grouped, permission-filtered navigation list (V2 Phase 1;
 * V4 light-sidebar skin). Rendered by both the desktop sidebar
 * (expanded or icon-collapsed) and the mobile drawer — one
 * component, so the two can never drift. Active state follows the
 * longest registry href that prefixes the current path; the
 * dashboard home item is active only on exact match.
 *
 * Skin (Meena's reference): white sidebar, slate labels, group
 * labels in sidebar-label uppercase, hover = surface-2 wash,
 * active = primary text on primary-light pill with a trailing
 * indicator dot and a 3px primary bar on the sidebar edge.
 */
export function NavList({
  groups,
  collapsed = false,
  onNavigate,
}: {
  groups: NavGroupView[];
  collapsed?: boolean;
  onNavigate?: () => void;
}) {
  const pathname = usePathname() ?? "";

  const allHrefs = groups.flatMap((group) => group.items.map((item) => item.href));
  const activeHref = allHrefs
    .filter((href) => pathname === href || pathname.startsWith(`${href}/`))
    .sort((a, b) => b.length - a.length)[0];

  return (
    <nav aria-label="Dashboard" className="flex flex-col gap-5">
      {groups.map((group) => (
        <div key={group.id}>
          {collapsed ? (
            <div aria-hidden="true" className="mx-3 border-t border-border" />
          ) : (
            <div className="px-3 pb-1.5 text-[11.5px] font-semibold uppercase tracking-[0.14em] text-sidebar-label">
              {group.label}
            </div>
          )}
          <ul className="flex flex-col gap-0.5">
            {group.items.map((item) => {
              const active = item.href === activeHref;
              return (
                <li key={item.id}>
                  <Link
                    prefetch={false}
                    href={item.href}
                    onClick={onNavigate}
                    aria-current={active ? "page" : undefined}
                    title={collapsed ? item.label : undefined}
                    aria-label={collapsed ? item.label : undefined}
                    className={`relative flex h-9 items-center gap-2.5 rounded-lg px-3 text-[14px] font-medium ${
                      collapsed ? "justify-center px-0" : ""
                    } ${
                      active
                        ? "bg-primary-light font-semibold text-primary"
                        : "text-sidebar-text hover:bg-surface-2 hover:text-ink"
                    }`}
                  >
                    {active ? (
                      <span
                        aria-hidden="true"
                        className="absolute -left-2 top-1/2 h-5 w-[3px] -translate-y-1/2 rounded-full bg-primary"
                      />
                    ) : null}
                    <NavIcon name={item.icon} className="h-[18px] w-[18px] shrink-0" />
                    {collapsed ? null : <span className="truncate">{item.label}</span>}
                    {active && !collapsed ? (
                      <span
                        aria-hidden="true"
                        className="ml-auto h-1.5 w-1.5 shrink-0 rounded-full bg-primary"
                      />
                    ) : null}
                  </Link>
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </nav>
  );
}
