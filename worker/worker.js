// RUPAI SHOP — live product feed (Cloudflare Worker)
//
// What this does:
//   Calls the Shadamon Partner API server-side (the API key lives ONLY as a
//   Cloudflare secret, never in this file and never in the website code),
//   fetches the FULL catalogue with pagination, and returns ONLY safe public
//   fields to the browser. Wholesale / reseller cost and profit are stripped
//   here and can never reach a visitor.
//
// KV fallback (Sana bhai's rule): products must NEVER disappear from the
//   website just because the Partner API faults. So every successful fetch
//   also saves the SANITIZED catalogue (public fields only — never
//   wholesale_price / profit / reseller_price) into KV under
//   `shadamon-products-v3`. Until fresh data arrives, /products keeps
//   serving that last good KV catalog with `stale: true` and the
//   `lastSuccessAt` time it was saved. A cron trigger (every 10 minutes)
//   refreshes KV in the background, so the site survives even a long API
//   outage. The old `shadamon-products-v2` key held RAW data including
//   reseller_price — this code never reads it, and deletes it on the first
//   successful refresh.
//
//   KV binding needed: PRODUCTS_CACHE (namespace RUPAI_PRODUCTS_CACHE).
//   Cron trigger needed: */10 * * * * (already set on the rupai-api Worker;
//   Quick Edit in the dashboard keeps both, so pasting this code is enough).
//
// Deploy (needs Sana bhai's Cloudflare account — see README.md in this folder):
//   1. npx wrangler login
//   2. npx wrangler secret put SHADAMON_API_KEY   (paste the sdm_live_... key)
//   3. npx wrangler deploy
//
// Endpoints (all GET, public catalogue only):
//   /products                -> { success, products, count, lastSuccessAt, server_time, stale }
//   /products?updated_since= -> only products changed since that server_time
//   /products/<id>           -> { success, product, stale? }
//   /health                  -> { ok, updated_at }

const PARTNER_BASE =
  "https://api.shadamonshop.com/functions/v1/partner-api";

// KV key for the sanitized fallback catalog. Deliberately NOT v2: the old
// v2 key holds raw supplier data including reseller_price and must never
// be served again.
const KV_KEY = "shadamon-products-v3";
const OLD_KV_KEY = "shadamon-products-v2";

// Fields a visitor is allowed to see. Everything else the Partner API
// returns (wholesale_price, profit, reseller internals) is dropped.
const PUBLIC_FIELDS = [
  "id",
  "name",
  "name_bn",
  "description",
  "description_bn",
  "images",
  "video_url",
  "video_on_photo",
  "category",
  "sizes",
  "colors",
  "color_images",
  "size_prices",
  "price",
  "compare_at_price",
  "stock",
  "sold_count",
  "is_new",
  "is_featured",
  "allow_pre_order",
  "on_sale",
  "available",
  "created_at",
  "updated_at",
];

const CACHE_TTL_SECONDS = 900; // 15 minutes, per the Partner API sync guidance

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Cache-Control": "public, max-age=900",
  };
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders() },
  });
}

function sanitizeProduct(p) {
  if (!p || typeof p !== "object") return null;
  const out = {};
  for (const key of PUBLIC_FIELDS) {
    if (p[key] === undefined) continue;
    if (key === "category" && p.category && typeof p.category === "object") {
      out.category = {
        name: p.category.name ?? null,
        name_bn: p.category.name_bn ?? null,
      };
      continue;
    }
    if (key === "images" && Array.isArray(p.images)) {
      out.images = p.images.filter(
        (u) => typeof u === "string" && /^https?:\/\//i.test(u),
      );
      continue;
    }
    out[key] = p[key];
  }
  // Never let a cost/profit field slip through, even if the API adds one.
  delete out.wholesale_price;
  delete out.profit;
  delete out.reseller_price;
  delete out.buy_price;
  delete out.cost_price;
  return out;
}

async function partnerFetch(env, path) {
  const base = env.SHADAMON_API_BASE || PARTNER_BASE;
  const res = await fetch(`${base}${path}`, {
    method: "GET",
    headers: { "X-Api-Key": env.SHADAMON_API_KEY, Accept: "application/json" },
    redirect: "manual",
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Partner API ${res.status}: ${text.slice(0, 200)}`);
  }
  return res.json();
}

async function fetchAllProducts(env, updatedSince) {
  const products = [];
  let offset = 0;
  let serverTime = null;
  for (let page = 0; page < 50; page++) {
    const params = new URLSearchParams({ limit: "200", offset: String(offset) });
    if (updatedSince) params.set("updated_since", updatedSince);
    const data = await partnerFetch(env, `/products?${params.toString()}`);
    const batch = Array.isArray(data.products) ? data.products : [];
    products.push(...batch);
    serverTime = data.server_time ?? serverTime;
    if (!data.next_offset && batch.length < 200) break;
    if (data.next_offset === undefined || data.next_offset === null) break;
    offset = data.next_offset;
    if (batch.length === 0) break;
  }
  return { products, serverTime };
}

// ---- KV fallback ----------------------------------------------------------
// Read the last good SANITIZED catalog from KV. Returns null when there is
// no KV binding, no saved catalog, or the saved data is unusable — never
// throws, so a KV problem can never take the site down by itself.
async function readCachedCatalog(env) {
  if (!env.PRODUCTS_CACHE) return null;
  try {
    const saved = await env.PRODUCTS_CACHE.get(KV_KEY, "json");
    if (!saved || !Array.isArray(saved.products) || saved.products.length === 0) {
      return null;
    }
    return saved; // { products, lastSuccessAt, server_time }
  } catch {
    return null;
  }
}

// Save a fresh sanitized catalog to KV, so it survives the next API outage.
// Also deletes the old raw v2 key (which exposed reseller_price) once.
async function writeCachedCatalog(env, products, serverTime) {
  if (!env.PRODUCTS_CACHE) return;
  const body = {
    products,
    lastSuccessAt: new Date().toISOString(),
    server_time: serverTime ?? null,
  };
  await env.PRODUCTS_CACHE.put(KV_KEY, JSON.stringify(body));
  try {
    await env.PRODUCTS_CACHE.delete(OLD_KV_KEY);
  } catch {
    // Old key may already be gone; never fail the save over it.
  }
}

// Fetch live, sanitize, and save to KV. Returns { products, serverTime }.
async function refreshCatalog(env) {
  const { products, serverTime } = await fetchAllProducts(env);
  const clean = products.map(sanitizeProduct).filter(Boolean);
  if (clean.length === 0) throw new Error("Partner API returned no products");
  await writeCachedCatalog(env, clean, serverTime);
  return { products: clean, serverTime };
}

export default {
  // Cron trigger (*/10 * * * *): refresh the KV catalog in the background.
  // If the API is down, the old KV catalog simply stays — the site keeps
  // serving it until fresh data arrives.
  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      refreshCatalog(env).catch((err) => {
        console.log("KV refresh failed, keeping last good catalog:", err.message);
      }),
    );
  },

  async fetch(request, env, ctx) {
    try {
      if (request.method === "OPTIONS") {
        return new Response(null, { status: 204, headers: corsHeaders() });
      }
      if (request.method !== "GET") {
        return json({ success: false, error: "Method not allowed" }, 405);
      }
      if (!env.SHADAMON_API_KEY) {
        return json(
          { success: false, error: "Worker secret SHADAMON_API_KEY is not set" },
          500,
        );
      }

      const url = new URL(request.url);

      if (url.pathname === "/health") {
        const cached = await readCachedCatalog(env);
        return json({
          ok: true,
          updated_at: new Date().toISOString(),
          catalog_last_success: cached ? cached.lastSuccessAt : null,
          catalog_count: cached ? cached.products.length : 0,
        });
      }

      // Single product: /products/<id> — live first, KV fallback on failure.
      const single = url.pathname.match(/^\/products\/([^/]+)$/);
      if (single) {
        const id = decodeURIComponent(single[1]);
        try {
          const data = await partnerFetch(
            env,
            `/products/${encodeURIComponent(id)}`,
          );
          const product = sanitizeProduct(data.product ?? data);
          if (!product) return json({ success: false, error: "Not found" }, 404);
          return json({ success: true, product, stale: false });
        } catch {
          const cached = await readCachedCatalog(env);
          const product = cached
            ? cached.products.find((p) => String(p.id) === id)
            : null;
          if (!product) {
            return json({ success: false, error: "Not found" }, 404);
          }
          return json({
            success: true,
            product,
            stale: true,
            catalog_last_success: cached.lastSuccessAt,
          });
        }
      }

      if (url.pathname === "/products" || url.pathname === "/") {
        const updatedSince = url.searchParams.get("updated_since") || undefined;

        // Serve from edge cache for full-catalogue reads (15 min TTL).
        const cache = caches.default;
        const cacheKey = new Request(
          `${url.origin}/products?updated_since=${updatedSince ?? ""}`,
          request,
        );
        if (!updatedSince) {
          const cached = await cache.match(cacheKey);
          if (cached) return cached;
        }

        // Live fetch. On success: save the sanitized catalog to KV and
        // serve it fresh. On failure: keep showing the last good KV
        // catalog until fresh data arrives — never an empty site.
        try {
          const { products, serverTime } = await refreshCatalog(env);
          const body = {
            success: true,
            products,
            count: products.length,
            lastSuccessAt: new Date().toISOString(),
            server_time: serverTime,
            stale: false,
          };
          const response = json(body);
          if (!updatedSince) {
            ctx.waitUntil(
              cache.put(
                cacheKey,
                new Response(JSON.stringify(body), {
                  headers: {
                    "Content-Type": "application/json",
                    ...corsHeaders(),
                    "Cache-Control": `public, max-age=${CACHE_TTL_SECONDS}`,
                  },
                }),
              ),
            );
          }
          return response;
        } catch (liveErr) {
          const cached = await readCachedCatalog(env);
          if (cached) {
            return json({
              success: true,
              products: cached.products,
              count: cached.products.length,
              lastSuccessAt: cached.lastSuccessAt,
              server_time: cached.server_time,
              stale: true,
            });
          }
          // No live data AND no saved catalog yet: nothing safe to show.
          throw liveErr;
        }
      }

      return json({ success: false, error: "Not found" }, 404);
    } catch (err) {
      // Generic error only — never echo the key, the upstream body, or internals.
      return json({ success: false, error: "Product feed temporarily unavailable" }, 502);
    }
  },
};
