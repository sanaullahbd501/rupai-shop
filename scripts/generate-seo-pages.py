#!/usr/bin/env python3
"""Generate static SEO product pages for Rupai Shop.

Data sheet (primary): Product Master Google Sheet, tab "API Products"
(serial, product id, name, category, sell/compare price, stock, images,
My Title / My Sell Price / My Images overrides, Removed tag in Notes).
Description, sizes, colours and sold count come from the Worker feed,
matched by Product ID. Buy prices/profit/API key are never used here.

Usage:  python3 scripts/generate-seo-pages.py [output-dir]
Writes product/<slug>.html, site/product/<slug>.html, sitemap.xml and
site/sitemap.xml under output-dir (default: repo root).
Re-run whenever sheet prices/stock change, then commit + push.
"""
import csv, html, io, json, re, sys, urllib.request
from pathlib import Path
from datetime import date

SHEET_ID = "1rYhQJ0E4q70VXQlotdrHw3_v1-KKEi6QpXcL8b_OOAs"
SHEET_CSV = f"https://docs.google.com/spreadsheets/d/{SHEET_ID}/export?format=csv&gid=0"  # API Products tab
FEED = "https://rupai-api.rupaishopbd.workers.dev/products"
SITE = "https://rupai-shop.pages.dev"

def fetch(url):
    req = urllib.request.Request(url, headers={"User-Agent": "rupai-seo-generator"})
    with urllib.request.urlopen(req, timeout=60) as r:
        return r.read().decode("utf-8")

def rebrand(s):
    return (s or "").replace("সাদামন শপ", "রুপাই শপ").replace("সাদামন", "রুপাই") \
                    .replace("Shadamon Shop", "Rupai Shop").replace("Shadamon", "Rupai") \
                    .replace("shadamon", "rupai")

def clean_name(s):
    s = rebrand(s).strip()
    s = re.sub(r"^[\W_]+", "", s, flags=re.UNICODE).strip()
    return s

def slugify(name, category_en, serial, taken):
    base = re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")
    if len(base) < 12:
        cat = re.sub(r"[^a-z0-9]+", "-", (category_en or "product").lower()).strip("-")
        base = f"{base}-{cat}" if base else cat
    slug = base[:80].strip("-")
    if slug in taken:
        slug = f"{slug}-{serial}"
    taken.add(slug)
    return slug

def esc(s): return html.escape(str(s), quote=True)
def money(n): return f"{int(n):,}"

CSS = """*{box-sizing:border-box}body{margin:0;font-family:"Noto Sans Bengali","DM Sans",sans-serif;background:#fdf6f7;color:#2b2b2b}
    header{height:64px;display:flex;align-items:center;padding:0 20px;background:#fff;border-bottom:1px solid #f0d9de}
    header a{color:#861830;font-weight:700;text-decoration:none;font-size:20px}
    main{max-width:960px;margin:0 auto;padding:24px 16px 48px}
    nav.crumbs{font-size:14px;color:#777;margin-bottom:16px}nav.crumbs a{color:#861830;text-decoration:none}
    .wrap{display:grid;grid-template-columns:1fr 1fr;gap:28px}@media(max-width:700px){.wrap{grid-template-columns:1fr}}
    .gallery img{width:100%;aspect-ratio:1;object-fit:contain;background:#fbeef1;border-radius:12px;margin-bottom:10px}
    h1{font-size:26px;margin:0 0 8px}.cat{color:#861830;font-weight:600}
    .price{font-size:30px;font-weight:700;color:#861830}.old{text-decoration:line-through;color:#999;margin-left:10px;font-size:18px}
    .off{background:#861830;color:#fff;border-radius:6px;padding:2px 8px;font-size:14px;margin-left:8px;vertical-align:middle}
    .meta{color:#555;margin:10px 0}.chip{display:inline-block;border:1px solid #d9a7b2;border-radius:20px;padding:4px 14px;margin:3px;background:#fff}
    .cta{display:block;text-align:center;background:#861830;color:#fff;font-weight:700;font-size:18px;padding:14px;border-radius:10px;text-decoration:none;margin:20px 0}
    .desc{background:#fff;border-radius:12px;padding:18px;margin-top:24px;line-height:1.7}
    .desc table{width:100%;border-collapse:collapse}.desc th{background:#861830;color:#fff;padding:8px}
    .desc td{padding:8px;border-bottom:1px solid #f3e2e6;text-align:center}.desc tr:nth-child(even) td{background:#fdf0f3}
    .related{background:#fff;border-radius:12px;padding:18px;margin-top:24px}.related a{color:#861830}
    footer{text-align:center;color:#888;padding:24px;font-size:14px}footer a{color:#861830}"""

def main():
    out = Path(sys.argv[1] if len(sys.argv) > 1 else ".")
    rows = list(csv.DictReader(io.StringIO(fetch(SHEET_CSV))))
    feed = {p["id"]: p for p in json.loads(fetch(FEED))["products"]}
    products, skipped = [], []
    for r in rows:
        serial = (r.get("Serial") or "").strip()
        pid = (r.get("Product ID") or "").strip()
        notes = r.get("Notes") or ""
        if "Removed" in notes:
            skipped.append((serial, "Removed")); continue
        p = feed.get(pid)
        stock = int(float(r.get("Stock") or 0))
        if stock <= 0 or (p and not p.get("available", True)):
            skipped.append((serial, "stock nai")); continue
        use_my = (r.get("Use My Info?") or "").strip().upper() == "YES"
        name = clean_name((r.get("My Title") if use_my and r.get("My Title") else r.get("Name")) or "")
        price = int(float((r.get("My Sell Price (৳)") if use_my and r.get("My Sell Price (৳)") else r.get("Sell Price (৳)")) or 0))
        compare = int(float(r.get("Compare Price (৳)") or 0))
        my_imgs = [x.strip() for x in re.split(r"[,\n]", r.get("My Images (comma-separated)") or "") if x.strip()]
        imgs = my_imgs or [x.strip() for x in (r.get("Images (comma-separated)") or "").split(",") if x.strip()]
        if p and not imgs:
            imgs = p.get("images") or []
        products.append(dict(serial=serial, pid=pid, name=name,
            category=(r.get("Category") or "").strip(), price=price, compare=compare,
            stock=stock, images=imgs, feed=p or {}))
    taken = set()
    for pr in products:
        cat_en = (pr["feed"].get("category") or {}).get("name", "")
        pr["slug"] = slugify(pr["name"], cat_en, pr["serial"], taken)
        pr["url"] = f"{SITE}/product/{pr['slug']}"
    by_cat = {}
    for pr in products:
        by_cat.setdefault(pr["category"], []).append(pr)

    for pr in products:
        p, name, price, compare = pr["feed"], pr["name"], pr["price"], pr["compare"]
        cat, imgs, url = pr["category"], pr["images"], pr["url"]
        desc_html = rebrand(p.get("description_bn") or p.get("description") or "")
        desc_text = re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", desc_html)).strip()
        short = rebrand((p.get("description") or "").strip())
        if not short or "<" in short:
            short = desc_text[:120]
        off = round((compare - price) * 100 / compare) if compare > price else 0
        title = f"{name} | {cat} মাত্র ৳{money(price)} — রুপাই শপ"
        meta_desc = f"{name} — {short[:90]} দাম মাত্র ৳{money(price)}" + \
            (f" (আগের দাম ৳{money(compare)})" if compare > price else "") + \
            "। সারা দেশে ক্যাশ অন ডেলিভারি, পণ্য দেখে টাকা দিন — রুপাই শপ।"
        schema = {"@context": "https://schema.org", "@graph": [
            {"@type": "Product", "name": name, "image": imgs,
             "description": desc_text[:500], "sku": pr["serial"], "category": cat,
             "brand": {"@type": "Brand", "name": "রুপাই শপ"},
             "offers": {"@type": "Offer", "url": url, "priceCurrency": "BDT",
                        "price": price, "availability": "https://schema.org/InStock",
                        "itemCondition": "https://schema.org/NewCondition",
                        "seller": {"@type": "OnlineStore", "name": "রুপাই শপ", "url": SITE + "/"}}},
            {"@type": "BreadcrumbList", "itemListElement": [
                {"@type": "ListItem", "position": 1, "name": "রুপাই শপ", "item": SITE + "/"},
                {"@type": "ListItem", "position": 2, "name": cat, "item": SITE + "/#products"},
                {"@type": "ListItem", "position": 3, "name": name, "item": url}]}]}
        gallery = "".join(
            f'<img src="{esc(u)}" alt="{esc(name)} — ছবি {i+1}" loading="{"eager" if i==0 else "lazy"}" decoding="async">'
            for i, u in enumerate(imgs))
        sizes = p.get("sizes") or []
        colors = p.get("colors") or []
        size_html = (f'<p><b>সাইজ:</b><br>' + "".join(f'<span class="chip">{esc(s)}</span>' for s in sizes) + "</p>") if sizes else ""
        color_html = (f'<p><b>রং:</b><br>' + "".join(f'<span class="chip">{esc(c)}</span>' for c in colors) + "</p>") if colors else ""
        sold = p.get("sold_count") or 0
        related = [q for q in by_cat.get(cat, []) if q is not pr][:4]
        rel_html = ""
        if related:
            rel_html = '<section class="related"><h2>আরো ' + esc(cat) + '</h2><ul>' + "".join(
                f'<li><a href="/product/{q["slug"]}">{esc(q["name"])}</a> — ৳{money(q["price"])}</li>'
                for q in related) + "</ul></section>"
        page = f"""<!doctype html>
<html lang="bn">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="theme-color" content="#861830">
  <title>{esc(title)}</title>
  <meta name="description" content="{esc(meta_desc)}">
  <meta name="robots" content="index, follow">
  <link rel="canonical" href="{url}">
  <meta property="og:type" content="product">
  <meta property="og:site_name" content="রুপাই শপ">
  <meta property="og:locale" content="bn_BD">
  <meta property="og:title" content="{esc(title)}">
  <meta property="og:description" content="{esc(meta_desc)}">
  <meta property="og:url" content="{url}">
  <meta property="og:image" content="{esc(imgs[0] if imgs else '')}">
  <meta property="product:price:amount" content="{price}">
  <meta property="product:price:currency" content="BDT">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="{esc(title)}">
  <meta name="twitter:description" content="{esc(meta_desc)}">
  <meta name="twitter:image" content="{esc(imgs[0] if imgs else '')}">
  <link rel="icon" href="/assets/rupai-logo.jpg">
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link rel="dns-prefetch" href="https://api.shadamonshop.com">
  <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=DM+Sans:wght@400;500;600;700&family=Noto+Sans+Bengali:wght@400;500;600;700&display=swap">
  <script type="application/ld+json">{json.dumps(schema, ensure_ascii=False)}</script>
  <style>
    {CSS}
  </style>
</head>
<body>
  <header><a href="/">রুপাই শপ</a></header>
  <main>
    <nav class="crumbs"><a href="/">হোম</a> › <a href="/#products">{esc(cat)}</a> › {esc(name)}</nav>
    <div class="wrap">
      <div class="gallery">{gallery}</div>
      <div>
        <p class="cat">{esc(cat)}</p>
        <h1>{esc(name)}</h1>
        <p>{esc(short)}</p>
        <p><span class="price">৳{money(price)}</span>{f'<span class="old">৳{money(compare)}</span><span class="off">{off}% ছাড়</span>' if off else ''}</p>
        <p class="meta">স্টকে আছে: {pr['stock']}টি{(' · বিক্রি হয়েছে: ' + money(sold) + 'টি') if sold else ''}</p>
        {size_html}{color_html}
        <a class="cta" href="{SITE}/#/product/{pr['pid']}">অর্ডার করতে ক্লিক করুন — ক্যাশ অন ডেলিভারি</a>
        <p class="meta">সারা দেশে হোম ডেলিভারি। পণ্য হাতে পেয়ে দেখে তারপর টাকা দিন।</p>
      </div>
    </div>
    <section class="desc"><h2>বিবরণ</h2>{desc_html}</section>
    {rel_html}
  </main>
  <footer>© রুপাই শপ · <a href="/">সব প্রোডাক্ট দেখুন</a></footer>
</body>
</html>
"""
        for d in (out / "product", out / "site" / "product"):
            d.mkdir(parents=True, exist_ok=True)
            (d / f"{pr['slug']}.html").write_text(page, encoding="utf-8")

    today = date.today().isoformat()
    urls = [(SITE + "/", "1.0", "daily"), (SITE + "/#categories", "0.8", "weekly"),
            (SITE + "/#products", "0.9", "daily"), (SITE + "/#delivery", "0.5", "monthly"),
            (SITE + "/#about", "0.5", "monthly")] + \
           [(pr["url"], "0.7", "weekly") for pr in products]
    sitemap = '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' + \
        "".join(f"  <url><loc>{u}</loc><lastmod>{today}</lastmod><changefreq>{c}</changefreq><priority>{p}</priority></url>\n"
                for u, p, c in urls) + "</urlset>\n"
    for d in (out, out / "site"):
        d.mkdir(parents=True, exist_ok=True)
        (d / "sitemap.xml").write_text(sitemap, encoding="utf-8")
    print(f"pages={len(products)} skipped={skipped}")
    for pr in products[:5]:
        print(pr["serial"], pr["url"])

if __name__ == "__main__":
    main()
