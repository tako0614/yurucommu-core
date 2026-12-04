/** Persisted reader and writer lease files for BunStorage. */
import type { FileHandle } from "node:fs/promises";
import path from "node:path";
import type {
  createBunStorageLeaseOwner,
  LeaseProcessProbe,
} from "./bun-storage-lease-owner.ts";
import {
  fileIdentity,
  isNotFoundError,
  readFileHandleText,
  type BunStorageFiles,
  type FileIdentity,
} from "./bun-storage-files.ts";

export const TEMP_MARKER = "tmp-";
export const LEASE_SUFFIX = "lease";
const READER_LEASE_MARKER = "reader-";

export type TempLease = (() => Promise<void>) & {
  assertOwned(): Promise<void>;
};

type LiveLeaseState = {
  generations: Set<string>;
  reader: boolean;
};

type LeaseOperations = Pick<
  typeof import("node:fs/promises"),
  "open" | "readdir"
> &
  Omit<
    ReturnType<typeof createBunStorageLeaseOwner>,
    "defaultLeaseProcessProbe"
  > & {
    writeBufferFully(handle: FileHandle, buffer: Uint8Array): Promise<void>;
  };

export class BunStorageLeases {
  constructor(
    private readonly files: BunStorageFiles,
    private readonly leaseProcessProbe: LeaseProcessProbe,
    private readonly operations: LeaseOperations,
  ) {}

  async createTempLease(
    objectPath: string,
    leaseId: string,
    kind: "generation" | "reader" = "generation",
  ): Promise<TempLease> {
    const { getLocalLeaseProcessIdentity, open, writeBufferFully } =
      this.operations;
    const marker = kind === "reader" ? READER_LEASE_MARKER : "";
    const leasePath = path.join(
      objectPath,
      `${TEMP_MARKER}${marker}${leaseId}.${LEASE_SUFFIX}`,
    );
    const leaseToken = crypto.randomUUID();
    const processIdentity = await getLocalLeaseProcessIdentity();
    const leaseOwner = JSON.stringify({
      version: 2,
      pid: process.pid,
      token: leaseToken,
      // A missing /proc identity is deliberately persisted as unknown. This
      // writer can still release its own inode/token, but a later process must
      // retain it for operator inspection rather than guess that it is dead.
      processIdentity: processIdentity ?? null,
    });
    let leaseHandle: FileHandle | undefined;
    let leaseIdentity: FileIdentity | undefined;
    try {
      leaseHandle = await open(leasePath, "wx");
      await writeBufferFully(leaseHandle, new TextEncoder().encode(leaseOwner));
      await leaseHandle.sync();
      leaseIdentity = fileIdentity(await leaseHandle.stat());
      await this.files.assertOwnedInternalFile(leasePath);
    } catch (error) {
      if (leaseHandle) await leaseHandle.close().catch(() => undefined);
      await this.files.unlinkOwnedInternalFile(leasePath);
      throw error;
    }

    const ownsLease = async (): Promise<boolean> => {
      if (!leaseHandle || !leaseIdentity) return false;
      let currentPathHandle: FileHandle | undefined;
      try {
        const heldIdentity = fileIdentity(await leaseHandle.stat());
        if (
          heldIdentity.nlink !== 1 ||
          heldIdentity.dev !== leaseIdentity.dev ||
          heldIdentity.ino !== leaseIdentity.ino ||
          heldIdentity.mode !== leaseIdentity.mode
        ) {
          return false;
        }
        const opened = await this.files.openOwnedInternalFile(leasePath);
        currentPathHandle = opened.handle;
        if (
          opened.identity.dev !== leaseIdentity.dev ||
          opened.identity.ino !== leaseIdentity.ino ||
          opened.identity.mode !== leaseIdentity.mode
        ) {
          return false;
        }
        return (await readFileHandleText(currentPathHandle)) === leaseOwner;
      } catch {
        return false;
      } finally {
        if (currentPathHandle) {
          await currentPathHandle.close().catch(() => undefined);
        }
      }
    };

    let released = false;
    const release = async () => {
      if (released) return;
      released = true;
      try {
        if (await ownsLease())
          await this.files.unlinkOwnedInternalFile(leasePath);
      } finally {
        await leaseHandle?.close().catch(() => undefined);
        leaseHandle = undefined;
      }
    };
    return Object.assign(release, {
      async assertOwned(): Promise<void> {
        if (released || !(await ownsLease())) {
          throw new Error("BunStorage writer lease ownership lost");
        }
      },
    });
  }

  async createReaderLease(key: string): Promise<TempLease | undefined> {
    const objectPath = this.files.internalObjectPath(key);
    try {
      await this.files.requireInternalObjectDirectory(objectPath);
      return await this.createTempLease(
        objectPath,
        crypto.randomUUID(),
        "reader",
      );
    } catch (error) {
      if (isNotFoundError(error)) return undefined;
      throw error;
    }
  }

  async isLiveTempLease(leasePath: string): Promise<boolean> {
    const { classifyLeaseOwner, parseLeaseOwner, reportUnknownLeaseRetention } =
      this.operations;
    let leaseHandle: FileHandle | undefined;
    try {
      try {
        const opened = await this.files.openOwnedInternalFile(leasePath);
        leaseHandle = opened.handle;
      } catch (error) {
        if (isNotFoundError(error)) return false;
        reportUnknownLeaseRetention();
        return true;
      }

      const leaseOwner = parseLeaseOwner(await readFileHandleText(leaseHandle));
      if (!leaseOwner) {
        reportUnknownLeaseRetention();
        return true;
      }
      const state = await classifyLeaseOwner(
        leaseOwner,
        this.leaseProcessProbe,
      );
      if (state === "unknown") reportUnknownLeaseRetention();
      // Absence or a different start token is proof that this exact local
      // process incarnation is dead. Every other state is fail-safe retained.
      return state !== "dead";
    } catch {
      reportUnknownLeaseRetention();
      return true;
    } finally {
      if (leaseHandle) await leaseHandle.close().catch(() => undefined);
    }
  }

  async liveTempLeases(
    objectPath: string,
    entries: Array<{ name: string; isDirectory(): boolean }>,
  ): Promise<LiveLeaseState> {
    const generations = new Set<string>();
    let reader = false;
    for (const entry of entries) {
      if (entry.isDirectory()) continue;
      const generationMatch = entry.name.match(
        /^tmp-([0-9a-f-]{16,})\.lease$/u,
      );
      const readerMatch = entry.name.match(
        /^tmp-reader-([0-9a-f-]{16,})\.lease$/u,
      );
      if (!generationMatch && !readerMatch) continue;
      const leasePath = path.join(objectPath, entry.name);
      if (await this.isLiveTempLease(leasePath)) {
        if (readerMatch) reader = true;
        else generations.add(generationMatch![1]!);
      } else {
        await this.files.unlinkOwnedInternalFile(leasePath);
      }
    }
    return { generations, reader };
  }

  async hasLiveReaderLease(objectPath: string): Promise<boolean> {
    const { readdir } = this.operations;
    try {
      const entries = await readdir(objectPath, { withFileTypes: true });
      return (await this.liveTempLeases(objectPath, entries)).reader;
    } catch {
      return false;
    }
  }
}
