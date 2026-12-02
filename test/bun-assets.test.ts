import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { BunAssets } from "../src/backend/runtime/bun-assets.ts";

test("BunAssets blocks symlink escapes and still serves normal files", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "yurucommu-assets-"));
  const assetsPath = path.join(root, "assets");
  const outsidePath = path.join(root, "outside");
  const linkPath = path.join(assetsPath, "link");

  try {
    await mkdir(assetsPath, { recursive: true });
    await mkdir(outsidePath, { recursive: true });
    await writeFile(path.join(assetsPath, "index.html"), "home");
    await writeFile(path.join(assetsPath, "app.txt"), "ok");
    await writeFile(path.join(outsidePath, "secret.txt"), "secret");
    await symlink(outsidePath, linkPath, "dir");

    const assets = BunAssets.create(assetsPath);
    const okResponse = await assets.fetch(
      new Request("https://example.test/app.txt"),
    );
    expect(okResponse.status).toEqual(200);
    expect(await okResponse.text()).toEqual("ok");

    const forbiddenResponse = await assets.fetch(
      new Request("https://example.test/link/secret.txt"),
    );
    expect(forbiddenResponse.status).toEqual(403);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
