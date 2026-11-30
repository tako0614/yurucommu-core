/** Private lease owner identity and liveness policy for BunStorage. */

const LEASE_BOOT_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const LEASE_PID_NAMESPACE_ID_PATTERN = /^pid:\[[1-9][0-9]*\]$/u;
const LEASE_PROCESS_START_TOKEN_PATTERN = /^[0-9]{1,32}$/u;
const LEASE_TOKEN_MAX_LENGTH = 128;

type LeaseProcessIdentity = {
  bootId: string;
  pidNamespaceId: string;
  processStartToken: string;
};

type LeaseOwner = {
  version: 2;
  pid: number;
  token: string;
  processIdentity: LeaseProcessIdentity;
};

type LeaseOwnerState = "live" | "dead" | "unknown";

export type LeaseProcessProbe = {
  readPidNamespace(pid: number): Promise<string>;
  readPidStat(pid: number): Promise<string>;
  signal0(pid: number): void;
};

function hasExactObjectKeys(
  value: Record<string, unknown>,
  expected: readonly string[],
): boolean {
  const keys = Object.keys(value).sort();
  return (
    keys.length === expected.length &&
    expected.every((key, index) => keys[index] === key)
  );
}

function parseLeaseProcessIdentity(
  value: unknown,
): LeaseProcessIdentity | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (
    !hasExactObjectKeys(record, [
      "bootId",
      "pidNamespaceId",
      "processStartToken",
    ]) ||
    typeof record.bootId !== "string" ||
    !LEASE_BOOT_ID_PATTERN.test(record.bootId) ||
    typeof record.pidNamespaceId !== "string" ||
    !LEASE_PID_NAMESPACE_ID_PATTERN.test(record.pidNamespaceId) ||
    typeof record.processStartToken !== "string" ||
    !LEASE_PROCESS_START_TOKEN_PATTERN.test(record.processStartToken)
  ) {
    return undefined;
  }
  return {
    bootId: record.bootId,
    pidNamespaceId: record.pidNamespaceId,
    processStartToken: record.processStartToken,
  };
}

function parseLeaseOwner(ownerText: string): LeaseOwner | undefined {
  try {
    const value = JSON.parse(ownerText) as unknown;
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      return undefined;
    }
    const record = value as Record<string, unknown>;
    const processIdentity = parseLeaseProcessIdentity(record.processIdentity);
    if (
      !hasExactObjectKeys(record, [
        "pid",
        "processIdentity",
        "token",
        "version",
      ]) ||
      record.version !== 2 ||
      typeof record.pid !== "number" ||
      !Number.isSafeInteger(record.pid) ||
      record.pid <= 0 ||
      typeof record.token !== "string" ||
      record.token.length === 0 ||
      record.token.length > LEASE_TOKEN_MAX_LENGTH ||
      !processIdentity
    ) {
      return undefined;
    }
    return {
      version: 2,
      pid: record.pid,
      token: record.token,
      processIdentity,
    };
  } catch {
    return undefined;
  }
}

function parseProcessStartToken(statText: string): string | undefined {
  // /proc/<pid>/stat field 2 is parenthesized and may itself contain spaces or
  // parentheses. The final ')' closes it; field 22 is then tail index 19.
  const commandEnd = statText.lastIndexOf(")");
  if (commandEnd < 0) return undefined;
  const token = statText
    .slice(commandEnd + 1)
    .trim()
    .split(/\s+/u)[19];
  return token && LEASE_PROCESS_START_TOKEN_PATTERN.test(token)
    ? token
    : undefined;
}

export function createBunStorageLeaseOwner({
  isNotFoundError,
  readFile,
  readlink,
}: Pick<typeof import("node:fs/promises"), "readFile" | "readlink"> & {
  isNotFoundError(error: unknown): boolean;
}) {
  const defaultLeaseProcessProbe: LeaseProcessProbe = {
    readPidNamespace(pid) {
      return readlink(`/proc/${pid}/ns/pid`);
    },
    readPidStat(pid) {
      return readFile(`/proc/${pid}/stat`, "utf8");
    },
    signal0(pid) {
      process.kill(pid, 0);
    },
  };

  async function loadLocalLeaseProcessIdentity(): Promise<
    LeaseProcessIdentity | undefined
  > {
    try {
      const [bootId, pidNamespaceId, statText] = await Promise.all([
        readFile("/proc/sys/kernel/random/boot_id", "utf8"),
        readlink("/proc/self/ns/pid"),
        readFile("/proc/self/stat", "utf8"),
      ]);
      return parseLeaseProcessIdentity({
        bootId: bootId.trim(),
        pidNamespaceId,
        processStartToken: parseProcessStartToken(statText),
      });
    } catch {
      return undefined;
    }
  }

  let localLeaseProcessIdentity:
    Promise<LeaseProcessIdentity | undefined> | undefined;

  function getLocalLeaseProcessIdentity(): Promise<
    LeaseProcessIdentity | undefined
  > {
    localLeaseProcessIdentity ??= loadLocalLeaseProcessIdentity();
    return localLeaseProcessIdentity;
  }

  function pidIsDefinitelyAbsent(
    pid: number,
    probe: LeaseProcessProbe,
  ): boolean {
    try {
      probe.signal0(pid);
      return false;
    } catch (error) {
      return (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        (error as { code?: unknown }).code === "ESRCH"
      );
    }
  }

  async function classifyLeaseOwner(
    owner: LeaseOwner,
    probe: LeaseProcessProbe,
  ): Promise<LeaseOwnerState> {
    const localIdentity = await getLocalLeaseProcessIdentity();
    if (
      !localIdentity ||
      owner.processIdentity.bootId !== localIdentity.bootId ||
      owner.processIdentity.pidNamespaceId !== localIdentity.pidNamespaceId
    ) {
      return "unknown";
    }

    let targetNamespaceId: string;
    try {
      targetNamespaceId = await probe.readPidNamespace(owner.pid);
    } catch (error) {
      if (!isNotFoundError(error)) return "unknown";
      // hidepid=2 deliberately presents a live different-UID process as ENOENT.
      // Only ESRCH from signal 0 corroborates that this same-boot/same-namespace
      // PID is absent; EPERM and every other result remain unknown/fail-safe.
      return pidIsDefinitelyAbsent(owner.pid, probe) ? "dead" : "unknown";
    }
    if (targetNamespaceId !== localIdentity.pidNamespaceId) return "unknown";

    let targetStat: string;
    try {
      targetStat = await probe.readPidStat(owner.pid);
    } catch (error) {
      if (!isNotFoundError(error)) return "unknown";
      return pidIsDefinitelyAbsent(owner.pid, probe) ? "dead" : "unknown";
    }
    const targetStartToken = parseProcessStartToken(targetStat);
    if (!targetStartToken) return "unknown";
    return targetStartToken === owner.processIdentity.processStartToken
      ? "live"
      : "dead";
  }

  const emittedLeaseDiagnostics = new Set<string>();

  function reportUnknownLeaseRetention(): void {
    const code = "lease-owner-unknown";
    if (emittedLeaseDiagnostics.has(code)) return;
    emittedLeaseDiagnostics.add(code);
    console.warn(
      "BunStorage retained an unverifiable lease; automatic reclaim is disabled. Confirm that no writer is active before operator cleanup (lease-owner-unknown).",
    );
  }

  return {
    defaultLeaseProcessProbe,
    getLocalLeaseProcessIdentity,
    parseLeaseOwner,
    classifyLeaseOwner,
    reportUnknownLeaseRetention,
  };
}
