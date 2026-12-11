# RUPAI SHOP — live product feed + sync Worker (v3.1)

This is the code running in the `rupai-api` Worker
(`https://rupai-api.rupaishopbd.workers.dev/products`). It replaced the old
feed, which was stale (last success 15 Oct 2026) and publicly exposed
`reseller_price` (the partner cost) for every product.

## What it does

- Calls the Shadamon Partner API server-side with the API key.
- Fetches the full catalogue with pagination (`limit=200`, `next_offset`).
- Merges, in order (later wins):
  1. **Partner API** — base catalogue (price, stock, photos).
  2. **Google Sheet "Rupai Shop — Product Master"** — overrides from the
     tab "API Products" (`Use My Info? = YES` + My Title / My Sell Price /
     My Discount % / My Images) and Rupai's own products from the tab
     "নিজস্ব প্রোডাক্ট" (`Active? = YES`). Read as public CSV (gviz) — the
     Sheet is shared "anyone with the link can view" and holds **no buy
     price and no API key**.
  3. **Dashboard overrides in KV** (`rupai-overrides-v1`) — edits made in
     the Rupai dashboard, sent with a shared token. Newest wins.
- Returns ONLY safe public fields to the browser. `wholesale_price`,
  `profit`, `reseller_price` and `buy_price` are stripped here and can never
  reach a visitor — the Worker also strips them from anything the dashboard
  sends.
- Every refresh also records a **diff** vs the previous catalogue (added /
  removed / price-changed products), visible in `/health`.
- **Change alerts (v3.1):** on EVERY refresh the Worker compares the new
  supplier data with the last saved catalog and records what changed for
  products using Shadamon info (`Use My Info? = NO`): sell price, stock,
  images, name, product added/removed, AND buy price (`wholesale_price`).
  Products with manual info (`Use My Info? = YES`) keep their manual values
  no matter what the API does, so they never generate these events. Events
  live in KV (`rupai-changes-v1`, newest first, max 200) and are served at
  `GET /changes`; the dashboard shows them in "সাম্প্রতিক পরিবর্তন", and a
  mirror job copies them into the Sheet tab "পরিবর্তন লগ".
  **Buy-price events never carry an amount** — only "কেনা দাম বদলেছে", and
  the new amount must be read in the private Buy Prices sheet. Previous
  wholesale values are kept only in an internal KV key
  (`rupai-buy-prices-v1`) to detect the change; no endpoint serves it.
- Full-catalogue responses are cached at the edge for 15 minutes.
- **KV fallback (Sana bhai's rule): products must never disappear if the API
  faults.** Every successful fetch also saves the sanitized merged catalog
  to KV (`PRODUCTS_CACHE` binding, key `shadamon-products-v3`). Until fresh
  data arrives, `/products` keeps serving that last good KV catalog with
  `stale: true` and its `lastSuccessAt`. A cron trigger every 10 minutes
  refreshes KV in the background. The old `shadamon-products-v2` key held raw
  data including `reseller_price` — this code never reads it and deletes it
  on the first successful refresh.

## Endpoints

- `GET /products` — `{ success, products, count, lastSuccessAt, server_time, stale, sheet, diff }`
- `GET /products?updated_since=...` — changed products only
- `GET /products/<id>` — one product
- `GET /health` — `{ ok, updated_at, catalog_last_success, catalog_count, sheet: {ok, rows, error}, overrides: {count, own_count, updated_at}, diff, changes: {count, latest_at} }`
- `GET /img/<file>?w=<width>` — resized product photo via the Worker's image proxy (Supabase render endpoint, original as fallback), edge-cached for a year. Width snaps to 120 / 160 / 360 / 400 / 480 / 900. No key needed — the storefront probes it once and falls back to original URLs until this Worker is pasted live.
- `GET /changes` — `{ success, changes, count, updated_at }` — OFF-product change events (v3.1); buy-price events carry no amounts
- `GET /overrides` — dashboard sync state (needs `X-Dashboard-Token`)
- `POST /overrides` — `{ token, overrides, ownProducts }` (needs the token);
  rebuilds the catalogue immediately and returns the new count.

## Deploy (Sana bhai pastes this file — Wrangler NOT needed)

1. Cloudflare dashboard → Workers & Pages → `rupai-api` → Settings →
   Variables → **Add** secret `DASHBOARD_TOKEN` — any phrase you choose
   (e.g. a few random words). Enter the SAME phrase in the dashboard's
   "সিঙ্ক সেটিংস". `SHADAMON_API_KEY` is already set — do not change it.
2. `rupai-api` → **Quick Edit** → select all → paste `worker.js` →
   **Deploy**. The KV binding (`PRODUCTS_CACHE`) and the */10-min cron
   trigger stay as they are.
3. Make sure the Google Sheet is shared "anyone with the link can view"
   (Drive → Share → Anyone with the link → Viewer). Without that, the
   Worker serves API + dashboard data only, and `/health` shows
   `sheet.ok: false`.

## Verify

```bash
curl -s https://rupai-api.rupaishopbd.workers.dev/health
curl -s https://rupai-api.rupaishopbd.workers.dev/products | python3 -c "import sys,json; d=json.load(sys.stdin); print(d['count'], 'stale:', d['stale'], 'sheet:', d.get('sheet'))"
```

Check that the response contains `price` / `compare_at_price` and does NOT
contain `wholesale_price`, `profit`, `reseller_price` or `buy_price`.
In the dashboard, edit one product title, save, and reload the storefront:
the edited title appears (and `/health` shows `overrides.count: 1`).
Check `/changes` after a supplier price move: OFF products appear there with
old → new prices; ON (manual) products never do; buy-price rows show no amount.

Test locally (no network, no secrets): `node test-sync.mjs` in this folder —
it stubs the API/Sheet/KV and checks the merge, change detection, own-product
Active? handling, token auth and the no-leak rules.

## After this Worker is live

- The website shows the live catalogue (142 products as of 10 Dec 2026,
  141 in stock) plus any own products from the Sheet/dashboard.
- Prices always come from the Partner API unless Sana bhai pins them via
  the Sheet ("Use My Info? = YES") or the dashboard ("আমার তথ্য").
- Buy prices live ONLY in the dashboard (profit calc) and in the separate
  private Sheet "Rupai Shop — Buy Prices (Private)" — never in this repo,
  never in the Product Master Sheet, never in the feed.
- Live order submission (`POST /orders`) is NOT wired yet — that needs a
  decision on the checkout flow, Rupai contact details and price markup.
