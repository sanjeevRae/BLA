import "server-only";

import { prisma } from "@/lib/db/prisma";

/**
 * One-round-trip actor resolution (speed round 5).
 *
 * The app server (EU) and PostgreSQL (Singapore) are ~200ms apart,
 * so the previous chain — Auth.js session+user lookup, then
 * user+roles+memberships includes, then role grants, then the
 * session-policy row, then scope links, then settings — paid
 * several sequential round trips on EVERY authenticated request
 * before any page data loaded.
 *
 * This single parameterised query joins Session + User + roles +
 * memberships + vendor/customer/driver scope links + permission
 * codes + the three hot SystemSetting values, returning one row.
 * Everything security-relevant is still read FRESH from the
 * database on every request: session existence/expiry/revocation,
 * account status, mustChangePassword, MFA flags, role assignments,
 * memberships and scope links. Nothing here is cached.
 *
 * Equivalence notes vs the previous Prisma path:
 * - Roles: only isActive roles contribute codes/permissions.
 * - Memberships: revokedAt IS NULL only; membership role code is
 *   returned regardless of that role's isActive (as before).
 * - Vendor link: earliest active VendorUser on an active APPROVED
 *   vendor (P3-4), regardless of whether the user holds VENDOR —
 *   the caller only exposes it when the role is present, matching
 *   the previous role-gated resolution.
 * - Customer link: merge chain followed recursively (depth <= 10);
 *   a still-merged final record resolves to null (P3-5).
 * - Driver link: 1:1 profile id regardless of employment status.
 * - Permissions: distinct codes granted to the user's ACTIVE roles
 *   (previously a 60s cache; now fresh in the same round trip).
 */

export interface ActorRow {
  sessionId: string;
  sessionExpires: Date;
  sessionRevokedAt: Date | null;
  lastActivityAt: Date;
  mfaVerifiedAt: Date | null;
  userId: string;
  email: string;
  fullName: string;
  status: string;
  mustChangePassword: boolean;
  mfaEnabled: boolean;
  /** [{id, code, isActive}] for every assigned role. */
  roles: { id: string; code: string; isActive: boolean }[];
  /** Distinct permission codes from active roles. */
  permissionCodes: string[];
  memberships: { warehouseId: string; roleCode: string }[];
  vendorId: string | null;
  vendorRole: string | null;
  customerId: string | null;
  driverId: string | null;
  idleStaffRaw: unknown;
  idlePrivilegedRaw: unknown;
  mfaRequiredRaw: unknown;
}

interface RawActorRow {
  session_id: string;
  session_expires: Date;
  session_revoked_at: Date | null;
  last_activity_at: Date;
  mfa_verified_at: Date | null;
  user_id: string;
  email: string;
  full_name: string;
  status: string;
  must_change_password: boolean;
  mfa_enabled: boolean;
  roles: { id: string; code: string; isActive: boolean }[] | null;
  permission_codes: string[] | null;
  memberships: { warehouseId: string; roleCode: string }[] | null;
  vendor_id: string | null;
  vendor_role: string | null;
  customer_id: string | null;
  driver_id: string | null;
  idle_staff_raw: unknown;
  idle_privileged_raw: unknown;
  mfa_required_raw: unknown;
}

export async function fetchActorRowBySessionToken(
  sessionToken: string,
): Promise<ActorRow | null> {
  const rows = await prisma.$queryRaw<RawActorRow[]>`
    WITH RECURSIVE customer_chain AS (
      SELECT c."id", c."isMerged", c."mergedIntoId", 0 AS depth
      FROM app."Session" s
      JOIN app."Customer" c ON c."userId" = s."userId"
      WHERE s."sessionToken" = ${sessionToken}
      UNION ALL
      SELECT n."id", n."isMerged", n."mergedIntoId", cc.depth + 1
      FROM customer_chain cc
      JOIN app."Customer" n ON n."id" = cc."mergedIntoId"
      WHERE cc."isMerged" AND cc."mergedIntoId" IS NOT NULL AND cc.depth < 10
    )
    SELECT
      s."id" AS session_id,
      s."expires" AS session_expires,
      s."revokedAt" AS session_revoked_at,
      s."lastActivityAt" AS last_activity_at,
      s."mfaVerifiedAt" AS mfa_verified_at,
      u."id" AS user_id,
      u."email" AS email,
      u."fullName" AS full_name,
      u."status" AS status,
      u."mustChangePassword" AS must_change_password,
      u."mfaEnabled" AS mfa_enabled,
      COALESCE((
        SELECT jsonb_agg(jsonb_build_object(
          'id', r."id", 'code', r."code", 'isActive', r."isActive"
        ))
        FROM app."UserRole" ur
        JOIN app."Role" r ON r."id" = ur."roleId"
        WHERE ur."userId" = u."id"
      ), '[]'::jsonb) AS roles,
      COALESCE((
        SELECT jsonb_agg(DISTINCT p."code")
        FROM app."UserRole" ur
        JOIN app."Role" r ON r."id" = ur."roleId" AND r."isActive"
        JOIN app."RolePermission" rp ON rp."roleId" = r."id"
        JOIN app."Permission" p ON p."id" = rp."permissionId"
        WHERE ur."userId" = u."id"
      ), '[]'::jsonb) AS permission_codes,
      COALESCE((
        SELECT jsonb_agg(jsonb_build_object(
          'warehouseId', m."warehouseId", 'roleCode', mr."code"
        ))
        FROM app."WarehouseMembership" m
        JOIN app."Role" mr ON mr."id" = m."roleId"
        WHERE m."userId" = u."id" AND m."revokedAt" IS NULL
      ), '[]'::jsonb) AS memberships,
      (
        SELECT vu."vendorId" FROM app."VendorUser" vu
        JOIN app."Vendor" v ON v."id" = vu."vendorId"
        WHERE vu."userId" = u."id" AND vu."isActive"
          AND v."isActive" AND v."verificationStatus" = 'APPROVED'
        ORDER BY vu."createdAt" ASC LIMIT 1
      ) AS vendor_id,
      (
        SELECT vu."vendorRole" FROM app."VendorUser" vu
        JOIN app."Vendor" v ON v."id" = vu."vendorId"
        WHERE vu."userId" = u."id" AND vu."isActive"
          AND v."isActive" AND v."verificationStatus" = 'APPROVED'
        ORDER BY vu."createdAt" ASC LIMIT 1
      ) AS vendor_role,
      (
        SELECT CASE WHEN cc."isMerged" THEN NULL ELSE cc."id" END
        FROM customer_chain cc ORDER BY cc.depth DESC LIMIT 1
      ) AS customer_id,
      (SELECT d."id" FROM app."Driver" d WHERE d."userId" = u."id") AS driver_id,
      (SELECT ss."value" FROM app."SystemSetting" ss
        WHERE ss."key" = 'session.idle_timeout.staff_hours') AS idle_staff_raw,
      (SELECT ss."value" FROM app."SystemSetting" ss
        WHERE ss."key" = 'session.idle_timeout.privileged_hours') AS idle_privileged_raw,
      (SELECT ss."value" FROM app."SystemSetting" ss
        WHERE ss."key" = 'auth.mfa_required_for_privileged') AS mfa_required_raw
    FROM app."Session" s
    JOIN app."User" u ON u."id" = s."userId"
    WHERE s."sessionToken" = ${sessionToken}
    LIMIT 1
  `;
  const row = rows[0];
  if (!row) return null;
  return {
    sessionId: row.session_id,
    sessionExpires: new Date(row.session_expires),
    sessionRevokedAt: row.session_revoked_at ? new Date(row.session_revoked_at) : null,
    lastActivityAt: new Date(row.last_activity_at),
    mfaVerifiedAt: row.mfa_verified_at ? new Date(row.mfa_verified_at) : null,
    userId: row.user_id,
    email: row.email,
    fullName: row.full_name,
    status: row.status,
    mustChangePassword: row.must_change_password,
    mfaEnabled: row.mfa_enabled,
    roles: row.roles ?? [],
    permissionCodes: row.permission_codes ?? [],
    memberships: row.memberships ?? [],
    vendorId: row.vendor_id,
    vendorRole: row.vendor_role,
    customerId: row.customer_id,
    driverId: row.driver_id,
    idleStaffRaw: row.idle_staff_raw ?? null,
    idlePrivilegedRaw: row.idle_privileged_raw ?? null,
    mfaRequiredRaw: row.mfa_required_raw ?? null,
  };
}
