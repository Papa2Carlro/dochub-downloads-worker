#!/usr/bin/env node
/**
 * Generate Ed25519 license signing keypair.
 * Private → Worker secret DOCHUB_LICENSE_SIGNING_KEY (PKCS8 DER base64).
 * Public PEM → ship with Doc Hub (_launcher/keys/license_ed25519.pub.pem).
 */
import { generateKeyPairSync } from "node:crypto";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";

const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const privDer = privateKey.export({ type: "pkcs8", format: "der" });
const pubPem = publicKey.export({ type: "spki", format: "pem" });
const privPem = privateKey.export({ type: "pkcs8", format: "pem" });
const b64 = Buffer.from(privDer).toString("base64");

const outDir = resolve(process.cwd());
writeFileSync(resolve(outDir, ".license_signing.pem"), privPem);
writeFileSync(resolve(outDir, ".license_signing.b64"), b64 + "\n");
writeFileSync(resolve(outDir, ".license_verify.pub.pem"), pubPem);

console.log("Wrote .license_signing.pem / .license_signing.b64 (gitignored)");
console.log("Public PEM:\n" + pubPem);
console.log("\nSet Worker secret:");
console.log("  pnpm exec wrangler secret put DOCHUB_LICENSE_SIGNING_KEY");
console.log("  # paste the base64 from .license_signing.b64");
console.log("\nCopy public PEM into doc-hub:");
console.log(
  "  packages/doc-memory-mcp/src/doc_memory_mcp/_launcher/keys/license_ed25519.pub.pem",
);
