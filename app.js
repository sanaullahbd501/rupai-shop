
// RUPAI SHOP — storefront logic
//
// Product source: the live Shadamon Partner API, reached through our own
// Cloudflare Worker (server-side, the API key never reaches the browser).
//   NEW_API_URL     -> rupai-api Worker — live Partner API data + KV fallback
//                      (deployed 10 Dec 2026 by pasting worker.js in the
//                      Cloudflare dashboard; the key lives in the Worker secret).
//   LEGACY_API_URL  -> rupai-shop-api Worker name, kept as a fallback in case
//                      the Worker is later deployed under that name too.

const NEW_API_URL = "https://rupai-api.rupaishopbd.workers.dev/products";
const LEGACY_API_URL = "https://rupai-shop-api.rupaishopbd.workers.dev/products";

// ---- Image proxy (fast thumbnails via our Worker) --------------------------
// Product photos live on the supplier's Supabase host as full-size originals
// (the public object URL ignores ?width= params). Our Worker /img route
// serves a resized copy (Supabase render endpoint, original as fallback)
// with long edge + browser caching, so grid/hero/detail thumbnails load
// much smaller files. The live Worker is still pre-v3.1, so the proxy is
// probed once at boot: if /img is not live yet, original URLs are used and
// nothing breaks. No API key is involved — the photos are public.
const IMG_PROXY_BASE = "https://rupai-api.rupaishopbd.workers.dev/img/";
const IMG_ORIGIN_PREFIX = "https://api.shadamonshop.com/storage/v1/object/public/product-images/";
const IMG_PROXY_PROBE_FILE = "1785915450753-q1gb57woi4.webp"; // Ruhi maroon — a real catalog photo
let imgProxyLive = false;
let imgProxyChecked = false;
function probeImgProxy() {
  return new Promise((resolve) => {
    const done = (ok) => { if (!imgProxyChecked) { imgProxyLive = ok; imgProxyChecked = true; resolve(ok); } };
    const im = new Image();
    im.onload = () => done(true);
    im.onerror = () => done(false);
    im.src = IMG_PROXY_BASE + IMG_PROXY_PROBE_FILE + "?w=32";
    setTimeout(() => done(false), 4000);
  });
}
// Rewrite a supplier photo URL to the Worker proxy at the given width.
// Non-supplier URLs (own products, data URIs) pass through untouched.
function imgUrl(src, w) {
  if (!src || typeof src !== "string") return src;
  if (imgProxyLive && src.startsWith(IMG_ORIGIN_PREFIX)) {
    const file = src.slice(IMG_ORIGIN_PREFIX.length).split("?")[0];
    return IMG_PROXY_BASE + encodeURIComponent(file) + "?w=" + (w || 480);
  }
  return src;
}
// Collection-card photos are static HTML (index.html). Once the probe says
// the proxy is live, swap them to the resized proxy copies too.
function upgradeCatImages() {
  document.querySelectorAll(".cat-frame img").forEach((im) => {
    const orig = im.getAttribute("src");
    if (!orig || im.dataset.upgraded) return;
    im.dataset.upgraded = "1";
    im.dataset.orig = orig;
    im.setAttribute("decoding", "async");
    im.onerror = () => { if (!im.dataset.imgfb) { im.dataset.imgfb = "1"; im.src = orig; } };
    im.src = imgUrl(orig, 400);
  });
}
probeImgProxy().then((ok) => { if (ok) upgradeCatImages(); });


const state = {
  products: [],
  filter: "all",
  sort: "featured",
  visible: 10,
  query: "",
  feed: "new", // "new" | "legacy" | "none"
};

const $ = (s) => document.querySelector(s);
const money = (n) => "৳" + Number(n || 0).toLocaleString("en-BD");
const BAG_KEY = "rupai-bag-v1";

// Search speed: the catalog is empty until the Worker feed arrives, and the
// Worker /products call takes ~6s (TTFB — it re-syncs from the supplier on
// each call, while /health answers in ~0.3s). Until then search has nothing
// to search. catalogReady tracks whether products are on screen at all.
let catalogReady = false;

// Trimmed catalog cache: the full feed is ~5.6MB (mostly long descriptions),
// but the fields search + grid need are only ~150KB. Keep that in this
// browser for 30 minutes so repeat visits render instantly and search works
// right away; a fresh copy still loads in the background.
const CATALOG_CACHE_KEY = "rupai-catalog-lite-v2";
const CATALOG_CACHE_TTL = 30 * 60 * 1000;
const LITE_FIELDS = ["id", "name", "name_bn", "category", "price", "compare_at_price", "images", "stock", "available", "sold_count", "colors", "sizes", "size_prices", "video_url", "is_new"];

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[c]));
}

// "সাদামন শপ" is the supplier's name in the Partner API data — on Rupai's
// own site every mention becomes "রুপাই শপ".
function rebrand(text) {
  return String(text ?? "")
    .replace(/সাদামন শপ/g, "রুপাই শপ")
    .replace(/সাদামন/g, "রুপাই")
    .replace(/Shadamon Shop/g, "Rupai Shop")
    .replace(/Shadamon/g, "Rupai");
}

// Strip ALL html from Partner API descriptions (they contain markup) and
// return plain text. Safe: we only ever read textContent.
function plainText(html) {
  const div = document.createElement("div");
  div.innerHTML = String(html ?? "");
  // The supplier description carries a size-chart table. Its numbers collapse
  // into a jumbled run of text once the tags are stripped, while sizes are
  // already shown as real buttons — so drop the table and its heading here.
  div.querySelectorAll("table").forEach((t) => t.remove());
  div.querySelectorAll("h1,h2,h3,h4,h5,h6").forEach((h) => {
    if (/সাইজ চার্ট|size chart/i.test(h.textContent || "")) h.remove();
  });
  return (div.textContent || "").replace(/\s+/g, " ").trim();
}

// The supplier description carries a size-chart table. plainText() drops it
// (its numbers collapse into jumbled text when tags are stripped); extract
// it here so the detail page can show it as a real table in the Rupai theme.
function extractSizeTable(html) {
  const div = document.createElement("div");
  div.innerHTML = String(html ?? "");
  const table = div.querySelector("table");
  if (!table) return null;
  const rows = [...table.querySelectorAll("tr")]
    .map((tr) =>
      [...tr.querySelectorAll("th, td")]
        .map((c) => (c.textContent || "").replace(/\s+/g, " ").trim())
        .slice(0, 6),
    )
    .filter((r) => r.length >= 2 && r.some((c) => c !== ""));
  if (rows.length < 2) return null;
  return { headers: rows[0], rows: rows.slice(1, 13) };
}

function sizeChartHtml(p) {
  if (!p.sizeChart) return "";
  const th = p.sizeChart.headers.map((h) => `<th>${esc(rebrand(h))}</th>`).join("");
  const rows = p.sizeChart.rows
    .map((r) => `<tr>${r.map((c) => `<td>${esc(rebrand(c))}</td>`).join("")}</tr>`)
    .join("");
  return `<h4 class="detail-chart-title">📏 সাইজ চার্ট</h4><div class="detail-chart-wrap"><table class="detail-chart"><thead><tr>${th}</tr></thead><tbody>${rows}</tbody></table></div>`;
}

// ---- Category mapping (live API gives category.name_bn) -------------------
const CATEGORY_LABELS = {
  saree: "শাড়ি",
  "three-piece": "থ্রি-পিস",
  borkha: "বোরখা",
  "party-dress": "পার্টি ড্রেস",
  "two-piece": "টু পিস",
  "one-piece": "ওয়ান পিস",
  designer: "ডিজাইনার",
  other: "অন্যান্য",
};

function categoryKey(p) {
  const cat = (p.category && (p.category.name_bn || p.category.name)) || "";
  const name = p.name_bn || p.name || "";
  const hay = `${cat} ${name}`;
  if (/শাড়ি|শাড়ি|saree|sari/i.test(hay)) return "saree";
  if (/বোরখা|borkha|burkha/i.test(hay)) return "borkha";
  if (/পার্টি ড্রেস|party dress/i.test(hay)) return "party-dress";
  if (/টু[ -]?পিস|two[ -]?piece/i.test(hay)) return "two-piece";
  if (/ওয়ান[ -]?পিস|one[ -]?piece/i.test(hay)) return "one-piece";
  if (/থ্রি[\\s-]?পিস|থ্রিপিস|three[\\s-]?piece/i.test(hay)) return "three-piece";
  if (/ডিজাইনার|পুকি|designer/i.test(hay)) return "designer";
  return "other";
}

// ---- Normalise one product (Partner API shape AND legacy Worker shape) ----
function normalize(p) {
  const isPartner = p.compare_at_price !== undefined || (p.category && typeof p.category === "object");
  // Partner API: price = selling price, compare_at_price = crossed-out price.
  // Legacy Worker: original_price = selling price, price = crossed-out price.
  const current = isPartner
    ? Number(p.price ?? 0)
    : Number(p.original_price ?? p.price ?? 0);
  const old = isPartner
    ? Number(p.compare_at_price ?? 0)
    : Number(p.price ?? 0);
  const name = rebrand(p.name_bn || p.name || "প্রোডাক্ট");
  const rawDesc = p.description_bn || p.description || "";
  // Repeat visits render from the lite cache, which drops the raw HTML
  // description (too big to store). Fall back to the small derived forms
  // the cache kept, so search still matches description words and the
  // detail page still shows the highlight + size chart before the fresh
  // feed arrives. Old v1 caches have none of these — they read as empty
  // here and are replaced by the fresh feed as before.
  const descText = rawDesc ? rebrand(plainText(rawDesc)) : rebrand(p._desc || "");
  const descSections = rawDesc ? extractDescSections(rawDesc) : (p._descSections || []);
  const sizeChart = rawDesc ? extractSizeTable(rawDesc) : (p._sizeChart || null);
  const images = Array.isArray(p.images)
    ? p.images.filter((x) => typeof x === "string" && /^https?:\/\//i.test(x))
    : [];

  let colors = [];
  if (Array.isArray(p.colors)) colors = p.colors.filter((c) => typeof c === "string");
  if (!colors.length && p.color_images && typeof p.color_images === "object") {
    colors = Object.keys(p.color_images);
  }
  if (!colors.length && p.color_sizes && typeof p.color_sizes === "object") {
    colors = Object.keys(p.color_sizes);
  }

  const sizes = Array.isArray(p.sizes) ? p.sizes.map(String) : [];
  const sizePrices = {};
  if (p.size_prices && typeof p.size_prices === "object") {
    for (const [k, v] of Object.entries(p.size_prices)) {
      const n = Number(v);
      if (Number.isFinite(n)) sizePrices[String(k)] = n;
    }
  }

  const stock = p.stock === undefined || p.stock === null ? null : Number(p.stock);
  const available = p.available !== false; // Partner API: available:false = closed/stock-out

  return {
    ...p,
    id: String(p.id ?? p.slug ?? name),
    name,
    name_bn: name,
    description: descText,
    // Precomputed once here (not on every keystroke): the lowercased text
    // search matches against — name, category, description, colors, sizes,
    // prices. Filtering 142 products then costs almost nothing.
    searchText: [
      name, p.name_bn || "", p.name || "", p.slug || "", p.id,
      (p.category && (p.category.name_bn || p.category.name)) || "",
      categoryKey(p), CATEGORY_LABELS[categoryKey(p)] || "",
      descText,
      ...colors, ...sizes.map(String),
      current, old, p.price, p.original_price, p.compare_at_price,
    ].join(" ").toLocaleLowerCase("bn"),
    // Structured description sections (Product Highlight, fabric, benefits,
    // care) pulled from the supplier's own description HTML — used by the
    // detail page বিবরণ accordion. Never invented; empty when absent.
    descSections,
    current,
    old: old > current ? old : null,
    discount: old > current ? Math.round(((old - current) / old) * 100) : 0,
    category: categoryKey(p),
    categoryLabel:
      (p.category && (p.category.name_bn || p.category.name)) || CATEGORY_LABELS[categoryKey(p)],
    images,
    colors,
    sizes,
    sizePrices,
    sizeChart,
    stock,
    available,
    outOfStock: available && stock !== null && stock <= 0,
    video: typeof p.video_url === "string" && /^https?:\/\//i.test(p.video_url) ? p.video_url : "",
    sold: Number(p.sold_count ?? 0) || 0,
    isNew: !!p.is_new,
  };
}

// The supplier description is structured HTML (Product Highlight, fabric,
// benefits, care) — like Shadamon's own product page. plainText() flattens
// it into one paragraph; pull the sections out instead so the detail page
// can show them the same way: short highlight lines, then fabric /
// checklist / care. All text comes from the product's own description;
// nothing is invented. Tables are skipped here (size chart is separate).
function extractDescSections(html) {
  const div = document.createElement("div");
  div.innerHTML = String(html ?? "");
  div.querySelectorAll("table").forEach((t) => t.remove());
  const sections = [];
  let current = null;
  const clean = (s) => rebrand(String(s || "").replace(/\s+/g, " ").trim());
  const startSection = (title) => {
    current = { title: clean(title), blocks: [] };
    sections.push(current);
    return current;
  };
  const addText = (el) => {
    const text = clean(el.textContent);
    if (!text) return;
    if (!current) startSection("");
    current.blocks.push({ type: "p", text });
  };
  const addList = (el) => {
    const items = [...el.querySelectorAll("li")].map((li) => clean(li.textContent)).filter(Boolean);
    if (!items.length) return;
    if (!current) startSection("");
    current.blocks.push({ type: "list", items });
  };
  const walk = (el) => {
    for (const child of [...el.children]) {
      const tag = child.tagName;
      if (/^H[1-4]$/.test(tag)) {
        if (/সাইজ চার্ট|size chart/i.test(child.textContent || "")) continue;
        startSection(child.textContent);
      } else if (tag === "P") addText(child);
      else if (tag === "UL" || tag === "OL") {
        // Some lists carry their own heading inside the <ul> (e.g. the
        // "✅ কেন কিনবেন" checklist) — that heading starts a new section.
        const heading = [...child.children].find((c) => /^H[1-4]$/.test(c.tagName));
        if (heading) startSection(heading.textContent);
        addList(child);
      }
      else if (tag === "DIV" || tag === "SECTION") {
        if (child.classList.contains("sd-brand-footer")) {
          const text = clean(child.textContent);
          if (text) sections.push({ title: "", blocks: [{ type: "footer", text }] });
        } else walk(child);
      } else addText(child);
    }
  };
  walk(div);
  return sections.filter((s) => s.blocks.length);
}

// Split the detail-page description into the highlight block (shown first,
// like Shadamon) and the rest (shown after the size chart).
function descriptionParts(p) {
  const sections = p.descSections || [];
  const isHighlight = (s) => /হাইলাইট|highlight/i.test(s.title || "");
  const highlight = sections.find(isHighlight);
  const rest = sections.filter((s) => s !== highlight);
  const renderBlocks = (blocks) => blocks.map((b) => {
    if (b.type === "list") return `<ul class="desc-check">${b.items.map((t) => `<li>${esc(t)}</li>`).join("")}</ul>`;
    if (b.type === "footer") return `<p class="desc-footer">${esc(b.text)}</p>`;
    return `<p>${esc(b.text)}</p>`;
  }).join("");
  const renderSection = (s, cls) => `<div class="${cls}">${s.title ? `<h4>${esc(s.title)}</h4>` : ""}${renderBlocks(s.blocks)}</div>`;
  if (!sections.length) {
    return {
      highlight: "",
      rest: `<p class="modal-desc">${esc(p.description || "এই প্রোডাক্টের বিস্তারিত বিবরণ শীঘ্রই যুক্ত হবে।")}</p>`,
    };
  }
  return {
    highlight: highlight ? renderSection(highlight, "desc-highlight") : "",
    rest: rest.map((s) => renderSection(s, "desc-section")).join(""),
  };
}

// ---- Cards ----------------------------------------------------------------
function card(p) {
  const image = p.images[0];
  const colors = p.colors.slice(0, 3).map((c) => `<span>${esc(c)}</span>`).join("");
  const stockBadge = p.outOfStock
    ? `<span class="product-badge stock-out">স্টক শেষ</span>`
    : p.discount
      ? `<span class="product-badge">${p.discount}% ছাড়</span>`
      : "";
  const addBtn = p.outOfStock
    ? `<button class="quick-add" disabled>স্টক শেষ</button>`
    : `<button class="quick-add" data-add="${esc(p.id)}">ব্যাগে যোগ করুন +</button>`;

  return `
    <article class="product-card" data-open="${esc(p.id)}">
      <div class="product-image-wrap">
        ${image
          ? `<img class="product-image" src="${esc(imgUrl(image, 480))}" data-orig="${esc(image)}" alt="${esc(p.name)}" width="480" height="640" loading="lazy" decoding="async" onerror="if(!this.dataset.imgfb){this.dataset.imgfb=1;this.src=this.dataset.orig}else{this.style.display='none';this.nextElementSibling.style.display='grid'}">
             <div class="sample-art" style="display:none"><span>RUPAI</span></div>`
          : `<div class="sample-art"><span>RUPAI</span></div>`}
        ${stockBadge}
        ${addBtn}
      </div>
      <div class="product-info">
        <div class="product-category">${esc(CATEGORY_LABELS[p.category] || p.categoryLabel || "RUPAI COLLECTION")}</div>
        <h3 class="product-name">${esc(p.name)}</h3>
        <div class="prices">
          <span class="current-price">${money(p.current)}</span>
          ${p.old ? `<span class="old-price">${money(p.old)}</span><span class="discount">${p.discount}% OFF</span>` : ""}
        </div>
        <div class="color-list">${colors}</div>
      </div>
    </article>`;
}

function renderHeroProducts() {
  const host = document.querySelector("#heroProductCollage");
  if (!host) return;
  const pool = state.products.filter(
    (p) => p.available && !p.outOfStock && Array.isArray(p.images) && p.images.length,
  );
  if (!pool.length) return; // keep the RUPAI placeholder already in the HTML
  // Three vertical sliders beside the hero copy (like Shadamon's hero):
  // each column scrolls live products up/down one after another, showing
  // different products. The set is duplicated so the loop has no jump.
  const perCol = 6;
  const cardHtml = (p, eager) => {
    const image = p.images[0];
    const discount = p.discount > 0 ? `<span class="hero-product-discount">-${p.discount}%</span>` : "";
    const oldPrice = p.old && p.old > p.current ? `<del>${money(p.old)}</del>` : "";
    return `
      <article class="hero-product-card" data-open="${esc(p.id)}">
        <img src="${esc(imgUrl(image, 360))}" data-orig="${esc(image)}" alt="${esc(p.name)}" width="360" height="480" loading="${eager ? "eager" : "lazy"}"${eager ? ' fetchpriority="high"' : ""} decoding="async" onerror="if(!this.dataset.imgfb){this.dataset.imgfb=1;this.src=this.dataset.orig}else{this.style.display='none'}">
        ${discount}
        <div class="hero-product-price"><span>${money(p.current)}</span>${oldPrice}</div>
      </article>`;
  };
  host.classList.add("hero-slider");
  host.innerHTML = [0, 1, 2]
    .map((c) => {
      const items = [];
      for (let i = 0; i < perCol; i++) items.push(pool[(c * perCol + i) % pool.length]);
      const set = items.map((p, i) => cardHtml(p, i === 0)).join("");
      return `<div class="hero-col hero-col-${c + 1}"><div class="hero-col-track">${set}${set}</div></div>`;
    })
    .join("");
}

// ---- Filters / search / sort ----------------------------------------------
function buildFilterChips() {
  const host = document.querySelector(".filters");
  if (!host) return;
  const counts = {};
  for (const p of state.products) counts[p.category] = (counts[p.category] || 0) + 1;
  const order = ["all", "new", "saree", "three-piece", "borkha", "party-dress", "two-piece", "one-piece", "designer", "other"];
  const chips = order
    .filter((key) => {
      if (key === "all") return true;
      if (key === "new") return state.products.some((p) => p.isNew);
      return counts[key] > 0;
    })
    .map((key) => {
      const label =
        key === "all" ? "সব প্রোডাক্ট" : key === "new" ? "নতুন" : CATEGORY_LABELS[key] || key;
      const count = key === "all" ? state.products.length : key === "new"
        ? state.products.filter((p) => p.isNew).length
        : counts[key];
      return `<button class="filter${state.filter === key ? " active" : ""}" data-filter="${key}">${esc(label)} (${count})</button>`;
    })
    .join("");
  host.innerHTML = chips;
  host.querySelectorAll(".filter").forEach((button) => {
    button.addEventListener("click", () => {
      state.filter = button.dataset.filter;
      state.visible = 10;
      buildFilterChips();
      render();
    });
  });
}

function render() {
  // Still waiting for the first catalog: say so instead of wrongly
  // reporting "no product found" when there is simply nothing loaded yet.
  if (!catalogReady) {
    $("#productGrid").innerHTML = '<div class="empty">প্রোডাক্ট লোড হচ্ছে… সার্চ চলছে, একটু অপেক্ষা করুন।</div>';
    $("#productCount").textContent = "লোড হচ্ছে…";
    $("#moreBtn").hidden = true;
    return;
  }

  const query = state.query.trim().toLocaleLowerCase("bn");
  const aliases = {
    saree: ["শাড়ি", "শাড়ি", "saree", "sari"],
    "শাড়ি": ["শাড়ি", "শাড়ি", "saree", "sari"],
    "শাড়ি": ["শাড়ি", "শাড়ি", "saree", "sari"],
    "three piece": ["থ্রি-পিস", "থ্রিপিস", "three piece", "three-piece"],
    "three-piece": ["থ্রি-পিস", "থ্রিপিস", "three piece", "three-piece"],
    "থ্রি-পিস": ["থ্রি-পিস", "থ্রিপিস", "three piece", "three-piece"],
  };
  const terms = aliases[query] || [query];

  let list = state.products.filter((p) => {
    if (!p.available) return false; // closed / stock-out products never show
    const categoryMatch =
      state.filter === "all" ||
      (state.filter === "new" ? p.isNew : p.category === state.filter);
    const queryMatch = !query || terms.some((term) => (p.searchText || "").includes(term));
    return categoryMatch && queryMatch;
  });

  if (state.sort === "low") list.sort((a, b) => a.current - b.current);
  if (state.sort === "high") list.sort((a, b) => b.current - a.current);

  $("#productGrid").innerHTML =
    list.slice(0, state.visible).map(card).join("") ||
    '<div class="empty">কোনো প্রোডাক্ট পাওয়া যায়নি। অন্য নামে চেষ্টা করুন।</div>';

  $("#productCount").textContent = query
    ? `${list.length}টি সার্চ ফলাফল`
    : `${list.length}টি প্রোডাক্ট`;

  // Load More shows how many are still hidden, so a visitor can see at a
  // glance that there is more to see ("আরো প্রোডাক্ট দেখুন" + count).
  const remaining = list.length - state.visible;
  const moreBtn = $("#moreBtn");
  moreBtn.hidden = remaining <= 0;
  moreBtn.textContent =
    remaining > 0
      ? `আরো প্রোডাক্ট দেখুন ↓ (আরও ${remaining}টি)`
      : "আরো প্রোডাক্ট দেখুন ↓";
}

// ---- Product detail page ----------------------------------------------------
// Every product click opens its own page, #/product/<id> — like Shadamon's
// product page, with a big gallery, sizes, quantity and related products.
// Browser Back returns to the shop grid, and the link is shareable.
let detail = null; // { product, size, imageIdx, qty }

function productUrl(p) {
  return location.origin + location.pathname + "#/product/" + encodeURIComponent(p.id);
}

function openProduct(id) {
  location.hash = "#/product/" + encodeURIComponent(id);
}

function route() {
  const m = location.hash.match(/^#\/product\/(.+)$/);
  if (m) {
    // Products may still be loading — loadProducts() calls route() again
    // once they arrive, so a direct product link still opens.
    if (!state.products.length) return;
    showDetail(decodeURIComponent(m[1]));
  } else {
    showHome();
  }
}

// ---- SEO: keep title/meta/OG/JSON-LD in sync with the open page ---------
const SITE_URL = "https://rupai-shop.pages.dev/";
const HOME_TITLE = "রুপাই শপ | শাড়ি, থ্রি-পিস ও বোরখা অনলাইনে কিনুন — ক্যাশ অন ডেলিভারি";
const HOME_DESC = "রুপাই শপে প্রিমিয়াম শাড়ি, থ্রি-পিস, টু-পিস ও বোরখার নতুন কালেকশন। সাশ্রয়ী দামে সারা দেশে হোম ডেলিভারি, পণ্য দেখে টাকা দিন — ক্যাশ অন ডেলিভারি।";
function setMeta(selector, attr, value) {
  const el = document.head.querySelector(selector);
  if (el) el.setAttribute(attr, value);
}
function setSeo({ title, description, url, image, product }) {
  document.title = title;
  setMeta('meta[name="description"]', "content", description);
  setMeta('meta[property="og:title"]', "content", title);
  setMeta('meta[property="og:description"]', "content", description);
  setMeta('meta[property="og:url"]', "content", url);
  setMeta('meta[property="og:type"]', "content", product ? "product" : "website");
  if (image) {
    setMeta('meta[property="og:image"]', "content", image);
    setMeta('meta[name="twitter:image"]', "content", image);
  }
  setMeta('meta[name="twitter:title"]', "content", title);
  setMeta('meta[name="twitter:description"]', "content", description);
  setMeta('link[rel="canonical"]', "href", url);
  let ld = document.getElementById("product-jsonld");
  if (!product) { if (ld) ld.remove(); return; }
  if (!ld) {
    ld = document.createElement("script");
    ld.type = "application/ld+json";
    ld.id = "product-jsonld";
    document.head.appendChild(ld);
  }
  ld.textContent = JSON.stringify({
    "@context": "https://schema.org",
    "@type": "Product",
    name: product.name,
    description: (product.description || "").slice(0, 300),
    image: product.images.slice(0, 5),
    category: product.categoryLabel || undefined,
    offers: {
      "@type": "Offer",
      url,
      priceCurrency: "BDT",
      price: product.current,
      availability: product.outOfStock
        ? "https://schema.org/OutOfStock"
        : "https://schema.org/InStock",
    },
  });
}

function showHome() {
  detail = null;
  document.body.classList.remove("detail-open");
  setSeo({ title: HOME_TITLE, description: HOME_DESC, url: SITE_URL, image: SITE_URL + "assets/rupai-logo.jpg" });
}

function showDetail(id) {
  const p = state.products.find((x) => x.id === id);
  if (!p) { showHome(); return; }
  detail = { product: p, size: p.sizes.length ? p.sizes[0] : null, imageIdx: 0, qty: 1 };
  document.body.classList.add("detail-open");
  setSeo({
    title: `${p.name} | রুপাই শপ`,
    description: (p.description || `${p.name} — রুপাই শপে কিনুন, সারা দেশে ক্যাশ অন ডেলিভারি।`).slice(0, 160),
    url: SITE_URL + "#/product/" + encodeURIComponent(p.id),
    image: p.images[0] || SITE_URL + "assets/rupai-logo.jpg",
    product: p,
  });
  renderDetail();
  window.scrollTo({ top: 0 });
}

function detailPrice() {
  if (!detail) return 0;
  const p = detail.product;
  if (detail.size && p.sizePrices[detail.size] !== undefined) return p.sizePrices[detail.size];
  return p.current;
}

// Return / exchange / cancellation policy shown on every product page.
// Follows the supplier's published terms (terms-and-conditions page, read
// 10 Dec 2026) — no supplier contact numbers are shown.
const POLICY_HTML = `
  <p><strong>রিটার্ন:</strong></p>
  <ul>
    <li>ডেলিভারির সময় পণ্য যাচাই করে গ্রহণ করুন।</li>
    <li>পছন্দ না হলে ডেলিভারি চার্জ দিয়ে তাৎক্ষণিক রিটার্ন করা যাবে।</li>
    <li>শুধু পছন্দ না হওয়ার কারণে রিফান্ড প্রযোজ্য নয়।</li>
  </ul>
  <p><strong>ক্ষতিগ্রস্ত বা ভুল পণ্য:</strong></p>
  <ul>
    <li>ভুল পণ্য, ছেঁড়া, ক্ষতিগ্রস্ত বা ভুল সাইজের পণ্য পেলে ৭ দিনের মধ্যে আমাদের সাথে যোগাযোগ করুন।</li>
    <li>যাচাই হলে আমাদের খরচে পণ্যটি পরিবর্তন করে দেওয়া হবে।</li>
  </ul>
  <p><strong>এক্সচেঞ্জ:</strong></p>
  <ul>
    <li>অন্য পণ্যের সাথে এক্সচেঞ্জ করা যাবে।</li>
    <li>এক্সচেঞ্জের ক্ষেত্রে ডেলিভারি চার্জ প্রযোজ্য হতে পারে।</li>
    <li>রিফান্ড সুবিধা নেই।</li>
  </ul>
  <p><strong>ক্যানসেলেশন:</strong></p>
  <ul>
    <li>শিপিংয়ের আগে অর্ডার বাতিল করা যাবে।</li>
    <li>শিপিংয়ের পর বাতিল করলে ডেলিভারি চার্জ প্রযোজ্য হবে।</li>
  </ul>`;

function renderDetail() {
  const p = detail.product;
  const host = $("#productDetail");
  const main = p.images[detail.imageIdx] || "";
  const related = state.products
    .filter((x) => x.id !== p.id && x.category === p.category)
    .slice(0, 8);
  // Popular products: best sellers by sold count, skipping the current
  // product and anything already shown under related products.
  const popular = state.products
    .filter((x) => x.id !== p.id && !related.some((r) => r.id === x.id))
    .sort((a, b) => b.sold - a.sold)
    .slice(0, 8);
  const descParts = descriptionParts(p);
  host.innerHTML = `
    <nav class="detail-crumb"><a href="#products">← সব প্রোডাক্ট</a><span> / </span><span>${esc(CATEGORY_LABELS[p.category] || p.categoryLabel || "")}</span></nav>
    <div class="detail-grid">
      <div class="detail-gallery">
        <div class="detail-main">
          ${main
            ? `<img id="detailMainImg" src="${esc(imgUrl(main, 900))}" data-orig="${esc(main)}" alt="${esc(p.name)}" width="900" height="900" fetchpriority="high" decoding="async" onerror="if(!this.dataset.imgfb){this.dataset.imgfb=1;this.src=this.dataset.orig}else{this.style.display='none'}">`
            : `<div class="sample-art"><span>RUPAI</span></div>`}
          ${p.images.length > 1 ? `<span class="detail-counter" id="detailCounter">${detail.imageIdx + 1}/${p.images.length}</span>` : ""}
          ${p.images.length > 1 ? `<button type="button" class="gallery-arrow gallery-prev" data-gallery-nav="-1" aria-label="আগের ছবি">‹</button><button type="button" class="gallery-arrow gallery-next" data-gallery-nav="1" aria-label="পরের ছবি">›</button>` : ""}
        </div>
        ${p.images.length > 1
          ? `<div class="detail-thumbs-wrap"><button type="button" class="thumb-arrow thumb-prev" data-gallery-nav="-1" aria-label="আগের ছবি">‹</button><div class="detail-thumbs">${p.images
              .map((src, i) => `<img class="detail-thumb${i === detail.imageIdx ? " active" : ""}" data-thumb="${i}" src="${esc(imgUrl(src, 160))}" data-orig="${esc(src)}" alt="${esc(p.name)} ছবি ${i + 1}" width="72" height="72" loading="lazy" decoding="async" onerror="if(!this.dataset.imgfb){this.dataset.imgfb=1;this.src=this.dataset.orig}else{this.style.display='none'}">`)
              .join("")}</div><button type="button" class="thumb-arrow thumb-next" data-gallery-nav="1" aria-label="পরের ছবি">›</button></div>`
          : ""}
      </div>
      <div class="detail-info">
        <div class="product-category">${esc(CATEGORY_LABELS[p.category] || p.categoryLabel || "")}</div>
        <h1>${esc(p.name)}</h1>
        <div class="prices" id="detailPrice">
          <span class="current-price">${money(detailPrice())}</span>
          ${p.old ? `<span class="old-price">${money(p.old)}</span><span class="discount">${p.discount}% OFF</span>` : ""}
        </div>
        <div class="modal-meta">
          <span class="modal-stock">${p.stock !== null ? `স্টকে আছে (${p.stock}টি)` : "স্টকে আছে"}</span>
          ${p.sold > 0 ? `<span>${p.sold.toLocaleString("en-BD")}টি বিক্রি হয়েছে</span>` : ""}
          ${p.video ? `<span><a href="${esc(p.video)}" target="_blank" rel="noopener">ভিডিও দেখুন ↗</a></span>` : ""}
        </div>
        ${p.sizes.length
          ? `<div class="modal-sizes" id="detailSizes"><span class="modal-label">সাইজ:</span>${p.sizes
              .map((s) => `<button class="size-chip${s === detail.size ? " active" : ""}" data-size="${esc(s)}">${esc(s)}</button>`)
              .join("")}</div>`
          : ""}
        ${p.colors.length
          ? `<div class="modal-colors"><span class="modal-label">কালার:</span>${p.colors.map((c) => `<span class="color-chip">${esc(c)}</span>`).join("")}</div>`
          : ""}
        <div class="detail-buy">
          <div class="qty-stepper">
            <button type="button" data-qty="-1" aria-label="কমান">−</button>
            <b id="detailQty">1</b>
            <button type="button" data-qty="1" aria-label="বাড়ান">+</button>
          </div>
          <button id="detailAdd" class="primary modal-add" type="button">ব্যাগে যোগ করুন +</button>
        </div>
        <button id="detailShare" class="text-btn modal-share" type="button">শেয়ার করুন ↗</button>
        <div class="detail-accordions">
          <details class="detail-acc">
            <summary>📄 বিবরণ</summary>
            <div class="detail-acc-body">${descParts.highlight}${sizeChartHtml(p)}${descParts.rest}</div>
          </details>
          <details class="detail-acc">
            <summary>🔄 Return, Exchange &amp; Cancellation Policy</summary>
            <div class="detail-acc-body">${POLICY_HTML}</div>
          </details>
        </div>
        <div class="detail-delivery">
          <strong>ডেলিভারি তথ্য</strong>
          <span>ঢাকার ভিতরে ৳৮০ · আশেপাশে ৳১০০ · বাইরে ৳১৩০</span>
          <span>ক্যাশ অন ডেলিভারি — পণ্য দেখে টাকা দিন</span>
          <span>সহজ রিটার্ন অভিজ্ঞতা</span>
        </div>
      </div>
    </div>
    ${related.length
      ? `<div class="detail-related"><h2>সম্পর্কিত পণ্য</h2><div class="row-scroll"><button type="button" class="row-arrow row-prev" data-row-nav="-1" aria-label="আগের পণ্য">‹</button><div class="product-grid row-cards">${related.map(card).join("")}</div><button type="button" class="row-arrow row-next" data-row-nav="1" aria-label="পরের পণ্য">›</button></div></div>`
      : ""}
    ${popular.length
      ? `<div class="detail-related"><h2>🔥 জনপ্রিয় পণ্য</h2><p class="detail-sub">সবচেয়ে বেশি বিক্রি হওয়া পণ্য</p><div class="row-scroll"><button type="button" class="row-arrow row-prev" data-row-nav="-1" aria-label="আগের পণ্য">‹</button><div class="product-grid row-cards">${popular.map(card).join("")}</div><button type="button" class="row-arrow row-next" data-row-nav="1" aria-label="পরের পণ্য">›</button></div></div>`
      : ""}`;
}

// Switch the detail-page main photo (used by thumbnails and gallery arrows).
function setDetailImage(idx) {
  if (!detail) return;
  const p = detail.product;
  const n = p.images.length;
  detail.imageIdx = ((idx % n) + n) % n;
  const img = $("#detailMainImg");
  if (img) {
    const src = p.images[detail.imageIdx];
    img.dataset.imgfb = "";
    img.dataset.orig = src;
    img.src = imgUrl(src, 900);
  }
  const counter = $("#detailCounter");
  if (counter) counter.textContent = `${detail.imageIdx + 1}/${n}`;
  document.querySelectorAll(".detail-thumb").forEach((t, i) =>
    t.classList.toggle("active", i === detail.imageIdx));
  // Keep the newly active thumbnail visible in the strip.
  const active = document.querySelector(".detail-thumb.active");
  if (active) active.scrollIntoView({ behavior: "smooth", inline: "center", block: "nearest" });
}

// ---- Bag (real items, saved in this browser) --------------------------------
// ---- Bag (real items, saved in this browser) --------------------------------
function loadBag() {
  try {
    return JSON.parse(localStorage.getItem(BAG_KEY) || "[]");
  } catch {
    return [];
  }
}
function saveBag(bag) {
  try {
    localStorage.setItem(BAG_KEY, JSON.stringify(bag));
  } catch {
    /* private mode: bag lives only for this visit */
  }
}

function bagCount() {
  return loadBag().reduce((n, item) => n + (item.qty || 0), 0);
}

function refreshBagCount() {
  $("#bagCount").textContent = bagCount();
}

function addToBag(product, size, qty = 1) {
  const bag = loadBag();
  const price = size && product.sizePrices[size] !== undefined ? product.sizePrices[size] : product.current;
  const key = `${product.id}__${size || ""}`;
  const found = bag.find((item) => item.key === key);
  if (found) found.qty += qty;
  else {
    bag.push({
      key,
      id: product.id,
      name: product.name,
      size: size || "",
      price,
      image: product.images[0] || "",
      qty,
    });
  }
  saveBag(bag);
  refreshBagCount();
  toast("প্রোডাক্ট ব্যাগে যোগ হয়েছে।");
}

function renderBag() {
  const bag = loadBag();
  const host = $("#bagItems");
  if (!bag.length) {
    host.innerHTML = '<div class="empty">ব্যাগ এখনো খালি। পছন্দের প্রোডাক্ট যোগ করুন।</div>';
  } else {
    host.innerHTML = bag
      .map((item) => `
        <div class="bag-item">
          ${item.image ? `<img src="${esc(imgUrl(item.image, 120))}" data-orig="${esc(item.image)}" alt="" loading="lazy" decoding="async" onerror="if(!this.dataset.imgfb){this.dataset.imgfb=1;this.src=this.dataset.orig}else{this.style.display='none'}">` : `<div class="bag-thumb">R.</div>`}
          <div class="bag-info">
            <strong>${esc(item.name)}</strong>
            ${item.size ? `<span>সাইজ: ${esc(item.size)}</span>` : ""}
            <span>${money(item.price)} × ${item.qty}</span>
          </div>
          <div class="bag-qty">
            <button data-dec="${esc(item.key)}" aria-label="কমান">−</button>
            <b>${item.qty}</b>
            <button data-inc="${esc(item.key)}" aria-label="বাড়ান">+</button>
          </div>
          <button class="bag-remove" data-remove="${esc(item.key)}" aria-label="সরান">×</button>
        </div>`)
      .join("");
  }
  const total = bag.reduce((n, item) => n + item.price * item.qty, 0);
  $("#bagTotal").textContent = `মোট: ${money(total)}`;
  $("#bagCheckout").disabled = bag.length === 0;
}

function openBag() {
  renderBag();
  $("#bagDrawer").classList.add("open");
  $("#drawerOverlay").classList.add("open");
  document.body.style.overflow = "hidden";
}
function closeBag() {
  $("#bagDrawer").classList.remove("open");
  $("#drawerOverlay").classList.remove("open");
  document.body.style.overflow = "";
}

// ---- Product loading ---------------------------------------------------------
async function fetchFeed(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error("API error: " + response.status);
  const result = await response.json();
  if (!result.success || !Array.isArray(result.products)) {
    throw new Error("Invalid product response");
  }
  return result.products;
}

// ---- Catalog cache (search speed) -----------------------------------------
function readCatalogCache() {
  try {
    const raw = JSON.parse(localStorage.getItem(CATALOG_CACHE_KEY) || "null");
    if (!raw || !Array.isArray(raw.products) || !raw.products.length) return null;
    if (Date.now() - (raw.at || 0) > CATALOG_CACHE_TTL) return null;
    return raw.products;
  } catch { return null; }
}
function saveCatalogCache(raw) {
  try {
    const lite = raw.map((p) => {
      const q = {};
      for (const k of LITE_FIELDS) if (p[k] !== undefined) q[k] = p[k];
      // Descriptions are ~5MB of the ~5.6MB feed (raw HTML), so they stay
      // out of the cache — but the search index and the detail page both
      // need them. Cache the small derived forms instead (~200KB total for
      // all 142 products): plain text for search, the parsed size chart,
      // and the parsed description sections (Product Highlight, fabric,
      // checklist, care). All come from the product's own description;
      // nothing is invented.
      const rawDesc = p.description_bn || p.description || "";
      if (rawDesc) {
        q._desc = plainText(rawDesc);
        q._sizeChart = extractSizeTable(rawDesc);
        q._descSections = extractDescSections(rawDesc);
      }
      return q;
    });
    localStorage.setItem(CATALOG_CACHE_KEY, JSON.stringify({ at: Date.now(), products: lite }));
  } catch { /* storage full / private mode — the fresh fetch still works */ }
}

function applyCatalog(raw, opts = {}) {
  state.products = raw.map(normalize).filter((p) => p.available && !p.outOfStock);
  renderHeroProducts();
  buildFilterChips();
  if (opts.first) state.visible = 10;
  $("#apiStatus").textContent = `লাইভ ক্যাটালগ · ${state.products.length}টি প্রোডাক্ট`;
  catalogReady = true;
  render();
  if (opts.first) route();
  // A fresh catalog arrived while a product page is open: refresh that
  // product's data (description, size chart) without losing the visitor's
  // photo / size / quantity selection.
  if (!opts.first && detail) {
    const fresh = state.products.find((x) => x.id === detail.product.id);
    if (fresh) { detail.product = fresh; renderDetail(); }
  }
}

async function loadProducts() {
  $("#apiStatus").textContent = "আসল প্রোডাক্ট লোড হচ্ছে...";
  // Fast start: a recent catalog saved in this browser renders instantly,
  // so search works right away; a fresh copy still loads in the background.
  const cached = readCatalogCache();
  if (cached) applyCatalog(cached, { first: true, fromCache: true });
  let raw = null;
  try {
    raw = await fetchFeed(NEW_API_URL);
    state.feed = "new";
  } catch (newErr) {
    console.warn("New product feed failed, trying legacy feed:", newErr);
    try {
      raw = await fetchFeed(LEGACY_API_URL);
      state.feed = "legacy";
    } catch (legacyErr) {
      console.error("Product loading failed:", legacyErr);
      state.feed = "none";
      catalogReady = true;
      if (!cached) {
        $("#apiStatus").textContent = "প্রোডাক্ট লোড করা যায়নি। পেজ রিফ্রেশ করে আবার চেষ্টা করুন।";
        $("#productGrid").innerHTML = '<div class="empty">এই মুহূর্তে প্রোডাক্ট লোড করা যাচ্ছে না।</div>';
        $("#productCount").textContent = "0টি প্রোডাক্ট";
        $("#moreBtn").hidden = true;
      } else {
        $("#apiStatus").textContent = `লাইভ ক্যাটালগ · ${state.products.length}টি প্রোডাক্ট (সংরক্ষিত কপি)`;
      }
      return;
    }
  }
  saveCatalogCache(raw);
  applyCatalog(raw, { first: !cached });
}

// ---- Wiring ------------------------------------------------------------------
$("#year").textContent = new Date().getFullYear();

document.querySelectorAll(".category[data-filter]").forEach((button) => {
  button.addEventListener("click", () => {
    state.filter = button.dataset.filter;
    state.visible = 10;
    buildFilterChips();
    render();
    $("#products").scrollIntoView({ behavior: "smooth" });
  });
});

$("#sortSelect").addEventListener("change", (event) => {
  state.sort = event.target.value;
  render();
});

$("#moreBtn").addEventListener("click", () => {
  state.visible += 10;
  render();
});

// Card clicks: quick-add button adds to bag, anywhere else opens details.
$("#productGrid").addEventListener("click", (event) => {
  const addBtn = event.target.closest("[data-add]");
  if (addBtn) {
    const p = state.products.find((x) => x.id === addBtn.dataset.add);
    if (p && !p.outOfStock) addToBag(p, p.sizes.length ? p.sizes[0] : null);
    return;
  }
  const cardEl = event.target.closest("[data-open]");
  if (cardEl) openProduct(cardEl.dataset.open);
});
document.querySelector("#heroProductCollage").addEventListener("click", (event) => {
  const cardEl = event.target.closest("[data-open]");
  if (cardEl) openProduct(cardEl.dataset.open);
});

// Detail page clicks: thumbnails, sizes, quantity, bag, share, related cards.
$("#productDetail").addEventListener("click", async (event) => {
  if (!detail) return;
  const addBtn = event.target.closest("[data-add]");
  if (addBtn) {
    const p = state.products.find((x) => x.id === addBtn.dataset.add);
    if (p && !p.outOfStock) addToBag(p, p.sizes.length ? p.sizes[0] : null);
    return;
  }
  const navBtn = event.target.closest("[data-gallery-nav]");
  if (navBtn) { setDetailImage(detail.imageIdx + Number(navBtn.dataset.galleryNav)); return; }
  const rowBtn = event.target.closest("[data-row-nav]");
  if (rowBtn) {
    const wrap = rowBtn.closest(".row-scroll");
    const row = wrap ? wrap.querySelector(".row-cards") : null;
    if (row) row.scrollBy({ left: Number(rowBtn.dataset.rowNav) * row.clientWidth * 0.8, behavior: "smooth" });
    return;
  }
  const cardEl = event.target.closest("[data-open]");
  if (cardEl) { openProduct(cardEl.dataset.open); return; }
  const thumb = event.target.closest("[data-thumb]");
  if (thumb) { setDetailImage(Number(thumb.dataset.thumb)); return; }
  const sizeBtn = event.target.closest("[data-size]");
  if (sizeBtn) {
    detail.size = sizeBtn.dataset.size;
    document.querySelectorAll("#detailSizes .size-chip").forEach((b) =>
      b.classList.toggle("active", b.dataset.size === detail.size));
    const priceBox = $("#detailPrice");
    if (priceBox) {
      const p = detail.product;
      priceBox.innerHTML = `<span class="current-price">${money(detailPrice())}</span>${p.old ? `<span class="old-price">${money(p.old)}</span><span class="discount">${p.discount}% OFF</span>` : ""}`;
    }
    return;
  }
  const qtyBtn = event.target.closest("[data-qty]");
  if (qtyBtn) {
    const p = detail.product;
    const max = p.stock !== null && p.stock > 0 ? Math.min(p.stock, 10) : 10;
    detail.qty = Math.min(max, Math.max(1, detail.qty + Number(qtyBtn.dataset.qty)));
    const qtyEl = $("#detailQty");
    if (qtyEl) qtyEl.textContent = detail.qty;
    return;
  }
  if (event.target.closest("#detailAdd")) {
    addToBag(detail.product, detail.size, detail.qty);
    openBag();
    return;
  }
  if (event.target.closest("#detailShare")) {
    const p = detail.product;
    const shareData = {
      title: p.name,
      text: `${p.name} — ${money(detailPrice())} | রুপাই শপ`,
      url: productUrl(p),
    };
    if (navigator.share) {
      try { await navigator.share(shareData); } catch { /* user cancelled the share sheet */ }
    } else if (navigator.clipboard) {
      try {
        await navigator.clipboard.writeText(`${shareData.text} ${shareData.url}`);
        toast("প্রোডাক্টের লিংক কপি হয়েছে।");
      } catch {
        toast("শেয়ার করা যায়নি।");
      }
    }
  }
});

$("#bagBtn").addEventListener("click", openBag);
$("#bagClose").addEventListener("click", closeBag);
$("#drawerOverlay").addEventListener("click", closeBag);
$("#bagItems").addEventListener("click", (event) => {
  const bag = loadBag();
  const inc = event.target.closest("[data-inc]");
  const dec = event.target.closest("[data-dec]");
  const rem = event.target.closest("[data-remove]");
  if (inc) {
    const item = bag.find((x) => x.key === inc.dataset.inc);
    if (item) item.qty += 1;
  } else if (dec) {
    const item = bag.find((x) => x.key === dec.dataset.dec);
    if (item) item.qty = Math.max(0, item.qty - 1);
  } else if (rem) {
    const idx = bag.findIndex((x) => x.key === rem.dataset.remove);
    if (idx >= 0) bag.splice(idx, 1);
  } else return;
  saveBag(bag.filter((x) => x.qty > 0));
  refreshBagCount();
  renderBag();
});
$("#bagClear").addEventListener("click", () => {
  saveBag([]);
  refreshBagCount();
  renderBag();
});
$("#bagCheckout").addEventListener("click", () => {
  // Honest placeholder: live order submission (POST /orders) is NOT wired
  // yet. Nothing is ordered, charged or sent from this button.
  toast("অনলাইন অর্ডার শীঘ্রই আসছে। আপনার ব্যাগ এই ব্রাউজারে সংরক্ষিত আছে।");
});

function closeSearch() {
  $("#searchControl").classList.remove("open");
  $("#searchBtn").setAttribute("aria-expanded", "false");
  $("#searchInput").value = "";
  state.query = "";
  state.visible = 10;
  render();
}

$("#searchBtn").addEventListener("click", () => {
  const control = $("#searchControl");
  const opening = !control.classList.contains("open");
  control.classList.toggle("open", opening);
  $("#searchBtn").setAttribute("aria-expanded", String(opening));
  if (opening) {
    setTimeout(() => $("#searchInput").focus(), 120);
  } else {
    closeSearch();
  }
});

$("#searchForm").addEventListener("submit", (event) => event.preventDefault());
// Live search, debounced (150ms) so typing re-renders once per pause, not
// on every keystroke — with the precomputed index (see normalize) filtering
// is instant once the catalog is loaded.
let searchTimer = 0;
$("#searchInput").addEventListener("input", (event) => {
  const value = event.target.value;
  const wasEmpty = !state.query.trim();
  state.query = value;
  state.visible = 10;
  // Searching from a product page: the product grid is hidden there
  // (body.detail-open hides every home section), so typing used to change
  // nothing visible. Bring the user back to the home list with the search
  // applied instead.
  if (value.trim() && document.body.classList.contains("detail-open")) {
    if (location.hash !== "#products") location.hash = "#products";
  }
  // First keystroke of a search: scroll the results into view — the grid
  // sits below the hero, so without this the filtered list changes where
  // the user cannot see it.
  if (wasEmpty && value.trim()) {
    const grid = document.querySelector("#products");
    if (grid) grid.scrollIntoView({ behavior: "smooth", block: "start" });
  }
  clearTimeout(searchTimer);
  searchTimer = setTimeout(render, 150);
});
$("#searchClose").addEventListener("click", closeSearch);

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    if ($("#searchControl").classList.contains("open")) closeSearch();
    if ($("#bagDrawer").classList.contains("open")) closeBag();
  }
});

$("#menuBtn").addEventListener("click", () => $("#nav").classList.toggle("open"));

// "উপরে যান" footer button: scroll to the top of the CURRENT page only.
// It must not change the hash — any hash change makes route() show the home
// view, which used to kick product-page visitors back to the hero section.
$("#backTopBtn").addEventListener("click", () =>
  window.scrollTo({ top: 0, behavior: "smooth" }),
);
document.querySelectorAll("#nav a").forEach((a) =>
  a.addEventListener("click", () => $("#nav").classList.remove("open")),
);

let toastTimer;
function toast(message) {
  $("#toast").textContent = message;
  $("#toast").classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $("#toast").classList.remove("show"), 2600);
}


// Category cards: gentle fade/slide-in when they scroll into view.
// .js-reveal is only added by JS, so if the observer fails the cards are
// never hidden in the first place.
(function () {
  var grid = document.querySelector(".category-grid");
  if (!grid) return;
  var cards = grid.querySelectorAll(".category");
  if (!("IntersectionObserver" in window)) {
    cards.forEach(function (c) { c.classList.add("in-view"); });
    return;
  }
  grid.classList.add("js-reveal");
  var io = new IntersectionObserver(function (entries) {
    entries.forEach(function (e) {
      if (e.isIntersecting) { e.target.classList.add("in-view"); io.unobserve(e.target); }
    });
  }, { threshold: 0.15 });
  cards.forEach(function (c) { io.observe(c); });
})();

refreshBagCount();
loadProducts();
window.addEventListener("hashchange", route);
