# RUPAI SHOP — Premium Fashion

A static, responsive Bengali storefront using the RUPAI burgundy brand color `#861830`.

## Files

- `index.html` — storefront structure (hero, categories, product grid, delivery info, bag drawer, product modal)
- `styles.css` — responsive design
- `search-addon.css` — animated search
- `extras.css` — delivery section, bag drawer, product modal, bug fixes
- `app.js` — live catalogue, filters/search/sort, product details, bag
- `assets/rupai-logo.jpg` — supplied RUPAI logo
- `worker/` — Cloudflare Worker that serves the live product feed (see below)

## Live products — Shadamon Partner API

Products come LIVE from the Shadamon Partner API, through our own
Cloudflare Worker (`worker/worker.js`). The site never talks to Shadamon
directly and never sees the API key.

- Partner API base: `https://api.shadamonshop.com/functions/v1/partner-api`
- Auth: `X-Api-Key` header, key stored ONLY as a Cloudflare secret
  (`SHADAMON_API_KEY`). No key, token or password is in this repo.
- The Worker fetches the full catalogue with pagination, caches it at the
  edge for 15 minutes, and returns ONLY safe public fields: id, name,
  name_bn, description, description_bn, images, video_url, category, sizes,
  colors, color_images, size_prices, price, compare_at_price, stock,
  sold_count, is_new, is_featured, available.
- `wholesale_price`, `profit` and `reseller_price` are stripped in the
  Worker and never reach the browser.
- Pricing on the site: `price` = selling price, `compare_at_price` =
  crossed-out price. Nothing is hard-coded.
- Delivery charges shown on the site come from the Partner API
  (`GET /me`): Dhaka inside ৳80, suburb ৳100, outside ৳130. Cash on delivery.

As of 10 Dec 2026 the live catalogue is 142 products (141 available).

## Deploy the product feed Worker

```bash
cd worker
npx wrangler login
npx wrangler secret put SHADAMON_API_KEY   # paste the sdm_live_... key
npx wrangler deploy
```

The site calls `https://rupai-shop-api.rupaishopbd.workers.dev/products`.
Until that Worker is deployed, the site falls back to the old Worker URL
(`rupai-api.rupaishopbd.workers.dev`) — which is stale (Oct 2026) and
publicly exposes `reseller_price`. **Delete the old Worker once the new one
is live.** Full instructions: `worker/README.md`.

## What is NOT built yet

- Live order submission (`POST /orders`) — the bag saves items in the
  visitor's browser only; the checkout button honestly says online ordering
  is coming soon. Wiring real orders needs a decision on the checkout flow,
  Rupai contact details and price markup.
- No supplier API credentials are included anywhere in this repo.

## Run locally

Open `index.html` in a browser (product feed needs internet). For live
deployment, upload the files to GitHub and connect the repository to
Cloudflare Pages.
