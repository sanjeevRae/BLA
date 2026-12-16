-- Lock-gaps audit (team D): a package may sit in only ONE open
-- handover batch. A CustodyHandover line is PENDING exactly while
-- its batch is open (confirm flips it to CONFIRMED/DAMAGED, closing
-- short flips it to MISSING), so a partial unique index on PENDING
-- lines enforces the invariant in the database, behind the
-- package-row locks initiateHandover takes. Prisma cannot express
-- partial indexes, hence hand-written SQL (same pattern as
-- PackageCustody_one_open_per_package).
--
-- Pre-deploy check: if duplicate PENDING lines already exist for a
-- package (created by the pre-fix race), this index creation fails.
-- Find them with:
--   SELECT "packageId", count(*) FROM "app"."CustodyHandover"
--   WHERE "status" = 'PENDING' GROUP BY "packageId" HAVING count(*) > 1;
-- and close the stale batch(es) short before applying.
CREATE UNIQUE INDEX "CustodyHandover_one_pending_per_package"
  ON "app"."CustodyHandover" ("packageId") WHERE "status" = 'PENDING';
