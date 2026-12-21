# BLA 1.0.2 deployment handoff

Apply the database migration **before starting the updated web or cron containers**. The Android and Expo Go workspaces load the web app from the VPS. Installing the app alone will leave the old forms in place.

## Investigate the failed order first

Search recent bookings for the sender, recipient and time before submitting again. A lost response can hide a saved order. If missing, retry the original unchanged form where possible so it reuses its request key. Never replay a production booking just to test.

Inspect the BLA server logs privately around the failure. Check the database connection, pending migrations, order and shipment number sequences, and the runtime role's privileges. The original HTTP 500 needs a server log to diagnose. In the updated version match the short reference with `Booking request failed`. P2021 or P2022 indicates a missing table or column, P2024 a pool timeout and P2028 a transaction issue. Share only sanitized codes, timestamps and references.

## Prepare the release

1. Merge the reviewed changes from `feat/mobile-workspaces`. In `/opt/apps/bla`, verify the checkout and working tree before fast-forwarding to the approved revision. Preserve local configuration, `.env.production`, the uploads volume and the current image IDs for rollback. Build the new images with `docker compose build bla bla-cron` while keeping the old containers running. Use `docker-compose` if the host uses Compose v1.
2. Confirm the correct Supabase project. Take a private, restorable PostgreSQL dump of the app schema including data, sequences and Prisma history. Use a direct connection or the session pooler and compatible pg_dump. Verify the archive with pg_restore and test a restore in isolation. The uploads backup does not cover PostgreSQL. Stop if a usable backup cannot be obtained.
3. On a trusted runner with this checkout and its locked dependencies including the Prisma CLI, set DATABASE_URL securely for the migration role using a direct or session connection with schema=app. Do not log credentials. Run `npx --no-install prisma migrate status`. If history diverges, a migration failed or more changes are pending, investigate before deploying. In particular confirm the earlier booking idempotency migration and both number sequences already exist.

## Apply once

When the only pending migration is `20261219080000_nepal_delivery_addresses`, use `npx --no-install prisma migrate deploy`. Check `npx --no-install prisma migrate status` again. Do not reset, run db push or reseed production.

For a manual SQL deployment instead, run the entire file `prisma/migrations/20261219080000_nepal_delivery_addresses/migration.sql` once in Supabase SQL Editor. The downloadable Nepal-addresses.sql is identical. It runs in one transaction with a five-second lock timeout. If it fails, stop and check the transaction and migration history before retrying. After verifying the manual application, record it with `npx --no-install prisma migrate resolve --applied 20261219080000_nepal_delivery_addresses` if using Prisma migration history. Never run both deployment methods.

Verify with the app role where possible.

```sql
SELECT count(DISTINCT province), count(DISTINCT district), count(*), sum("wardCount")
FROM app."NepalLocalLevel";
SELECT "deliveryProvince", "deliveryLocalLevelId" FROM app."Package" LIMIT 0;
SELECT city, municipality, "wardCount" FROM app."NepalLocalLevel"
WHERE province = 'Bagmati' AND district = 'Chitwan' ORDER BY city;
```

Expect 7 provinces, 77 districts, 753 local levels, 6,743 wards and both nullable columns. Existing packages keep their historical addresses. The runtime role needs SELECT on the directory, normal booking writes and sequence usage. Keep the app schema private. Do not grant anonymous or public access.

The directory uses normalized English names from data-de-nepal 1.0.2 under the MIT license. Check local spellings against the branches' records. City is the short local-level name linked to the municipality. Specific tole, street and building details remain free text. Confirm service areas and prices separately, including Pokhara in Kaski and Bharatpur in Chitwan. Restart the app after future directory corrections to refresh the cache.

## Switch and verify

```sh
cd /opt/apps/bla
docker compose up -d --no-deps bla bla-cron
docker compose ps bla bla-cron
curl -fsS http://127.0.0.1:3100/api/health
curl -fsS https://bla.chitratech.com.np/api/health
```

Keep nginx, the existing pool limits, OneWay, OpenWA and the uploads volume unchanged. Health only tests connectivity. Confirm the form loads with a signed-in account. Run the following checks on staging with test users and notifications isolated.

- Vendor pickup from Kathmandu to Bagmati → Chitwan → Bharatpur → ward 12. Check the fee, one saved booking on retry, origin approval, local rider assignment and pickup before receiving.
- Counter drop-off in Pokhara for a visiting vendor. Verify Pokhara origin, no rider pickup and warehouse receipt.
- Verify the transfer, assigned line-haul driver, arrival, destination receipt, delivery assignment, parcel scan, recipient verification and proof. Check that another branch or a replaced driver cannot update it. Review COD where applicable.
- Check single and bulk entry, invalid ward rejection, offline recovery and the printed tracking QR on real phones.

If the release fails, restore the previous web and cron images and keep the additive database changes in place. Preserve new orders and uploads. Never drop the directory or columns as part of an application rollback.
