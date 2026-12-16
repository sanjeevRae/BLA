# BLA — Deployment Guide

*Final state, Phase 10 (2026-11-16). This guide supersedes the
Phase 0 draft: the rebuild is complete, the legacy code is removed
from the repository, and what remains is the production runbook.*

## 1. What is being deployed

One application: the Next.js (App Router, TypeScript) app in this
repository — admin dashboard, vendor portal, rider and customer
surfaces, public tracking, and the API, in a single deployable. It
replaced the FastAPI backend, the Vite admin dashboard, and the
static customer/driver/vendor pages (all removed in Phase 10
slice 1; history preserved under the `pre-rebuild-checkpoint` tag).

The database is the existing **Supabase PostgreSQL** project. The
new schema lives in the dedicated **`app` schema**; the legacy
`public` schema (33 tables) is **untouched** by the rebuild and
remains the rollback data source until decommissioning (§6).

## 2. Hosting

**Primary: Vercel.** Zero-config Next.js builds, per-PR previews,
instant rollback to a previous deployment. The database stays on
Supabase; Vercel runs only the application tier, so `DATABASE_URL`
must be the Supabase **connection pooler** URL (serverless functions
open many short-lived connections). Vercel's free tier suffices for
staging; production will likely need Pro — a paid upgrade requires
Meena's approval first.

**Alternative: self-hosted Node** — `next build && next start`
behind a reverse proxy (Caddy/Nginx) or Docker standalone output.
Everything below applies unchanged except Vercel-specific notes;
you own process supervision, TLS and log retention.

## 3. Environment variables

Authoritative list: `.env.example` in the repo root. Values are set
in the hosting platform's dashboard and in a gitignored local
`.env` — **never committed**. The running application reads exactly
these:

| Variable | Required | Purpose |
|---|---|---|
| `DATABASE_URL` | ✅ | PostgreSQL connection for Prisma at runtime — the Supabase **pooler** URL in production |
| `AUTH_SECRET` | ✅ | Auth.js session encryption/signing secret (`openssl rand -base64 32`) |
| `AUTH_URL` | ✅ | Canonical app URL (callbacks; also decides the Secure cookie prefix) |
| `MFA_SECRET_ENCRYPTION_KEY` | ✅ | AES-256 key encrypting privileged users' TOTP secrets at rest (base64, 32 bytes) |
| `TRUSTED_IP_HEADER` | optional | Header the client IP is read from (default `x-forwarded-for`) — see the trust note below |

**The database password step (Meena input #1).** The pooler and
direct connection strings both embed the project's **database
password**, which is set in the Supabase dashboard (Project →
Settings → Database → Database password). Muse has never held this
password — all live schema work during the rebuild went through
the Management API. At deployment time Meena either sets
`DATABASE_URL` in the hosting dashboard himself, or supplies the
password once so it can be set. The same password is used for the
migration connection in §4 (direct/session-mode string, not the
transaction pooler — Prisma Migrate needs a session).


**Production connection mode (measured 2026-12-15, VPS EU -> Supabase
Singapore).** Use the **session pooler** (port 5432). Pool budget
against the 15 session-pooler clients:

| Process | `connection_limit` | How |
|---|---|---|
| App container (`bla`) | **7-8** | `DATABASE_URL` in `.env.production`, plus `pool_timeout=20` |
| Cron sidecar (`bla-cron`) | **2** | `CRON_CONNECTION_LIMIT=2` in `docker-compose.yml`; the cron scripts rewrite their own `DATABASE_URL` before constructing the (single, shared) Prisma client — see `scripts/cron-env.ts` |
| Headroom | 5-6 | Migrations, admin/psql, deploys overlapping the old container |

So `.env.production` carries e.g.
`...:5432/postgres?schema=app&connection_limit=8&pool_timeout=20`.
`pool_timeout=20` is how long (seconds) Prisma waits for a free
pooled connection before failing the query — long enough to ride
out a burst of dashboard navigations queueing on the pool, short
enough that a saturated pool surfaces as an error instead of
requests hanging indefinitely. Cron runs one job at a time, so 2
(a job plus its transaction) is ample; it previously inherited the
app-sized limit AND the daily-summary script built a second Prisma
client on top of the shared singleton, so one cron process could
hold up to 2x the app limit. Both are fixed: one client per cron
process, capped at 2. The health endpoint also caches its
`SELECT 1` for 5s, so the 30s Docker healthcheck does not compete
for a pooled connection on every probe.

Transaction pooler (6543, `pgbouncer=true`) measured 820ms for
`SELECT 1` vs 180ms on session mode — prepared statements are
disabled there, so every query pays ~5 intercontinental round
trips. Session mode previously exhausted only because the sidebar
prefetched every section at once with an unbounded pool; prefetch
is now off in dashboard nav. Do not raise the app limit past 8
without watching for EMAXCONNSESSION — app 8 + cron 2 already
commits 10 of 15.

**Container memory ceilings** (`docker-compose.yml`): `bla`
768 MB, `bla-cron` 384 MB (`mem_limit` + `memswap_limit`, honoured
by both compose v1 and v2), with matching V8 heap caps in the
Dockerfile (`--max-old-space-size=512` app / `256` cron) so GC
pressure arrives before an OOM-kill. The app idles ~85 MB; these
caps exist so a leak or runaway query cannot take the whole VPS
down, not because the workload needs them.

**MFA key warning.** `MFA_SECRET_ENCRYPTION_KEY` decrypts every
enrolled TOTP secret. Losing it — or rotating it casually —
invalidates all SUPER_ADMIN/ADMIN enrolments and forces
re-enrolment for every privileged user. Generate it once, store it
with the same care as the database password, and treat rotation as
a planned operation (all privileged users re-enrol), never an
incident improvisation.

**Client-IP trust note.** Login throttling, audit IPs and the
public-tracking per-IP limit derive the client IP from
`TRUSTED_IP_HEADER` (default `x-forwarded-for`). That header is
only trustworthy when the deployment sits behind a proxy/platform
that **overwrites** it with the real peer address — Vercel does
this. On any topology where clients can set the header themselves,
the per-IP limits are best-effort and recorded IPs are untrusted.

Optional integrations (the app runs fully without them):
`SUPABASE_URL` / `SUPABASE_ANON_KEY` / `SUPABASE_SERVICE_KEY`
(server-side Supabase access where still used), Cloudinary
(uploads), MapTiler (maps), OpenRouteService (routing fallback),
EmailJS/TextLocal (notification providers — in-app notifications
work without them; SMS/email rows record `NOT_SENT_NO_PROVIDER`
until a provider is connected, see docs/known-limitations.md).

## 4. Database: migrations, seed rules, master data

### 4.1 Schema migrations

Every schema change follows these steps, in order:

1. **Backup** — full `pg_dump` of the live database, verified
   restorable (docs/backup-and-recovery.md). No verified backup →
   no migration.
2. **Review** — migration SQL is generated by Prisma Migrate,
   committed to the repo, and reviewed like code.
3. **Apply** — `npx prisma migrate deploy` with `DATABASE_URL` set
   to the **direct / session-mode** connection string for the live
   project. (During the rebuild, when no database password was
   available, the same reviewed SQL was applied through the
   Supabase Management API with `SET search_path TO app, public;`
   prepended — Prisma's migration SQL is not schema-qualified. That
   route remains the fallback.)
4. **Verify** — `npx prisma migrate status` is clean; tables,
   columns and constraints match the schema; pre-existing row
   counts are unchanged where the migration touches no data.
5. **Record** — the phase report notes the migration.

### 4.2 Seed vs live data — the rules

- `prisma/seed.ts` is a **development** seed. Against a non-local
  database it seeds reference data only (catalog, warehouses,
  services, areas, chart of accounts, system settings) and
  **refuses** to create its test accounts (the guard keys on
  localhost + `bla_dev`/`bla_test`). Never run it against live to
  "fix" data.
- Live data changes happen only through (a) a reviewed Prisma
  migration, (b) the application itself, or (c) the master-data
  migration script in §4.3. No hand-edits in the SQL Editor outside
  a reviewed migration.
- The legacy `public` schema is **read-only** for the rebuild. It
  is retired only at decommissioning (§6).

### 4.3 Master-data migration runbook

`scripts/migrate-live-master-data.ts` moves the live legacy master
data into the `app` schema (warehouses + addresses + zones + hours,
vehicles, service catalog + areas, the customer; and in users mode:
accounts, memberships, drivers, tariff). It is idempotent and
dry-run by default. Full semantics are in the script's header; the
operator sequence is:

```bash
# 1. Non-user parts — dry-run, then apply. Without a database
#    password, render SQL instead and apply it via the Supabase
#    SQL Editor / Management API:
npx tsx scripts/migrate-live-master-data.ts                 # dry-run
npx tsx scripts/migrate-live-master-data.ts --apply         # Prisma route
npx tsx scripts/migrate-live-master-data.ts --sql-out /tmp/bla-master-data.sql

# 2. Users mode — ONLY with Meena's designation of the first
#    Super Admin. Legacy password hashes are not exportable: the
#    script creates password-less shell accounts + invitations.
npx tsx scripts/migrate-live-master-data.ts --with-users \
  --super-admin-email <designated address>                  # dry-run
npx tsx scripts/migrate-live-master-data.ts --with-users \
  --super-admin-email <designated address> --apply --print-tokens
```

Rules that are not negotiable (enforced by the script): users mode
refuses to run without `--super-admin-email`; the address must be
one of the legacy accounts; established accounts (password set or
roles granted) are never touched; invitation tokens are printed
only with `--print-tokens` at creation time and never written to
files by the script. Migrated drivers carry the sentinel licence
expiry 1970-01-01 (legacy stored none) and are blocked from
assignment until the real dates are entered. Invitations expire
after 7 days — run users mode at go-live, not weeks before.

**Verification queries** (run after applying; expected values for
the current live data in parentheses): counts of `app."Warehouse"`
(4), `app."WarehouseZone"` (28), `app."WarehouseOperatingHours"`
(28), `app."Vehicle"` (4), `app."ShippingService"` (2),
`app."ServiceArea"` (4), `app."Customer"` (1); after users mode
additionally `app."User"` (9 shells, all `passwordHash IS NULL`),
`app."UserInvitation"` (9 PENDING), `app."WarehouseMembership"`
(5), `app."Driver"` (4), `app."PricingRule"` (1).

### 4.4 SystemSetting keys

Runtime policy lives in the `app."SystemSetting"` table (seeded
create-only; readers fall back to the same defaults when a row is
absent):

| Key | Default | Meaning |
|---|---|---|
| `session.idle_timeout.staff_hours` | 24 | Idle timeout for staff sessions |
| `session.idle_timeout.privileged_hours` | 12 | Idle timeout for SUPER_ADMIN / ADMIN / FINANCE sessions |
| `auth.mfa_required_for_privileged` | true | SUPER_ADMIN/ADMIN must enrol in TOTP MFA and pass a challenge at every login |

Tighten a value by updating the row; a re-seed never loosens it
back. Idle-expired sessions are deleted, not merely flagged.

### 4.5 COD outstanding — the semantics (read this before the reports)

The Phase 9 reports' **COD outstanding** figure is computed from
the **collection rows**: `outstanding = Σ collected − Σ verified`
(collections awaiting remittance + the unverified tails of open
remittances). It is deliberately **not** the `DRIVER_CASH` ledger
balance: a rider's ledger account moves only when a remittance is
**submitted** (the `COD_COLLECTED` journal posts at submission, per
cod-reconciliation.md §2), while the cash obligation exists from
the moment of collection. A report that read the ledger would
understate outstanding COD by everything collected but not yet
remitted. Both numbers are correct; they answer different
questions, and `getRiderCodPosition` exposes them side by side
(`ledgerOwedPaisa` vs the collection-derived totals).

## 5. Rollback plan

- **Code:** the pre-rebuild state is frozen under the git tag
  **`pre-rebuild-checkpoint`** (pushed before any rebuild work, and
  verified present before the legacy code was deleted). Every phase
  of the rebuild is a commit on `main`. On Vercel, re-promote the
  previous production deployment; elsewhere, check out the tag and
  redeploy.
- **Database:** every migration is preceded by a verified `pg_dump`
  (§4.1). The new schema lives entirely in `app`; the legacy
  `public` schema was never modified, so a data rollback is
  "point the old system at `public` again" — it is intact.
- **Decision rule:** if post-deploy checks fail during cutover,
  traffic returns to the old system (which stays live until §6
  completes) and the failure is fixed forward.

## 6. Cutover and decommissioning

1. Deploy the app to production (Vercel) with the §3 environment.
2. Run §4.1 for the final migration set; verify `migrate status`.
3. Run the master-data migration (§4.3): non-user parts, verify
   counts; then users mode with Meena's Super Admin designation.
4. Smoke checks: login page loads; the designated Super Admin
   accepts their invitation, sets a password, enrols in MFA, and
   logs in; a warehouse admin logs in and sees only their
   warehouse; public tracking answers for a known test package;
   the overview dashboard renders figures from live data.
5. Point the production domain/DNS at the new deployment.
6. **Observation window:** the legacy Render backend and static
   apps stay deployed but unused; rollback (§5) is a DNS change.
7. **Decommission** (after the window passes clean): switch off the
   Render service, retire the static deployments, and — only on
   Meena's explicit word — drop or archive the legacy `public`
   schema. The repository cleanup already happened in Phase 10
   slice 1.

## 7. Routine deploys after cutover

- Merge to `main` → Vercel builds and deploys automatically.
- Schema changes ride along only via §4.1 — never by hand-editing
  the live database outside a reviewed migration.
- Every production deploy is followed by the §6 step-4 smoke
  checks.

## 8. Scheduled jobs

The legacy GitHub Actions crons were deleted with the old backend.
Their replacements:

- **Daily operations summary** — `scripts/daily-ops-summary.ts`
  composes the Phase 9 daily report into an in-app notification
  for every ADMIN / SUPER_ADMIN (category `DAILY_OPS_SUMMARY`,
  dedupe key `ops-daily:<date>:<userId>` — re-runs are no-ops).
  Schedule it once daily after close of operations, e.g.
  `15 18 * * *  cd /srv/bla && npx tsx --tsconfig scripts/tsconfig.json scripts/daily-ops-summary.ts`.
  (The `--tsconfig scripts/tsconfig.json` flag is required: it maps
  the Next.js virtual `server-only` module to a stub so the service
  layer can run outside the Next bundler.) `--dry-run` prints the
  composed summary without writing.
- **Trip-checkpoint retention — accepted disposition.** The app
  records **TripStop** checkpoint rows (discrete operational
  events, not a ping stream), whose volume is bounded by trip
  activity and which form part of the trip audit record. No
  retention job prunes TripStops; they are retained with their
  trips. *Revisit if* checkpoint volume ever becomes a storage
  concern — the threshold is a policy decision for Meena at that
  time. See docs/known-limitations.md.
- **V2 GPS tracking maintenance (Phase 8).** The V2 location
  pings (`DriverLocationPing`) are a separate, newer data set from
  TripStops and **do** have retention: hourly abandoned-session
  expiry + daily ping prune (30-day default) via
  `scripts/tracking-maintenance.ts` — see §10(d) below and
  docs/live-gps-tracking.md §11.

## 9. Go-live checklist

- [ ] Verified `pg_dump` of the live database taken (§4.1 step 1)
- [ ] `npx prisma migrate status` clean against live
- [ ] Master-data migration applied; §4.3 verification counts match
- [ ] **Meena input #1 — database password:** `DATABASE_URL`
      (pooler) + migration connection set in the hosting dashboard
- [ ] **Meena input #2 — first Super Admin designated:** users
      mode run with that `--super-admin-email`; invitation accepted,
      password set, MFA enrolled, login verified
- [ ] `AUTH_SECRET`, `AUTH_URL`, `MFA_SECRET_ENCRYPTION_KEY` set
      in the hosting dashboard (MFA key stored safely — §3)
- [ ] Deployment sits behind a proxy that overwrites the
      client-IP header (§3 trust note)
- [ ] Smoke checks (§6 step 4) pass on the production URL
- [ ] Daily ops summary scheduled (§8)
- [ ] Observation window + decommissioning dates agreed (§6)

---

## 10. Production Readiness Checklist (V2 Phase 8)

*This section is the V2 go-live gate. It supplements §9 (which
covers the V1 cutover); where the two differ for V2 items, this
section governs. Nothing here is checked off by writing it down —
each item is verified in the production environment at go-live.*

> **Live-database route — read first.** The `LIVE_DATABASE_URL`
> stored in Muse's clone `.env` is **stale**: Meena reset the
> database password himself in the Supabase dashboard on
> 2026-11-16, so the stored value no longer connects. All live
> work below goes **via the Supabase Management API**, or via a
> **fresh connection URL supplied by Meena** at go-live time. Do
> not attempt live migrations with the stored URL.

### (a) Required environment variables (NAMES only)

Authoritative source: `.env.example` in the repo root. Set values
in the hosting dashboard / gitignored env only — never commit a
value, never print one. The running application reads:

- **Required — database:** `DATABASE_URL` (runtime, pooler),
  `DIRECT_URL` (Prisma Migrate, direct/session connection)
- **Required — auth & security:** `AUTH_SECRET`, `AUTH_URL`
  (must be the production **HTTPS** URL — Geolocation and the
  Secure session cookie depend on it), `MFA_SECRET_ENCRYPTION_KEY`
- **Proxy (see (e)):** `TRUSTED_IP_HEADER` (optional; defaults to
  `x-forwarded-for` in code)
- **Supabase server-side (where used):** `SUPABASE_URL`,
  `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_KEY`; operations scripts
  additionally use `SUPABASE_ACCESS_TOKEN` (Management API)
- **Optional providers (app runs fully without them):**
  `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`,
  `CLOUDINARY_API_SECRET`, `MAPTILER_API_KEY`,
  `OPENROUTESERVICE_API_KEY`, `EMAILJS_SERVICE_ID`,
  `EMAILJS_TEMPLATE_ID`, `EMAILJS_USER_ID`, `EMAILJS_PRIVATE_KEY`,
  `TEXTLOCAL_API_KEY`, `TEXTLOCAL_SENDER`
- **Local seed only (never used by the running app, never set in
  production):** `SEED_SUPER_ADMIN_EMAIL`,
  `SEED_SUPER_ADMIN_PASSWORD`, `SEED_SUPER_ADMIN_NAME`,
  `SEED_TEST_WA_PASSWORD`

### (b) Migrations to apply to live — the exact 10, in order

These are the V2 migrations. They are applied to live **in this
order and no other** (via the Management API route in the note
above, or `prisma migrate deploy` with a fresh direct URL from
Meena), after the §4.1 backup step:

1. `20261116074456_phase2_v2_schema_hardening`
2. `20261116074600_phase2_journal_balance_trigger`
3. `20261116075000_phase2_invitation_attempts`
4. `20261116084000_phase3_gps_tracking`
5. `20261116084028_phase3_gps_hardening`
6. `20261116104945_phase6_four_eyes_invitations`
7. `20261116105004_phase6_invitation_status_check`
8. `20261116130000_phase7_returns_cross_warehouse`
9. `20261116140000_phase7_tracking_reassigned`
10. `20261116155429_phase7_pod_evidence_binding`

- [ ] Verified `pg_dump` taken before applying (§4.1 step 1)
- [ ] All 10 applied in order; `prisma migrate status` (or the
      Management API equivalent) confirms no pending/drift
- [ ] Post-apply spot checks: GPS tables present
      (`TrackingSession` / `DriverLocationPing` /
      `DriverCurrentLocation`), `ReturnRequest.destinationWarehouseId`
      + `transferId` present, `DeliveryEvidenceBinding` present

### (c) Permission sync — required step, stated plainly

**Catalog grants reach an existing database only when the seed's
permission sync runs.** Deploying new code does **not** add new
roles, permissions, or grants to a live database: `prisma/seed.ts`
upserts the catalog from `src/lib/permissions/catalog.ts`
(10 roles, 100 permissions — Phase 8 generated counts) and rebuilds
`RolePermission` from `ROLE_PERMISSIONS` on every run. The V2
grants (e.g. CUSTOMER `notification.read_own`, FINANCE
`finance.approve_adjustment`, `tracking.manage_own`,
`operations.live_view`) are **absent in live until this sync runs**
against live, under the §4.2 seed rules (reference data only
against a non-local database; the test-account guard must refuse).

- [ ] Permission sync run against live after (b); row counts for
      `Role` (10) and `Permission` (100) verified
- [ ] Spot check: a CUSTOMER test login sees Notifications; a
      FINANCE login can approve an adjustment created by another user

### (d) Tracking maintenance scheduling

The tracking sweeps in `src/server/services/tracking.ts` must be
scheduled in production via `scripts/tracking-maintenance.ts`
(external scheduler / cron on the host — no in-app scheduler):

- **Hourly:** abandoned-session expiry
  (`expireAbandonedTrackingSessions` — ends ACTIVE/PAUSED sessions
  past the abandonment window or on terminal assignments,
  `endReason = EXPIRED`)
- **Daily:** ping prune (`pruneExpiredLocationPings` — deletes
  `DriverLocationPing` rows older than the retention window,
  **30 days by default**, `tracking.config` → `retentionDays`)

- [ ] Both schedules created in the production environment
- [ ] First runs observed in logs; a stale test session expires
      and an out-of-window test ping is pruned

### (e) Trusted-proxy requirement (Phase 2, F-3 acceptance)

Client IP (login throttling, audit records, public-tracking
per-IP limit) is read from the header named by
`TRUSTED_IP_HEADER` (default `x-forwarded-for`, see
`src/lib/auth/client-ip.ts`). **`X-Forwarded-For` may only be
trusted when it comes from a trusted proxy** — i.e. the deployment
must sit behind a proxy/platform that **overwrites** the header
with the real peer address (Vercel does). On any topology where
clients can set the header themselves, per-IP limits are
best-effort and recorded IPs are untrusted, and that topology
must not be relied on for throttling or forensics.

- [ ] Production topology confirmed: a trusted proxy overwrites
      the client-IP header before requests reach the app

### (f) OSM tile note

The Live Operations map uses OpenStreetMap **public tiles** —
acceptable **for the pilot** under the OSM tile usage policy, with
the attribution "© OpenStreetMap contributors" visible on the map
at all times and **no bulk downloading / prefetching / offline
caching**. There are no per-request API fees for this use.
**Self-host evaluation trigger:** if map usage grows beyond a
low-volume pilot (sustained tile volume, more concurrent viewers,
or any policy doubt), evaluate self-hosted tiles or a contracted
provider **before** scaling further — never silently scale up on
the public service. The tile provider is one config constant
(`src/lib/maps/config.ts`), so the switch touches no components.
See `docs/free-technology-stack.md` §2.

- [ ] Attribution verified visible on the production map
- [ ] Self-host trigger owner named (see open decisions)

### (g) OPEN DECISIONS FOR MEENA — listed, not decided

No default has been taken on any of these. Each blocks or shapes
the named part of go-live:

1. **F12c — settlement approval threshold value.** No monetary
   threshold is implemented (see `docs/known-limitations.md`).
   Meena to set the value (or confirm none); it then lands as a
   SystemSetting + one check in settlement approval.
2. **`settlement.approve` grant for FINANCE.** Currently FINANCE
   prepares and pays but cannot approve; ADMIN approves but can
   neither prepare nor pay; only SUPER_ADMIN holds all three.
   Meena to decide whether FINANCE should also hold
   `settlement.approve`.
3. **FileAsset storage provider (M-10).** POD evidence is a
   hash-bound reference string until an object-storage provider
   is chosen. Meena to choose the provider (or defer explicitly).
4. **Credential rotation.** Outstanding: rotate the service key
   first, then the account-level token. (Separately, the DB
   password was already reset by Meena on 2026-11-16 — see the
   stale-URL note at the top of this section.)
5. **Real driver licence dates.** Migrated driver profiles carry
   the sentinel expiry **1970-01-01**, which **blocks assignment**.
   Real dates must be entered per driver before those drivers can
   be assigned work.
6. **Nepal Privacy Act 2075 legal review before production GPS.**
   Driver notice/acknowledgement text, 30-day retention, and
   access expectations must complete legal/operational review
   before GPS is enabled in production
   (`docs/gps-privacy-and-retention.md` §6). **GPS stays off in
   production until this is done.**
7. **OSM self-host trigger point.** Meena to set/confirm the
   usage point at which the (f) evaluation happens.
8. **Real-device GPS checklist completion.** The checklist in
   `docs/known-limitations.md` (Android Chrome background /
   screen-lock, iOS Safari `watchPosition` + permission UX, real
   fix cadence/jitter, per-browser permission re-enable flows,
   panel pixel checks at 390/768/1440, OSM tiles on a real
   network) is **not yet verified** on any item. Meena to confirm
   when device testing is done / accepted as a pilot risk.

### Final V2 sign-off checks

- [ ] §9 checklist items still applicable are re-verified (backup,
      Super Admin designation + MFA, smoke checks on the
      production URL)
- [ ] Daily operations summary scheduled (§8)
- [ ] §10(a)–(f) verified in the production environment
- [ ] §10(g) decisions recorded — decided, or explicitly deferred
      with GPS / the affected feature held off where noted
