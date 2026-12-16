/**
 * Daily operations summary — the replacement for the retired legacy
 * `daily-report` GitHub Actions workflow (deleted with the old
 * backend in Phase 10 slice 1).
 *
 * Composes the Phase 9 daily report (src/server/services/reports.ts
 * getDailyReport — the same figures the dashboard shows, computed
 * from the real tables) into one IN_APP Notification per ADMIN /
 * SUPER_ADMIN user. Idempotent per day: the dedupe key
 * `ops-daily:<date>:<userId>:IN_APP` makes re-runs no-ops
 * (createNotificationInTx uses skipDuplicates).
 *
 * Run it from cron / a scheduled job once a day, e.g.:
 *   15 18 * * *  cd /srv/bla && npx tsx scripts/daily-ops-summary.ts
 *
 * Flags:
 *   --date YYYY-MM-DD   Kathmandu calendar day to summarise
 *                       (default: today in Asia/Kathmandu)
 *   --dry-run           print the composed summary, write nothing
 *
 * The report is computed as a system actor built from the first
 * ACTIVE SUPER_ADMIN account (the report service is scope-checked;
 * a super admin's company-wide scope is the only correct vantage
 * for a company summary). If no super admin exists yet, the script
 * exits non-zero with that message — it never fabricates figures.
 */
import type { ActorContext } from "@/lib/auth/actor";
import {
  ROLE_PERMISSIONS,
  landingPathForRoles,
  primaryRoleFor,
  type RoleCode,
} from "@/lib/permissions/catalog";

import { bootstrapCronEnv } from "./cron-env";

// Env first, THEN the service layer: bootstrapCronEnv rewrites
// DATABASE_URL to the cron-sized pool (connection_limit=2 via
// CRON_CONNECTION_LIMIT in docker-compose.yml), and the shared
// Prisma singleton (src/lib/db/prisma.ts) must be constructed from
// the rewritten URL. The service modules are therefore loaded with
// dynamic import() inside main() — a static import would build the
// client before the rewrite. This script previously constructed
// its OWN PrismaClient on top of the singleton the report service
// uses: two clients, two pools, up to 2x the app-sized limit from
// one cron process. Now there is exactly one client.
bootstrapCronEnv();

function kathmanduToday(): string {
  // en-CA yields YYYY-MM-DD.
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kathmandu" }).format(new Date());
}

function formatNpr(paisa: string): string {
  const value = Number(BigInt(paisa)) / 100;
  return `NPR ${value.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

type PrismaSingleton = typeof import("@/lib/db/prisma").prisma;

async function systemActor(prisma: PrismaSingleton): Promise<ActorContext> {
  const sa = await prisma.user.findFirst({
    where: { status: "ACTIVE", roles: { some: { role: { code: "SUPER_ADMIN" } } } },
    orderBy: { createdAt: "asc" },
    select: { id: true, email: true, fullName: true },
  });
  if (!sa) {
    throw new Error(
      "No ACTIVE SUPER_ADMIN account exists — the daily summary needs one to compute the company-wide report.",
    );
  }
  const roles: RoleCode[] = ["SUPER_ADMIN"];
  return {
    userId: sa.id,
    email: sa.email,
    fullName: sa.fullName,
    status: "ACTIVE",
    mustChangePassword: false,
    mfaEnrolled: true,
    mfaEnrolmentRequired: false,
    mfaPending: false,
    roles,
    primaryRole: primaryRoleFor(roles),
    permissions: new Set(ROLE_PERMISSIONS.SUPER_ADMIN),
    warehouseIds: [],
    membershipRoles: [],
    vendorId: null,
    vendorRole: null,
    driverId: null,
    customerId: null,
    landingPath: landingPathForRoles(roles),
  };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run");
  const dateFlag = args.indexOf("--date");
  const date = dateFlag >= 0 ? args[dateFlag + 1]! : kathmanduToday();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new Error(`--date must be YYYY-MM-DD, got: ${date}`);
  }

  const { prisma } = await import("@/lib/db/prisma");
  try {
    return await run(prisma, date, dryRun);
  } finally {
    await prisma.$disconnect();
  }
}

async function run(
  prisma: PrismaSingleton,
  date: string,
  dryRun: boolean,
): Promise<void> {
  const { notifyUsersInTx, userIdsWithRoles } = await import(
    "@/server/services/notifications"
  );
  const { getDailyReport } = await import("@/server/services/reports");
  const actor = await systemActor(prisma);
  const report = await getDailyReport(actor, { from: date, to: date });

  const lines = [
    `Bookings: ${report.bookings}`,
    `Packages received: ${report.packagesReceived}`,
    `Transfers dispatched: ${report.transfersDispatched} (${report.packagesDispatched} packages)`,
    `Delivered: ${report.delivered}`,
    `Failed delivery attempts: ${report.failedAttempts}`,
    `Returns requested: ${report.returnsRequested}`,
    `COD collected: ${formatNpr(report.codCollectedPaisa)}`,
    ...(report.invoicedTotalPaisa !== null
      ? [`Invoiced: ${formatNpr(report.invoicedTotalPaisa)}`]
      : []),
  ];
  const title = `Daily operations — ${date}`;
  const body = lines.join("\n");

  if (dryRun) {
    console.log(`[dry-run] ${title}\n${body}`);
    return;
  }

  const recipients = await userIdsWithRoles(prisma, ["ADMIN", "SUPER_ADMIN"]);
  if (recipients.length === 0) {
    console.log("No ADMIN/SUPER_ADMIN recipients — nothing to send.");
    return;
  }
  const created = await notifyUsersInTx(prisma, recipients, {
    category: "DAILY_OPS_SUMMARY",
    title,
    body,
    entityType: "DailyReport",
    entityId: null,
    payload: { ...report },
    dedupeKey: `ops-daily:${date}`,
    channels: ["IN_APP"],
  });
  console.log(
    `Daily ops summary for ${date}: ${created} notification(s) created for ${recipients.length} admin recipient(s).`,
  );
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
