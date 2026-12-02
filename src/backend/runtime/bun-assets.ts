import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import { isBackendPath } from "../lib/backend-paths.ts";
import type { BunRuntime } from "./compat-bun/types.ts";
import {
  isPathWithinBasePath,
  resolvePathWithinBasePath,
} from "./node-paths.ts";
import type { IStaticAssets } from "./types.ts";

declare const Bun: BunRuntime;

/**
 * Static file server for Bun
 */
// Extension -> MIME fallback for static assets, used when Bun.file.type is
// empty. Mirrors the worker's getMimeType so the self-host (Bun) path serves
// the same Content-Types as the Cloudflare ASSETS binding.
const ASSET_MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  // JSON-LD context documents (yurucommu.com/ns/*) need the ld+json media type
  // so strict JSON-LD processors accept a dereferenced @context.
  ".jsonld": "application/ld+json",
  ".jsonl": "application/x-ndjson",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".map": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
  ".txt": "text/plain; charset=utf-8",
};

function mimeFromExt(filePath: string): string {
  const ext = filePath.slice(filePath.lastIndexOf(".")).toLowerCase();
  return ASSET_MIME[ext] || "application/octet-stream";
}

export class BunAssets implements IStaticAssets {
  private basePath: string;
  private realBasePath: string | null = null;

  constructor(basePath: string) {
    this.basePath = basePath;
  }

  static create(basePath: string): BunAssets {
    return new BunAssets(basePath);
  }

  private getResolvedBasePath(): string {
    return path.resolve(this.basePath);
  }

  private async getRealBasePath(): Promise<string> {
    if (this.realBasePath) return this.realBasePath;
    try {
      this.realBasePath = await realpath(this.getResolvedBasePath());
    } catch {
      this.realBasePath = this.getResolvedBasePath();
    }
    return this.realBasePath;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    let filePath: string;
    try {
      filePath = resolvePathWithinBasePath(
        this.getResolvedBasePath(),
        `.${url.pathname}`,
      );
    } catch {
      return new Response("Forbidden", { status: 403 });
    }

    const realBasePath = await this.getRealBasePath();

    // A missing path falls back to the SPA's index.html ONLY when it is a
    // genuine CLIENT-SIDE route (/, /search, /profile, /post/<id>, ...), so a
    // deep link / refresh / shared URL loads the app instead of 404ing. It must
    // NOT serve the SPA when the path is either:
    //   - a real static ASSET request (a known asset extension) — a missing
    //     asset is a genuine 404, not the HTML shell; or
    //   - a BACKEND route prefix (/api, /ap, /.well-known, ...) — reaching the
    //     static handler means the API/AP route did not match, which an API/AP
    //     client expects as a 404, never an HTML 200.
    const lastDot = url.pathname.lastIndexOf(".");
    const ext = lastDot >= 0 ? url.pathname.slice(lastDot).toLowerCase() : "";
    const hasAssetExt = ext !== "" && ext !== ".html" && ext in ASSET_MIME;
    const spaFallbackEligible = !hasAssetExt && !isBackendPath(url.pathname);

    let realFilePath: string;
    try {
      realFilePath = await realpath(filePath);
    } catch {
      // Path does not exist: a client route falls back to the SPA shell; a real
      // asset or an unmatched backend route is a genuine 404.
      return spaFallbackEligible
        ? this.serveSpaIndex(realBasePath)
        : new Response("Not Found", { status: 404 });
    }

    try {
      if (!isPathWithinBasePath(realBasePath, realFilePath)) {
        return new Response("Forbidden", { status: 403 });
      }

      const stats = await stat(realFilePath);
      let servePath = realFilePath;
      let file = Bun.file(realFilePath);

      // If directory, serve its index.html.
      if (stats.isDirectory()) {
        const realIndexPath = await realpath(
          path.join(realFilePath, "index.html"),
        );
        if (!isPathWithinBasePath(realBasePath, realIndexPath)) {
          return new Response("Forbidden", { status: 403 });
        }
        servePath = realIndexPath;
        file = Bun.file(servePath);
      }

      if (await file.exists()) {
        // Set Content-Type explicitly from the file extension: the global
        // response pipeline emits X-Content-Type-Options: nosniff, so a missing
        // type makes the browser refuse to render the SPA / execute its module
        // scripts. (new Response(Bun.file) does not reliably propagate a type
        // through the Hono pipeline here, so set it ourselves.)
        return new Response(file, {
          headers: { "Content-Type": mimeFromExt(servePath) },
        });
      }

      return spaFallbackEligible
        ? this.serveSpaIndex(realBasePath)
        : new Response("Not Found", { status: 404 });
    } catch {
      return spaFallbackEligible
        ? this.serveSpaIndex(realBasePath)
        : new Response("Not Found", { status: 404 });
    }
  }

  /**
   * Serve the SPA shell (index.html) for client-side routes. Returns 404 only
   * if the bundle's index.html is genuinely missing.
   */
  private async serveSpaIndex(realBasePath: string): Promise<Response> {
    try {
      const realIndexPath = await realpath(
        path.join(this.getResolvedBasePath(), "index.html"),
      );
      if (!isPathWithinBasePath(realBasePath, realIndexPath)) {
        return new Response("Forbidden", { status: 403 });
      }
      const indexFile = Bun.file(realIndexPath);
      if (await indexFile.exists()) {
        return new Response(indexFile, {
          headers: { "Content-Type": "text/html; charset=utf-8" },
        });
      }
    } catch {
      // index.html missing/unreadable — fall through to 404.
    }
    return new Response("Not Found", { status: 404 });
  }
}
