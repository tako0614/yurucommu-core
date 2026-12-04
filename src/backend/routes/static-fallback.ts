import type { R2Bucket } from "@cloudflare/workers-types";
import type { Handler } from "hono";
import { isBackendPath } from "../lib/backend-paths.ts";
import type { Logger } from "../lib/logger.ts";
import type { Env, Variables } from "../types.ts";

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".eot": "application/vnd.ms-fontobject",
  ".webp": "image/webp",
  ".wasm": "application/wasm",
};

function getMimeType(path: string): string {
  const ext = path.slice(path.lastIndexOf(".")).toLowerCase();
  return MIME_TYPES[ext] || "application/octet-stream";
}

export function createStaticFallback(
  log: Pick<Logger, "error">,
): Handler<{ Bindings: Env; Variables: Variables }> {
  return async (c) => {
    const url = new URL(c.req.url);
    // A request that reaches the static fallback under a backend route prefix
    // means no API / AP / media route matched it — return a genuine JSON 404
    // instead of the SPA HTML shell. Without this, the Cloudflare ASSETS binding
    // (single-page-application mode) served index.html with a 200 for unmatched
    // /api/* paths, so an API client (or our own fetch) got HTML 200 instead of
    // a 404 — the Bun runtime already guarded this; share one source of truth.
    if (isBackendPath(url.pathname)) {
      return c.json({ error: "Not Found", code: "NOT_FOUND" }, 404);
    }

    if (c.env.ASSETS) {
      const response = await c.env.ASSETS.fetch(c.req.raw);
      const method = c.req.method.toUpperCase();
      if (
        response.status === 404 &&
        (method === "GET" || method === "HEAD") &&
        !url.pathname.includes(".")
      ) {
        const indexUrl = new URL(c.req.url);
        indexUrl.pathname = "/index.html";
        indexUrl.search = "";
        return c.env.ASSETS.fetch(new Request(indexUrl, c.req.raw));
      }
      return response;
    }

    const storage = (c.env as { STORAGE?: R2Bucket }).STORAGE;
    if (storage) {
      let assetPath = url.pathname;

      if (assetPath === "/" || assetPath === "") {
        assetPath = "/index.html";
      }

      const r2Key = `_assets${assetPath}`;

      try {
        const object = await storage.get(r2Key);
        if (object) {
          const headers = new Headers();
          headers.set("Content-Type", getMimeType(assetPath));
          headers.set(
            "Cache-Control",
            assetPath.includes("/assets/")
              ? "public, max-age=31536000, immutable"
              : "public, max-age=3600",
          );
          if (object.httpEtag) {
            headers.set("ETag", object.httpEtag);
          }
          return new Response(object.body as unknown as BodyInit, { headers });
        }

        if (!assetPath.includes(".")) {
          const indexObject = await storage.get("_assets/index.html");
          if (indexObject) {
            const headers = new Headers();
            headers.set("Content-Type", "text/html; charset=utf-8");
            headers.set("Cache-Control", "no-cache");
            return new Response(indexObject.body as unknown as BodyInit, {
              headers,
            });
          }
        }
      } catch (err) {
        log.error("Failed to serve asset from R2", {
          event: "assets.r2.serve_failed",
          error: err,
        });
      }
    }

    return c.json(
      {
        error: "Static assets not configured",
        message:
          "This instance is running in API-only mode. Frontend assets are not available.",
        hint: "Access /api/* endpoints for API functionality.",
      },
      503,
    );
  };
}
