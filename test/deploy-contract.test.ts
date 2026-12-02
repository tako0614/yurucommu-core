import { expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

function repositoryFiles(
  root: string,
  include: (name: string) => boolean,
): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(root)) {
    const filePath = join(root, entry);
    if (statSync(filePath).isDirectory()) {
      files.push(...repositoryFiles(filePath, include));
    } else if (include(entry)) {
      files.push(filePath);
    }
  }
  return files;
}

test("package-family deploy entrypoint exposes a side-effect-free contract", () => {
  const result = Bun.spawnSync({
    cmd: ["bun", "scripts/deploy.mjs", "--contract"],
    cwd: repoRoot,
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(result.exitCode).toBe(0);
  expect(new TextDecoder().decode(result.stderr)).toBe("");

  const contract = JSON.parse(new TextDecoder().decode(result.stdout)) as {
    kind: string;
    surfaces: Array<{
      surface: string;
      triggers: string[];
      requiresScripts: string[];
      obligations: Record<string, string>;
    }>;
  };
  expect(contract.kind).toBe("takos.deploy-contract@v2");
  expect(contract.surfaces).toHaveLength(1);
  expect(contract.surfaces[0]?.surface).toBe("yurucommu-package-family");
  expect(contract.surfaces[0]?.triggers).toEqual(["published-identity"]);
  expect(contract.surfaces[0]?.requiresScripts).toEqual([
    "check",
    "check:packed-consumer",
  ]);
  expect(contract.surfaces[0]?.obligations["no-overwrite"]).toBeTruthy();
});

test("package publication has one owning deploy entrypoint", () => {
  const forbidden =
    /npm\s+publish|publishPreparedPackage|publish-package-resumable\.mjs|(?:NODE_AUTH_TOKEN|NPM_TOKEN|inputs\.publish)/u;
  const forbiddenWriter =
    /npm\s+publish|publishPreparedPackage|publish-package-resumable\.mjs|inputs\.publish/u;

  for (const workflowPath of repositoryFiles(
    join(repoRoot, ".github/workflows"),
    (name) => /\.(?:yml|yaml)$/u.test(name),
  )) {
    expect(readFileSync(workflowPath, "utf8"), workflowPath).not.toMatch(
      forbidden,
    );
  }

  for (const manifestPath of [
    join(repoRoot, "package.json"),
    join(repoRoot, "packages/api/package.json"),
  ]) {
    expect(readFileSync(manifestPath, "utf8"), manifestPath).not.toMatch(
      forbidden,
    );
  }

  const allowed = new Set(["deploy.mjs", "publish-package-resumable.mjs"]);
  for (const filePath of repositoryFiles(join(repoRoot, "scripts"), (name) =>
    /\.(?:mjs|ts)$/u.test(name),
  )) {
    if (allowed.has(basename(filePath)) || filePath.endsWith(".test.ts")) {
      continue;
    }
    if (basename(filePath) === "npm-publish-auth.mjs") {
      // This helper names legacy token variables only to reject them; it must
      // never become a second writer or call the standalone publisher.
      expect(readFileSync(filePath, "utf8"), filePath).not.toMatch(
        forbiddenWriter,
      );
      continue;
    }
    expect(readFileSync(filePath, "utf8"), filePath).not.toMatch(forbidden);
  }

  const publisherSource = readFileSync(
    join(repoRoot, "scripts/publish-package-resumable.mjs"),
    "utf8",
  );
  expect(publisherSource).toMatch(/if\s*\(import\.meta\.main\)/u);
  expect(publisherSource).toMatch(
    /const\s+checkOnly\s*=\s*argv\.includes\("--check-only"\)[\s\S]*if\s*\(!checkOnly\)/u,
  );
  expect(publisherSource).toMatch(/standalone publisher is check-only/u);
});

test("standalone publisher refuses mutation without check-only", () => {
  const result = Bun.spawnSync({
    cmd: ["bun", "scripts/publish-package-resumable.mjs"],
    cwd: repoRoot,
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(result.exitCode).not.toBe(0);
  expect(new TextDecoder().decode(result.stderr)).toContain(
    "standalone publisher is check-only",
  );
});

const childFixture = fileURLToPath(
  new URL("./fixtures/deploy-failure.mjs", import.meta.url),
);

test.each(["BLOCKED", "INDETERMINATE"])(
  "deploy reports %s when fake package publication fails",
  (scenario) => {
    const directory = mkdtempSync(join(tmpdir(), "core-deploy-failure-"));
    const bin = join(directory, "bin");
    const traceFile = join(directory, "trace.log");
    try {
      mkdirSync(bin);
      writeFileSync(traceFile, "");
      for (const tool of ["git", "bun", "npm", "tar"]) {
        writeFileSync(
          join(bin, tool),
          '#!/bin/sh\nexec "$YURUCOMMU_TEST_RELEASE_BUN" --no-env-file "$YURUCOMMU_TEST_RELEASE_SCRIPT" "${0##*/}" "$@"\n',
          { mode: 0o700 },
        );
      }
      const result = Bun.spawnSync({
        cmd: [process.execPath, "--no-env-file", childFixture],
        cwd: directory,
        env: {
          PATH: bin,
          TMPDIR: directory,
          TMP: directory,
          TEMP: directory,
          YURUCOMMU_TEST_RELEASE_BUN: process.execPath,
          YURUCOMMU_TEST_RELEASE_SCRIPT: childFixture,
          YURUCOMMU_TEST_RELEASE_DIR: directory,
          YURUCOMMU_TEST_RELEASE_SCENARIO: scenario,
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      const stderr = new TextDecoder().decode(result.stderr);
      const trace = readFileSync(traceFile, "utf8").trim().split("\n");
      expect(result.exitCode, stderr).toBe(1);
      const reportStart = stderr.lastIndexOf("\n{");
      expect(reportStart, stderr).toBeGreaterThanOrEqual(0);
      const report = JSON.parse(stderr.slice(reportStart));
      expect(report).toMatchObject({
        kind: "takos.package-candidate@v1",
        status: scenario,
        actions: [],
      });
      expect(
        report.packages.map((entry: { name: string }) => entry.name),
      ).toEqual(["@takosjp/yurucommu-core", "@takosjp/yurucommu-api"]);

      const beforePublish = [
        "complete gate",
        "exact tarball check",
        "authentication",
      ];
      if (scenario === "BLOCKED") {
        expect(stderr).toContain("fixture authentication failure");
        expect(stderr).toContain("deploy failed before the npm target changed");
        expect(trace).toEqual(beforePublish);
      } else {
        expect(stderr).toContain("registry integrity readback failed");
        expect(stderr).toContain("deploy failed after the npm target changed");
        expect(trace).toEqual([
          ...beforePublish,
          "fake Core upload",
          "fake Core readback",
        ]);
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  },
);
