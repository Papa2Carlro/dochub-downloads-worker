/**
 * Doc Hub download tracker (Cloudflare Worker).
 *
 * Free ship (no R2 yet):
 *   GET /store/*           → proxy to STORE_ORIGIN (Pages hosts catalog + .dhpack)
 *   GET /                  → service index
 *   GET /stats             → KV counters (requires STATS_TOKEN)
 *
 * License keys (ADR 0024 draft):
 *   POST /license/gumroad-webhook|activate|deactivate|transfer|revoke
 *   GET  /license/status
 *
 * Device install-set (no accounts):
 *   PUT/GET /device/install-set  — machine_hash + device_token; intent only
 *
 * With R2 enabled (binding BUCKET):
 *   GET /d/{mac|win|linux} → count + stream/redirect installer
 *   GET /latest.json       → public updater manifest
 *   GET /v/{version}/{file}→ tracked object from R2
 */

import { corsLicense, handleLicenseRoute, type LicenseEnv } from "./license";
import { handleDeviceInstallRoute } from "./device_install";

export interface Env extends LicenseEnv {
  /** Optional until R2 is enabled in the Cloudflare Dashboard. */
  BUCKET?: R2Bucket;
  COUNTERS: KVNamespace;
  STATS_TOKEN?: string;
  PUBLIC_ORIGIN?: string;
  /** Pages origin hosting /store/catalog.json and .dhpack (free ship). */
  STORE_ORIGIN?: string;
}

type Os = "mac" | "win" | "linux";

type Manifest = {
  version?: string;
  installers?: Partial<Record<Os, string>>;
  platforms?: Record<string, { url?: string; signature?: string }>;
};

const OS_SET = new Set<Os>(["mac", "win", "linux"]);

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    if (request.method === "OPTIONS") {
      return new Response(null, {
        headers: path.startsWith("/license") ? corsLicense() : cors(),
      });
    }

    try {
      const license = await handleLicenseRoute(request, env, path);
      if (license) return license;

      const device = await handleDeviceInstallRoute(request, env, path);
      if (device) return device;

      if (path === "/" && request.method === "GET") {
        return json(
          {
            service: "doc-hub-downloads",
            mode: env.BUCKET ? "r2" : "store-proxy",
            endpoints: {
              store: "/store/catalog.json",
              mac: "/d/mac",
              win: "/d/win",
              linux: "/d/linux",
              manifest: "/latest.json",
              stats: "/stats?token=…",
              license_activate: "/license/activate",
              license_status: "/license/status",
              gumroad_webhook: "/license/gumroad-webhook",
              device_install_set: "/device/install-set",
            },
            store_origin: env.STORE_ORIGIN || null,
            d1: Boolean(env.LICENSES),
          },
          200,
        );
      }

      if (
        path.startsWith("/store/") &&
        (request.method === "GET" || request.method === "HEAD")
      ) {
        return proxyStore(path, env, request.method);
      }

      if (path === "/latest.json" && (request.method === "GET" || request.method === "HEAD")) {
        return serveLatestJson(env, request.method);
      }

      if (path === "/stats" && request.method === "GET") {
        return serveStats(url, env);
      }

      const d = path.match(/^\/d\/(mac|win|linux)$/);
      if (d && (request.method === "GET" || request.method === "HEAD")) {
        return trackedPlatformRedirect(d[1] as Os, env, url, request.method);
      }

      const v = path.match(/^\/v\/([^/]+)\/(.+)$/);
      if (v && (request.method === "GET" || request.method === "HEAD")) {
        const key = `v${v[1].replace(/^v/, "")}/${v[2]}`;
        return trackedObject(key, inferOsFromName(v[2]), env, request.method);
      }

      return json({ error: "not_found" }, 404);
    } catch (e) {
      return json({ error: String(e) }, 500);
    }
  },
};

function cors(): HeadersInit {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body, null, 2) + "\n", {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...cors(),
    },
  });
}

async function proxyStore(
  path: string,
  env: Env,
  method: string = "GET",
): Promise<Response> {
  const origin = (env.STORE_ORIGIN || "").replace(/\/$/, "");
  if (!origin) {
    return json({ error: "store_origin_unset" }, 503);
  }
  const upstream = await fetch(`${origin}${path}`, {
    method: method === "HEAD" ? "GET" : method,
    headers: { "User-Agent": "dochub-downloads-worker/0.1" },
  });
  const headers = new Headers(cors());
  const ct = upstream.headers.get("Content-Type");
  if (ct) headers.set("Content-Type", ct);
  headers.set(
    "Cache-Control",
    path.endsWith(".dhpack")
      ? "public, max-age=300"
      : "public, max-age=60",
  );
  if (method === "HEAD") {
    return new Response(null, { status: upstream.status, headers });
  }
  return new Response(upstream.body, { status: upstream.status, headers });
}

async function requireBucket(env: Env): Promise<R2Bucket | Response> {
  if (!env.BUCKET) {
    return json(
      {
        error: "r2_not_enabled",
        hint: "Enable R2 in Cloudflare Dashboard, create bucket dochub-downloads, uncomment [[r2_buckets]] in wrangler.toml, redeploy.",
        store: "/store/catalog.json",
      },
      503,
    );
  }
  return env.BUCKET;
}

async function readManifest(env: Env): Promise<Manifest | null | Response> {
  const bucket = await requireBucket(env);
  if (bucket instanceof Response) return bucket;
  const obj = await bucket.get("latest.json");
  if (!obj) return null;
  return JSON.parse(await obj.text()) as Manifest;
}

async function serveLatestJson(env: Env, method: string = "GET"): Promise<Response> {
  const bucket = await requireBucket(env);
  if (bucket instanceof Response) return bucket;
  const obj = await bucket.get("latest.json");
  if (!obj) return json({ error: "missing_latest_json" }, 404);
  const headers = new Headers(cors());
  headers.set("Content-Type", "application/json; charset=utf-8");
  headers.set("Cache-Control", "public, max-age=60");
  if (method === "HEAD") {
    if (obj.size != null) headers.set("Content-Length", String(obj.size));
    return new Response(null, { status: 200, headers });
  }
  return new Response(obj.body, { headers });
}

async function bump(env: Env, os: string): Promise<void> {
  const key = `dl:${os}`;
  const cur = Number((await env.COUNTERS.get(key)) || "0");
  await env.COUNTERS.put(key, String(cur + 1));
  const total = Number((await env.COUNTERS.get("dl:total")) || "0");
  await env.COUNTERS.put("dl:total", String(total + 1));
}

async function serveStats(url: URL, env: Env): Promise<Response> {
  const token = url.searchParams.get("token") || "";
  if (!env.STATS_TOKEN || token !== env.STATS_TOKEN) {
    return json({ error: "unauthorized" }, 401);
  }
  const mac = Number((await env.COUNTERS.get("dl:mac")) || "0");
  const win = Number((await env.COUNTERS.get("dl:win")) || "0");
  const linux = Number((await env.COUNTERS.get("dl:linux")) || "0");
  const total = Number((await env.COUNTERS.get("dl:total")) || "0");

  let devices: {
    count: number;
    last_updated_at: string | null;
  } | null = null;
  if (env.LICENSES) {
    try {
      const row = await env.LICENSES.prepare(
        `SELECT COUNT(*) AS c, MAX(updated_at) AS last_updated
         FROM device_install_sets`,
      ).first<{ c: number; last_updated: string | null }>();
      devices = {
        count: Number(row?.c ?? 0),
        last_updated_at: row?.last_updated ?? null,
      };
    } catch {
      devices = { count: 0, last_updated_at: null };
    }
  }

  return json({ mac, win, linux, total, devices });
}

function inferOsFromName(name: string): Os | "other" {
  const n = name.toLowerCase();
  if (n.endsWith(".dmg") || n.includes(".app.tar.gz")) return "mac";
  if (n.endsWith(".exe") || n.endsWith(".msi")) return "win";
  if (n.endsWith(".appimage") || n.endsWith(".deb") || n.endsWith(".rpm"))
    return "linux";
  return "other";
}

function installerKey(manifest: Manifest, os: Os): string | null {
  const direct = manifest.installers?.[os];
  if (direct) return direct;
  const platforms = manifest.platforms ?? {};
  if (os === "mac") {
    return (
      r2KeyFromUrl(platforms["darwin-aarch64"]?.url) ||
      r2KeyFromUrl(platforms["darwin-x86_64"]?.url)
    );
  }
  if (os === "win") return r2KeyFromUrl(platforms["windows-x86_64"]?.url);
  return (
    r2KeyFromUrl(platforms["linux-x86_64"]?.url) ||
    r2KeyFromUrl(platforms["linux-aarch64"]?.url)
  );
}

function r2KeyFromUrl(url?: string): string | null {
  if (!url) return null;
  if (!/^https?:\/\//i.test(url)) return url.replace(/^\//, "");
  try {
    const u = new URL(url);
    const m = u.pathname.match(/^\/v\/([^/]+)\/(.+)$/);
    if (m) return `v${m[1].replace(/^v/, "")}/${decodeURIComponent(m[2])}`;
  } catch {
    /* ignore */
  }
  return null;
}

async function trackedPlatformRedirect(
  os: Os,
  env: Env,
  reqUrl: URL,
  method: string = "GET",
): Promise<Response> {
  if (!OS_SET.has(os)) return json({ error: "bad_os" }, 400);
  const manifestOrErr = await readManifest(env);
  if (manifestOrErr instanceof Response) return manifestOrErr;
  if (!manifestOrErr) return json({ error: "missing_latest_json" }, 404);
  const key = installerKey(manifestOrErr, os);
  if (!key) return json({ error: `no_installer_for_${os}` }, 404);

  if (/^https?:\/\//i.test(key)) {
    // Prefer direct R2 key when URL points at this Worker — avoids
    // recursive HEAD/GET through the public edge.
    const asKey = r2KeyFromUrl(key);
    if (asKey) {
      return trackedObject(asKey, os, env, method);
    }
    if (method === "HEAD") {
      const probe = await fetch(key, { method: "HEAD", redirect: "follow" });
      return new Response(null, {
        status: probe.status,
        headers: cors(),
      });
    }
    await bump(env, os);
    return Response.redirect(key, 302);
  }

  return trackedObject(key, os, env, method);
}

async function trackedObject(
  key: string,
  os: Os | "other",
  env: Env,
  method: string = "GET",
): Promise<Response> {
  const bucket = await requireBucket(env);
  if (bucket instanceof Response) return bucket;
  const obj = await bucket.head(key);
  if (!obj) return json({ error: "object_not_found", key }, 404);

  const headers = new Headers(cors());
  headers.set(
    "Content-Type",
    obj.httpMetadata?.contentType ||
      guessContentType(key) ||
      "application/octet-stream",
  );
  headers.set(
    "Content-Disposition",
    `attachment; filename="${key.split("/").pop()}"`,
  );
  headers.set("Cache-Control", "private, no-store");
  if (obj.size != null) headers.set("Content-Length", String(obj.size));

  if (method === "HEAD") {
    return new Response(null, { status: 200, headers });
  }

  const bodyObj = await bucket.get(key);
  if (!bodyObj) return json({ error: "object_not_found", key }, 404);
  await bump(env, os === "other" ? "other" : os);
  return new Response(bodyObj.body, { headers });
}

function guessContentType(key: string): string | null {
  const n = key.toLowerCase();
  if (n.endsWith(".dmg")) return "application/x-apple-diskimage";
  if (n.endsWith(".exe")) return "application/vnd.microsoft.portable-executable";
  if (n.endsWith(".appimage")) return "application/octet-stream";
  if (n.endsWith(".deb")) return "application/vnd.debian.binary-package";
  if (n.endsWith(".json")) return "application/json";
  return null;
}
