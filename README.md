# Doc Hub downloads Worker

Serves installers from **R2**, counts hits in **KV**, used by the landing CTAs
(`VITE_DOWNLOADS_BASE=https://downloads.doc-hub.app`).

## Setup

1. Cloudflare account → create R2 bucket `dochub-downloads`
2. Create KV namespace, paste id into `wrangler.toml`
3. `cd site/workers/downloads && pnpm install`
4. `pnpm exec wrangler secret put STATS_TOKEN`
5. `pnpm deploy`
6. Attach custom domain `downloads.doc-hub.app`

## Upload a release

```bash
# after local/CI tauri build
VERSION=0.1.0
aws s3 cp ./Doc.Hub_${VERSION}_aarch64.dmg \
  r2://dochub-downloads/v${VERSION}/ \
  --endpoint-url https://<ACCOUNT_ID>.r2.cloudflarestorage.com
# …plus win/linux artifacts, signatures, then latest.json
```

Or use `wrangler r2 object put`.

`latest.json` example:

```json
{
  "version": "0.1.0",
  "notes": "Doc Hub 0.1.0",
  "pub_date": "2026-07-29T12:00:00Z",
  "installers": {
    "mac": "v0.1.0/Doc.Hub_0.1.0_aarch64.dmg",
    "win": "v0.1.0/Doc.Hub_0.1.0_x64-setup.exe",
    "linux": "v0.1.0/Doc.Hub_0.1.0_amd64.AppImage"
  },
  "platforms": {
    "darwin-aarch64": {
      "url": "https://downloads.doc-hub.app/v/0.1.0/Doc.Hub_0.1.0_aarch64.app.tar.gz",
      "signature": "…"
    }
  }
}
```

Landing hits `/d/mac` (etc.) → counter++ → file stream.

Stats: `GET /stats?token=$STATS_TOKEN` → `{ mac, win, linux, total }`.

App updater endpoint: `https://downloads.doc-hub.app/latest.json`

## First-party store (ADR 0022)

Also host under the same origin (static R2 or Worker route):

| Object | Path |
|--------|------|
| Catalog | `store/catalog.json` |
| Packs | `store/{extension_id}/{version}.dhpack` |

Host / CLI default: `https://downloads.doc-hub.app/store/catalog.json`
(`DOCHUB_STORE_CATALOG_URL` overrides). Landing can mirror
`site/public/store/catalog.json` via Pages until R2 is canonical.

