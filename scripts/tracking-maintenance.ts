/**
 * Tracking maintenance — the production entry point for the Phase 3
 * GPS sweeps (src/server/services/tracking.ts): expire abandoned
 * tracking sessions, then prune location pings past the retention
 * window (config via loadTrackingConfig: retentionDays default 30,
 * abandonedSessionMinutes default 120, overridable through the
 * `tracking.config` SystemSetting row).
 *
 * The work itself lives in the importable
 * runTrackingMaintenance() (src/server/services/tracking-maintenance.ts);
 * this script is only env bootstrap + CLI + logging.
 *
 * Run it from cron / a scheduled job, e.g.:
 *   30 2 * * *  cd /srv/bla && npx tsx --tsconfig scripts/tsconfig.json scripts/tracking-maintenance.ts
 * (The --tsconfig flag is required: it maps the `server-only`
 * marker to scripts/server-only-stub.ts for standalone runs.)
 *
 * Flags:
 *   --dry-run   report what WOULD change, write nothing
 *
 * Output is COUNTS ONLY — sessions ended, pings and expired
 * location snapshots deleted, the config
 * values used, and the run duration. Never coordinates, never
 * driver identities. Idempotent: a second immediate run changes
 * nothing. Exits non-zero on error.
 */
import { bootstrapCronEnv } from "./cron-env";

// Env first, THEN the service layer (dynamic import below):
// bootstrapCronEnv rewrites DATABASE_URL to the cron-sized pool
// (connection_limit=2 via CRON_CONNECTION_LIMIT in
// docker-compose.yml) and the shared Prisma singleton must be
// constructed from the rewritten URL. One client for the process.
bootstrapCronEnv();

async function main(): Promise<void> {
  const dryRun = process.argv.slice(2).includes("--dry-run");
  const { prisma } = await import("@/lib/db/prisma");
  const { runTrackingMaintenance } = await import(
    "@/server/services/tracking-maintenance"
  );
  try {
    await run(dryRun, runTrackingMaintenance);
  } finally {
    await prisma.$disconnect();
  }
}

async function run(
  dryRun: boolean,
  runTrackingMaintenance: typeof import("@/server/services/tracking-maintenance").runTrackingMaintenance,
): Promise<void> {
  const result = await runTrackingMaintenance({ dryRun });
  const mode = result.dryRun ? " (dry-run)" : "";
  console.log(
    `Tracking maintenance${mode}: retentionDays=${result.retentionDays} abandonedSessionMinutes=${result.abandonedSessionMinutes}`,
  );
  console.log(
    result.dryRun
      ? `Sessions that would be ended: ${result.sessionsEnded}`
      : `Sessions ended: ${result.sessionsEnded}`,
  );
  console.log(
    result.dryRun
      ? `Pings that would be deleted: ${result.pingsDeleted}`
      : `Pings deleted: ${result.pingsDeleted}`,
  );
  console.log(
    result.dryRun
      ? `Location snapshots that would be deleted: ${result.snapshotsDeleted}`
      : `Location snapshots deleted: ${result.snapshotsDeleted}`,
  );
  console.log(`Duration: ${result.durationMs}ms`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
