/**
 * Pack license keys + machine seats (ADR 0024 draft).
 * Seller SoT in D1; client gets Ed25519-signed .lic after activate.
 */

export interface LicenseEnv {
  LICENSES: D1Database;
  GUMROAD_WEBHOOK_SECRET?: string;
  /** PKCS8 Ed25519 private key, base64 DER (openssl pkcs8 -topk8 -nocrypt -outform DER | base64). */
  DOCHUB_LICENSE_SIGNING_KEY?: string;
  /** JSON map gumroad product_id/permalink → pack_id. */
  GUMROAD_PACK_MAP?: string;
  /** Default seats when creating a license. */
  LICENSE_DEFAULT_SEATS?: string;
}

type LicenseRow = {
  key: string;
  pack_id: string;
  email: string;
  seats: number;
  status: "active" | "revoked";
  gumroad_sale_id: string | null;
  created_at: string;
};

export function corsLicense(): HeadersInit {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
  };
}

export function jsonLicense(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body, null, 2) + "\n", {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...corsLicense(),
    },
  });
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(obj).sort()) {
      out[k] = sortKeys(obj[k]);
    }
    return out;
  }
  return value;
}

export async function sha256Hex(text: string): Promise<string> {
  const buf = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return [...new Uint8Array(buf)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export function keyIdFromKey(key: string): Promise<string> {
  return sha256Hex(key.trim()).then((h) => h.slice(0, 16));
}

function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64.replace(/\s+/g, ""));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToB64(bytes: ArrayBuffer | Uint8Array): string {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = "";
  for (let i = 0; i < u8.length; i++) s += String.fromCharCode(u8[i]!);
  return btoa(s);
}

async function importSigningKey(b64: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "pkcs8",
    b64ToBytes(b64),
    { name: "Ed25519" },
    false,
    ["sign"],
  );
}

export async function signLicPayload(
  payload: Record<string, unknown>,
  signingKeyB64: string,
): Promise<{ payload: Record<string, unknown>; sig: string }> {
  const key = await importSigningKey(signingKeyB64);
  const canonical = canonicalJson(payload);
  const sig = await crypto.subtle.sign(
    { name: "Ed25519" },
    key,
    new TextEncoder().encode(canonical),
  );
  return { payload, sig: bytesToB64(sig) };
}

function defaultSeats(env: LicenseEnv): number {
  const n = Number(env.LICENSE_DEFAULT_SEATS || "2");
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 2;
}

function parsePackMap(env: LicenseEnv): Record<string, string> {
  if (!env.GUMROAD_PACK_MAP) {
    return {
      "visual-ship": "com.dochub.pack.visual-ship",
      "visual-ship-gate": "com.dochub.pack.visual-ship",
      "dtj": "com.dochub.pack.dtj",
      "dtj-trace-gate": "com.dochub.pack.dtj",
    };
  }
  try {
    return JSON.parse(env.GUMROAD_PACK_MAP) as Record<string, string>;
  } catch {
    return {};
  }
}

function resolvePackId(
  env: LicenseEnv,
  productId: string,
  permalink: string,
  explicit?: string,
): string | null {
  if (explicit && explicit.trim()) return explicit.trim();
  const map = parsePackMap(env);
  return map[productId] || map[permalink] || null;
}

function nowIso(): string {
  return new Date().toISOString();
}

function genKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `DH-${hex.slice(0, 8)}-${hex.slice(8, 16)}-${hex.slice(16, 24)}`.toUpperCase();
}

async function readJsonOrForm(request: Request): Promise<Record<string, string>> {
  const ct = request.headers.get("Content-Type") || "";
  if (ct.includes("application/json")) {
    const body = (await request.json()) as Record<string, unknown>;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(body)) {
      if (v == null) continue;
      out[k] = typeof v === "string" ? v : String(v);
    }
    return out;
  }
  const text = await request.text();
  const params = new URLSearchParams(text);
  const out: Record<string, string> = {};
  for (const [k, v] of params.entries()) out[k] = v;
  return out;
}

function webhookAuthorized(
  request: Request,
  url: URL,
  env: LicenseEnv,
  body: Record<string, string>,
): boolean {
  const secret = env.GUMROAD_WEBHOOK_SECRET || "";
  if (!secret) return false;
  const auth = request.headers.get("Authorization") || "";
  if (auth === `Bearer ${secret}`) return true;
  if (url.searchParams.get("secret") === secret) return true;
  if (body.secret === secret || body.webhook_secret === secret) return true;
  return false;
}

export async function handleLicenseRoute(
  request: Request,
  env: LicenseEnv,
  path: string,
): Promise<Response | null> {
  if (!path.startsWith("/license")) return null;

  if (request.method === "OPTIONS") {
    return new Response(null, { headers: corsLicense() });
  }

  if (!env.LICENSES) {
    return jsonLicense({ error: "d1_not_bound", hint: "bind LICENSES in wrangler.toml" }, 503);
  }

  if (path === "/license/gumroad-webhook" && request.method === "POST") {
    return gumroadWebhook(request, env);
  }
  if (path === "/license/activate" && request.method === "POST") {
    return activate(request, env);
  }
  if (path === "/license/deactivate" && request.method === "POST") {
    return deactivate(request, env);
  }
  if (path === "/license/transfer" && request.method === "POST") {
    return transfer(request, env);
  }
  if (path === "/license/status" && request.method === "GET") {
    return status(request, env);
  }
  if (path === "/license/revoke" && request.method === "POST") {
    return revoke(request, env);
  }

  return jsonLicense({ error: "not_found" }, 404);
}

async function gumroadWebhook(
  request: Request,
  env: LicenseEnv,
): Promise<Response> {
  const url = new URL(request.url);
  const body = await readJsonOrForm(request);
  if (!webhookAuthorized(request, url, env, body)) {
    return jsonLicense({ error: "unauthorized" }, 401);
  }

  const saleId =
    body.sale_id || body.sale_id_hash || body.id || body.purchase_id || "";
  const email = body.email || body.purchaser_email || "";
  const productId = body.product_id || body.product_numeric_id || "";
  const permalink =
    body.product_permalink || body.permalink || body.short_product_id || "";
  const packId = resolvePackId(
    env,
    productId,
    permalink,
    body.pack_id || body.custom_fields_pack_id,
  );
  if (!packId) {
    return jsonLicense(
      {
        error: "unknown_product",
        product_id: productId,
        permalink,
        hint: "set GUMROAD_PACK_MAP or send pack_id",
      },
      400,
    );
  }

  if (saleId) {
    const existing = await env.LICENSES.prepare(
      "SELECT key, pack_id, seats, status FROM licenses WHERE gumroad_sale_id = ?",
    )
      .bind(saleId)
      .first<LicenseRow>();
    if (existing) {
      return jsonLicense({
        ok: true,
        idempotent: true,
        key: existing.key,
        pack_id: existing.pack_id,
        seats: existing.seats,
        status: existing.status,
      });
    }
  }

  const key =
    (body.license_key || body.license_keys || body.key || "").trim() ||
    genKey();
  const seats = defaultSeats(env);
  const created = nowIso();

  try {
    await env.LICENSES.prepare(
      `INSERT INTO licenses (key, pack_id, email, seats, status, gumroad_sale_id, created_at)
       VALUES (?, ?, ?, ?, 'active', ?, ?)`,
    )
      .bind(key, packId, email, seats, saleId || null, created)
      .run();
  } catch (e) {
    // Race on unique sale_id or duplicate key
    if (saleId) {
      const again = await env.LICENSES.prepare(
        "SELECT key, pack_id, seats, status FROM licenses WHERE gumroad_sale_id = ?",
      )
        .bind(saleId)
        .first<LicenseRow>();
      if (again) {
        return jsonLicense({
          ok: true,
          idempotent: true,
          key: again.key,
          pack_id: again.pack_id,
          seats: again.seats,
          status: again.status,
        });
      }
    }
    return jsonLicense({ error: "insert_failed", detail: String(e) }, 500);
  }

  return jsonLicense({
    ok: true,
    key,
    pack_id: packId,
    seats,
    status: "active",
    gumroad_sale_id: saleId || null,
  });
}

async function activate(request: Request, env: LicenseEnv): Promise<Response> {
  if (!env.DOCHUB_LICENSE_SIGNING_KEY) {
    return jsonLicense(
      { error: "signing_key_unset", hint: "wrangler secret put DOCHUB_LICENSE_SIGNING_KEY" },
      503,
    );
  }
  let body: { key?: string; pack_id?: string; machine_hash?: string };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return jsonLicense({ error: "invalid_json" }, 400);
  }
  const key = (body.key || "").trim();
  const packId = (body.pack_id || "").trim();
  const machineHash = (body.machine_hash || "").trim().toLowerCase();
  if (!key || !packId || !machineHash || machineHash.length < 16) {
    return jsonLicense(
      { error: "bad_request", hint: "need key, pack_id, machine_hash" },
      400,
    );
  }

  const lic = await env.LICENSES.prepare(
    "SELECT * FROM licenses WHERE key = ?",
  )
    .bind(key)
    .first<LicenseRow>();
  if (!lic) return jsonLicense({ error: "invalid_key" }, 403);
  if (lic.status === "revoked") {
    return jsonLicense({ error: "revoked" }, 403);
  }
  if (lic.pack_id !== packId) {
    return jsonLicense(
      { error: "pack_mismatch", expected: lic.pack_id },
      403,
    );
  }

  const existing = await env.LICENSES.prepare(
    "SELECT status FROM activations WHERE key = ? AND machine_hash = ?",
  )
    .bind(key, machineHash)
    .first<{ status: string }>();

  if (existing?.status === "active") {
    // Re-issue .lic for same seat
  } else if (existing?.status === "deactivated") {
    await env.LICENSES.prepare(
      `UPDATE activations SET status = 'active', activated_at = ?, deactivated_at = NULL
       WHERE key = ? AND machine_hash = ?`,
    )
      .bind(nowIso(), key, machineHash)
      .run();
  } else {
    const activeCount = await env.LICENSES.prepare(
      "SELECT COUNT(*) AS n FROM activations WHERE key = ? AND status = 'active'",
    )
      .bind(key)
      .first<{ n: number }>();
    const n = Number(activeCount?.n || 0);
    if (n >= lic.seats) {
      return jsonLicense(
        { error: "seats_exhausted", seats: lic.seats, active: n },
        403,
      );
    }
    await env.LICENSES.prepare(
      `INSERT INTO activations (key, machine_hash, status, activated_at, deactivated_at)
       VALUES (?, ?, 'active', ?, NULL)`,
    )
      .bind(key, machineHash, nowIso())
      .run();
  }

  const issuedAt = nowIso();
  const payload = {
    pack_id: packId,
    key_id: await keyIdFromKey(key),
    machine_hash: machineHash,
    seats: lic.seats,
    issued_at: issuedAt,
    status: "active",
  };
  const licBlob = await signLicPayload(payload, env.DOCHUB_LICENSE_SIGNING_KEY);
  return jsonLicense({ ok: true, lic: licBlob });
}

async function deactivate(
  request: Request,
  env: LicenseEnv,
): Promise<Response> {
  let body: { key?: string; machine_hash?: string; pack_id?: string };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return jsonLicense({ error: "invalid_json" }, 400);
  }
  const key = (body.key || "").trim();
  const machineHash = (body.machine_hash || "").trim().toLowerCase();
  if (!key || !machineHash) {
    return jsonLicense({ error: "bad_request" }, 400);
  }
  const lic = await env.LICENSES.prepare(
    "SELECT status, pack_id FROM licenses WHERE key = ?",
  )
    .bind(key)
    .first<LicenseRow>();
  if (!lic) return jsonLicense({ error: "invalid_key" }, 403);
  if (body.pack_id && body.pack_id !== lic.pack_id) {
    return jsonLicense({ error: "pack_mismatch" }, 403);
  }

  const res = await env.LICENSES.prepare(
    `UPDATE activations SET status = 'deactivated', deactivated_at = ?
     WHERE key = ? AND machine_hash = ? AND status = 'active'`,
  )
    .bind(nowIso(), key, machineHash)
    .run();

  return jsonLicense({
    ok: true,
    deactivated: (res.meta?.changes || 0) > 0,
  });
}

async function transfer(request: Request, env: LicenseEnv): Promise<Response> {
  let body: {
    key?: string;
    pack_id?: string;
    from_machine_hash?: string;
    to_machine_hash?: string;
  };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return jsonLicense({ error: "invalid_json" }, 400);
  }
  const key = (body.key || "").trim();
  const from = (body.from_machine_hash || "").trim().toLowerCase();
  const to = (body.to_machine_hash || "").trim().toLowerCase();
  const packId = (body.pack_id || "").trim();
  if (!key || !from || !to || from === to) {
    return jsonLicense({ error: "bad_request" }, 400);
  }

  // Atomic-ish: deactivate from, then activate to via same activate logic
  const deactReq = new Request("http://local/license/deactivate", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ key, machine_hash: from, pack_id: packId || undefined }),
  });
  const deact = await deactivate(deactReq, env);
  if (!deact.ok) return deact;

  const actReq = new Request("http://local/license/activate", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      key,
      pack_id: packId,
      machine_hash: to,
    }),
  });
  // pack_id required for activate — load if missing
  if (!packId) {
    const lic = await env.LICENSES.prepare(
      "SELECT pack_id FROM licenses WHERE key = ?",
    )
      .bind(key)
      .first<{ pack_id: string }>();
    if (!lic) return jsonLicense({ error: "invalid_key" }, 403);
    const actReq2 = new Request("http://local/license/activate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        key,
        pack_id: lic.pack_id,
        machine_hash: to,
      }),
    });
    const act = await activate(actReq2, env);
    if (!act.ok) return act;
    const data = (await act.json()) as Record<string, unknown>;
    return jsonLicense({ ok: true, transferred: true, ...data });
  }

  const act = await activate(actReq, env);
  if (!act.ok) return act;
  const data = (await act.json()) as Record<string, unknown>;
  return jsonLicense({ ok: true, transferred: true, ...data });
}

async function status(request: Request, env: LicenseEnv): Promise<Response> {
  const url = new URL(request.url);
  const key = (url.searchParams.get("key") || "").trim();
  if (!key) return jsonLicense({ error: "bad_request" }, 400);

  const lic = await env.LICENSES.prepare(
    "SELECT pack_id, seats, status, email FROM licenses WHERE key = ?",
  )
    .bind(key)
    .first<LicenseRow>();
  if (!lic) return jsonLicense({ error: "invalid_key" }, 404);

  const active = await env.LICENSES.prepare(
    "SELECT COUNT(*) AS n FROM activations WHERE key = ? AND status = 'active'",
  )
    .bind(key)
    .first<{ n: number }>();

  const last4 = key.length <= 4 ? "****" : key.slice(-4);
  return jsonLicense({
    ok: true,
    key_last4: last4,
    pack_id: lic.pack_id,
    status: lic.status,
    seats: lic.seats,
    seats_used: Number(active?.n || 0),
    email_domain: lic.email.includes("@")
      ? lic.email.split("@")[1]
      : null,
  });
}

async function revoke(request: Request, env: LicenseEnv): Promise<Response> {
  // Operator helper (same webhook secret) for refund/abuse dogfood
  const url = new URL(request.url);
  let body: Record<string, string> = {};
  try {
    body = (await request.json()) as Record<string, string>;
  } catch {
    body = {};
  }
  if (!webhookAuthorized(request, url, env, body)) {
    return jsonLicense({ error: "unauthorized" }, 401);
  }
  const key = (body.key || "").trim();
  if (!key) return jsonLicense({ error: "bad_request" }, 400);
  const res = await env.LICENSES.prepare(
    "UPDATE licenses SET status = 'revoked' WHERE key = ?",
  )
    .bind(key)
    .run();
  return jsonLicense({
    ok: true,
    revoked: (res.meta?.changes || 0) > 0,
  });
}
