#!/usr/bin/env node
/**
 * Download a GitHub Release from Papa2Carlro/dochub-releases and upload to R2,
 * rewriting latest.json URLs to the downloads Worker.
 *
 * Usage:
 *   GITHUB_TOKEN=… node scripts/sync-release-to-r2.mjs v0.1.0
 *
 * Requires: wrangler logged in; R2 bucket dochub-downloads bound.
 */
import { mkdir, writeFile, readFile, readdir } from "node:fs/promises";
import { spawnSync } from "node:child_process";

import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const tag = (process.argv[2] || "").trim();
if (!tag) {
  console.error("Usage: node scripts/sync-release-to-r2.mjs v0.1.0");
  process.exit(1);
}
const version = tag.replace(/^v/, "");
const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || process.env.DIST_GITHUB_TOKEN;
if (!token) {
  console.error("Set GITHUB_TOKEN (contents:read on Papa2Carlro/dochub-releases)");
  process.exit(1);
}

const DIST_REPO = "Papa2Carlro/dochub-releases";
const WORKER = "https://dochub-downloads.dochubhq.workers.dev";
const BUCKET = "dochub-downloads";
const outDir = path.join(__dirname, "..", ".sync-release", version);

async function gh(apiPath) {
  const res = await fetch(`https://api.github.com${apiPath}`, {
    headers: {
      Authorization: `token ${token}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "dochub-r2-sync",
    },
  });
  if (!res.ok) throw new Error(`${apiPath} ${res.status} ${await res.text()}`);
  return res.json();
}

await mkdir(outDir, { recursive: true });
const release = await gh(`/repos/${DIST_REPO}/releases/tags/${tag}`);
console.log("release", release.name, "assets", release.assets?.length);

for (const asset of release.assets || []) {
  const dest = path.join(outDir, asset.name);
  console.log("download", asset.name);
  const res = await fetch(asset.url, {
    headers: {
      Authorization: `token ${token}`,
      Accept: "application/octet-stream",
      "User-Agent": "dochub-r2-sync",
    },
    redirect: "follow",
  });
  if (!res.ok) throw new Error(`download ${asset.name}: ${res.status}`);
  await writeFile(dest, Buffer.from(await res.arrayBuffer()));
}

const latestPath = path.join(outDir, "latest.json");
let latest = JSON.parse(await readFile(latestPath, "utf8"));
const platforms = latest.platforms || {};
const localNames = new Set(await readdir(outDir));
for (const [k, v] of Object.entries(platforms)) {
  if (!v?.url) continue;
  let name = decodeURIComponent(v.url.split("/").pop());
  // GH asset names may use dots where the builder used spaces
  if (!localNames.has(name)) {
    const dotted = name.replace(/ /g, ".");
    if (localNames.has(dotted)) name = dotted;
  }
  // Prefer exact local filename; do not encode dots into %20
  v.url = `${WORKER}/v/${version}/${encodeURIComponent(name).replace(/%20/g, ".")}`;
}
// macos-latest produces aarch64 .app.tar.gz without arch in the name
if (platforms["darwin-x86_64"] && !platforms["darwin-aarch64"]) {
  const mac = localNames.has("Doc.Hub.app.tar.gz") || [...localNames].some((n) => n.endsWith(".app.tar.gz"));
  if (mac) {
    platforms["darwin-aarch64"] = { ...platforms["darwin-x86_64"] };
    delete platforms["darwin-x86_64"];
  }
}
const installers = { ...(latest.installers || {}) };
// Prefer real installer artifacts (DMG/EXE/AppImage) over updater archives.
const preferName = (os) => {
  const names = [...localNames];
  if (os === "mac") {
    return (
      names.find((n) => /\.dmg$/i.test(n)) ||
      names.find((n) => /\.app\.tar\.gz$/i.test(n))
    );
  }
  if (os === "win") {
    return names.find((n) => /\.exe$/i.test(n));
  }
  return (
    names.find((n) => /\.AppImage$/i.test(n)) ||
    names.find((n) => /\.deb$/i.test(n))
  );
};
for (const os of ["mac", "win", "linux"]) {
  const name = preferName(os);
  if (name) {
    installers[os] = `${WORKER}/v/${version}/${encodeURIComponent(name).replace(/%20/g, ".")}`;
  }
}
for (const [plat, os] of [
  ["darwin-aarch64", "mac"],
  ["darwin-x86_64", "mac"],
  ["windows-x86_64", "win"],
  ["linux-x86_64", "linux"],
]) {
  const url = platforms[plat]?.url;
  if (url && !installers[os]) installers[os] = url;
}
latest = {
  ...latest,
  version: latest.version || version,
  installers,
  platforms,
};
await writeFile(latestPath, JSON.stringify(latest, null, 2) + "\n");
console.log("rewrote latest.json → Worker URLs", Object.keys(platforms));
console.log("installers", installers);

function wranglerPut(local, key) {
  const r = spawnSync(
    "npx",
    ["wrangler", "r2", "object", "put", `${BUCKET}/${key}`, "--file", local, "--remote"],
    { cwd: path.join(__dirname, ".."), stdio: "inherit", shell: process.platform === "win32" },
  );
  if (r.status !== 0) process.exit(r.status || 1);
}

for (const name of await readdir(outDir)) {
  if (name === "latest.json") continue;
  wranglerPut(path.join(outDir, name), `v${version}/${name}`);
}
wranglerPut(latestPath, "latest.json");
console.log("done. smoke:", `${WORKER}/latest.json`);

async function smokeUrl(url, label) {
  const head = await fetch(url, { method: "HEAD", redirect: "follow" });
  if (!head.ok) {
    // Some CDNs mishandle HEAD — fall back to ranged GET.
    const get = await fetch(url, {
      method: "GET",
      headers: { Range: "bytes=0-0" },
      redirect: "follow",
    });
    if (!(get.ok || get.status === 206)) {
      throw new Error(`smoke fail ${label}: HEAD ${head.status} GET ${get.status} ${url}`);
    }
  }
  console.log("smoke ok", label, url);
}

await smokeUrl(`${WORKER}/latest.json`, "latest.json");
for (const [os, url] of Object.entries(installers)) {
  if (url) await smokeUrl(url, `installer.${os}`);
}
for (const [plat, meta] of Object.entries(platforms)) {
  if (meta?.url) await smokeUrl(meta.url, `platform.${plat}`);
}
console.log("release smoke passed");
