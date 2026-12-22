"use client";

import type { ReactNode } from "react";
import { useState } from "react";
import { usePathname } from "next/navigation";
import { ConnectionNotice } from "@/components/mobile/ConnectionNotice";
import { useMobileBridge } from "@/components/mobile/MobileWorkspace";
import dynamic from "next/dynamic";
import Link from "next/link";

import type { NavGroupView, NavItemView } from "@/lib/navigation/registry";
import { NotificationsBell } from "@/components/operations/bell";
import { Breadcrumbs } from "@/components/layout/Breadcrumbs";
import { NavList } from "@/components/layout/NavList";
import { ProfileMenu } from "@/components/layout/ProfileMenu";
import {
  WarehouseSelector,
  type WarehouseOption,
} from "@/components/layout/WarehouseSelector";
import { BrandMark } from "@/components/layout/BrandMark";
import { NavIcon } from "@/components/layout/icons";

/**
 * The palette (cmdk + record search) is code-split out of the shell
 * bundle (performance audit M-P1): it loads after first paint
 * instead of shipping with every dashboard page's initial JS. The
 * header trigger below stays synchronous and dependency-free — it
 * only dispatches the palette's open event — so the header never
 * shifts while the chunk loads. The event name must match
 * OPEN_PALETTE_EVENT in CommandMenu.tsx (importing it statically
 * would pull the whole palette module back into this bundle).
 */
const CommandMenu = dynamic(
  () =>
    import("@/components/layout/CommandMenu").then((mod) => mod.CommandMenu),
  { ssr: false },
);

const OPEN_PALETTE_EVENT = "bla:open-palette";

function CommandMenuTrigger() {
  return (
    <button
      type="button"
      aria-label="Search or jump to (Ctrl K)"
      onClick={() => window.dispatchEvent(new CustomEvent(OPEN_PALETTE_EVENT))}
      className="flex h-10 w-10 items-center justify-center gap-2 rounded-lg border border-border bg-card px-0 text-[13px] text-ink-2 shadow-card transition-colors hover:border-primary sm:w-64 2xl:w-72 sm:justify-start sm:px-3"
    >
      <svg
        aria-hidden="true"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        className="h-[18px] w-[18px] shrink-0"
      >
        <circle cx="11" cy="11" r="7" />
        <path d="m20 20-3.8-3.8" />
      </svg>
      <span className="hidden min-w-0 flex-1 truncate text-left sm:inline">
        Search or jump to…
      </span>
      <kbd
        aria-hidden="true"
        className="hidden shrink-0 rounded-md border border-border bg-card px-1.5 py-0.5 text-[11px] font-medium text-ink-2 sm:inline"
      >
        Ctrl K
      </kbd>
    </button>
  );
}

export interface ShellFrameProps {
  title: string;
  dashboardHomeHref: string;
  groups: NavGroupView[];
  quickActions: NavItemView[];
  searchItems: NavItemView[];
  /** Actor userId — scopes palette recents per user (F3). */
  recentsScope: string;
  warehouses: WarehouseOption[] | null;
  selectedWarehouseId: string | null;
  canSelectAllWarehouses: boolean;
  userName: string;
  userEmail: string;
  /** Null when the actor lacks notification.read_own — the bell and
   *  the profile-menu inbox link are then not rendered at all. */
  notificationsHref: string | null;
  /** Server-fetched bell badge count; undefined = client fetches. */
  initialUnreadCount?: number;
  signOut: ReactNode;
  children: ReactNode;
}

/**
 * The shared dashboard chrome (V2 Phase 1; V4 light shell): white
 * sidebar (248px expanded / 72px icon-collapsed on desktop,
 * slide-over drawer with scrim on mobile) and a 60px white header
 * carrying breadcrumbs, the command-menu trigger, quick actions,
 * warehouse context, the notifications bell, and the profile menu.
 * All navigation data was permission-filtered server-side by
 * DashboardShell from the single registry — this component only
 * renders it.
 */
export function ShellFrame(props: ShellFrameProps) {
  const path = usePathname();
  const native = useMobileBridge();
  const home = props.dashboardHomeHref;
  const tabs: Record<string, [string, string][]> = {
    "/rider": [["tasks","Tasks"],["cod","COD"]],
    "/transport-driver": [["tasks","Tasks"],["reports","Reports"]],
    "/staff": [["inventory","Inventory"],["transfers","Transfers"]],
    "/vendor": [["bookings","Bookings"],["billing","Billing"]],
    "/customer": [["tickets","Tickets"],["billing","Billing"]],
  };
  const [collapsed, setCollapsed] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);

  const initials = props.userName
    .split(/\s+/)
    .slice(0, 2)
    .map((part) => part.charAt(0).toUpperCase())
    .join("");

  const brand = (expanded: boolean) => (
    <Link
      prefetch={false}
      href={props.dashboardHomeHref}
      className="flex min-h-[44px] items-center gap-2.5 px-3"
      aria-label="BLA Logistics — dashboard home"
    >
      <BrandMark showWordmark={expanded} tone="light" />
    </Link>
  );

  const collapseToggle = (
    <button
      type="button"
      aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
      aria-expanded={!collapsed}
      className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg text-sidebar-text hover:bg-surface-2 hover:text-ink"
      onClick={() => setCollapsed((v) => !v)}
    >
      <svg
        aria-hidden="true"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        className={`h-5 w-5 transition-transform ${collapsed ? "rotate-180" : ""}`}
      >
        <path d="m14 6-6 6 6 6" />
      </svg>
    </button>
  );

  return (
    <div className="min-h-screen bg-page lg:flex" data-portal={home} data-home={path === home}>
      {/* Desktop sidebar */}
      <aside
        className={`sticky top-0 hidden h-screen shrink-0 flex-col border-r border-border bg-sidebar text-sidebar-text lg:flex ${
          collapsed ? "w-[72px]" : "w-[248px]"
        }`}
      >
        <div className="border-b border-border py-2">{brand(!collapsed)}</div>
        <div className="flex-1 overflow-y-auto px-2 py-3">
          <NavList groups={props.groups} collapsed={collapsed} />
        </div>
        <div className="border-t border-border p-2">
          {collapsed ? (
            <div className="flex flex-col items-center gap-1">
              <span
                aria-hidden="true"
                title={props.userName}
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-primary-light text-[12px] font-semibold text-primary"
              >
                {initials || "?"}
              </span>
              {collapseToggle}
            </div>
          ) : (
            <div className="flex items-center gap-2">
              <span
                aria-hidden="true"
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-primary-light text-[12px] font-semibold text-primary"
              >
                {initials || "?"}
              </span>
              <span className="min-w-0 flex-1 leading-tight">
                <span title={props.userName} className="block truncate text-[13px] font-semibold text-ink">
                  {props.userName}
                </span>
                <span title={props.title} className="block truncate text-[11.5px] text-sidebar-text">
                  {props.title}
                </span>
              </span>
              {collapseToggle}
            </div>
          )}
        </div>
      </aside>

      {/* Mobile drawer */}
      {drawerOpen ? (
        <div className="fixed inset-0 z-50 lg:hidden">
          <button
            type="button"
            aria-label="Close navigation"
            className="absolute inset-0 h-full w-full bg-ink/40"
            onClick={() => setDrawerOpen(false)}
          />
          <div className="absolute inset-y-0 left-0 flex w-72 max-w-[85vw] flex-col bg-sidebar text-sidebar-text shadow-pop">
            <div className="flex items-center justify-between border-b border-border py-2 pr-2">
              {brand(true)}
              <button
                type="button"
                aria-label="Close navigation"
                className="flex h-11 w-11 items-center justify-center rounded-lg text-sidebar-text hover:bg-surface-2 hover:text-ink"
                onClick={() => setDrawerOpen(false)}
              >
                <svg
                  aria-hidden="true"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                  className="h-5 w-5"
                >
                  <path d="M6 6l12 12M18 6 6 18" />
                </svg>
              </button>
            </div>
            <div className="flex-1 overflow-y-auto px-2 py-3">
              <NavList groups={props.groups} onNavigate={() => setDrawerOpen(false)} />
            </div>
          </div>
        </div>
      ) : null}

      {/* Main column */}
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-40 border-b border-line bg-card">
          <div className="mh-head flex h-[60px] items-center gap-2 px-3 sm:px-4">
            {path === home && <div className="mh-welcome sm:hidden">
              <strong>Hello {props.userName}</strong>
              <span>{props.title}</span>
            </div>}
            <button
              type="button"
              aria-label="Open navigation"
              className="flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-ink hover:bg-surface-2 lg:hidden"
              onClick={() => setDrawerOpen(true)}
            >
              <svg
                aria-hidden="true"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
                className="h-5 w-5"
              >
                <path d="M4 7h16M4 12h16M4 17h16" />
              </svg>
            </button>
            {path !== home && <Link className="flex min-h-11 flex-1 items-center gap-2 text-sm font-semibold sm:hidden" prefetch={false} href={home}>
              <NavIcon name="home" /> Home
            </Link>}
            <div className="mh-crumb hidden min-w-0 flex-1 sm:block xl:hidden">
              <Breadcrumbs
                homeHref={props.dashboardHomeHref}
                homeLabel={props.title}
                items={props.searchItems}
              />
            </div>
            <CommandMenuTrigger />
            <div aria-hidden="true" className="hidden min-w-2 flex-1 xl:block" />
            {props.quickActions.length > 0 ? (
              <div className="hidden items-center gap-1.5 xl:flex">
                {props.quickActions.map((action) => (
                  <Link
                    prefetch={false}
                    key={action.id}
                    href={action.href}
                    className="flex h-10 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border border-border-control bg-card px-3.5 text-[13.5px] font-medium text-ink shadow-card transition-colors hover:bg-surface-2 2xl:px-4 2xl:text-[14px]"
                  >
                    <NavIcon name={action.icon} className="h-4 w-4" />
                    {action.label}
                  </Link>
                ))}
              </div>
            ) : null}
            {props.warehouses ? (
              <WarehouseSelector
                warehouses={props.warehouses}
                selectedId={props.selectedWarehouseId}
                canSelectAll={props.canSelectAllWarehouses}
              />
            ) : null}
            {props.notificationsHref ? (
              <NotificationsBell userId={props.recentsScope} initialCount={props.initialUnreadCount} />
            ) : null}
            <ProfileMenu
              name={props.userName}
              email={props.userEmail}
              roleLabel={props.title}
              notificationsHref={props.notificationsHref}
              signOut={props.signOut}
            />
          </div>
          <ConnectionNotice userId={props.recentsScope} />
        </header>
        {props.warehouses && (props.canSelectAllWarehouses || props.warehouses.length > 1) ? (
          <div className="flex justify-end px-4 pt-3 sm:hidden">
            <WarehouseSelector
              compact
              warehouses={props.warehouses}
              selectedId={props.selectedWarehouseId}
              canSelectAll={props.canSelectAllWarehouses}
            />
          </div>
        ) : null}
        <main className="mx-auto w-full max-w-[1450px] flex-1 px-4 py-6 sm:px-5">
          {props.children}
        </main>
      </div>

      {!native && tabs[home] && <nav aria-label="Mobile shortcuts" className="mh-tabs sm:hidden">
        <Link href={home} prefetch={false} aria-current={path === home ? "page" : undefined}>
          <NavIcon name="home"/>Home
        </Link>
        {tabs[home].map(([part, label]) => {
          const href = home + "/" + part;
          const item = props.searchItems.find(link => link.href === href);
          return item && <Link key={part} prefetch={false} href={href}
            aria-current={path === href || path?.startsWith(href + "/") ? "page" : undefined}>
            <NavIcon name={item.icon}/>{label}
          </Link>;
        })}
        <button type="button" onClick={() => setDrawerOpen(true)}><NavIcon name="sliders"/>More</button>
      </nav>}
      <CommandMenu
        items={props.searchItems}
        quickActions={props.quickActions}
        recentsScope={props.recentsScope}
      />
    </div>
  );
}
