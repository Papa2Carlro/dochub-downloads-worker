/**
 * Lightweight checks for device_install sanitize helpers (run via node --test if desired).
 * Deploy smoke uses live Worker after D1 migrate.
 */
import assert from "node:assert/strict";

// Mirror sanitize rules inline for a quick sanity check without wrangler.
function sanitizePacks(packsIn) {
  const packs = [];
  for (const p of packsIn) {
    const id = String(p?.id || "").trim();
    if (!/^[a-z][a-z0-9._-]*$/.test(id) || id === "core") continue;
    packs.push({ id, enabled: Boolean(p.enabled) });
  }
  return packs;
}

assert.equal(sanitizePacks([{ id: "core" }]).length, 0);
assert.equal(sanitizePacks([{ id: "com.dochub.adapter.git", enabled: true }])[0].id, "com.dochub.adapter.git");
assert.equal(sanitizePacks([{ id: "Bad Id" }]).length, 0);
console.log("device_install sanitize ok");
