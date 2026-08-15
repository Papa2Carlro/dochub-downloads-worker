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
   # FEEDBACK_N8N_WEBHOOK_URL — optional fan-out only; feedback SoT is D1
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

## Feedback (site + app)

Public intake for landing / in-app feedback forms (ADR 0026 `FeedbackReport`).
Worker validates + rate-limits, then **persists to D1** table `feedback_reports`
(same DB as licenses). Ops UI later; until then query via wrangler.

| Method | Path | Body |
|--------|------|------|
| `POST` | `/feedback` | `FeedbackReport` JSON (`schema_version: 1`) |

Response: `{ ok: true, id: "<uuid>" }`

- `source`: `site` \| `app`
- `kind`: `feedback` \| `bug` \| `license`
- `message`: required unless `dtj` present (silent black-box)
- Optional `capture` (Record window) + `dtj` (`brief_only` \| `inline_b64` ≤ 1 MiB \| `deferred`)
- `hp`: honeypot (must be empty)
- Rate limit: 5 / IP / minute (KV `fb:{ipHash}`)
- Full payload (incl. brief / optional `bundle_b64`) in `payload_json`
- Optional `FEEDBACK_N8N_WEBHOOK_URL` — best-effort fan-out only; **not required**

List recent (ops):

```bash
pnpm exec wrangler d1 execute dochub-licenses --remote --command \
  "SELECT id, received_at, source, kind, email, substr(message,1,80) AS msg, status
   FROM feedback_reports ORDER BY received_at DESC LIMIT 20"
```

Smoke:

```bash
curl -sS -X POST https://dochub-downloads.dochubhq.workers.dev/feedback \
  -H 'Content-Type: application/json' \
  -d '{"schema_version":1,"source":"site","kind":"feedback","message":"smoke test","email":"you@example.com"}'
```

Black-box (brief only):

```bash
curl -sS -X POST https://dochub-downloads.dochubhq.workers.dev/feedback \
  -H 'Content-Type: application/json' \
  -d '{"schema_version":1,"source":"app","kind":"bug","dtj":{"attach_mode":"brief_only","session_id":"sess1","brief":"12 events"}}'
```

## Installers (R2)

When R2 is enabled: `/d/{mac|win|linux}`, `/latest.json`, `/v/{version}/{file}`.

Stats: `GET /stats?token=$STATS_TOKEN` → `{ mac, win, linux, total, devices? }`.
`devices` = D1 count of `device_install_sets` (+ last `updated_at`) when LICENSES is bound.
