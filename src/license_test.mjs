/**
 * Pure helper smoke test (no tsx): node src/license_test.mjs
 * Mirrors canonicalJson / sha256 behavior used by license.ts
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

function sortKeys(value) {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") {
    const out = {};
    for (const k of Object.keys(value).sort()) out[k] = sortKeys(value[k]);
    return out;
  }
  return value;
}

function canonicalJson(value) {
  return JSON.stringify(sortKeys(value));
}

assert.equal(canonicalJson({ b: 1, a: 2 }), '{"a":2,"b":1}');
assert.equal(
  canonicalJson({ z: { b: 1, a: 2 }, a: [3, 1] }),
  '{"a":[3,1],"z":{"a":2,"b":1}}',
);
const h = createHash("sha256").update("abc").digest("hex");
assert.equal(h.length, 64);
console.log("license_test: ok");
