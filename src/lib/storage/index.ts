import "server-only";

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";

/**
 * Private file storage on the server's own disk (Meena's choice:
 * fully free, no third-party account). Bytes live under
 * FILE_STORAGE_DIR (default ./storage/files beside the app) and
 * are NEVER served as static files — viewing streams through
 * GET /api/files/[id]/download after a permission check.
 *
 * On the VPS, point FILE_STORAGE_DIR at a directory outside the
 * web root (e.g. /var/lib/bla/files) and include it in backups:
 * the database holds the records, this directory holds the files.
 *
 * FILE_STORAGE_DRIVER=memory selects an in-process store for tests.
 */

export interface ObjectStorage {
  put(key: string, bytes: Uint8Array, mimeType: string): Promise<void>;
  get(key: string): Promise<Uint8Array | null>;
}

class DiskStorage implements ObjectStorage {
  private readonly baseDir: string;

  constructor() {
    this.baseDir = resolve(process.env.FILE_STORAGE_DIR?.trim() || join(process.cwd(), "storage", "files"));
  }

  /** Resolve a storage key inside the base directory, refusing
   *  anything that would escape it (keys are server-generated,
   *  but the guard keeps a bad key from becoming a path attack). */
  private pathFor(key: string): string {
    const path = resolve(join(this.baseDir, key));
    if (path !== this.baseDir && !path.startsWith(this.baseDir + sep)) {
      throw new Error(`Invalid storage key: ${key}`);
    }
    return path;
  }

  async put(key: string, bytes: Uint8Array): Promise<void> {
    const path = this.pathFor(key);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, bytes);
  }

  async get(key: string): Promise<Uint8Array | null> {
    try {
      return new Uint8Array(await readFile(this.pathFor(key)));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }
}

/** In-process store for tests. Nothing is served from it. */
class MemoryStorage implements ObjectStorage {
  readonly objects = new Map<string, { bytes: Uint8Array; mimeType: string }>();

  async put(key: string, bytes: Uint8Array, mimeType: string): Promise<void> {
    this.objects.set(key, { bytes, mimeType });
  }

  async get(key: string): Promise<Uint8Array | null> {
    return this.objects.get(key)?.bytes ?? null;
  }
}

let cached: ObjectStorage | null = null;

export function getStorage(): ObjectStorage {
  if (cached) return cached;
  cached = process.env.FILE_STORAGE_DRIVER === "memory" ? new MemoryStorage() : new DiskStorage();
  return cached;
}

/** Test hook: drop the cached driver so a new env takes effect. */
export function resetStorageForTests(): void {
  cached = null;
}
