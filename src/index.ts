/**
 * Doc Hub download tracker (Cloudflare Worker + R2).
 *
 * Routes:
 *   GET /d/{mac|win|linux}  → count + 302 to latest installer
 *   GET /latest.json        → public updater manifest (from R2)
 *   GET /v/{version}/{file} → count + stream/redirect object from R2
 *   GET /stats              → JSON counters (requires ?token=STATS_TOKEN)
 *   GET /                   → tiny index of platforms
 *
 * R2 layout (bucket BINDING name: BUCKET):
 *   latest.json
 *   v0.1.0/Doc.Hub_0.1.0_aarch64.dmg
 *   v0.1.0/...
 *
 * latest.json may include:
 *   { "version": "0.1.0", "installers": { "mac": "v0.1.0/foo.dmg", ... }, "platforms": { ... } }
 * installers values are R2 object keys (or absolute https URLs).
 */

export interface Env {
  BUCKET: R2Bucket;
  /** KV namespace for download counters */
  COUNTERS: KVNamespace;
  /** Optional shared secret for GET /stats?token=… */
  STATS_TOKEN?: string;
  /** Public origin shown in redirects, e.g. https://downloads.doc-hub.app */
  PUBLIC_ORIGIN?: string;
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
      return new Response(null, { headers: cors() });
    }

    try {
      if (path === "/" && request.method === "GET") {
        return json(
          {
            service: "doc-hub-downloads",
            endpoints: {
              mac: "/d/mac",
              win: "/d/win",
              linux: "/d/linux",
              manifest: "/latest.json",
              stats: "/stats?token=…",
            },
          },
          200,
        );
      }

      if (path === "/latest.json" && request.method === "GET") {
        return serveLatestJson(env);
      }

      if (path === "/stats" && request.method === "GET") {
        return serveStats(url, env);
      }

      const d = path.match(/^\/d\/(mac|win|linux)$/);
      if (d && request.method === "GET") {
        return trackedPlatformRedirect(d[1] as Os, env, url);
      }

      const v = path.match(/^\/v\/([^/]+)\/(.+)$/);
      if (v && request.method === "GET") {
        const key = `v${v[1].replace(/^v/, "")}/${v[2]}`;
        return trackedObject(key, inferOsFromName(v[2]), env);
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

async function readManifest(env: Env): Promise<Manifest | null> {
  const obj = await env.BUCKET.get("latest.json");
  if (!obj) return null;
  return JSON.parse(await obj.text()) as Manifest;
}

async function serveLatestJson(env: Env): Promise<Response> {
  const obj = await env.BUCKET.get("latest.json");
  if (!obj) return json({ error: "missing_latest_json" }, 404);
  const headers = new Headers(cors());
  headers.set("Content-Type", "application/json; charset=utf-8");
  headers.set("Cache-Control", "public, max-age=60");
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
  return json({ mac, win, linux, total });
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

/** Prefer R2 key; if absolute URL to same host path /v/… extract key. */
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
): Promise<Response> {
  if (!OS_SET.has(os)) return json({ error: "bad_os" }, 400);
  const manifest = await readManifest(env);
  if (!manifest) return json({ error: "missing_latest_json" }, 404);
  const key = installerKey(manifest, os);
  if (!key) return json({ error: `no_installer_for_${os}` }, 404);

  if (/^https?:\/\//i.test(key)) {
    await bump(env, os);
    return Response.redirect(key, 302);
  }

  return trackedObject(key, os, env, reqUrl);
}

async function trackedObject(
  key: string,
  os: Os | "other",
  env: Env,
  reqUrl?: URL,
): Promise<Response> {
  const obj = await env.BUCKET.get(key);
  if (!obj) return json({ error: "object_not_found", key }, 404);

  await bump(env, os === "other" ? "other" : os);

  // Prefer redirect to a stable public URL when PUBLIC_ORIGIN is set (cheaper egress via R2 custom domain).
  // If the object is only reachable via Worker binding, stream it.
  const origin = (env.PUBLIC_ORIGIN || reqUrl?.origin || "").replace(/\/$/, "");
  const m = key.match(/^v([^/]+)\/(.+)$/);
  if (origin && m) {
    // Same worker path — would recurse. Stream instead.
  }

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
  return new Response(obj.body, { headers });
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
