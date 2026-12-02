import assert from "node:assert/strict";
import { appendFileSync, readFileSync } from "node:fs";
import { basename, join, resolve, sep } from "node:path";

const directory = process.env.YURUCOMMU_TEST_RELEASE_DIR;
const scenario = process.env.YURUCOMMU_TEST_RELEASE_SCENARIO;
assert(directory && ["BLOCKED", "INDETERMINATE"].includes(scenario));
const traceFile = join(directory, "trace.log");
const trace = (event) => appendFileSync(traceFile, event + "\n");
const repo = new URL("../../", import.meta.url);
const coreManifest = readFileSync(new URL("package.json", repo), "utf8");
const apiManifest = readFileSync(
  new URL("packages/api/package.json", repo),
  "utf8",
);
const core = JSON.parse(coreManifest);
const api = JSON.parse(apiManifest);
const commit = "a".repeat(40);
const version = core.version;

function assertFixturePath(path) {
  assert(resolve(path).startsWith(resolve(directory) + sep));
}

// The test's PATH invokes this fixture for each subprocess command.
function runCommand(command, args) {
  switch (command) {
    case "git": {
      const gitReplies = new Map([
        ["status --porcelain", ""],
        ["tag --points-at HEAD", `v${version}\n`],
        ["rev-parse HEAD", commit + "\n"],
        ["rev-parse --abbrev-ref HEAD", "main\n"],
      ]);
      const output = gitReplies.get(args.join(" "));
      assert(output !== undefined, `Unexpected fixture git arguments ${args}`);
      process.stdout.write(output);
      return;
    }
    case "bun":
      if (args[1] === "check") {
        assert.deepEqual(args, ["run", "check"]);
        trace("complete gate");
      } else {
        assert.deepEqual(args.slice(0, 4), [
          "run",
          "check:packed-consumer",
          "--",
          "--core-tarball",
        ]);
        assert.equal(args[5], "--api-tarball");
        assert.equal(args.length, 7);
        assertFixturePath(args[4]);
        assertFixturePath(args[6]);
        trace("exact tarball check");
      }
      return;
    case "tar": {
      assert.equal(args[0], "-xOf");
      assert.equal(args[2], "package/package.json");
      assertFixturePath(args[1]);
      assert(["core.tgz", "api.tgz"].includes(basename(args[1])));
      process.stdout.write(
        basename(args[1]) === "core.tgz" ? coreManifest : apiManifest,
      );
      return;
    }
    default:
      assert.equal(command, "npm");
  }
  switch (args[0]) {
    case "pack": {
      assert.deepEqual(args.slice(1, 4), [
        "--ignore-scripts",
        "--json",
        "--pack-destination",
      ]);
      assertFixturePath(args[4]);
      const { name } = JSON.parse(readFileSync("package.json", "utf8"));
      assert([core.name, api.name].includes(name));
      const member = name === core.name ? "core" : "api";
      process.stdout.write(
        JSON.stringify([
          {
            filename: `${member}.tgz`,
            integrity: `sha512-fixture-${member}`,
            files: [{ path: "package.json" }],
          },
        ]),
      );
      return;
    }
    case "whoami":
      trace("authentication");
      if (scenario === "BLOCKED") {
        process.stderr.write("fixture authentication failure\n");
        process.exitCode = 1;
      }
      return;
    case "publish":
      assert.equal(scenario, "INDETERMINATE");
      assertFixturePath(args[1]);
      assert.equal(basename(args[1]), "core.tgz");
      assert.deepEqual(args.slice(2), [
        "--access",
        "public",
        "--ignore-scripts",
      ]);
      trace("fake Core upload");
      return;
    default:
      throw new Error(`Unexpected fixture npm arguments ${args}`);
  }
}

const [command, ...args] = process.argv.slice(2);
if (command) {
  runCommand(command, args);
} else {
  // Install the fake registry before any production module is evaluated.
  globalThis.fetch = async (input) => {
    assert.equal(typeof input, "string");
    const url = new URL(input);
    assert.equal(url.origin, "https://registry.npmjs.org");
    const [encodedName, requestedVersion] = url.pathname.slice(1).split("/");
    const name = decodeURIComponent(encodedName);
    assert([core.name, api.name].includes(name));
    if (!requestedVersion) {
      const previous = `${version.split(".")[0]}.0.0-0`;
      return Response.json({ versions: { [previous]: {} } });
    }
    assert.equal(requestedVersion, version);
    if (!readFileSync(traceFile, "utf8").includes("fake Core upload\n")) {
      return new Response(null, { status: 404 });
    }
    assert.equal(name, core.name);
    trace("fake Core readback");
    return Response.json({ dist: { integrity: "sha512-fixture-mismatch" } });
  };
  process.argv.push("yurucommu-package-family");
  await import("../../scripts/deploy.mjs");
}
