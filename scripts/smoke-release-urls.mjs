#!/usr/bin/env node
/**
 * Fail if published latest.json installer/updater URLs are unreachable.
 *
 * Usage:
 *   node scripts/smoke-release-urls.mjs
 *   WORKER=https://… node scripts/smoke-release-urls.mjs
 */
const WORKER = (process.env.WORKER || "https://dochub-downloads.dochubhq.workers.dev").replace(
  /\/$/,
  "",
);

async function probe(url, label) {
  const head = await fetch(url, { method: "HEAD", redirect: "follow" });
  if (head.ok) {
    console.log("ok", label, "HEAD", head.status, url);
    return;
  }
  const get = await fetch(url, {
    method: "GET",
    headers: { Range: "bytes=0-0" },
    redirect: "follow",
  });
  if (get.ok || get.status === 206) {
    console.log("ok", label, "GET", get.status, url);
    return;
  }
  throw new Error(`${label} unreachable: HEAD ${head.status} GET ${get.status} → ${url}`);
}

const latestRes = await fetch(`${WORKER}/latest.json`);
if (!latestRes.ok) {
  console.error("latest.json", latestRes.status);
  process.exit(1);
}
const latest = await latestRes.json();
const urls = [];
for (const [os, url] of Object.entries(latest.installers || {})) {
  if (url) urls.push([`installers.${os}`, url]);
}
for (const [plat, meta] of Object.entries(latest.platforms || {})) {
  if (meta?.url) urls.push([`platforms.${plat}`, meta.url]);
}
urls.push(["d/mac", `${WORKER}/d/mac`]);
urls.push(["d/win", `${WORKER}/d/win`]);
urls.push(["d/linux", `${WORKER}/d/linux`]);

let failed = 0;
for (const [label, url] of urls) {
  try {
    await probe(url, label);
  } catch (err) {
    console.error(String(err));
    failed += 1;
  }
}
if (failed) {
  console.error(`smoke failed: ${failed} URL(s)`);
  process.exit(1);
}
console.log("smoke-release-urls: passed", urls.length);
