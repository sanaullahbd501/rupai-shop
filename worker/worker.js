// RUPAI SHOP — live product feed + sync (Cloudflare Worker) — v3.1 (change alerts)
//
// Change detection (v3.1): on EVERY successful refresh the Worker compares
// the new supplier data with the last saved catalog and records what changed
// for products that use Shadamon info (Use My Info? = NO — "OFF" products):
// sell price, stock, images, name, product added/removed, AND buy price
// (wholesale_price from the API). ON products (manual info) keep their manual
// values no matter what the API does, so they never generate these events.
// Events are stored in KV (rupai-changes-v1) and served at GET /changes,
// and shown in the dashboard's "সাম্প্রতিক পরিবর্তন" section. A mirror job
// also copies them into the Sheet tab "পরিবর্তন লগ".
// Buy-price events NEVER carry a value anywhere (no old/new amount) — only
// "কেনা দাম বদলেছে — Private শিট দেখুন". The previous wholesale values are
// kept in a separate internal KV key (rupai-buy-prices-v1) purely to detect
// the change; that key is never served by any endpoint.
//
// Sources of truth, in merge order (later wins):
//   1. Shadamon Partner API — base catalogue (price, stock, photos).
//   2. Google Sheet "Rupai Shop — Product Master" — Sana bhai's overrides
//      (tab "API Products": Use My Info? = YES + My Title / My Sell Price /
//      My Discount % / My Images) and Rupai's own products (tab
//      "নিজস্ব প্রোডাক্ট", Active? = YES). Read as public CSV (gviz) — the
//      Sheet is shared "anyone with the link can view". It holds NO buy
//      price and NO API key, so the public read is safe.
//   3. Dashboard overrides in KV (key rupai-overrides-v1) — edits made in
//      the Rupai dashboard (rupaishop-dashboard.pages.dev), sent with a
//      shared token. Newest wins over the Sheet.
//
// Every successful refresh saves the SANITIZED merged catalogue (public
// fields only — never wholesale_price / profit / reseller_price / buy
// price) into KV under `shadamon-products-v3`. Until fresh data arrives,
// /products keeps serving that last good KV catalog with `stale: true`.
// A cron trigger (every 10 minutes) refreshes KV in the background, so the
// site survives even a long API outage. The old `shadamon-products-v2` key
// held RAW data including reseller_price — this code never reads it.
//
//   KV bindings needed: PRODUCTS_CACHE (namespace RUPAI_PRODUCTS_CACHE).
//   Cron trigger needed: */10 * * * * (already set on the rupai-api Worker;
//   Quick Edit in the dashboard keeps it, so pasting this code is enough).
//   Secrets: SHADAMON_API_KEY (already set) and DASHBOARD_TOKEN (new — any
//   phrase Sana bhai chooses; the same phrase goes in the dashboard's
//   "সিঙ্ক সেটিংস". Without it, POST /overrides returns 503 and the
//   dashboard keeps working locally only).
//
// Deploy (Sana bhai pastes this file in the Cloudflare dashboard, Worker
// rupai-api → Quick Edit → Deploy; Wrangler NOT needed):
//   1. Cloudflare dashboard → Workers & Pages → rupai-api → Settings →
//      Variables → add secret DASHBOARD_TOKEN (any phrase, e.g. a few random
//      words). SHADAMON_API_KEY is already set — do not change it.
//   2. Quick Edit → select all → paste this file → Deploy.
//
// Endpoints:
//   GET  /products                -> { success, products, count, lastSuccessAt, server_time, stale, sheet }
//   GET  /products?updated_since= -> only products changed since that server_time
//   GET  /products/<id>           -> { success, product, stale? }
//   GET  /health                  -> { ok, updated_at, catalog_last_success, catalog_count,
//                                      sheet: {ok, rows, error}, overrides: {count, updated_at},
//                                      diff: {added, removed, price_changed, ...},
//                                      changes: {count, latest_at} }
//   GET  /changes                 -> { success, changes, count, updated_at } — OFF-product
//                                      change events (v3.1); buy-price events carry no amounts
//   GET  /overrides               -> dashboard sync state (needs X-Dashboard-Token)
//   GET  /img/<file>?w=<width>    -> resized product photo (Supabase render
//                                      endpoint, original as fallback), edge-
//                                      cached for a year. No key needed.
//   POST /overrides               -> { token, overrides, ownProducts } (needs token)
//        Body: { token?, overrides: {apiId: {useMine, name, category, price,
//        discountPct, compareAtPrice, stock, description, images}}, ownProducts:
//        [{id?, sheetSerial?, name, category, price, discountPct, compareAtPrice,
//        stock, description, images}] }. buyPrice, if sent, is stripped and never stored.

const PARTNER_BASE =
  "https://api.shadamonshop.com/functions/v1/partner-api";

// Google Sheet "Rupai Shop — Product Master" (source of truth for overrides).
// Public gviz CSV read — no auth, no key. The Sheet holds no buy price / secret.
const SHEET_ID = "1rYhQJ0E4q70VXQlotdrHw3_v1-KKEi6QpXcL8b_OOAs";
const SHEET_API_CSV = `https://docs.google.com/spreadsheets/d/${SHEET_ID}/gviz/tq?tqx=out:csv&sheet=API%20Products&headers=1`;
const SHEET_OWN_CSV = `https://docs.google.com/spreadsheets/d/${SHEET_ID}/gviz/tq?tqx=out:csv&sheet=%E0%A6%A8%E0%A6%BF%E0%A6%9C%E0%A6%B8%E0%A7%8D%E0%A6%AC%20%E0%A6%AA%E0%A7%8D%E0%A6%B0%E0%A7%8B%E0%A6%A1%E0%A6%BE%E0%A6%95%E0%A7%8D%E0%A6%9F&headers=1`;

// KV keys. v3 = sanitized merged catalog. v2 (raw, incl. reseller_price) is
// never read and deleted on first successful refresh.
const KV_KEY = "shadamon-products-v3";
const OLD_KV_KEY = "shadamon-products-v2";
const OVERRIDES_KEY = "rupai-overrides-v1";
const DIFF_KEY = "rupai-last-diff-v1";
// v3.1: OFF-product change events (public-safe, no buy values) and the
// internal wholesale map used only to detect buy-price changes.
const CHANGES_KEY = "rupai-changes-v1";
const BUY_KEY = "rupai-buy-prices-v1";
const MAX_CHANGES = 200;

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

// ---- Image proxy (fast thumbnails) ----------------------------------------
// Product photos live on the supplier's Supabase host as full-size originals
// (the public object URL ignores ?width= params). /img serves a resized copy
// through Supabase's render endpoint, falling back to the original file, and
// caches it on the edge for a year. No API key is involved — the photos are
// public. The storefront probes /img once at boot and uses original URLs
// until this route is live (Sana bhai pastes worker.js himself).
const IMG_ORIGIN = "https://api.shadamonshop.com/storage/v1/object/public/product-images/";
const IMG_RENDER = "https://api.shadamonshop.com/storage/v1/render/image/public/product-images/";
const IMG_FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.(jpg|jpeg|png|webp)$/i;
const IMG_WIDTHS = [120, 160, 360, 400, 480, 900];

async function serveImage(request, env, ctx) {
  const url = new URL(request.url);
  const file = decodeURIComponent(url.pathname.slice("/img/".length));
  if (!IMG_FILE_RE.test(file)) {
    return json({ success: false, error: "Not found" }, 404);
  }
  let w = Number(url.searchParams.get("w") || 480);
  if (!Number.isFinite(w)) w = 480;
  w = IMG_WIDTHS.reduce((best, n) => (Math.abs(n - w) < Math.abs(best - w) ? n : best), 480);

  const cache = caches.default;
  const cacheKey = new Request(`${url.origin}/img/${file}?w=${w}`, request);
  const hit = await cache.match(cacheKey).catch(() => null);
  if (hit) return hit;

  // Try the resized copy first; if Supabase transformations are off for
  // this bucket, fall back to the original full-size file — never a broken image.
  const renderUrl = `${IMG_RENDER}${encodeURIComponent(file)}?width=${w}&quality=75&resize=contain`;
  let upstream = await fetch(renderUrl, { method: "GET", redirect: "manual" }).catch(() => null);
  if (!upstream || !upstream.ok || !(upstream.headers.get("content-type") || "").startsWith("image/")) {
    upstream = await fetch(`${IMG_ORIGIN}${encodeURIComponent(file)}`, { method: "GET", redirect: "manual" }).catch(() => null);
  }
  if (!upstream || !upstream.ok) {
    return json({ success: false, error: "Not found" }, 404);
  }
  const headers = new Headers(upstream.headers);
  headers.set("Cache-Control", "public, max-age=31536000, immutable");
  headers.set("Access-Control-Allow-Origin", "*");
  headers.delete("set-cookie");
  const response = new Response(upstream.body, { status: 200, headers });
  ctx.waitUntil(cache.put(cacheKey, response.clone()).catch(() => {}));
  return response;
}

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Dashboard-Token",
    "Cache-Control": "public, max-age=900",
  };
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders() },
  });
}

// "সাদামন শপ" / Shadamon in supplier text becomes Rupai — the storefront
// does the same, so the feed is consistent everywhere.
function rebrand(text) {
  return String(text || "")
    .replace(/সাদামন শপ/g, "রুপাই শপ")
    .replace(/সাদামন/g, "রুপাই")
    .replace(/Shadamon Shop/gi, "Rupai Shop")
    .replace(/Shadamon/gi, "Rupai");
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
  if (typeof out.name === "string") out.name = rebrand(out.name);
  if (typeof out.name_bn === "string") out.name_bn = rebrand(out.name_bn);
  if (typeof out.description === "string")
    out.description = rebrand(out.description);
  if (typeof out.description_bn === "string")
    out.description_bn = rebrand(out.description_bn);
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

// ---- Google Sheet (gviz CSV) ------------------------------------------------
// Minimal CSV parser: quoted fields, embedded commas/newlines, "" escapes.
function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += c;
      }
    } else if (c === '"') {
      inQuotes = true;
    } else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      field = "";
      if (row.length > 1 || row[0] !== "") rows.push(row);
      row = [];
    } else {
      field += c;
    }
  }
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

function rowsToObjects(rows) {
  if (!rows || rows.length < 1) return [];
  const headers = rows[0].map((h) => String(h || "").trim());
  const out = [];
  for (const r of rows.slice(1)) {
    if (r.every((c) => String(c || "").trim() === "")) continue;
    const obj = {};
    headers.forEach((h, i) => {
      obj[h] = r[i] !== undefined ? r[i] : "";
    });
    out.push(obj);
  }
  return out;
}

function splitLinks(s) {
  return String(s || "")
    .split(",")
    .map((x) => x.trim())
    .filter((x) => /^https?:\/\//i.test(x));
}

function numOrNull(v) {
  if (v === "" || v === null || v === undefined) return null;
  const n = Number(String(v).replace(/[৳,\s]/g, ""));
  return Number.isFinite(n) ? n : null;
}

function isYes(v) {
  const s = String(v || "").trim().toLowerCase();
  return s === "yes" || s === "true" || s === "হ্যাঁ" || s === "y";
}

async function fetchSheetCsv(url) {
  const res = await fetch(url, { method: "GET", redirect: "manual" });
  if (!res.ok) throw new Error(`Sheet CSV ${res.status}`);
  const text = await res.text();
  if (text.trimStart().startsWith("<!DOCTYPE") || text.trimStart().startsWith("<html")) {
    throw new Error("Sheet CSV returned HTML (Sheet is not shared with link access)");
  }
  return rowsToObjects(parseCsv(text));
}

// Sheet rows keyed by API product id: { useMine, title, price, discountPct, images }
// Also returns the Sheet serial per product id (for the changes log).
function sheetOverridesFromRows(rows) {
  const map = {};
  const serialById = {};
  for (const r of rows) {
    const id = String(r["Product ID"] || "").trim();
    if (!id) continue;
    const serial = numOrNull(r["Serial"]);
    if (serial !== null) serialById[id] = serial;
    const useMine = isYes(r["Use My Info?"]);
    const myPrice = numOrNull(r["My Sell Price (৳)"]);
    const myDisc = numOrNull(r["My Discount %"]);
    const myImages = splitLinks(r["My Images (comma-separated)"]);
    map[id] = {
      useMine,
      title: String(r["My Title"] || "").trim() || null,
      price: myPrice,
      discountPct: myDisc,
      images: myImages,
    };
  }
  return { overrides: map, serialById };
}

function sheetOwnFromRows(rows) {
  const out = [];
  for (const r of rows) {
    const serial = numOrNull(r["Serial"]);
    const name = String(r["Name"] || "").trim();
    if (!name) continue;
    const active = String(r["Active?"] || "").trim();
    if (active !== "" && !isYes(active)) continue; // explicit NO hides it
    const price = numOrNull(r["Sell Price (৳)"]) ?? 0;
    const disc = numOrNull(r["My Discount %"]);
    out.push({
      id: `own-${serial ?? out.length + 1}`,
      sheetSerial: serial,
      name,
      category: String(r["Category"] || "অন্যান্য").trim() || "অন্যান্য",
      price,
      compareAtPrice: numOrNull(r["Compare Price (৳)"]),
      discountPct: disc,
      stock: numOrNull(r["Stock"]) ?? 0,
      description: "",
      images: splitLinks(r["Images (comma-separated)"]),
      source: "sheet",
    });
  }
  return out;
}

async function fetchSheet(env) {
  const result = { ok: false, rows: 0, ownRows: 0, error: null, fetchedAt: null };
  try {
    const [apiRows, ownRows] = await Promise.all([
      fetchSheetCsv(env.SHEET_API_CSV || SHEET_API_CSV),
      fetchSheetCsv(env.SHEET_OWN_CSV || SHEET_OWN_CSV),
    ]);
    result.ok = true;
    result.rows = apiRows.length;
    result.ownRows = ownRows.length;
    result.fetchedAt = new Date().toISOString();
    const parsed = sheetOverridesFromRows(apiRows);
    result.apiOverrides = parsed.overrides;
    result.serialById = parsed.serialById;
    result.ownProducts = sheetOwnFromRows(ownRows);
  } catch (err) {
    result.error = String(err && err.message ? err.message : err).slice(0, 200);
  }
  return result;
}

// ---- Dashboard overrides in KV ----------------------------------------------
async function readOverrides(env) {
  if (!env.PRODUCTS_CACHE) return { overrides: {}, ownProducts: [], updatedAt: null };
  try {
    const saved = await env.PRODUCTS_CACHE.get(OVERRIDES_KEY, "json");
    if (!saved || typeof saved !== "object") return { overrides: {}, ownProducts: [], updatedAt: null };
    return {
      overrides: saved.overrides && typeof saved.overrides === "object" ? saved.overrides : {},
      ownProducts: Array.isArray(saved.ownProducts) ? saved.ownProducts : [],
      updatedAt: saved.updatedAt || null,
    };
  } catch {
    return { overrides: {}, ownProducts: [], updatedAt: null };
  }
}

function cleanDashboardOverride(raw) {
  if (!raw || typeof raw !== "object") return null;
  const ov = { useMine: raw.useMine === true };
  if (typeof raw.name === "string" && raw.name.trim()) ov.name = rebrand(raw.name.trim());
  if (typeof raw.category === "string" && raw.category.trim()) ov.category = raw.category.trim();
  if (Number.isFinite(Number(raw.price))) ov.price = Math.round(Number(raw.price));
  if (Number.isFinite(Number(raw.discountPct))) ov.discountPct = Number(raw.discountPct);
  if (Number.isFinite(Number(raw.compareAtPrice))) ov.compareAtPrice = Math.round(Number(raw.compareAtPrice));
  if (Number.isFinite(Number(raw.stock))) ov.stock = Math.round(Number(raw.stock));
  if (typeof raw.description === "string") ov.description = raw.description;
  if (Array.isArray(raw.images)) {
    ov.images = raw.images.filter((u) => typeof u === "string" && /^https?:\/\//i.test(u)).slice(0, 30);
  }
  // buyPrice / wholesale / profit are NEVER stored — stripped by design.
  return ov;
}

function cleanDashboardOwn(raw) {
  if (!raw || typeof raw !== "object") return null;
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (!name) return null;
  return {
    id: typeof raw.id === "string" && raw.id ? raw.id : null,
    sheetSerial: Number.isFinite(Number(raw.sheetSerial)) ? Number(raw.sheetSerial) : null,
    name: rebrand(name),
    category: typeof raw.category === "string" && raw.category.trim() ? raw.category.trim() : "অন্যান্য",
    price: Number.isFinite(Number(raw.price)) ? Math.round(Number(raw.price)) : 0,
    discountPct: Number.isFinite(Number(raw.discountPct)) ? Number(raw.discountPct) : 0,
    compareAtPrice: Number.isFinite(Number(raw.compareAtPrice)) ? Math.round(Number(raw.compareAtPrice)) : null,
    stock: Number.isFinite(Number(raw.stock)) ? Math.round(Number(raw.stock)) : 0,
    description: typeof raw.description === "string" ? raw.description : "",
    images: Array.isArray(raw.images)
      ? raw.images.filter((u) => typeof u === "string" && /^https?:\/\//i.test(u)).slice(0, 30)
      : [],
    source: "dashboard",
  };
}

// ---- Merge --------------------------------------------------------------------
function applyOverrideToProduct(p, ov, editedBy) {
  if (!ov || ov.useMine !== true) return p;
  const out = { ...p };
  if (ov.name) {
    out.name = ov.name;
    out.name_bn = ov.name;
  }
  if (ov.category) {
    out.category = { name: ov.category, name_bn: ov.category };
  }
  if (Number.isFinite(ov.price)) out.price = ov.price;
  if (Number.isFinite(ov.compareAtPrice)) out.compare_at_price = ov.compareAtPrice;
  if (Number.isFinite(ov.stock)) out.stock = ov.stock;
  if (typeof ov.description === "string") out.description = ov.description;
  if (Array.isArray(ov.images) && ov.images.length > 0) out.images = ov.images;
  out.rupai_edited_by = editedBy;
  return out;
}

function ownToProduct(o) {
  const disc = Number.isFinite(o.discountPct) ? o.discountPct : 0;
  const compare =
    o.compareAtPrice !== null && o.compareAtPrice !== undefined
      ? o.compareAtPrice
      : disc > 0 && disc < 100
        ? Math.round((o.price * 100) / (100 - disc))
        : null;
  return {
    id: o.id,
    name: o.name,
    name_bn: o.name,
    description: o.description || "",
    description_bn: o.description || "",
    images: o.images || [],
    video_url: null,
    category: { name: o.category, name_bn: o.category },
    sizes: [],
    colors: [],
    color_images: {},
    size_prices: {},
    price: o.price,
    compare_at_price: compare,
    stock: o.stock,
    sold_count: 0,
    is_new: false,
    is_featured: false,
    allow_pre_order: false,
    on_sale: disc > 0,
    available: o.stock > 0,
    created_at: null,
    updated_at: null,
    rupai_edited_by: null,
    rupai_source: o.source || "sheet",
  };
}

// ---- KV fallback ----------------------------------------------------------
async function readCachedCatalog(env) {
  if (!env.PRODUCTS_CACHE) return null;
  try {
    const saved = await env.PRODUCTS_CACHE.get(KV_KEY, "json");
    if (!saved || !Array.isArray(saved.products) || saved.products.length === 0) {
      return null;
    }
    return saved; // { products, lastSuccessAt, server_time, sheet, diff }
  } catch {
    return null;
  }
}

async function writeCachedCatalog(env, products, serverTime, sheet, diff) {
  if (!env.PRODUCTS_CACHE) return;
  const body = {
    products,
    lastSuccessAt: new Date().toISOString(),
    server_time: serverTime ?? null,
    sheet: sheet || null,
    diff: diff || null,
  };
  await env.PRODUCTS_CACHE.put(KV_KEY, JSON.stringify(body));
  try {
    await env.PRODUCTS_CACHE.delete(OLD_KV_KEY);
  } catch {
    // Old key may already be gone; never fail the save over it.
  }
  if (diff) {
    try {
      await env.PRODUCTS_CACHE.put(
        DIFF_KEY,
        JSON.stringify({ ...diff, at: body.lastSuccessAt }),
      );
    } catch {
      // Diff record is informational only.
    }
  }
}

// ---- Change events (v3.1) -------------------------------------------------
// One event per changed field, newest first, capped at MAX_CHANGES.
// field: sell_price | buy_price | stock | images | name | added | removed.
// Buy-price events NEVER carry values (old/new stay null) — the amount lives
// only in the private Buy Prices sheet. mode: "shadamOn" (product uses
// Shadamon info — the ones Sana bhai must be told about), "manual" (his own
// info is in force), "all" (buy-price changes, relevant either way).
function makeChangeEvent(at, serial, id, name, field, oldV, newV, mode) {
  return {
    eid: `${at}|${id}|${field}`,
    at,
    serial: serial ?? null,
    id,
    name: name || id,
    field,
    old: oldV ?? null,
    new: newV ?? null,
    mode,
  };
}

async function readChanges(env) {
  if (!env.PRODUCTS_CACHE) return [];
  try {
    const saved = await env.PRODUCTS_CACHE.get(CHANGES_KEY, "json");
    return Array.isArray(saved) ? saved : [];
  } catch {
    return [];
  }
}

async function appendChanges(env, events) {
  if (!env.PRODUCTS_CACHE || events.length === 0) return;
  const existing = await readChanges(env);
  const seen = new Set(existing.map((e) => e.eid));
  const fresh = events.filter((e) => !seen.has(e.eid));
  if (fresh.length === 0) return;
  const merged = [...fresh, ...existing].slice(0, MAX_CHANGES);
  try {
    await env.PRODUCTS_CACHE.put(CHANGES_KEY, JSON.stringify(merged));
  } catch {
    // Change log is informational only — never fail the refresh over it.
  }
}

async function readBuyMap(env) {
  if (!env.PRODUCTS_CACHE) return null;
  try {
    const saved = await env.PRODUCTS_CACHE.get(BUY_KEY, "json");
    return saved && typeof saved === "object" ? saved : null;
  } catch {
    return null;
  }
}

async function saveBuyMap(env, map) {
  if (!env.PRODUCTS_CACHE) return;
  try {
    await env.PRODUCTS_CACHE.put(BUY_KEY, JSON.stringify(map));
  } catch {
    // Detection state only — never fail the refresh over it.
  }
}

// Fetch live, merge Sheet + dashboard overrides, sanitize, save to KV.
// Returns { products, serverTime, sheet, diff }.
async function refreshCatalog(env) {
  const prev = await readCachedCatalog(env);
  const prevById = new Map((prev ? prev.products : []).map((p) => [String(p.id), p]));

  const { products, serverTime } = await fetchAllProducts(env);
  let clean = products.map(sanitizeProduct).filter(Boolean);
  if (clean.length === 0) throw new Error("Partner API returned no products");
  clean.forEach((p) => {
    p.rupai_edited_by = null;
    p.rupai_source = "api";
  });

  // Wholesale map for buy-price change detection (internal only — the
  // sanitized catalog above already dropped wholesale_price).
  const buyMap = {};
  for (const p of products) {
    const w = Number(p.wholesale_price);
    if (Number.isFinite(w)) buyMap[String(p.id)] = w;
  }
  const prevBuyMap = await readBuyMap(env);

  // Sheet overrides + own products (fails soft — API-only catalog still works).
  const sheet = await fetchSheet(env);
  if (sheet.ok) {
    for (let i = 0; i < clean.length; i++) {
      const p = clean[i];
      const row = sheet.apiOverrides[String(p.id)];
      if (!row || !row.useMine) continue;
      // Sheet discount without an explicit My Sell Price: derive from API price.
      let price = row.price;
      if (price === null && Number.isFinite(row.discountPct) && row.discountPct > 0 && row.discountPct < 100) {
        price = Math.round((p.price * 100) / (100 - row.discountPct));
      }
      const ov = {
        useMine: true,
        name: row.title,
        price,
        discountPct: row.discountPct,
        images: row.images,
      };
      clean[i] = applyOverrideToProduct(p, ov, "sheet");
    }
  }

  // Dashboard overrides in KV (newest wins over the Sheet).
  const dash = await readOverrides(env);
  if (dash.overrides) {
    for (let i = 0; i < clean.length; i++) {
      const raw = dash.overrides[String(clean[i].id)];
      if (!raw) continue;
      const ov = cleanDashboardOverride(raw);
      if (ov) clean[i] = applyOverrideToProduct(clean[i], ov, "dashboard");
    }
  }

  // Own products: Sheet rows first, dashboard rows replace the same serial
  // or add new ones (id own-dash-<local id>).
  const ownById = new Map();
  if (sheet.ok) {
    for (const o of sheet.ownProducts || []) ownById.set(o.id, ownToProduct(o));
  }
  for (const raw of dash.ownProducts || []) {
    const o = cleanDashboardOwn(raw);
    if (!o) continue;
    const key = o.sheetSerial ? `own-${o.sheetSerial}` : o.id || `own-dash-${Date.now()}`;
    ownById.set(key, ownToProduct({ ...o, id: key }));
  }
  const merged = [...clean, ...ownById.values()];

  // Diff vs the previous catalog (what changed at the supplier / in the Sheet).
  // Sell price / stock / images / name changes are flagged ONLY for OFF
  // products (Shadamon info in force — rupai_edited_by is null). ON products
  // keep their manual values, so an API change there changes nothing on the
  // site and needs no flag. Buy-price changes are flagged for every product
  // (they change the profit) but WITHOUT any amount — see makeChangeEvent.
  const at = new Date().toISOString();
  const serialById = sheet.ok && sheet.serialById ? sheet.serialById : {};
  const newById = new Map(merged.map((p) => [String(p.id), p]));
  const diff = { added: [], removed: [], price_changed: [], stock_changed: [], images_changed: [], name_changed: [], buy_price_changed: [] };
  const events = [];
  const nameOf = (p) => p.name_bn || p.name;
  // No previous catalog (first refresh after deploy): everything is "new",
  // so added/removed must NOT be flagged — there is nothing to compare with.
  const hadPrevious = prevById.size > 0;
  for (const [id, p] of newById) {
    if (!prevById.has(id)) {
      diff.added.push({ id, name: nameOf(p) });
      if (hadPrevious) events.push(makeChangeEvent(at, serialById[id], id, nameOf(p), "added", null, null, "shadamOn"));
    }
  }
  for (const [id, p] of prevById) {
    if (!newById.has(id)) {
      diff.removed.push({ id, name: nameOf(p) });
      if (hadPrevious) events.push(makeChangeEvent(at, serialById[id], id, nameOf(p), "removed", null, null, "shadamOn"));
    }
  }
  for (const [id, p] of newById) {
    const old = prevById.get(id);
    if (!old) continue;
    const isOff = !p.rupai_edited_by;
    if (isOff && old.price !== p.price) {
      diff.price_changed.push({ id, name: nameOf(p), old_price: old.price, new_price: p.price });
      events.push(makeChangeEvent(at, serialById[id], id, nameOf(p), "sell_price", old.price, p.price, "shadamOn"));
    }
    if (isOff && old.stock !== p.stock) {
      diff.stock_changed.push({ id, name: nameOf(p), old_stock: old.stock, new_stock: p.stock });
      events.push(makeChangeEvent(at, serialById[id], id, nameOf(p), "stock", old.stock, p.stock, "shadamOn"));
    }
    if (isOff && JSON.stringify(old.images || []) !== JSON.stringify(p.images || [])) {
      diff.images_changed.push({ id, name: nameOf(p), old_count: (old.images || []).length, new_count: (p.images || []).length });
      events.push(makeChangeEvent(at, serialById[id], id, nameOf(p), "images", (old.images || []).length, (p.images || []).length, "shadamOn"));
    }
    if (isOff && (old.name_bn || old.name) !== (p.name_bn || p.name)) {
      diff.name_changed.push({ id, name: nameOf(p), old_name: old.name_bn || old.name, new_name: p.name_bn || p.name });
      events.push(makeChangeEvent(at, serialById[id], id, nameOf(p), "name", old.name_bn || old.name, p.name_bn || p.name, "shadamOn"));
    }
  }
  // Buy price: compare with the last saved wholesale map. First refresh after
  // deploy has no previous map, so nothing is flagged then (no false alarm).
  if (prevBuyMap) {
    for (const [id, w] of Object.entries(buyMap)) {
      if (prevBuyMap[id] !== undefined && prevBuyMap[id] !== w) {
        const p = newById.get(id);
        diff.buy_price_changed.push({ id, name: p ? nameOf(p) : id });
        events.push(makeChangeEvent(at, serialById[id], id, p ? nameOf(p) : id, "buy_price", null, null, "all"));
      }
    }
  }
  await appendChanges(env, events);
  await saveBuyMap(env, buyMap);

  const sheetInfo = sheet.ok
    ? { ok: true, rows: sheet.rows, own_rows: sheet.ownRows, fetched_at: sheet.fetchedAt }
    : { ok: false, rows: 0, own_rows: 0, error: sheet.error };
  await writeCachedCatalog(env, merged, serverTime, sheetInfo, diff);
  return { products: merged, serverTime, sheet: sheetInfo, diff };
}

function checkToken(request, env, bodyToken) {
  const configured = typeof env.DASHBOARD_TOKEN === "string" && env.DASHBOARD_TOKEN.length > 0;
  if (!configured) return { ok: false, status: 503, error: "Dashboard sync is not configured yet (set the DASHBOARD_TOKEN secret)" };
  const supplied =
    bodyToken || request.headers.get("X-Dashboard-Token") || "";
  if (supplied !== env.DASHBOARD_TOKEN) {
    return { ok: false, status: 401, error: "Wrong dashboard token" };
  }
  return { ok: true };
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
      // Image proxy: resized product photos, no key needed (public images).
      // (url is declared below; use request.url here.)
      if (new URL(request.url).pathname.startsWith("/img/")) {
        if (request.method !== "GET") {
          return json({ success: false, error: "Method not allowed" }, 405);
        }
        return serveImage(request, env, ctx);
      }

      if (!env.SHADAMON_API_KEY) {
        return json(
          { success: false, error: "Worker secret SHADAMON_API_KEY is not set" },
          500,
        );
      }

      const url = new URL(request.url);

      // ---- Dashboard sync endpoints (token-protected) -------------------------
      if (url.pathname === "/overrides") {
        if (request.method === "GET") {
          const auth = checkToken(request, env, null);
          if (!auth.ok) return json({ success: false, error: auth.error }, auth.status);
          const dash = await readOverrides(env);
          return json({ success: true, ...dash });
        }
        if (request.method === "POST") {
          let body = {};
          try {
            body = await request.json();
          } catch {
            return json({ success: false, error: "Invalid JSON body" }, 400);
          }
          const auth = checkToken(request, env, body.token);
          if (!auth.ok) return json({ success: false, error: auth.error }, auth.status);
          const overrides = {};
          for (const [id, raw] of Object.entries(body.overrides || {})) {
            const ov = cleanDashboardOverride(raw);
            if (ov) overrides[String(id)] = ov;
          }
          const ownProducts = (Array.isArray(body.ownProducts) ? body.ownProducts : [])
            .map(cleanDashboardOwn)
            .filter(Boolean)
            .map((o, i) => ({ ...o, id: o.id || `own-dash-${i + 1}` }));
          if (!env.PRODUCTS_CACHE) {
            return json({ success: false, error: "KV binding PRODUCTS_CACHE is not set" }, 500);
          }
          await env.PRODUCTS_CACHE.put(
            OVERRIDES_KEY,
            JSON.stringify({ overrides, ownProducts, updatedAt: new Date().toISOString() }),
          );
          // Rebuild the catalog now so the site + dashboard see it at once.
          let refreshed = null;
          try {
            refreshed = await refreshCatalog(env);
          } catch (e) {
            console.log("Catalog rebuild after override save failed:", e.message);
          }
          // Drop the cached /products response so the next read is fresh.
          try {
            const cache = caches.default;
            await cache.delete(new Request(`${url.origin}/products?updated_since=`, request));
          } catch {
            // Cache purge is best-effort.
          }
          return json({
            success: true,
            overrides_saved: Object.keys(overrides).length,
            own_saved: ownProducts.length,
            catalog_count: refreshed ? refreshed.products.length : null,
            catalog_stale: !refreshed,
          });
        }
        return json({ success: false, error: "Method not allowed" }, 405);
      }

      if (request.method !== "GET") {
        return json({ success: false, error: "Method not allowed" }, 405);
      }

      // Change log (v3.1): OFF-product changes, public-safe — buy-price
      // events carry no amounts. The dashboard shows these, and a mirror job
      // copies them into the Sheet tab "পরিবর্তন লগ".
      if (url.pathname === "/changes") {
        const changes = await readChanges(env);
        return json({
          success: true,
          changes,
          count: changes.length,
          updated_at: changes.length > 0 ? changes[0].at : null,
        });
      }

      if (url.pathname === "/health") {
        const cached = await readCachedCatalog(env);
        const dash = await readOverrides(env);
        const changes = await readChanges(env);
        let lastDiff = null;
        try {
          lastDiff = env.PRODUCTS_CACHE
            ? await env.PRODUCTS_CACHE.get(DIFF_KEY, "json")
            : null;
        } catch {
          lastDiff = null;
        }
        return json({
          ok: true,
          updated_at: new Date().toISOString(),
          catalog_last_success: cached ? cached.lastSuccessAt : null,
          catalog_count: cached ? cached.products.length : 0,
          sheet: cached && cached.sheet ? cached.sheet : { ok: false, error: "No catalog saved yet" },
          overrides: {
            count: Object.keys(dash.overrides || {}).length,
            own_count: (dash.ownProducts || []).length,
            updated_at: dash.updatedAt,
          },
          diff: lastDiff || (cached && cached.diff ? cached.diff : null),
          changes: { count: changes.length, latest_at: changes.length > 0 ? changes[0].at : null },
        });
      }

      // Single product: /products/<id> — merged KV catalog first, live rebuild on miss.
      const single = url.pathname.match(/^\/products\/([^/]+)$/);
      if (single) {
        const id = decodeURIComponent(single[1]);
        const cached = await readCachedCatalog(env);
        let product = cached ? cached.products.find((p) => String(p.id) === id) : null;
        if (product) {
          return json({ success: true, product, stale: true, catalog_last_success: cached.lastSuccessAt });
        }
        try {
          const data = await partnerFetch(env, `/products/${encodeURIComponent(id)}`);
          const clean = sanitizeProduct(data.product ?? data);
          if (!clean) return json({ success: false, error: "Not found" }, 404);
          return json({ success: true, product: clean, stale: false });
        } catch {
          return json({ success: false, error: "Not found" }, 404);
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

        // Live refresh (API + Sheet + dashboard overrides). On failure: keep
        // showing the last good KV catalog until fresh data arrives — never
        // an empty site.
        try {
          const { products, serverTime, sheet, diff } = await refreshCatalog(env);
          const body = {
            success: true,
            products,
            count: products.length,
            lastSuccessAt: new Date().toISOString(),
            server_time: serverTime,
            stale: false,
            sheet,
            diff,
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
              sheet: cached.sheet || null,
              diff: cached.diff || null,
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
