/**
 * Device install-set sync — no Doc Hub accounts.
 * Intent SoT on Worker/D1; .dhpack bytes stay on CDN + local extract (ADR 0022).
 *
 * Auth: machine_hash (license-style) + device_token (local secret; stored as sha256).
 */

export interface DeviceInstallEnv {
  LICENSES: D1Database;
}

type PackIntent = {
  id: string;
  version?: string | null;
  enabled?: boolean;
  source?: string | null;
  state?: string | null;
};

type InstallSetBody = {
  schema_version: 1;
  packs: PackIntent[];
  client_updated_at?: string;
};

function cors(): HeadersInit {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, PUT, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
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

async function sha256Hex(text: string): Promise<string> {
  const data = new TextEncoder().encode(text);
  const dig = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(dig)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function normalizeMachineHash(raw: string): string | null {
  const h = (raw || "").trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(h)) return null;
  return h;
}

function normalizeToken(raw: string): string | null {
  const t = (raw || "").trim();
  if (t.length < 16 || t.length > 128) return null;
  return t;
}

function sanitizeBody(raw: unknown): InstallSetBody | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const packsIn = o.packs;
  if (!Array.isArray(packsIn)) return null;
  const packs: PackIntent[] = [];
  for (const p of packsIn) {
    if (!p || typeof p !== "object") continue;
    const row = p as Record<string, unknown>;
    const id = String(row.id || "").trim();
    if (!/^[a-z][a-z0-9._-]*$/.test(id) || id === "core") continue;
    packs.push({
      id,
      version: row.version != null ? String(row.version) : null,
      enabled: Boolean(row.enabled),
      source: row.source != null ? String(row.source) : null,
      state: row.state != null ? String(row.state) : null,
    });
  }
  if (packs.length > 200) return null;
  return {
    schema_version: 1,
    packs,
    client_updated_at:
      typeof o.client_updated_at === "string" ? o.client_updated_at : undefined,
  };
}

export async function handleDeviceInstallRoute(
  request: Request,
  env: DeviceInstallEnv,
  path: string,
): Promise<Response | null> {
  if (!path.startsWith("/device/")) return null;

  if (request.method === "OPTIONS") {
    return new Response(null, { headers: cors() });
  }

  if (!env.LICENSES) {
    return json({ error: "d1_not_bound", hint: "bind LICENSES in wrangler.toml" }, 503);
  }

  if (path === "/device/install-set" && request.method === "GET") {
    return getInstallSet(request, env);
  }
  if (path === "/device/install-set" && request.method === "PUT") {
    return putInstallSet(request, env);
  }

  return json({ error: "not_found" }, 404);
}

async function getInstallSet(
  request: Request,
  env: DeviceInstallEnv,
): Promise<Response> {
  const url = new URL(request.url);
  const machineHash = normalizeMachineHash(
    url.searchParams.get("machine_hash") || "",
  );
  const token = normalizeToken(url.searchParams.get("device_token") || "");
  if (!machineHash || !token) {
    return json(
      { error: "bad_request", hint: "need machine_hash (64 hex) + device_token" },
      400,
    );
  }
  const tokenHash = await sha256Hex(token);
  const row = await env.LICENSES.prepare(
    `SELECT body, revision, updated_at, token_hash FROM device_install_sets
     WHERE machine_hash = ?`,
  )
    .bind(machineHash)
    .first<{
      body: string;
      revision: number;
      updated_at: string;
      token_hash: string;
    }>();

  if (!row) {
    return json({
      ok: true,
      exists: false,
      machine_hash: machineHash,
      revision: 0,
      packs: [],
    });
  }
  if (row.token_hash !== tokenHash) {
    return json({ error: "unauthorized", hint: "device_token mismatch" }, 401);
  }

  let parsed: InstallSetBody;
  try {
    parsed = JSON.parse(row.body) as InstallSetBody;
  } catch {
    return json({ error: "corrupt_body" }, 500);
  }

  return json({
    ok: true,
    exists: true,
    machine_hash: machineHash,
    revision: row.revision,
    updated_at: row.updated_at,
    schema_version: parsed.schema_version ?? 1,
    packs: parsed.packs ?? [],
    client_updated_at: parsed.client_updated_at ?? null,
  });
}

async function putInstallSet(
  request: Request,
  env: DeviceInstallEnv,
): Promise<Response> {
  let body: {
    machine_hash?: string;
    device_token?: string;
    packs?: unknown;
    client_updated_at?: string;
  };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return json({ error: "invalid_json" }, 400);
  }

  const machineHash = normalizeMachineHash(body.machine_hash || "");
  const token = normalizeToken(body.device_token || "");
  const set = sanitizeBody({
    packs: body.packs,
    client_updated_at: body.client_updated_at,
  });
  if (!machineHash || !token || !set) {
    return json(
      {
        error: "bad_request",
        hint: "need machine_hash, device_token (≥16), packs[] (≤200)",
      },
      400,
    );
  }

  const tokenHash = await sha256Hex(token);
  const now = new Date().toISOString();
  const existing = await env.LICENSES.prepare(
    `SELECT revision, token_hash FROM device_install_sets WHERE machine_hash = ?`,
  )
    .bind(machineHash)
    .first<{ revision: number; token_hash: string }>();

  if (existing && existing.token_hash !== tokenHash) {
    return json({ error: "unauthorized", hint: "device_token mismatch" }, 401);
  }

  const revision = (existing?.revision ?? 0) + 1;
  const payload = JSON.stringify({
    schema_version: 1,
    packs: set.packs,
    client_updated_at: set.client_updated_at ?? now,
  });

  await env.LICENSES.prepare(
    `INSERT INTO device_install_sets (machine_hash, token_hash, body, revision, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(machine_hash) DO UPDATE SET
       token_hash = excluded.token_hash,
       body = excluded.body,
       revision = excluded.revision,
       updated_at = excluded.updated_at`,
  )
    .bind(machineHash, tokenHash, payload, revision, now)
    .run();

  return json({
    ok: true,
    machine_hash: machineHash,
    revision,
    updated_at: now,
    pack_count: set.packs.length,
  });
}
