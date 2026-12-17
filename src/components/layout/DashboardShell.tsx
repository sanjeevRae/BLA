import type { ReactNode } from "react";

import { MobileWorkspace } from "@/components/mobile/MobileWorkspace";
import { VENDOR_BOOKING_ROLES } from "@/lib/bookings/domain";
import { ROLES } from "@/lib/permissions/catalog";
import type { ActorContext } from "@/lib/auth/actor";
import {
  ROLE_TO_DASHBOARD,
  groupNavItems,
  toNavGroupViews,
  visibleNavItems,
  visibleQuickActions,
  type DashboardId,
  type NavItemView,
} from "@/lib/navigation/registry";
import { getRequestedWarehouseScope } from "@/lib/navigation/scope";
import { listWarehouseOptions } from "@/server/services/warehouses";
import { getMyUnreadCount } from "@/server/services/notifications";
import { SignOutButton } from "@/components/layout/SignOutButton";
import { ShellFrame } from "@/components/layout/ShellFrame";
import type { WarehouseOption } from "@/components/layout/WarehouseSelector";

/**
 * The shared dashboard shell (V2 Phase 1, audit defect H-1).
 *
 * Server component: it derives everything the chrome renders from
 * the signed-in actor and the single navigation registry
 * (src/lib/navigation/registry.ts) — sidebar groups, quick actions,
 * and search index are all permission-filtered here, so a user only
 * ever sees links their permissions entitle them to. That filtering
 * is UX only; every page and service behind those links keeps its
 * own server-side enforcement.
 *
 * Warehouse context: actors with global warehouse read, or membership
 * of more than one warehouse, get the top-bar selector. The stored
 * choice is a requested scope (see lib/navigation/scope.ts) and is
 * re-validated against the actor's scope on every render.
 */
export async function DashboardShell({
  actor,
  title,
  dashboard,
  children,
}: {
  actor: ActorContext;
  title: string;
  dashboard: DashboardId;
  children: ReactNode;
}) {
  const canBook = dashboard !== "vendor" || VENDOR_BOOKING_ROLES.includes(actor.vendorRole ?? "");
  const items = visibleNavItems(actor.permissions, dashboard).filter(
    (item) => canBook || item.href !== "/vendor/bookings/new",
  );
  const groups = toNavGroupViews(groupNavItems(items));
  const toView = (item: (typeof items)[number]): NavItemView => ({
    id: item.id,
    label: item.label,
    href: item.href,
    icon: item.icon,
  });
  const searchItems = items.map(toView);
  const quickActions = visibleQuickActions(actor.permissions, dashboard)
    .filter((item) => items.includes(item))
    .map(toView);

  let warehouses: WarehouseOption[] | null = null;
  let selectedWarehouseId: string | null = null;
  const canSelectAllWarehouses = actor.permissions.has("warehouse.read_all");
  const showBell = actor.permissions.has("notification.read_own");
  // Perf (round 5): warehouse options, requested scope and the bell
  // unread count resolve in ONE parallel wave after actor
  // resolution — previously the bell paid a separate client fetch
  // (full actor resolution again) after first paint.
  const [warehouseResult, unreadResult] = await Promise.allSettled([
    canSelectAllWarehouses || actor.warehouseIds.length > 1
      ? Promise.all([listWarehouseOptions(actor), getRequestedWarehouseScope()])
      : Promise.resolve(null),
    showBell ? getMyUnreadCount(actor) : Promise.resolve(null),
  ]);
  if (warehouseResult.status === "fulfilled" && warehouseResult.value) {
    const [rows, requested] = warehouseResult.value;
    warehouses = rows;
    selectedWarehouseId =
      requested && warehouses.some((w) => w.id === requested) ? requested : null;
  }
  // Chrome only — failures never break the shell.
  const initialUnreadCount =
    unreadResult.status === "fulfilled" && unreadResult.value
      ? unreadResult.value.count
      : undefined;

  return (
    <ShellFrame
      title={title}
      dashboardHomeHref={`/${dashboard}`}
      groups={groups}
      quickActions={quickActions}
      searchItems={searchItems}
      recentsScope={actor.userId}
      warehouses={warehouses}
      selectedWarehouseId={selectedWarehouseId}
      canSelectAllWarehouses={canSelectAllWarehouses}
      userName={actor.fullName}
      userEmail={actor.email}
      notificationsHref={showBell ? `/${dashboard}/notifications` : null}
      initialUnreadCount={initialUnreadCount}
      signOut={<SignOutButton />}
    >
      <MobileWorkspace
        title={title}
        home={`/${dashboard}`}
        links={items.map(({ label, href }) => ({ label, href }))}
        workspaces={ROLES.filter(({ code }) => actor.roles.includes(code)).map(({ code, name }) => ({
          label: name,
          href: `/${ROLE_TO_DASHBOARD[code]}`,
        }))}
      />
      {children}
    </ShellFrame>
  );
}
