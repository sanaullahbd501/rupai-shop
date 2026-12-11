// Rupai Shop sync harness — tests Worker v3.1 (change detection) + dashboard
// toggle mapping, with stubbed fetch / KV / caches. No network, no secrets.
// Run: node test-sync.mjs   (exit 0 = all pass)
import worker from "./worker.js";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

let failures = 0;
function check(name, cond, extra = "") {
  if (cond) console.log("  PASS " + name);
  else { failures++; console.log("  FAIL " + name + (extra ? " — " + extra : "")); }
}

// ---- In-memory KV -----------------------------------------------------------
const kv = new Map();
const env = {
  SHADAMON_API_KEY: "test-key",
  DASHBOARD_TOKEN: "test-token",
  PRODUCTS_CACHE: {
    async get(k, type) {
      const v = kv.get(k);
      if (v === undefined) return null;
      return type === "json" ? JSON.parse(v) : v;
    },
    async put(k, v) { kv.set(k, typeof v === "string" ? v : JSON.stringify(v)); },
    async delete(k) { kv.delete(k); },
  },
};
globalThis.caches = {
  default: {
    async match() { return null; },
    async put() {},
    async delete() { return true; },
  },
};

// ---- Fake supplier + Sheet state (mutable between refreshes) ----------------
const IMG1 = "https://cdn.example.com/a1.webp";
const IMG2 = "https://cdn.example.com/a2.webp";
const IMG3 = "https://cdn.example.com/a3.webp";
const IMGB = "https://cdn.example.com/b1.webp";
const IMGC = "https://cdn.example.com/c1.webp";
const IMGOWN = "https://cdn.example.com/own1.webp";

const A = "aaaaaaaa-1111-4111-8111-111111111111";
const B = "bbbbbbbb-2222-4222-8222-222222222222";
const C = "cccccccc-3333-4333-8333-333333333333";

let apiProducts = [
  { id: A, name: "💐 Elora", name_bn: "💐 Elora", description: "d", description_bn: "d",
    category: { name: "Three Piece", name_bn: "থ্রি পিস" }, price: 1000, compare_at_price: 1590,
    wholesale_price: 700, profit: 300, stock: 10, images: [IMG1, IMG2], sold_count: 100, available: true },
  { id: B, name: "SD-11", name_bn: "SD-11", description: "d", description_bn: "d",
    category: { name: "Three Piece", name_bn: "থ্রি পিস" }, price: 2000, compare_at_price: 2500,
    wholesale_price: 1500, profit: 500, stock: 5, images: [IMGB], sold_count: 50, available: true },
];
let sheetApiRows = [
  ["Serial", "Product ID", "Name", "Category", "Sell Price (৳)", "Compare Price (৳)", "Stock", "Images (comma-separated)", "Branded Image?", "Use My Info?", "My Title", "My Sell Price (৳)", "My Discount %", "My Images (comma-separated)", "Notes"],
  ["1", A, "💐 Elora", "থ্রি পিস", "1000", "1590", "10", IMG1 + ", " + IMG2, "YES", "NO", "", "", "", "", ""],
  ["2", B, "SD-11", "থ্রি পিস", "2000", "2500", "5", IMGB, "", "YES", "", "1800", "", "", ""],
];
let sheetOwnRows = [
  ["Serial", "Name", "Category", "Sell Price (৳)", "Compare Price (৳)", "Stock", "Images (comma-separated)", "Active?", "Notes"],
  ["1", "নিজের শাড়ি", "শাড়ি", "2500", "", "20", IMGOWN, "YES", ""],
  ["2", "লুকানো পণ্য", "শাড়ি", "999", "", "5", IMGOWN, "NO", ""],
];

function toCsv(rows) {
  return rows.map((r) => r.map((c) => {
    const s = String(c ?? "");
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }).join(",")).join("\n");
}
function jsonRes(data, status = 200) {
  return { ok: status < 400, status, json: async () => data, text: async () => JSON.stringify(data) };
}
function textRes(text, status = 200) {
  return { ok: status < 400, status, json: async () => { throw new Error("not json"); }, text: async () => text };
}
let lastRenderUrl = null;
let lastOriginUrl = null;
let renderShouldFail = false;
globalThis.fetch = async (url) => {
  url = String(url);
  if (url.includes("/storage/v1/render/image/")) {
    lastRenderUrl = url;
    if (renderShouldFail) return { ok: false, status: 404, headers: { get: () => null } };
    return new Response("render-bytes", { status: 200, headers: { "content-type": "image/webp" } });
  }
  if (url.includes("/storage/v1/object/public/product-images/")) {
    lastOriginUrl = url;
    return new Response("orig-bytes", { status: 200, headers: { "content-type": "image/webp" } });
  }
  if (url.includes("api.shadamonshop.com")) {
    const m = url.match(/\/products\/([^/?]+)/);
    if (m && !url.includes("/products?")) {
      const p = apiProducts.find((x) => x.id === decodeURIComponent(m[1]));
      return p ? jsonRes({ product: p }) : jsonRes({ error: "nf" }, 404);
    }
    const u = new URL(url);
    const limit = Number(u.searchParams.get("limit") || 200);
    const offset = Number(u.searchParams.get("offset") || 0);
    const batch = apiProducts.slice(offset, offset + limit);
    return jsonRes({ products: batch, server_time: new Date().toISOString(), next_offset: null });
  }
  if (url.includes("docs.google.com")) {
    if (url.includes("sheet=API%20Products")) return textRes(toCsv(sheetApiRows));
    return textRes(toCsv(sheetOwnRows));
  }
  throw new Error("unexpected fetch: " + url);
};

async function call(path, opts = {}) {
  const req = new Request("https://worker.test" + path, opts);
  const res = await worker.fetch(req, env, { waitUntil: (p) => p.catch(() => {}) });
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: res.status, body, text, headers: res.headers };
}
const prodById = (list, id) => list.find((p) => String(p.id) === id);
const changesFor = (list, id, field) => list.filter((e) => e.id === id && e.field === field);

console.log("== 1. First refresh: merge, ON keeps manual, own Active? ==");
{
  const r = await call("/products");
  check("GET /products ok", r.status === 200 && r.body.success, "status=" + r.status);
  check("catalog has A, B, own-1 (3)", r.body.count === 3, "count=" + r.body.count);
  check("A price is API 1000 (OFF)", prodById(r.body.products, A)?.price === 1000);
  check("B price is manual 1800 (ON, Sheet)", prodById(r.body.products, B)?.price === 1800);
  check("B edited_by sheet", prodById(r.body.products, B)?.rupai_edited_by === "sheet");
  check("own-1 present as own-1", !!prodById(r.body.products, "own-1"));
  check("own-2 (Active NO) hidden", !prodById(r.body.products, "own-2"));
  const ch = await call("/changes");
  check("no change events on first refresh", ch.body.count === 0, "count=" + ch.body.count);
}

// 2. Supplier changes: A price/stock/images/wholesale change, B price changes, C added.
apiProducts[0] = { ...apiProducts[0], price: 1100, stock: 8, images: [IMG1, IMG2, IMG3], wholesale_price: 750 };
apiProducts[1] = { ...apiProducts[1], price: 2100 };
apiProducts.push(
  { id: C, name: "নতুন শাড়ি", name_bn: "নতুন শাড়ি", description: "d", description_bn: "d",
    category: { name: "Saree", name_bn: "শাড়ি" }, price: 500, compare_at_price: null,
    wholesale_price: 400, profit: 100, stock: 3, images: [IMGC], sold_count: 0, available: true },
);

console.log("== 2. OFF product changes are detected + flagged; ON product untouched ==");
{
  const r = await call("/products");
  check("A price now 1100", prodById(r.body.products, A)?.price === 1100);
  check("B still manual 1800 despite API 2100", prodById(r.body.products, B)?.price === 1800);
  check("C added, price 500", prodById(r.body.products, C)?.price === 500);
  const ch = await call("/changes");
  const ev = ch.body.changes || [];
  const aPrice = changesFor(ev, A, "sell_price");
  check("A sell_price event 1000 -> 1100", aPrice.length === 1 && aPrice[0].old === 1000 && aPrice[0].new === 1100, JSON.stringify(aPrice));
  check("A sell_price event mode shadamOn", aPrice[0]?.mode === "shadamOn");
  check("A sell_price event has serial 1", aPrice[0]?.serial === 1);
  const aStock = changesFor(ev, A, "stock");
  check("A stock event 10 -> 8", aStock.length === 1 && aStock[0].old === 10 && aStock[0].new === 8);
  const aImg = changesFor(ev, A, "images");
  check("A images event 2 -> 3", aImg.length === 1 && aImg[0].old === 2 && aImg[0].new === 3);
  const aBuy = changesFor(ev, A, "buy_price");
  check("A buy_price event exists", aBuy.length === 1);
  check("A buy_price event carries NO amounts", aBuy[0]?.old === null && aBuy[0]?.new === null);
  check("C added event", changesFor(ev, C, "added").length === 1);
  check("NO events at all for ON product B", ev.filter((e) => e.id === B).length === 0, JSON.stringify(ev.filter((e) => e.id === B)));
}

console.log("== 3. Removal is flagged; no duplicate events on a quiet refresh ==");
{
  apiProducts = apiProducts.filter((p) => p.id !== C);
  const r = await call("/products");
  check("C removed from catalog", !prodById(r.body.products, C));
  const ch = await call("/changes");
  check("C removed event", changesFor(ch.body.changes, C, "removed").length === 1);
  const before = ch.body.count;
  await call("/products"); // quiet refresh — nothing changed
  const ch2 = await call("/changes");
  check("quiet refresh adds no new events", ch2.body.count === before, before + " -> " + ch2.body.count);
}

console.log("== 4. Own product Active? NO hides it ==");
{
  sheetOwnRows[1][7] = "NO"; // own-1 (row index 1) -> Active NO
  const r = await call("/products");
  check("own-1 hidden after Active NO", !prodById(r.body.products, "own-1"));
  sheetOwnRows[1][7] = "YES";
  const r2 = await call("/products");
  check("own-1 back after Active YES", !!prodById(r2.body.products, "own-1"));
}

console.log("== 5. Dashboard override: wrong token 401, right token wins, ON stays protected ==");
{
  const bad = await call("/overrides", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: "wrong", overrides: { [A]: { useMine: true, price: 999 } } }) });
  check("wrong token -> 401", bad.status === 401, "status=" + bad.status);
  const ok = await call("/overrides", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: "test-token", overrides: { [A]: { useMine: true, name: "Elora (manual)", price: 999 } } }) });
  check("override POST ok", ok.status === 200 && ok.body.success, "status=" + ok.status);
  const r = await call("/products");
  check("A now manual 999 via dashboard", prodById(r.body.products, A)?.price === 999);
  check("A edited_by dashboard", prodById(r.body.products, A)?.rupai_edited_by === "dashboard");
  apiProducts[0] = { ...apiProducts[0], price: 1200 }; // API moves again — ON product must not move
  const r2 = await call("/products");
  check("A still 999 after API moves to 1200", prodById(r2.body.products, A)?.price === 999);
  const ch = await call("/changes");
  check("no new sell_price event for A while ON", changesFor(ch.body.changes, A, "sell_price").length === 1, "events=" + changesFor(ch.body.changes, A, "sell_price").length);
}

console.log("== 6. No buy/cost leak in any public output ==");
{
  const prods = await call("/products");
  const ch = await call("/changes");
  const health = await call("/health");
  const dumps = [JSON.stringify(prods.body), JSON.stringify(ch.body), JSON.stringify(health.body)];
  for (const needle of ["wholesale_price", "reseller_price", "buyPrice", "\"profit\""]) {
    check("no '" + needle + "' in public output", !dumps.some((d) => d.includes(needle)));
  }
  check("buy amounts (700/750/400) absent from /changes", !JSON.stringify(ch.body).includes("750") && !JSON.stringify(ch.body).includes("700"), JSON.stringify(ch.body).slice(0, 200));
  check("/health reports changes count", (health.body.changes?.count ?? 0) > 0);
}

console.log("== 7. Dashboard toggle: ON = Shadamon info (static check of shipped files) ==");
{
  const dashDir = path.join(__dirname, "..", "..", "rupai-shop-dashboard");
  const appJs = fs.readFileSync(path.join(dashDir, "app.js"), "utf8");
  const html = fs.readFileSync(path.join(dashDir, "index.html"), "utf8");
  check("grid switch aria-checked is !useMine", appJs.includes("aria-checked=\"' + (!item.useMine) + '\""));
  check("editor switch aria-checked is String(!useMine)", appJs.includes('setAttribute("aria-checked", String(!item.useMine))'));
  check("no leftover aria-checked=item.useMine (grid)", !appJs.includes("aria-checked=\"' + item.useMine + '\""));
  check("no leftover String(item.useMine) (editor)", !appJs.includes('setAttribute("aria-checked", String(item.useMine))'));
  check("editor switch aria-label says Shadamon", html.includes('aria-label="Shadamon তথ্য ব্যবহার"'));
  check("changes section exists in HTML", html.includes('id="changesCard"') && html.includes('id="changesList"'));
  check("dashboard fetches /changes", appJs.includes('"/changes"'));
  check("dashboard buy_price label has no amount", appJs.includes("কেনা দাম বদলেছে"));
}

console.log("== 8. Image proxy /img ==");
{
  const f = "1785915450753-q1gb57woi4.webp";
  const r = await call("/img/" + f + "?w=480");
  check("/img 200 + webp", r.status === 200 && (r.headers.get("content-type") || "").includes("image/webp"), "status=" + r.status);
  check("/img serves resized bytes", r.text === "render-bytes", r.text.slice(0, 40));
  check("/img long cache header", (r.headers.get("cache-control") || "").includes("max-age=31536000"), r.headers.get("cache-control"));
  check("/img render width 480 requested", (lastRenderUrl || "").includes("width=480"), lastRenderUrl);
  await call("/img/" + f + "?w=9999");
  check("/img width clamps to 900", (lastRenderUrl || "").includes("width=900"), lastRenderUrl);
  renderShouldFail = true;
  const r3 = await call("/img/" + f + "?w=480");
  check("/img falls back to original when render fails", r3.text === "orig-bytes" && r3.status === 200, r3.text.slice(0, 40));
  renderShouldFail = false;
  const r4 = await call("/img/..%2Fsecret.webp?w=480");
  check("/img rejects path traversal", r4.status === 404, "status=" + r4.status);
  const r5 = await call("/img/evil.svg?w=480");
  check("/img rejects non-image extension", r5.status === 404, "status=" + r5.status);
}

console.log(failures === 0 ? "\nALL TESTS PASSED" : `\n${failures} TEST(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
