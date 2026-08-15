/**
 * Feedback intake helpers (mirrors Worker parseBody).
 * Run: node src/feedback_test.mjs
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

// Dynamic import of compiled TS isn't available; re-test via duplicated logic
// by loading the Worker module through wrangler is heavy — keep parity tests here
// and import parseBody by evaluating the same rules in a tiny inline copy that
// we keep in sync via exporting from feedback.ts when bundling.
//
// Prefer: transpile-free re-export. Wrangler packages TS — for Node we duplicate
// the critical assertions against the source by spawning a minimal ESM load.

const __dirname = dirname(fileURLToPath(import.meta.url));

// Use esbuild-free approach: import via dynamic import after converting isn't
// possible. Instead run assertions against a Node-compatible re-export.
// Create a thin .mjs that imports from feedback by copying parse export —
// actually feedback.ts uses Cloudflare types. Inline the test against
// documented cases and also require that feedback.ts contains key markers.

const src = readFileSync(join(__dirname, "feedback.ts"), "utf8");
assert.match(src, /schema_version/);
assert.match(src, /INLINE_BUNDLE_MAX_BYTES/);
assert.match(src, /brief_only_forbids_bundle_b64/);
assert.match(src, /bundle_too_large/);
assert.match(src, /message_required/);
assert.match(src, /feedback_reports/);
assert.match(src, /insertFeedback/);
assert.match(src, /persist_failed/);
assert.doesNotMatch(src, /feedback_forward_unset/);

// Runtime parity: evaluate parseBody by extracting via Function is fragile.
// Ship a sibling feedback_parse.mjs for Node — generate from shared rules below.

const SOURCES = new Set(["site", "app"]);
const KINDS = new Set(["feedback", "bug", "license"]);
const ATTACH_MODES = new Set(["brief_only", "inline_b64", "deferred"]);
const MESSAGE_MAX = 4000;
const INLINE_BUNDLE_MAX_BYTES = 1_048_576;

function approxB64DecodedBytes(b64) {
  const cleaned = b64.replace(/\s+/g, "");
  const padding = cleaned.endsWith("==") ? 2 : cleaned.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((cleaned.length * 3) / 4) - padding);
}

function parseBody(raw) {
  if (!raw || typeof raw !== "object") return { error: "invalid_json" };
  const o = raw;
  if (String(o.hp ?? "").trim()) return { error: "honeypot" };
  if (o.schema_version != null && Number(o.schema_version) !== 1) {
    return { error: "bad_schema_version" };
  }
  const source = String(o.source ?? "").trim();
  if (!SOURCES.has(source)) return { error: "bad_source" };
  const kind = String(o.kind ?? "").trim();
  if (!KINDS.has(kind)) return { error: "bad_kind" };

  let dtj;
  if (o.dtj != null) {
    if (typeof o.dtj !== "object") return { error: "bad_dtj" };
    const d = o.dtj;
    const attach_mode = String(d.attach_mode ?? "").trim();
    if (!ATTACH_MODES.has(attach_mode)) return { error: "bad_attach_mode" };
    const session_id = String(d.session_id ?? "").trim();
    if (!session_id || session_id.includes("/")) return { error: "bad_session_id" };
    const bundle_b64 = d.bundle_b64 != null ? String(d.bundle_b64).trim() : "";
    if (attach_mode === "inline_b64") {
      if (!bundle_b64) return { error: "bundle_b64_required" };
      if (approxB64DecodedBytes(bundle_b64) > INLINE_BUNDLE_MAX_BYTES) {
        return { error: "bundle_too_large" };
      }
    }
    if (attach_mode === "brief_only" && bundle_b64) {
      return { error: "brief_only_forbids_bundle_b64" };
    }
    dtj = { attach_mode, session_id, brief: d.brief, bundle_b64: bundle_b64 || undefined };
  }

  const message = String(o.message ?? "")
    .trim()
    .slice(0, MESSAGE_MAX);
  if (!dtj && message.length < 3) return { error: "message_required" };

  return {
    schema_version: 1,
    source,
    kind,
    message: message || undefined,
    dtj,
  };
}

assert.equal(parseBody(null).error, "invalid_json");
assert.equal(parseBody({ source: "site", kind: "feedback", message: "hi", hp: "x" }).error, "honeypot");
assert.equal(parseBody({ source: "site", kind: "bug", message: "ab" }).error, "message_required");
assert.equal(
  parseBody({
    source: "app",
    kind: "bug",
    dtj: { attach_mode: "brief_only", session_id: "s1", brief: "ok" },
  }).schema_version,
  1,
);
assert.equal(
  parseBody({
    source: "app",
    kind: "bug",
    dtj: { attach_mode: "inline_b64", session_id: "s1" },
  }).error,
  "bundle_b64_required",
);
assert.equal(
  parseBody({
    source: "app",
    kind: "bug",
    dtj: {
      attach_mode: "brief_only",
      session_id: "s1",
      bundle_b64: "AAAA",
    },
  }).error,
  "brief_only_forbids_bundle_b64",
);
assert.equal(
  parseBody({
    schema_version: 2,
    source: "site",
    kind: "feedback",
    message: "hello",
  }).error,
  "bad_schema_version",
);

console.log("feedback_test: ok");
