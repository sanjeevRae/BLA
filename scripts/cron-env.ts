/**
 * Shared env bootstrap for the cron sidecar scripts
 * (scripts/tracking-maintenance.ts, scripts/daily-ops-summary.ts).
 *
 * Two jobs, both BEFORE any module that constructs the Prisma
 * client is imported (the scripts dynamic-import the service layer
 * after calling bootstrapCronEnv — a static import would build the
 * client from the unadjusted DATABASE_URL):
 *
 *  1. Load .env.local / .env for local runs (production injects the
 *     real environment via docker-compose env_file).
 *  2. Shrink this process's connection pool. The app container and
 *     the cron sidecar share .env.production, whose DATABASE_URL is
 *     sized for the app (connection_limit 7-8, pool_timeout=20 —
 *     docs/deployment-guide.md §3). Cron runs one job at a time and
 *     needs far less: CRON_CONNECTION_LIMIT (set to 2 in
 *     docker-compose.yml) rewrites the connection_limit parameter
 *     for this process only, so cron can never starve the app of
 *     Supabase session-pooler clients (15 total). pool_timeout is
 *     defaulted to 20s when the URL does not carry one.
 *
 * The URL itself is never logged — it embeds the database password.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

function loadEnvFile(path: string): void {
  let text = "";
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return;
  }
  for (const line of text.split("\n")) {
    const match = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (match && process.env[match[1]] === undefined) {
      process.env[match[1]] = match[2]!.trim().replace(/^["']|["']$/g, "");
    }
  }
}

/**
 * Return `databaseUrl` with connection_limit replaced by `limit`
 * (and pool_timeout=20 added when absent). Pure + exported for
 * tests. An unparseable URL is returned untouched — Prisma will
 * surface its own configuration error, which names the problem
 * better than a silent rewrite would.
 */
export function withCronConnectionLimit(
  databaseUrl: string,
  limit: string,
): string {
  let url: URL;
  try {
    url = new URL(databaseUrl);
  } catch {
    return databaseUrl;
  }
  url.searchParams.set("connection_limit", limit);
  if (!url.searchParams.has("pool_timeout")) {
    url.searchParams.set("pool_timeout", "20");
  }
  return url.toString();
}

export function bootstrapCronEnv(): void {
  loadEnvFile(join(__dirname, "..", ".env.local"));
  loadEnvFile(join(__dirname, "..", ".env"));
  const databaseUrl = process.env.DATABASE_URL;
  if (databaseUrl) {
    const limit = process.env.CRON_CONNECTION_LIMIT?.trim() || "2";
    process.env.DATABASE_URL = withCronConnectionLimit(databaseUrl, limit);
  }
}
