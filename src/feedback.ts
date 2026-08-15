/**
 * Public feedback intake (site + app) → D1 `feedback_reports`.
 * ADR 0026 FeedbackReport schema_version=1 (+ optional DTJ attach).
 *
 * POST /feedback
 * Optional secret: FEEDBACK_N8N_WEBHOOK_URL (best-effort fan-out; never required)
 */

export interface FeedbackEnv {
  COUNTERS: KVNamespace;
  LICENSES: D1Database;
  FEEDBACK_N8N_WEBHOOK_URL?: string;
}

const SOURCES = new Set(["site", "app"]);
const KINDS = new Set(["feedback", "bug", "license"]);
const ATTACH_MODES = new Set(["brief_only", "inline_b64", "deferred"]);
const CAPTURE_PROFILES = new Set([
  "Off",
  "LosslessSession",
  "FlightRecorder",
  "TriggeredLossless",
]);

const MESSAGE_MAX = 4000;
const EMAIL_MAX = 254;
const BRIEF_MAX = 16_384;
const SESSION_ID_MAX = 128;
const BUNDLE_ID_MAX = 128;
const RATE_LIMIT_PER_MINUTE = 5;
const RATE_TTL_SECONDS = 60;
/** ADR 0026 / platform-contracts FEEDBACK_INLINE_BUNDLE_MAX_BYTES */
const INLINE_BUNDLE_MAX_BYTES = 1_048_576;

export type FeedbackBody = {
  schema_version: 1;
  source: "site" | "app";
  kind: "feedback" | "bug" | "license";
  message?: string;
  email?: string;
  app_version?: string;
  locale?: string;
  capture?: {
    mode: "record_repro";
    session_id: string;
    started_at?: string;
    stopped_at?: string;
    capture_profile?: string;
  };
  dtj?: {
    attach_mode: "brief_only" | "inline_b64" | "deferred";
    session_id: string;
    bundle_id?: string;
    journal_sha256?: string;
    bundle_sha256?: string;
    event_count?: number;
    torn_tail?: boolean;
    complete_session?: boolean;
    brief?: string;
    bundle_b64?: string;
    bundle_bytes?: number;
  };
};

export function corsFeedback(): HeadersInit {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body, null, 2) + "\n", {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...corsFeedback(),
    },
  });
}

async function sha256Hex(text: string): Promise<string> {
  const dig = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return [...new Uint8Array(dig)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function clientIp(request: Request): string {
  return (
    request.headers.get("CF-Connecting-IP") ||
    request.headers.get("X-Forwarded-For")?.split(",")[0]?.trim() ||
    "unknown"
  );
}

function trimStr(v: unknown, max: number): string {
  return String(v ?? "")
    .trim()
    .slice(0, max);
}

function isSha256Hex(s: string): boolean {
  return /^[a-f0-9]{64}$/.test(s);
}

/** Approximate decoded size of base64 without allocating the buffer. */
function approxB64DecodedBytes(b64: string): number {
  const cleaned = b64.replace(/\s+/g, "");
  const padding = cleaned.endsWith("==") ? 2 : cleaned.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((cleaned.length * 3) / 4) - padding);
}

function parseCapture(
  raw: unknown,
): FeedbackBody["capture"] | { error: string } {
  if (raw == null) return undefined;
  if (!raw || typeof raw !== "object") return { error: "bad_capture" };
  const o = raw as Record<string, unknown>;
  if (trimStr(o.mode, 32) !== "record_repro") return { error: "bad_capture" };
  const session_id = trimStr(o.session_id, SESSION_ID_MAX);
  if (!session_id) return { error: "bad_capture" };
  // Reject path-like ids
  if (session_id.includes("/") || session_id.includes("\\")) {
    return { error: "bad_session_id" };
  }
  const capture_profile = o.capture_profile
    ? trimStr(o.capture_profile, 32)
    : undefined;
  if (capture_profile && !CAPTURE_PROFILES.has(capture_profile)) {
    return { error: "bad_capture_profile" };
  }
  return {
    mode: "record_repro",
    session_id,
    started_at: o.started_at ? trimStr(o.started_at, 40) : undefined,
    stopped_at: o.stopped_at ? trimStr(o.stopped_at, 40) : undefined,
    capture_profile,
  };
}

function parseDtj(raw: unknown): FeedbackBody["dtj"] | { error: string } {
  if (raw == null) return undefined;
  if (!raw || typeof raw !== "object") return { error: "bad_dtj" };
  const o = raw as Record<string, unknown>;
  const attach_mode = trimStr(o.attach_mode, 32);
  if (!ATTACH_MODES.has(attach_mode)) return { error: "bad_attach_mode" };
  const session_id = trimStr(o.session_id, SESSION_ID_MAX);
  if (!session_id) return { error: "bad_session_id" };
  if (session_id.includes("/") || session_id.includes("\\")) {
    return { error: "bad_session_id" };
  }

  const bundle_b64 = o.bundle_b64 != null ? String(o.bundle_b64).trim() : "";
  if (attach_mode === "inline_b64") {
    if (!bundle_b64) return { error: "bundle_b64_required" };
    const decoded = approxB64DecodedBytes(bundle_b64);
    if (decoded > INLINE_BUNDLE_MAX_BYTES) return { error: "bundle_too_large" };
  }
  if (attach_mode === "brief_only" && bundle_b64) {
    return { error: "brief_only_forbids_bundle_b64" };
  }

  const journal_sha256 = o.journal_sha256
    ? trimStr(o.journal_sha256, 64).toLowerCase()
    : undefined;
  if (journal_sha256 && !isSha256Hex(journal_sha256)) {
    return { error: "bad_journal_sha256" };
  }
  const bundle_sha256 = o.bundle_sha256
    ? trimStr(o.bundle_sha256, 64).toLowerCase()
    : undefined;
  if (bundle_sha256 && !isSha256Hex(bundle_sha256)) {
    return { error: "bad_bundle_sha256" };
  }

  let event_count: number | undefined;
  if (o.event_count != null) {
    const n = Number(o.event_count);
    if (!Number.isFinite(n) || n < 0 || !Number.isInteger(n)) {
      return { error: "bad_event_count" };
    }
    event_count = n;
  }

  let bundle_bytes: number | undefined;
  if (o.bundle_bytes != null) {
    const n = Number(o.bundle_bytes);
    if (!Number.isFinite(n) || n < 1 || !Number.isInteger(n)) {
      return { error: "bad_bundle_bytes" };
    }
    if (n > INLINE_BUNDLE_MAX_BYTES) return { error: "bundle_too_large" };
    bundle_bytes = n;
  }

  return {
    attach_mode: attach_mode as NonNullable<FeedbackBody["dtj"]>["attach_mode"],
    session_id,
    bundle_id: o.bundle_id ? trimStr(o.bundle_id, BUNDLE_ID_MAX) : undefined,
    journal_sha256,
    bundle_sha256,
    event_count,
    torn_tail: typeof o.torn_tail === "boolean" ? o.torn_tail : undefined,
    complete_session:
      typeof o.complete_session === "boolean" ? o.complete_session : undefined,
    brief: o.brief != null ? trimStr(o.brief, BRIEF_MAX) || undefined : undefined,
    bundle_b64:
      attach_mode === "inline_b64" && bundle_b64 ? bundle_b64 : undefined,
    bundle_bytes,
  };
}

export function parseBody(raw: unknown): FeedbackBody | { error: string } {
  if (!raw || typeof raw !== "object") return { error: "invalid_json" };
  const o = raw as Record<string, unknown>;

  const hp = trimStr(o.hp, 200);
  if (hp) return { error: "honeypot" };

  // schema_version optional for legacy clients → coerce to 1
  if (o.schema_version != null && Number(o.schema_version) !== 1) {
    return { error: "bad_schema_version" };
  }

  const source = trimStr(o.source, 16);
  if (!SOURCES.has(source)) return { error: "bad_source" };

  const kind = trimStr(o.kind, 32);
  if (!KINDS.has(kind)) return { error: "bad_kind" };

  const dtjParsed = parseDtj(o.dtj);
  if (dtjParsed && "error" in dtjParsed) return dtjParsed;
  const dtj = dtjParsed;

  const message = trimStr(o.message, MESSAGE_MAX);
  if (!dtj && message.length < 3) return { error: "message_required" };

  const emailRaw = trimStr(o.email, EMAIL_MAX);
  if (emailRaw && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailRaw)) {
    return { error: "bad_email" };
  }

  const captureParsed = parseCapture(o.capture);
  if (captureParsed && "error" in captureParsed) return captureParsed;

  return {
    schema_version: 1,
    source: source as FeedbackBody["source"],
    kind: kind as FeedbackBody["kind"],
    message: message || undefined,
    email: emailRaw || undefined,
    app_version: trimStr(o.app_version, 64) || undefined,
    locale: trimStr(o.locale, 16) || undefined,
    capture: captureParsed,
    dtj,
  };
}

async function rateLimited(
  env: FeedbackEnv,
  ipHash: string,
): Promise<boolean> {
  const key = `fb:${ipHash}`;
  const cur = Number((await env.COUNTERS.get(key)) || "0");
  if (cur >= RATE_LIMIT_PER_MINUTE) return true;
  await env.COUNTERS.put(key, String(cur + 1), {
    expirationTtl: RATE_TTL_SECONDS,
  });
  return false;
}

async function insertFeedback(
  env: FeedbackEnv,
  payload: FeedbackBody & { received_at: string; ip_hash: string },
): Promise<string> {
  const id = crypto.randomUUID();
  await env.LICENSES.prepare(
    `INSERT INTO feedback_reports (
      id, received_at, ip_hash, source, kind, email, message,
      app_version, locale, schema_version, has_dtj,
      dtj_attach_mode, dtj_session_id, payload_json, status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'new')`,
  )
    .bind(
      id,
      payload.received_at,
      payload.ip_hash,
      payload.source,
      payload.kind,
      payload.email || "",
      payload.message || "",
      payload.app_version || "",
      payload.locale || "",
      payload.schema_version,
      payload.dtj ? 1 : 0,
      payload.dtj?.attach_mode ?? null,
      payload.dtj?.session_id ?? null,
      JSON.stringify(payload),
    )
    .run();
  return id;
}

/** Optional n8n fan-out — never blocks / fails the user response. */
async function maybeForward(
  env: FeedbackEnv,
  payload: unknown,
): Promise<void> {
  const forwardUrl = (env.FEEDBACK_N8N_WEBHOOK_URL || "").trim();
  if (!forwardUrl) return;
  try {
    await fetch(forwardUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "User-Agent": "dochub-downloads-worker/feedback",
      },
      body: JSON.stringify(payload),
    });
  } catch {
    // ignore — D1 is SoT
  }
}

/**
 * Handle /feedback. Returns null if path/method do not match.
 */
export async function handleFeedbackRoute(
  request: Request,
  env: FeedbackEnv,
  path: string,
): Promise<Response | null> {
  if (path !== "/feedback") return null;

  if (request.method === "OPTIONS") {
    return new Response(null, { headers: corsFeedback() });
  }

  if (request.method !== "POST") {
    return json({ error: "method_not_allowed" }, 405);
  }

  if (!env.LICENSES) {
    return json({ error: "feedback_db_unset" }, 503);
  }

  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return json({ error: "invalid_json" }, 400);
  }

  const parsed = parseBody(raw);
  if ("error" in parsed) {
    if (parsed.error === "honeypot") {
      return json({ ok: true });
    }
    return json({ error: parsed.error }, 400);
  }

  const ip = clientIp(request);
  const ipHash = (await sha256Hex(ip)).slice(0, 16);

  if (await rateLimited(env, ipHash)) {
    return json({ error: "rate_limited" }, 429);
  }

  const payload = {
    ...parsed,
    received_at: new Date().toISOString(),
    ip_hash: ipHash,
  };

  let id: string;
  try {
    id = await insertFeedback(env, payload);
  } catch {
    return json({ error: "persist_failed" }, 500);
  }

  // Fire-and-forget optional fan-out (do not await failures)
  void maybeForward(env, { id, ...payload });

  return json({ ok: true, id });
}
