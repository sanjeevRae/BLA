import "server-only";

import { prisma } from "@/lib/db/prisma";
import { DomainValidationError } from "@/lib/errors";

// Only reference data. Share the cold read across simultaneous form requests.
// A deployment restarts the process after changing this migration-owned list.
function loadDirectory() {
  return prisma.nepalLocalLevel.findMany({
    orderBy: [{ province: "asc" }, { district: "asc" }, { city: "asc" }],
  }).then(rows => {
    if (!rows.length) throw new Error("Nepal address directory is empty");
    return rows;
  });
}
let directory: ReturnType<typeof loadDirectory> | undefined;
export function listLocalLevels() {
  return directory ??= loadDirectory().catch(error => {
    directory = undefined;
    throw error;
  });
}

export async function validateDestination(recipient: {
  localLevelId?: number;
  province?: string | null;
  city: string;
  district: string;
  municipality?: string | null;
  wardNumber?: string | null;
}) {
  // Older API clients send text only. Never attach a directory ID to a
  // guessed match. Validate structured addresses as one hierarchy.
  const levels = await listLocalLevels();
  if (recipient.localLevelId === undefined) {
    // Preserve older integrations and the UNROUTED queue, but do not let
    // omission of the ID bypass validation of a known district or ward.
    const same = (left: string, right: string) => left.toLowerCase() === right.trim().toLowerCase();
    const district = levels.filter(row => same(row.district, recipient.district));
    if (!district.length) {
      if (recipient.wardNumber || recipient.municipality) {
        throw new DomainValidationError("Choose a valid Nepal district.");
      }
      return;
    }
    const match = district.find(row => same(row.city, recipient.city) &&
      (!recipient.province || same(row.province, recipient.province.replace(/ province$/i, ""))) &&
      (!recipient.municipality || same(row.municipality, recipient.municipality) ||
        same(row.city, recipient.municipality)));
    if (!match) throw new DomainValidationError("City or municipality does not match the district.");
    if (recipient.wardNumber) checkWard(match, recipient.wardNumber);
    return;
  }
  const level = levels.find(row => row.id === recipient.localLevelId);
  if (!level || level.district !== recipient.district || level.province !== recipient.province ||
      level.city !== recipient.city || level.municipality !== recipient.municipality) {
    throw new DomainValidationError("Select the delivery district and municipality again.");
  }
  checkWard(level, recipient.wardNumber);
}

function checkWard(level: { city: string; wardCount: number }, ward?: string | null) {
  if (!ward || !/^[1-9]\d?$/.test(ward) || Number(ward) > level.wardCount) {
    throw new DomainValidationError(`Choose a ward from 1 to ${level.wardCount} for ${level.city}.`);
  }
}
