/** Path layout, containment, and owned-file access for BunStorage. */
import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";
import {
  assertPathChainWithinBasePath,
  isPathWithinBasePath,
  resolvePathWithinBasePath,
} from "./node-paths.ts";

const { mkdir, unlink, lstat, realpath, open } = await import("fs/promises");

// Generation state is deliberately kept outside the public object namespace.
// The sibling directory name is derived from the storage directory, so a
// legacy object literally named `.yurucommu-objects` (or any descendant) is
// still a valid user key under the public root.
const INTERNAL_STORE_ROOT = ".yurucommu-objects";
const OPEN_READ_FLAGS = fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW;

export type FileIdentity = {
  dev: number;
  ino: number;
  nlink: number;
  mode: number;
};

export function fileIdentity(stats: FileIdentity): FileIdentity {
  return {
    dev: stats.dev,
    ino: stats.ino,
    nlink: stats.nlink,
    mode: stats.mode,
  };
}

function isSameFileIdentity(
  expected: FileIdentity,
  actual: FileIdentity,
): boolean {
  return (
    expected.dev === actual.dev &&
    expected.ino === actual.ino &&
    // A concurrent atomic replacement may unlink the just-opened inode
    // between lstat() and fstat(); POSIX then reports nlink=0 on the still
    // valid descriptor.  It is safe to accept that transition because the
    // pre-open lstat required nlink===1 and dev/ino/type still match.  Any
    // other link count indicates a hardlink or inode substitution.
    (expected.nlink === actual.nlink ||
      actual.nlink === 0 ||
      (expected.nlink === 0 && actual.nlink === 1)) &&
    expected.mode === actual.mode
  );
}

export function keyHash(key: string): string {
  return createHash("sha256").update(key, "utf8").digest("hex");
}

export function isNotFoundError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

export function isFileIdentityRace(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.message === "BunStorage file changed while opening"
  );
}

async function readFileHandleFully(handle: FileHandle): Promise<Uint8Array> {
  const size = (await handle.stat()).size;
  if (!Number.isSafeInteger(size) || size < 0) {
    throw new Error("invalid filesystem object size");
  }
  const content = new Uint8Array(size);
  let offset = 0;
  while (offset < content.byteLength) {
    const result = await handle.read(
      content,
      offset,
      content.byteLength - offset,
      null,
    );
    if (
      !Number.isInteger(result.bytesRead) ||
      result.bytesRead <= 0 ||
      result.bytesRead > content.byteLength - offset
    ) {
      throw new Error(
        `filesystem short read: expected ${content.byteLength - offset} bytes, received ${String(result.bytesRead)}`,
      );
    }
    offset += result.bytesRead;
  }
  return content;
}

export async function readFileHandleText(handle: FileHandle): Promise<string> {
  return new TextDecoder().decode(await readFileHandleFully(handle));
}

export class BunStorageFiles {
  private realBasePath: string | null = null;
  private realInternalStorePath: string | null = null;

  constructor(
    private readonly basePath: string,
    private readonly syncDirectory: (directoryPath: string) => Promise<void>,
  ) {}

  legacyBodyPath(key: string): string {
    return resolvePathWithinBasePath(this.getResolvedBasePath(), key);
  }

  legacyMetadataPath(key: string): string {
    return resolvePathWithinBasePath(
      this.getResolvedBasePath(),
      `${key}.meta.json`,
    );
  }

  private getInternalStorePath(): string {
    const publicRoot = this.getResolvedBasePath();
    return path.join(
      path.dirname(publicRoot),
      `.${path.basename(publicRoot) || "root"}${INTERNAL_STORE_ROOT}`,
    );
  }

  internalObjectPath(key: string): string {
    return path.join(this.getInternalStorePath(), keyHash(key));
  }

  isInternalStorePath(filePath: string): boolean {
    return isPathWithinBasePath(
      this.getInternalStorePath(),
      path.resolve(filePath),
    );
  }

  private getResolvedBasePath(): string {
    return path.resolve(this.basePath);
  }

  private async getRealBasePath(): Promise<string> {
    if (this.realBasePath) return this.realBasePath;
    try {
      await mkdir(this.getResolvedBasePath(), { recursive: true });
      this.realBasePath = await realpath(this.getResolvedBasePath());
    } catch {
      this.realBasePath = this.getResolvedBasePath();
    }
    return this.realBasePath;
  }

  async getRealInternalStorePath(): Promise<string> {
    if (this.realInternalStorePath) {
      // Re-check the lexical root on every access. A rolling process or an
      // operator-side repair can replace the directory with a symlink after
      // startup; the cached realpath must not make that substitution trusted.
      await this.assertRealInternalDirectory(this.getInternalStorePath());
      return this.realInternalStorePath;
    }
    const internalRoot = this.getInternalStorePath();
    const internalParent = path.dirname(internalRoot);
    const realInternalParent = await realpath(internalParent);
    // The metadata namespace is allowed outside the public root, but it must
    // remain within the same trusted parent and may not be redirected through
    // a symlink to an unrelated filesystem location.
    await assertPathChainWithinBasePath(
      realInternalParent,
      internalRoot,
      realpath,
    );
    try {
      const rootStats = await lstat(internalRoot);
      if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) {
        throw new Error("BunStorage metadata root must be a real directory");
      }
    } catch (error) {
      if (!isNotFoundError(error)) throw error;
    }
    await mkdir(internalRoot, { recursive: true });
    const createdRootStats = await lstat(internalRoot);
    if (createdRootStats.isSymbolicLink() || !createdRootStats.isDirectory()) {
      throw new Error("BunStorage metadata root must be a real directory");
    }
    await this.syncDirectory(internalParent);
    const resolvedRoot = await realpath(internalRoot);
    if (!isPathWithinBasePath(realInternalParent, resolvedRoot)) {
      throw new Error("BunStorage metadata path escapes its parent");
    }
    this.realInternalStorePath = resolvedRoot;
    return resolvedRoot;
  }

  async resolveExistingLegacyPath(filePath: string): Promise<string | null> {
    try {
      const realPath = await realpath(filePath);
      const realBasePath = await this.getRealBasePath();
      if (!isPathWithinBasePath(realBasePath, realPath)) {
        throw new Error("Path escapes base directory");
      }
      return realPath;
    } catch {
      return null;
    }
  }

  async resolveExistingInternalPath(filePath: string): Promise<string | null> {
    try {
      const realPath = await realpath(filePath);
      const realInternalRoot = await this.getRealInternalStorePath();
      if (!isPathWithinBasePath(realInternalRoot, realPath)) {
        throw new Error("BunStorage metadata path escapes its root");
      }
      return realPath;
    } catch {
      return null;
    }
  }

  private async assertRealInternalDirectory(
    directoryPath: string,
  ): Promise<void> {
    const directoryStats = await lstat(directoryPath);
    if (directoryStats.isSymbolicLink() || !directoryStats.isDirectory()) {
      throw new Error("BunStorage internal path must be a real directory");
    }
  }

  /**
   * Open an adapter-owned regular file without following a final symlink or
   * accepting a hardlink to an external inode. The lstat/fstat identity check
   * closes the realpath-to-open replacement window; callers read through the
   * returned descriptor rather than reopening the path.
   */
  private async openOwnedRegularFile(
    filePath: string,
    rootPath: string,
  ): Promise<{ handle: FileHandle; identity: FileIdentity }> {
    await this.assertOwnedPathChain(rootPath, filePath);
    const before = await lstat(filePath);
    if (
      before.isSymbolicLink() ||
      !before.isFile() ||
      // During an atomic rename/unlink, Bun can expose the just-unlinked
      // inode as nlink=0 for one stat result. It is still safe to open only
      // when no additional link (nlink>1) is present.
      before.nlink < 0 ||
      before.nlink > 1
    ) {
      throw new Error("BunStorage file is not an owned regular file");
    }
    const expected = fileIdentity(before);
    let handle: FileHandle | undefined;
    try {
      handle = await open(filePath, OPEN_READ_FLAGS);
      const after = fileIdentity(await handle.stat());
      if (!isSameFileIdentity(expected, after)) {
        throw new Error("BunStorage file changed while opening");
      }
      // Re-check the path after opening as well.  O_NOFOLLOW protects the
      // final component, while this catches a parent-directory replacement
      // that happened between the initial containment check and open().
      await this.assertOwnedPathChain(rootPath, filePath, false);
      return { handle, identity: after };
    } catch (error) {
      if (handle) await handle.close().catch(() => undefined);
      throw error;
    }
  }

  /**
   * Internal files are adapter-owned, so every path component must be a real
   * directory/file rather than a symlink.  realpath containment alone is not
   * sufficient: a symlink can point to another in-root inode and still win a
   * later path lookup, and the final lstat/open pair has a TOCTOU window.
   */
  private async assertOwnedPathChain(
    rootPath: string,
    targetPath: string,
    includeTarget = true,
  ): Promise<void> {
    const root = path.resolve(rootPath);
    const target = path.resolve(targetPath);
    if (!isPathWithinBasePath(root, target)) {
      throw new Error("BunStorage path escapes its owned root");
    }
    const relativePath = path.relative(root, target);
    let current = root;
    const components = relativePath ? relativePath.split(path.sep) : [];
    if (!includeTarget) components.pop();
    for (const component of components) {
      current = path.join(current, component);
      const stats = await lstat(current);
      if (stats.isSymbolicLink()) {
        throw new Error("BunStorage internal path contains a symlink");
      }
    }
  }

  async readOwnedInternalFileText(filePath: string): Promise<string> {
    const opened = await this.openOwnedInternalFile(filePath);
    try {
      return await readFileHandleText(opened.handle);
    } finally {
      await opened.handle.close().catch(() => undefined);
    }
  }

  async openOwnedInternalFile(
    filePath: string,
  ): Promise<{ handle: FileHandle; identity: FileIdentity }> {
    return this.openOwnedRegularFile(
      filePath,
      await this.getRealInternalStorePath(),
    );
  }

  private async assertOwnedRegularFile(
    filePath: string,
    rootPath: string,
  ): Promise<FileIdentity> {
    const opened = await this.openOwnedRegularFile(filePath, rootPath);
    await opened.handle.close();
    return opened.identity;
  }

  async assertOwnedInternalFile(filePath: string): Promise<FileIdentity> {
    return this.assertOwnedRegularFile(
      filePath,
      await this.getRealInternalStorePath(),
    );
  }

  /**
   * Remove only an owned regular file. A symlink or hardlink is left in place
   * for recovery/security inspection rather than unlinking an unowned inode.
   */
  private async unlinkOwnedRegularFile(
    filePath: string,
    rootPath: string,
  ): Promise<void> {
    try {
      await this.assertOwnedRegularFile(filePath, rootPath);
    } catch (error) {
      if (isNotFoundError(error)) return;
      return;
    }
    await unlink(filePath).catch(() => undefined);
  }

  async unlinkOwnedInternalFile(filePath: string): Promise<void> {
    await this.unlinkOwnedRegularFile(
      filePath,
      await this.getRealInternalStorePath(),
    );
  }

  async assertLegacyPathContained(filePath: string): Promise<void> {
    await assertPathChainWithinBasePath(
      await this.getRealBasePath(),
      filePath,
      realpath,
    );
  }

  async assertInternalPathContained(filePath: string): Promise<void> {
    await assertPathChainWithinBasePath(
      await this.getRealInternalStorePath(),
      filePath,
      realpath,
    );
  }

  async requireInternalObjectDirectory(objectPath: string): Promise<void> {
    await this.assertInternalPathContained(objectPath);
    await this.assertRealInternalDirectory(objectPath);
  }

  async prepareInternalObjectDirectory(objectPath: string): Promise<void> {
    await this.assertInternalPathContained(objectPath);
    await mkdir(objectPath, { recursive: true });
    await this.assertRealInternalDirectory(objectPath);
    await this.syncDirectory(path.dirname(objectPath));
  }

  async resolveExistingInternalDirectory(
    filePath: string,
  ): Promise<string | null> {
    // Recovery must report a namespace violation before trying soft resolution.
    await this.assertRealInternalDirectory(filePath);
    return this.resolveExistingInternalPath(filePath);
  }

  async openOwnedLegacyFile(
    filePath: string,
  ): Promise<{ handle: FileHandle; identity: FileIdentity }> {
    return this.openOwnedRegularFile(filePath, await this.getRealBasePath());
  }
}
