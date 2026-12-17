-- Old fallback notifications included the full link. The deduplication key
-- records password-reset:<token hash>:<recipient id>:IN_APP.
BEGIN;

DELETE FROM "app"."VerificationToken" AS token
USING "app"."Notification" AS note
WHERE token."identifier" LIKE 'password-reset:%'
  AND note."dedupeKey" LIKE 'password-reset:%'
  AND split_part(note."dedupeKey", ':', 2) = token."token";

UPDATE "app"."Notification"
SET "body" = 'This password reset link has been revoked. Ask the user to request a new link by email.'
WHERE "dedupeKey" LIKE 'password-reset:%'
  AND "body" LIKE '%/reset-password?token=%';

COMMIT;
