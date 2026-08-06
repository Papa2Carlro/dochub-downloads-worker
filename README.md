# Doc Hub downloads Worker

Serves installers from **R2**, counts hits in **KV**, proxies first-party
**store** assets, and hosts **pack license keys** (D1) for paid packs.

Live: `https://dochub-downloads.dochubhq.workers.dev`

## Setup

1. Cloudflare account → create R2 bucket `dochub-downloads` (optional until installers)
2. KV namespace bound as `COUNTERS` (already in `wrangler.toml`)
3. D1 database `dochub-licenses` bound as `LICENSES`
4. `pnpm install`
5. Secrets:
   ```bash
   pnpm exec wrangler secret put STATS_TOKEN
   pnpm exec wrangler secret put GUMROAD_WEBHOOK_SECRET
   pnpm exec wrangler secret put DOCHUB_LICENSE_SIGNING_KEY
   # PKCS8 Ed25519 DER base64 — see scripts/gen-license-keys.mjs
   ```
6. Apply D1 migrations: `pnpm run db:migrate`
7. `pnpm deploy`
8. Attach custom domain `downloads.doc-hub.app` when ready

## License API (ADR 0024)

| Method | Path | Role |
|--------|------|------|
| `POST` | `/license/gumroad-webhook` | Create license (idempotent on `sale_id`) |
| `POST` | `/license/activate` | `{ key, pack_id, machine_hash }` → signed `.lic` |
| `POST` | `/license/deactivate` | Free a seat |
| `POST` | `/license/transfer` | Deactivate `from` + activate `to` |
| `GET` | `/license/status?key=` | Seat diagnostics (key last-4 only) |
| `POST` | `/license/revoke` | Operator revoke (webhook secret) |

Gumroad ping URL example:

```
https://dochub-downloads.dochubhq.workers.dev/license/gumroad-webhook?secret=$GUMROAD_WEBHOOK_SECRET
```

Enable **license keys** on the Gumroad product. Map permalink → `pack_id` via
`GUMROAD_PACK_MAP` (default includes `visual-ship` → `com.dochub.pack.visual-ship`).

Default seats: **2** (`LICENSE_DEFAULT_SEATS`).

## Store proxy (ADR 0022)

| Route | Behavior |
|-------|----------|
| `GET /store/*` | Proxy to `STORE_ORIGIN` (Pages) |
| Catalog | `/store/catalog.json` |

## Device install-set (no accounts)

Intent-only backup of which packs this machine has installed/enabled.
Bits still come from CDN `.dhpack` + local extract — Worker does **not** host plugin trees.

| Method | Path | Body / query |
|--------|------|----------------|
| `PUT` | `/device/install-set` | `{ machine_hash, device_token, packs[] }` |
| `GET` | `/device/install-set` | `?machine_hash=&device_token=` |

CLI:

```bash
dm extension sync status --json
dm extension sync push --json
dm extension sync pull --json
dm extension sync pull --apply --json   # install missing from store
```

`device_token` lives in `~/.config/doc-hub/device_token` (created on first push/pull).

## Installers (R2)

When R2 is enabled: `/d/{mac|win|linux}`, `/latest.json`, `/v/{version}/{file}`.

Stats: `GET /stats?token=$STATS_TOKEN` → `{ mac, win, linux, total, devices? }`.
`devices` = D1 count of `device_install_sets` (+ last `updated_at`) when LICENSES is bound.
