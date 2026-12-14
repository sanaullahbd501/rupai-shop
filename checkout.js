// RUPAI SHOP — checkout DEMO
// DEMO MODE: no real order is sent anywhere. The payload builder below
// mirrors the Shadamon Partner API order shape so real wiring later is a
// small change (Worker endpoint + DEMO_MODE = false), but while DEMO_MODE
// is true nothing leaves the browser.
const DEMO_MODE = true;
const BAG_KEY = "rupai-bag-v1"; // same bag the storefront saves
// Live catalog feed (Worker merges Partner API + Sheet + dashboard
// overrides, so a price Sana bhai reduces in the dashboard — My Sell
// Price / My Discount % — is the price this feed carries).
const FEED_URL = "https://rupai-api.rupaishopbd.workers.dev/products";
const DELIVERY = {
  dhaka_inside: { label: "ঢাকার ভিতরে", charge: 80 },
  dhaka_suburb: { label: "ঢাকার আশেপাশে", charge: 100 },
  dhaka_outside: { label: "ঢাকার বাইরে", charge: 130 },
};

const $ = (s) => document.querySelector(s);
const money = (n) => "৳" + Number(n || 0).toLocaleString("en-BD");
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

function loadBag() {
  try { return JSON.parse(localStorage.getItem(BAG_KEY) || "[]"); } catch { return []; }
}
function saveBag(bag) {
  try { localStorage.setItem(BAG_KEY, JSON.stringify(bag)); } catch { /* private mode */ }
}

function totals() {
  const bag = loadBag();
  const subtotal = bag.reduce((n, i) => n + i.price * i.qty, 0);
  const area = $("#fArea").value;
  const delivery = area ? DELIVERY[area].charge : null;
  return { bag, subtotal, delivery, total: subtotal + (delivery || 0) };
}

function renderItems() {
  const { bag, subtotal, delivery, total } = totals();
  const host = $("#coItems");
  if (!bag.length) {
    host.innerHTML = '<div class="empty">আপনার ব্যাগ খালি।<br><a href="index.html#products">পণ্য দেখুন</a></div>';
  } else {
    host.innerHTML = bag.map((item) => `
      <div class="co-item">
        ${item.image ? `<img src="${esc(item.image)}" alt="" onerror="this.outerHTML='<div class=co-thumb>R.</div>'">` : '<div class="co-thumb">R.</div>'}
        <div class="co-item-info">
          <strong>${esc(item.name)}</strong>
          ${item.size ? `<span>সাইজ: ${esc(item.size)}</span>` : ""}
          <span>${money(item.price)} × ${item.qty}</span>
          <div class="co-qty">
            <button type="button" data-dec="${esc(item.key)}" aria-label="কমান">−</button>
            <b>${item.qty}</b>
            <button type="button" data-inc="${esc(item.key)}" aria-label="বাড়ান">+</button>
          </div>
        </div>
        <div class="co-item-side">
          <b>${money(item.price * item.qty)}</b><br>
          <button type="button" class="co-remove" data-remove="${esc(item.key)}">সরান</button>
        </div>
      </div>`).join("");
  }
  $("#sumSubtotal").textContent = money(subtotal);
  $("#sumDelivery").textContent = delivery === null ? "এলাকা বেছে নিন" : money(delivery);
  $("#sumTotal").textContent = money(total);
  $("#codNote").textContent = bag.length
    ? `ডেলিভারির সময় পণ্য দেখে ${money(total)} পরিশোধ করুন।`
    : "";
  $("#placeOrderBtn").disabled = bag.length === 0;
}

$("#coItems").addEventListener("click", (event) => {
  const inc = event.target.closest("[data-inc]");
  const dec = event.target.closest("[data-dec]");
  const rem = event.target.closest("[data-remove]");
  if (!inc && !dec && !rem) return;
  let bag = loadBag();
  if (inc) { const i = bag.find((x) => x.key === inc.dataset.inc); if (i) i.qty += 1; }
  if (dec) { const i = bag.find((x) => x.key === dec.dataset.dec); if (i) i.qty -= 1; }
  if (rem) bag = bag.filter((x) => x.key !== rem.dataset.remove);
  saveBag(bag.filter((x) => x.qty > 0));
  renderItems();
});
$("#fArea").addEventListener("change", renderItems);

// ---- Validation (Bangla messages) -------------------------------------------
function setError(inputId, errorId, message) {
  const input = $(inputId), error = $(errorId);
  error.textContent = message || "";
  error.classList.toggle("show", !!message);
  input.classList.toggle("invalid", !!message);
  return !message;
}
function validate() {
  const name = $("#fName").value.trim();
  const phone = $("#fPhone").value.replace(/[\s-]/g, "").replace(/^\+880/, "0");
  const address = $("#fAddress").value.trim();
  const area = $("#fArea").value;
  let ok = true;
  ok = setError("#fName", "#eName", name.length >= 3 ? "" : "আপনার পুরো নাম লিখুন।") && ok;
  ok = setError("#fPhone", "#ePhone", /^01[3-9]\d{8}$/.test(phone) ? "" : "সঠিক ১১ ডিজিটের মোবাইল নম্বর দিন (01 দিয়ে শুরু)।") && ok;
  ok = setError("#fAddress", "#eAddress", address.length >= 10 ? "" : "সম্পূর্ণ ঠিকানা লিখুন (বাসা, রোড, এলাকা, থানা, জেলা)।") && ok;
  ok = setError("#fArea", "#eArea", area ? "" : "ডেলিভারি এলাকা বেছে নিন।") && ok;
  if (!loadBag().length) ok = false;
  return ok ? { name, phone, address, area, note: $("#fNote").value.trim() } : null;
}
["#fName", "#fPhone", "#fAddress", "#fArea"].forEach((id) =>
  $(id).addEventListener("input", () => {
    const err = { "#fName": "#eName", "#fPhone": "#ePhone", "#fAddress": "#eAddress", "#fArea": "#eArea" }[id];
    setError(id, err, "");
  }));

// ---- Order payload (shape for later real wiring; NOT sent in demo) ---------
function buildOrderPayload(customer) {
  const { bag, subtotal, delivery, total } = totals();
  return {
    partner_order_ref: "RUPAI-" + Date.now(),
    customer_name: customer.name,
    customer_phone: customer.phone,
    customer_address: customer.address,
    delivery_area: customer.area,
    note: customer.note || undefined,
    payment_method: "cod",
    items: bag.map((i) => ({
      product_id: i.id,
      name: i.name,
      size: i.size || undefined,
      quantity: i.qty,
      price: i.price,
    })),
    subtotal,
    delivery_charge: delivery,
    total,
  };
}

$("#placeOrderBtn").addEventListener("click", () => {
  const customer = validate();
  if (!customer) {
    document.querySelector(".invalid")?.scrollIntoView({ behavior: "smooth", block: "center" });
    return;
  }
  const payload = buildOrderPayload(customer);
  if (!DEMO_MODE) {
    // Real wiring goes here later: POST to our Worker, which calls the
    // Partner API server-side. Never call the Partner API from the browser.
    throw new Error("Real checkout is not wired yet");
  }
  // DEMO success: show summary, clear bag, send nothing.
  const demoNo = "DEMO-" + String(Date.now()).slice(-6);
  $("#successOrderNo").textContent = demoNo;
  $("#successSummary").innerHTML =
    payload.items.map((i) => `
      <div class="co-item">
        <div class="co-item-info"><strong>${esc(i.name)}</strong>
        ${i.size ? `<span>সাইজ: ${esc(i.size)}</span>` : ""}
        <span>${money(i.price)} × ${i.quantity}</span></div>
        <div class="co-item-side"><b>${money(i.price * i.quantity)}</b></div>
      </div>`).join("") +
    `<div class="sum-rows">
       <div><span>সাবটোটাল</span><b>${money(payload.subtotal)}</b></div>
       <div><span>ডেলিভারি চার্জ (${esc(DELIVERY[payload.delivery_area].label)})</span><b>${money(payload.delivery_charge)}</b></div>
       <div class="grand"><span>সর্বমোট</span><b>${money(payload.total)}</b></div>
     </div>
     <p>${esc(customer.name)} · ${esc(customer.phone)}<br>${esc(customer.address)}</p>`;
  $("#successCod").textContent = `ডেলিভারির সময় পণ্য দেখে ${money(payload.total)} পরিশোধ করুন।`;
  saveBag([]);
  $("#checkoutMain").classList.add("hidden");
  $("#successMain").classList.remove("hidden");
  window.scrollTo({ top: 0 });
});

// Refresh bag prices from the live feed on checkout load, so totals always
// use the current price — including any dashboard price reduction/discount
// Sana bhai set after the item was bagged. Falls back to the bag price if
// the feed is unreachable or the product is no longer in it.
async function refreshPricesFromFeed() {
  const bag = loadBag();
  if (!bag.length) return;
  try {
    const response = await fetch(FEED_URL);
    if (!response.ok) return;
    const result = await response.json();
    if (!result.success || !Array.isArray(result.products)) return;
    const byId = new Map(result.products.map((p) => [String(p.id), p]));
    let changed = false;
    for (const item of bag) {
      const p = byId.get(String(item.id));
      if (!p) continue;
      const sizePrice = item.size && p.size_prices && typeof p.size_prices === "object"
        ? Number(p.size_prices[item.size])
        : NaN;
      const live = Number.isFinite(sizePrice) ? sizePrice : Number(p.price);
      if (Number.isFinite(live) && live > 0 && live !== item.price) {
        item.price = live;
        changed = true;
      }
    }
    if (changed) {
      saveBag(bag);
      renderItems();
    }
  } catch { /* offline: keep bag prices */ }
}

renderItems();
refreshPricesFromFeed();
