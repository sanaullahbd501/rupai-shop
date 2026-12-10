# RUPAI SHOP — live product feed Worker

This Worker replaces the old `rupai-api.rupaishopbd.workers.dev` feed, which
was stale (last success 15 Oct 2026) and publicly exposed `reseller_price`
(the partner cost) for every product. **Delete that old Worker once this one
is live.**

## What it does

- Calls the Shadamon Partner API server-side with the API key.
- Fetches the full catalogue with pagination (`limit=200`, `next_offset`).
- Returns ONLY safe public fields to the browser: id, name, name_bn,
  description, description_bn, images, video_url, category, sizes, colors,
  color_images, size_prices, price, compare_at_price, stock, sold_count,
  is_new, is_featured, allow_pre_order, on_sale, available, created/updated
  dates.
- `wholesale_price`, `profit` and `reseller_price` are stripped here and can
  never reach a visitor.
- Full-catalogue responses are cached at the edge for 15 minutes (the sync
  interval the Partner API docs recommend).
- **KV fallback (Sana bhai's rule): products must never disappear if the API
  faults.** Every successful fetch also saves the sanitized catalog to KV
  (`PRODUCTS_CACHE` binding, key `shadamon-products-v3`). Until fresh data
  arrives, `/products` keeps serving that last good KV catalog with
  `stale: true` and its `lastSuccessAt`. A cron trigger every 10 minutes
  refreshes KV in the background. The old `shadamon-products-v2` key held raw
  data including `reseller_price` — this code never reads it and deletes it
  on the first successful refresh. Pasting this code into the existing
  `rupai-api` Worker in the dashboard keeps its KV binding and cron trigger,
  so no dashboard change is needed beyond the paste.
- `?updated_since=<server_time>`
  returns only changed products.

## Endpoints

- `GET /products` — `{ success, products, count, lastSuccessAt, server_time }`
- `GET /products?updated_since=...` — changed products only
- `GET /products/<id>` — one product
- `GET /health` — `{ ok, updated_at }`

## Deploy (one time, on Sana bhai's Cloudflare account)

```bash
cd worker
npx wrangler login
npx wrangler secret put SHADAMON_API_KEY
# paste the sdm_live_... key when asked — it is stored as a secret,
# never in this repo, never in the website code.
npx wrangler deploy
```

After deploy, the Worker lives at
`https://rupai-shop-api.<your-subdomain>.workers.dev/products`.
The website (`app.js`) already points at
`https://rupai-shop-api.rupaishopbd.workers.dev/products` — if your
subdomain differs, update `NEW_API_URL` at the top of `app.js`.

## Verify

```bash
curl -s https://rupai-shop-api.rupaishopbd.workers.dev/products | head -c 500
curl -s https://rupai-shop-api.rupaishopbd.workers.dev/health
```

Check that the response contains `price` / `compare_at_price` and does NOT
contain `wholesale_price`, `profit` or `reseller_price`. Then delete the old
Worker (`rupai-api`) in the Cloudflare dashboard so the leaked endpoint
stops working.

## After this Worker is live

- The website shows the live catalogue (142 products as of 10 Dec 2026).
- Prices always come from the Partner API (`price` = selling price,
  `compare_at_price` = crossed-out price). Nothing is hard-coded in the site.
- Live order submission (`POST /orders`) is NOT wired yet — that needs a
  decision on the checkout flow, Rupai contact details and price markup.
