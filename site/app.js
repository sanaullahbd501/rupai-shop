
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
    description: rebrand(plainText(p.description_bn || p.description || "")),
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
    stock,
    available,
    outOfStock: available && stock !== null && stock <= 0,
    video: typeof p.video_url === "string" && /^https?:\/\//i.test(p.video_url) ? p.video_url : "",
    sold: Number(p.sold_count ?? 0) || 0,
    isNew: !!p.is_new,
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
          ? `<img class="product-image" src="${esc(image)}" alt="${esc(p.name)}" loading="lazy" onerror="this.style.display='none';this.nextElementSibling.style.display='grid'">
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
  const cardHtml = (p) => {
    const image = p.images[0];
    const discount = p.discount > 0 ? `<span class="hero-product-discount">-${p.discount}%</span>` : "";
    const oldPrice = p.old && p.old > p.current ? `<del>${money(p.old)}</del>` : "";
    return `
      <article class="hero-product-card" data-open="${esc(p.id)}">
        <img src="${esc(image)}" alt="${esc(p.name)}" loading="lazy" onerror="this.style.display='none'">
        ${discount}
        <div class="hero-product-price"><span>${money(p.current)}</span>${oldPrice}</div>
      </article>`;
  };
  host.classList.add("hero-slider");
  host.innerHTML = [0, 1, 2]
    .map((c) => {
      const items = [];
      for (let i = 0; i < perCol; i++) items.push(pool[(c * perCol + i) % pool.length]);
      const set = items.map(cardHtml).join("");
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
    const searchable = [
      p.name, p.name_bn, p.slug, p.id, p.categoryLabel,
      p.description, ...(p.colors || []), ...(p.sizes || []),
      p.current, p.old, p.price, p.original_price, p.compare_at_price,
    ].join(" ").toLocaleLowerCase("bn");
    const queryMatch = !query || terms.some((term) => searchable.includes(term));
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

  $("#moreBtn").hidden = state.visible >= list.length;
}

// ---- Product detail modal ---------------------------------------------------
let modalProduct = null;
let modalSize = null;
let modalImageIdx = 0;

function openProduct(id) {
  const p = state.products.find((x) => x.id === id);
  if (!p) return;
  modalProduct = p;
  modalSize = p.sizes.length ? p.sizes[0] : null;
  fillModal();
  $("#productModal").classList.add("open");
  document.body.style.overflow = "hidden";
}

function modalPrice() {
  if (!modalProduct) return 0;
  if (modalSize && modalProduct.sizePrices[modalSize] !== undefined) {
    return modalProduct.sizePrices[modalSize];
  }
  return modalProduct.current;
}

function renderModalImage() {
  const p = modalProduct;
  if (!p) return;
  const host = $("#modalImage");
  if (!p.images.length) {
    host.innerHTML = `<div class="sample-art"><span>RUPAI</span></div>`;
    return;
  }
  // The Partner API gives 2–18 photos per product — show them all as a
  // gallery instead of only the first photo.
  const main = p.images[Math.min(modalImageIdx, p.images.length - 1)];
  host.innerHTML =
    `<img class="modal-main-img" src="${esc(main)}" alt="${esc(p.name)}" onerror="this.style.display='none'">` +
    (p.images.length > 1
      ? `<div class="modal-thumbs">${p.images
          .map((src, i) => `<img class="modal-thumb${i === modalImageIdx ? " active" : ""}" data-thumb="${i}" src="${esc(src)}" alt="">`)
          .join("")}</div>`
      : "");
}

function fillModal() {
  const p = modalProduct;
  if (!p) return;
  modalImageIdx = 0;
  renderModalImage();
  $("#modalCategory").textContent = CATEGORY_LABELS[p.category] || p.categoryLabel || "";
  $("#modalName").textContent = p.name;
  $("#modalDesc").textContent = p.description || "এই প্রোডাক্টের বিস্তারিত বিবরণ শীঘ্রই যুক্ত হবে।";
  $("#modalSold").textContent = p.sold > 0 ? `${p.sold.toLocaleString("en-BD")}টি বিক্রি হয়েছে` : "";
  $("#modalStock").textContent = p.outOfStock
    ? "স্টক শেষ"
    : p.stock !== null
      ? `স্টকে আছে (${p.stock}টি)`
      : "স্টকে আছে";
  $("#modalStock").className = p.outOfStock ? "modal-stock out" : "modal-stock";
  $("#modalVideo").innerHTML = p.video
    ? `<a href="${esc(p.video)}" target="_blank" rel="noopener">ভিডিও দেখুন ↗</a>`
    : "";
  const sizeBox = $("#modalSizes");
  if (p.sizes.length) {
    sizeBox.innerHTML =
      `<span class="modal-label">সাইজ:</span>` +
      p.sizes.map((s) => `<button class="size-chip${s === modalSize ? " active" : ""}" data-size="${esc(s)}">${esc(s)}</button>`).join("");
    sizeBox.querySelectorAll(".size-chip").forEach((b) =>
      b.addEventListener("click", () => { modalSize = b.dataset.size; fillModal(); }),
    );
  } else {
    sizeBox.innerHTML = "";
  }
  $("#modalColors").innerHTML = p.colors.length
    ? `<span class="modal-label">কালার:</span>` + p.colors.map((c) => `<span class="color-chip">${esc(c)}</span>`).join("")
    : "";
  $("#modalPrice").innerHTML = `
    <span class="current-price">${money(modalPrice())}</span>
    ${p.old ? `<span class="old-price">${money(p.old)}</span><span class="discount">${p.discount}% OFF</span>` : ""}`;
  const addBtn = $("#modalAdd");
  addBtn.disabled = p.outOfStock;
  addBtn.textContent = p.outOfStock ? "স্টক শেষ" : "ব্যাগে যোগ করুন +";
}

function closeProduct() {
  $("#productModal").classList.remove("open");
  document.body.style.overflow = "";
  modalProduct = null;
}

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

function addToBag(product, size) {
  const bag = loadBag();
  const price = size && product.sizePrices[size] !== undefined ? product.sizePrices[size] : product.current;
  const key = `${product.id}__${size || ""}`;
  const found = bag.find((item) => item.key === key);
  if (found) found.qty += 1;
  else {
    bag.push({
      key,
      id: product.id,
      name: product.name,
      size: size || "",
      price,
      image: product.images[0] || "",
      qty: 1,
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
          ${item.image ? `<img src="${esc(item.image)}" alt="" onerror="this.style.display='none'">` : `<div class="bag-thumb">R.</div>`}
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

async function loadProducts() {
  $("#apiStatus").textContent = "আসল প্রোডাক্ট লোড হচ্ছে...";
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
      $("#apiStatus").textContent = "প্রোডাক্ট লোড করা যায়নি। পেজ রিফ্রেশ করে আবার চেষ্টা করুন।";
      $("#productGrid").innerHTML = '<div class="empty">এই মুহূর্তে প্রোডাক্ট লোড করা যাচ্ছে না।</div>';
      $("#productCount").textContent = "0টি প্রোডাক্ট";
      $("#moreBtn").hidden = true;
      return;
    }
  }

  // Only products actually in stock are shown — no "stock out" items, so the
  // count on the page always matches the products on display.
  state.products = raw.map(normalize).filter((p) => p.available && !p.outOfStock);
  renderHeroProducts();
  buildFilterChips();
  state.visible = 10;
  $("#apiStatus").textContent = `লাইভ ক্যাটালগ · ${state.products.length}টি প্রোডাক্ট`;
  render();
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

$("#modalClose").addEventListener("click", closeProduct);
$("#modalImage").addEventListener("click", (event) => {
  const thumb = event.target.closest("[data-thumb]");
  if (thumb) {
    modalImageIdx = Number(thumb.dataset.thumb);
    renderModalImage();
  }
});
$("#modalShare").addEventListener("click", async () => {
  if (!modalProduct) return;
  const shareData = {
    title: modalProduct.name,
    text: `${modalProduct.name} — ${money(modalPrice())} | রুপাই শপ`,
    url: location.origin + location.pathname,
  };
  if (navigator.share) {
    try {
      await navigator.share(shareData);
    } catch {
      /* user cancelled the share sheet */
    }
  } else if (navigator.clipboard) {
    try {
      await navigator.clipboard.writeText(`${shareData.text} ${shareData.url}`);
      toast("প্রোডাক্টের লিংক কপি হয়েছে।");
    } catch {
      toast("শেয়ার করা যায়নি।");
    }
  }
});
$("#productModal").addEventListener("click", (event) => {
  if (event.target.id === "productModal") closeProduct();
});
$("#modalAdd").addEventListener("click", () => {
  if (modalProduct && !modalProduct.outOfStock) {
    addToBag(modalProduct, modalSize);
    closeProduct();
    openBag();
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
$("#searchInput").addEventListener("input", (event) => {
  state.query = event.target.value;
  state.visible = 10;
  render();
});
$("#searchClose").addEventListener("click", closeSearch);

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    if ($("#searchControl").classList.contains("open")) closeSearch();
    if ($("#productModal").classList.contains("open")) closeProduct();
    if ($("#bagDrawer").classList.contains("open")) closeBag();
  }
});

$("#menuBtn").addEventListener("click", () => $("#nav").classList.toggle("open"));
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

refreshBagCount();
loadProducts();
