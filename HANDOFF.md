# Baci Milano — B2B Backoffice ("Baci Reps") · Handoff / Context Document

_Last updated: 2026-07-16. Share this whole file with a new Claude thread to continue._
_Deep per-commit forensics also live in the Claude memory file `baci-b2b-rep-salesfloor-app.md`._

---

## 0. TL;DR — the system + where we left off

A single offline-first PWA + Fastify API ("baci-backoffice") that runs Baci Milano USA's whole
wholesale motion: rep sales floor, customer order forms (kiosk + QR + **personalized links with a
lookbook**), client quoting with adjustments, POS checkout queue, and an admin back office for
inbound shipments (supplier RFQs, PDF/XLSX import, QA receiving, payments, kanban, **customs-
document checklists + a WhatsApp-agent API**). Shopify is the single source of truth.

**IT IS DEPLOYED AND IN USE.** Live at https://baci-backoffice.onrender.com — health shows
installed:true, ~279 products, reps connected.

### ⛔ WHERE WE LEFT OFF — two live blockers, both actionable (see §7 for the fix)

1. **One unpushed commit `fe0b515` FIXES A LIVE OUTAGE — push it first.** The public/kiosk order
   form currently crashes to a **blank page** whenever any out-of-stock item renders (a
   `FormRow` referenced `config` it never received → ReferenceError → whole page unmounts). The
   local seed has no zero-stock items so it never reproduced locally; the live 279-product catalog
   does. `fe0b515` fixes it (+ adds the image-centric lookbook/form work). **`git push` →
   Render auto-deploys → live form renders again.**

2. **Re-auth for `write_products`/`write_inventory` is blocked by a Render env var, NOT the app.**
   `/api/health` shows `scopesOk:false`, granted =
   `read_products,read_inventory,read_locations,write_draft_orders,write_customers`. The owner
   reported "going to `/?shop=…` isn't working." ROOT CAUSE (diagnosed via curl, §7): the live
   OAuth request is built from a **stale `SHOPIFY_SCOPES` env var on Render** that omits
   `write_products`+`write_inventory`, so even clicking Approve re-grants the same incomplete set.
   Warehouse QA-receive stock writes + bin/ETA metafields stay blocked until this is fixed.
   Customer create/match already works (write_customers is granted). **Fix = §7.**

- **Repo:** https://github.com/briefcard/baci-backoffice (`main`) · local `~/Documents/baci-rep-app`
- **Store:** bacimilanousa.com = `769684-2.myshopify.com`, standard plan (NOT Plus). Shop gid `76919931192`.
- **Shopify app:** "Baci Backoffice", Client ID `359ebdfd44d98e0ccf430f1110298b0e` (public/safe). OAuth install flow.
- **Sellable location:** Miami Warehouse `gid://shopify/Location/104277705016` ONLY.
- **Git identity:** repo-local `Gomeh Saias <gomehsaias@gmail.com>` (global config empty). `gh`/`jq` NOT installed.

### Show contacts and payment codes (added Dec 2026)

- **Contacts tab** (all reps): photo of a business card or badge → `POST /api/contacts/scan` →
  Claude returns plain fields → the rep checks them → `POST /api/contacts` → Shopify customer
  tagged with the event. Needs `ANTHROPIC_API_KEY` on Render; without it the form still works by
  hand. Optional `CARD_SCAN_MODEL`. The photo is never stored. Same button in the cart's customer
  picker.
- Someone already in Shopify (exact email, or phone when there is no email) only gets the event
  tag; saved details are never overwritten. No marketing consent is set. An event tag can never
  contain "b2b" (that marks a repeat customer and lowers the deposit).
- **Payment cards are never scanned.** The reader refuses them and drops anything that passes the
  card-number checksum. Checkout → "Show payment code" shows Shopify's own checkout link for the
  draft as a QR code. It appears only when the link charges exactly the amount due.

## 1. Business rules (all owner-locked)

- **Wholesale = 50% of MSRP** (shop metafield `b2b.wholesale_discount_pct`=50, LIVE; per-variant
  `b2b.wholesale_price` overrides win). MSRP shown alongside, plainly (not struck on the form).
- **Volume ladder** (only rep lever, order-level, capped): +2% per $10k wholesale-subtotal band,
  cap +10% at $50k (shop metafield `b2b.volume_discount_tiers`).
- **Pay in full (default since 2026-12-27, owner's rule):** one draft per order, in-stock and pre-order
  items together, charged in full, so the buyer enters a card once. Tags `pay-in-full` +
  `ready-to-ship` or `has-preorder`; the note and `Ships later` attribute say what ships later; the
  order book keeps the per-line split. The +72h hold covers pre-order units too and is REQUIRED:
  without it Shopify's payment page shows "Sold out" and drops them (checked live 2026-12-27). After
  the hold lapses an unpaid link stops working for out-of-stock items. Paid = Shopify order `PAID`
  -> reservations firm (`order_paid`). `PAY_IN_FULL=false` restores the deposit flow below.
- **Backorder deposits:** new customer **40%**, repeat **30%** (shop metafield `b2b.deposit_pct`).
  "Repeat" = Shopify customer tag matching `/b2b/i`, resolved SERVER-side (never client-trusted).
- **Oversell guard:** each cart line split by live Miami stock → up to TWO draft orders (ready +
  backorder/deposit). Ready drafts set `reserveInventoryUntil` (+72h) to hold stock in Shopify.
- **OOS lead time:** "6–10 weeks" (`OOS_LEADTIME_TEXT`) on rep cards, customer form, quote.
- **Low stock** < 10; products with "B2B" in title/tags excluded from catalog.
- **Brand:** logo `bacimilanousa.com/cdn/shop/files/Baci_Logo_-_White.png` (WHITE — sits on a band),
  theme color **#2B1AFE electric blue** (NOT red — miamiironside's red is a different site). All
  print docs open with a blue band + white logo; app `--accent` = the blue.

## 2. The app, surface by surface

- **Browse** (all reps): collection→type→material drill-down, search, live stock (SSE),
  BackOrder/incoming + restock ETA, substitutes. Cart → `POST /api/orders` → ready/backorder split
  drafts (tags `b2b-app`, `rep:<name>`, `ready-to-ship`/`backorder`+`deposit-required`+
  `deposit-pct:<n>`, `card-on-file`; deposit $/customer tier stamped in customAttributes).
- **Customer order form** — three doors, one component (`OrderFormView`, mode public/kiosk):
  - **📋 Form (kiosk):** now opens the **Form stage** (`FormStage` in App.jsx): the ALL-encompassing
    lookbook + a rep curation bar (collection chips filter products+sections, same trim as
    personalized links). Forks: **🔗 Share** (link via ShareFormSheet, recipient OPTIONAL — blank =
    generic logo-over-hero lookbook) or **Present ▸** (locks the tablet into customer lookbook →
    kiosk form; both gated by the rep-password ExitGate). Offline-queues submissions.
  - **QR `/?form=<code>`:** gated by `ORDER_FORM_CODE` (unset = disabled); strips volume/deposit config.
  - **Personalized link `/?form=<token>`** (NEW): a per-customer URL that opens a **Lookbook**
    first (see below), then the form filtered to their curated collections with their info
    prefilled. Rep creates it via **"🔗 Share form"** on a picked customer in the cart.
  - Totals are NEVER computed in customer mode. Over-stock qty flagged "+N on deposit". Product
    photos are tap-to-zoom (gallery lightbox). Submissions land in `pending_orders` (source
    kiosk/qr/link; link submissions credited to the creating rep).
- **Lookbook is EDITORIAL** (`1d42907` + `3825cba`): fashion-magazine redesign — sharp edges
  everywhere (radius 0), large-format imagery (92vh hero, 80vh collection banners, 3:4 portrait
  product images, 2px butt-jointed strips), uppercase letter-spaced eyebrows/labels, numbered
  spread eyebrows, wide spacing, hero scrim instead of the flat blue wash (blue kept as no-image
  fallback + accents). **Type = Inter, the brand font** — self-hosted woff2 in `web/public/fonts/`
  (the exact 400/500/700+i4 files bacimilanousa.com serves; `--brand-sans`, app body + all display
  set to Inter, preloaded, in the PWA precache). **Product card images `object-fit: contain`** on a
  clean tile so nothing crops (lifestyle heroes/banners stay `cover`). Purely presentational —
  shoppable flow untouched.
- **Lookbook is SHOPPABLE** (`aef4666`): every card has per-variant qty inputs (price/MSRP + the
  form's oversell chips); bar swaps to "N units · M items — Review & submit" → shared ReviewSheet
  (now lives in Lookbook.jsx) → pending pool. qty state is owned by the PARENT (PublicOrderForm /
  FormStage) and shared with OrderFormView — switching lookbook↔form keeps the order. The form is
  now optional ("Browse the full order form ▸").
- **Lookbook** (`Lookbook.jsx`, public link landing): blue hero + logo + "Curated for <company>"
  + optional personal note; per-collection **lifestyle hero banners** (from the owner's
  `custom.collection_*` metafields) + a supporting image strip + image-forward product grids at
  wholesale/MSRP with an inline thumbnail gallery; tap any image → fullscreen `ImageLightbox`.
  "Start your order ▸" → the filtered form.
- **Pending** (all reps): the client-RFQ→quote workflow. Review seeds the normal cart with the
  client attached; **editable including ADDING items** — opening a pending now switches to the
  Browse tab (`openPending` → `setView('browse')`, `8c58629`) so closing the drawer reveals the
  catalog + cart bar, and the review drawer has an explicit **"＋ Add products to this order"**
  button; browse/add → cart bar reopens the SAME review (customer + pendingId preserved); explicit
  "Discard review" link; **"🖨 Quote PDF for
  customer" pre-confirm**; Confirm → `/api/pending/:id/confirm` → same createOrders pipeline;
  audited (409 on double-handle, failed confirm stays pending).
- **Checkout** (captain(s), `CAPTAIN_EMAILS`; empty = everyone): live queue of the app's draft
  orders with EXACT amount to collect now (full vs deposit), 💳 save-card flag, Shopify-admin deep
  link. Explainer shown when Shopify not connected.
- **Inbound** (admins only, `ADMIN_EMAILS`; empty = nobody but dev@local) — two modes:
  - **Shipments board:** kanban `RFQ draft → Ordered → In transit → Arrived → Receiving →
    Received` (drag + ◀▶; every move confirm+timeline-stamped; drops into Receiving/Received open
    the QA flow). Cards: origin, ref, ETA + days-late, units, payment badge (UNPAID/DEP €x/PAID),
    ⚠ sync-pending, **customs-doc checklist chips**. Editor: header fields, payment
    (unpaid/deposit/paid + amounts, audited), lines (SKU add w/ live-Shopify match fallback +
    re-match action), timeline, **customs-document checklist**, **Export/share RFQ** (supplier PO
    doc: photos, qty, `$____` fill-in cost lines, supplier T&C) + **Copy CSV**. **📄 Import
    ORD/PKLIST** (PDF/XLSX → parsed lines/ref/origin/date/FOB/madeIn/linked-refs/invoice-total →
    prefilled; packing list imports as In transit, pro-forma as Ordered).
  - **Items on the way:** per-item view (photo, collection, stock #, expected, per-shipment status
    chips → tap opens shipment; pills "Arriving <date>"/"Ordered — no ETA"(+Set ETA)/"🛒 In cart ·
    N"/"Needs ordering"; filters On-the-way / Low-out-of-stock (items STAY when carted) / All;
    sorts). **"+ Order"** adds to THE active RFQ draft (the supplier order form); draft lines do
    NOT feed rep-facing incoming.
  - **QA receive** (replaces the Google Sheet): counted / damaged / multi-bin (type-ahead of known
    bins incl. Shopify `warehouse.bin_location`; NEW location IDs typed freely, normalized UPPER;
    CURRENT Shopify bin shown as placeholder). Good units → `inventoryAdjustQuantities` at Miami +
    bins → `warehouse.bin_location` metafield. **Currently 400s / records `shopify_synced=false`
    because write_inventory/write_products aren't granted yet (§7).**
- **Print documents** (all via `PrintDoc` — a preview overlay portaled outside the app shell;
  WYSIWYG; explicit Print/Save-as-PDF; @media print hides `#root`):
  - **Customer quote / order copy** (`OrderCopyDoc`): blue band+logo, PREPARED FOR block, line
    THUMBNAILS, MSRP/Unit/Total, ready + "Backorder — ships in approx. 6–10 weeks", then
    Subtotal/Total → **DUE TODAY = ready total + deposit** (blue, indented breakdown) → **"Due
    before shipment (backorder balance)"**, NOTES, full T&C (`quoteTerms(leadTime)` — owner should
    legal-review), **"Show country of origin" toggle (OFF by default; screen-only)** adds "Made in
    X" from `custom.country_of_origin`. Reachable: header 🖨 (DRAFT), Pending review (pre-confirm),
    done-screen (with draft refs + server figures).
  - **Supplier RFQ** (`RFQDoc`), **Blank order form** (`BlankFormDoc`).

## 3. Architecture & files

Single Render web service serves API + built PWA; Render Postgres; IndexedDB (Dexie v2, incl.
`queuedForms`) on-device; SSE live push; ~10-min snapshot rebuild (inventory webhook registration
still TODO). Server = Node/Fastify ESM, Shopify Admin GraphQL. Web = React+Vite+vite-plugin-pwa
(Workbox)+Dexie, mobile-first.

Server `server/src/`: `config.js` (all envs/gates; `isCaptainEmail`, `isAdminEmail`,
`scopesSatisfied`, `agentApiToken`), `snapshot.js` (catalog + Miami available/incoming +
metafields incl `binLocation`/`countryOfOrigin`; **collection heroes side-query** +
**per-product gallery paginated pass**; `setInboundOverlay` merges shipment rollup;
`publicFormResponse` strips negotiation config; `personalizedFormResponse` filters to a link's
collections — **the big products query is cost-budgeted; validate any addition live**),
`orders.js` (`createOrders`: split/price/deposit/reserve/tags), `customers.js` (search/upsert w/
b2b.* profile metafields + default address), `checkout.js`, `pending.js` (+ source 'link'),
`links.js` (personalized form links: `form_links` table + create/resolve), `inbound.js`
(shipments+lines+payment+timeline, refreshRollup, receiveShipment→Shopify, SKU match + rematch,
dup-by-reference guard), `documents.js` (customs docs + checklist), `intake.js` (ORD/PKLIST PDF
coordinate-based parse + XLSX + letterhead meta), `oauth.js`/`tokens.js`, `server.js` (all routes;
multipart; `requireAuth`/`requireInboundAccess`/`agentIdentity`), `schema.sql` (idempotent + ALTERs).

Web `web/src/`: `App.jsx` (tabs; kiosk/QR/**link** entry incl. Lookbook stage; pending review
lifecycle closeCart/finishReview/discardReview; print wiring), `components/` `ProductCard`
`BrowseView` `Cart` (split, deposit preview, CustomerPicker, card-on-file, pendingId branch, Quote
PDF, discard) `CustomerPicker` (typeahead + full wholesale profile + **ShareFormSheet**)
`CheckoutView` `PendingView` `OrderFormView` (+ReviewSheet w/ prefill, ExitGate, tap-to-zoom rows)
`InboundView` (kanban, ItemsView, ShipmentEditor + doc checklist, ReceiveModal, QuickAddSheet,
import) `Lookbook.jsx` (Lookbook + GalleryCard + **ImageLightbox**, shared) `PrintDocs.jsx`
(PrintDoc + BlankFormDoc/RFQDoc/OrderCopyDoc + `quoteTerms`), `formSections.js`, `sync.js`,
`db.js`, `domain.js` (`splitByAvailability`), `cart.js` (lines carry msrp/origin/image).
`web/ssr-smoke.jsx` + `npm run smoke` = **SSR render test of Lookbook + OrderFormView against a
real /api/form/catalog payload; run before every deploy** (it's what caught the blank-form crash).

## 4. Shopify data

Metafields (namespace `b2b` unless noted; pinned): Variant `wholesale_price` `case_pack`
`min_order_qty` `restock_eta`. Product `substitutes`, `warehouse.bin_location` (list — the
warehouse "Location IDs"), `custom.country_of_origin` (China/Bangladesh/…),
**`custom.image_and_video`** (curated product gallery, file refs; native `images` as fallback).
Collection **`custom.collection_header`/`collection_image_mobile`/`collection_image_2`/`_3`**
(file refs — lookbook lifestyle heroes; native `image` fallback). Customer `location` `specialty`
`collections_of_interest`. Shop `wholesale_discount_pct`=50, `volume_discount_tiers`,
`deposit_pct`={40,30}.

Postgres tables (all in `schema.sql`, idempotent): `reps`, `magic_links`, `sessions`,
`order_audit`, `webhook_events`, `shop_tokens`, `pending_orders`, `inbound_shipments`,
`inbound_lines`, `inbound_documents`, `form_links`.

## 5. Env vars (Render)

`SHOPIFY_STORE`, `SHOPIFY_API_KEY/SECRET`, **`SHOPIFY_SCOPES` ⚠ SEE §7 — currently stale/blocking**,
`APP_URL`, `AUTH_DISABLED=false`, `REP_LOGINS`, `JWT_SECRET`, `DATABASE_URL`, `CAPTAIN_EMAILS`,
`ADMIN_EMAILS` (empty = nobody), `ORDER_FORM_CODE`, `ORDER_FORM_COLLECTION_HANDLES`,
`OOS_LEADTIME_TEXT` (6–10 weeks), `RESERVE_INVENTORY_HOURS` (72), `LOW_STOCK_THRESHOLD`,
`DEFAULT_WHOLESALE_PCT` (50), `DEFAULT_DEPOSIT_NEW_PCT/REPEAT_PCT` (40/30), `SELLABLE_LOCATION_IDS`,
`RESEND_API_KEY` (unset), `AGENT_API_TOKEN` (for the WhatsApp agent — §9; set to a long random
secret to enable the agent API).

## 6. Gotchas / debug traps (each hit at least once)

- **Blank customer form = a render crash.** Zero-stock items only appear on the LIVE catalog, not
  the seed → run `npm run smoke` (web/) before deploying; it renders the form against real data.
- **Service worker intercepts `/?...` navigations.** `/?shop=…` is a navigation to `/`, which the
  SW's navigateFallback serves from cache (denylist only covers `/auth /api /webhooks`) — so the
  server-side OAuth redirect never fires in a browser. Use `/auth/shopify/install?shop=…` directly
  (denylisted) or incognito. Same reason to unregister the SW when testing new builds.
- **`SHOPIFY_SCOPES` env var overrides the code default.** If set, it wins over cfg.scopes — a
  stale value silently omits scopes from the OAuth request (this is §7's root cause).
- Snapshot GraphQL cost: validate additions live (MCP `graphql_query`); 1346>1000 broke prod once.
  Collection heroes + product galleries are fetched as SEPARATE cheap queries for this reason.
- `node --check` misses Fastify runtime errors (dup routes) — actually boot the server.
- **Stale local server processes** survive `pkill` and the preview watchdog respawns killed ones;
  a stale server serving old code looked like a bug more than once. `kill -9 $(lsof -tnP
  -iTCP:8080 -sTCP:LISTEN)` and health-check before curl tests. Test parsers by importing the
  module directly, not via the port.
- Browser-pane MCP (`mcp__Claude_Browser__*`) replaced Claude_Preview. `preview_start({url})`
  opens a tab on an existing Bash-owned server. The nav/js tools go through a safety classifier
  that was intermittently down 2026-07-16 → use the SSR smoke test as the fallback.
- `@fastify/multipart` pinned to **v8** (fastify 4). Postgres DATE rejects '' (empty ETA → null).
  CREATE TABLE IF NOT EXISTS can't add columns → ALTER TABLE ADD COLUMN IF NOT EXISTS.
- ORD/PKLIST PDFs: raw text is column-scrambled → parse by pdf.js coordinates; origin from
  LETTERHEAD tokens (Dekorasyon/Istanbul vs S.R.L./Corridoni), never the "Made In" column.
- `seed-snapshot.json` gitignored; carries discountPct 50 + countryOfOrigin + real CDN heroes/gallery.

## 7. ⛔ THE RE-AUTH BLOCKER — root cause & exact fix (DO THIS)

**Symptom:** `/api/health` → `scopesOk:false`; granted =
`read_products,read_inventory,read_locations,write_draft_orders,write_customers`. QA-receive stock
writes 400. Owner: "`/?shop=…` isn't working."

**Diagnosis (curl, 2026-07-16):**
- `GET /?shop=769684-2.myshopify.com` → 302 → `/auth/shopify/install?...` (server hook works).
- `GET /auth/shopify/install?shop=…` → 302 → Shopify OAuth with `scope=` =
  `read_products,read_inventory,read_locations,read_draft_orders,write_draft_orders,read_customers,write_customers`
  — **MISSING `write_products` and `write_inventory`.**
- `shopify.app.toml` AND `server/src/config.js` cfg.scopes DO include all 9 scopes. So the live
  OAuth URL is built from a **stale `SHOPIFY_SCOPES` env var on Render** (a 7-scope string) that
  overrides the code default. Re-approving as-is re-grants the same incomplete set → nothing changes.
- Also: in a browser the `/?shop=` link is swallowed by the service worker (gotcha §6), which is
  why it "isn't working" visually.

**FIX (do in order):**
1. **Render → baci-backoffice → Environment:** delete `SHOPIFY_SCOPES` (so the code default is
   used) OR set it exactly to
   `read_products,write_products,read_inventory,write_inventory,read_locations,read_draft_orders,write_draft_orders,read_customers,write_customers`.
2. `git push` (ships `fe0b515`, the blank-form fix) → Render redeploys.
   Optionally `cd ~/Documents/baci-rep-app && npx @shopify/cli@latest app deploy` (toml scopes are
   already correct, so this is belt-and-suspenders / no-op unless Shopify's registered set drifted).
3. In **incognito** (no service worker), open
   `https://baci-backoffice.onrender.com/auth/shopify/install?shop=769684-2.myshopify.com`
   (the `/auth/…` path, NOT `/?shop=…`) → Approve. The approve screen must now list Products +
   Inventory write access.
4. Verify: `curl -s https://baci-backoffice.onrender.com/api/health` → `scopesOk:true`. Then test
   a QA receive → the Miami stock number should move in Shopify.

(Note: `scopesSatisfied` is an exact-set check; if Shopify collapses read/write and reports e.g.
just `write_customers`, health may read false even when functional. The two genuinely-missing
scopes above are the ones that matter — write_products + write_inventory.)

## 8. Deploy status

Live at `aab5b5d`. **1 commit unpushed: `fe0b515`** (live blank-form fix + image-centric lookbook).
Push it. Everything else in §2 is deployed and in use.

## 9. WhatsApp-agent integration — BUILT (Phase 1), owner-side pending

The agent surface is live in code (commits `337ad76`, `594a5b6`, `14e578b`). Design: files live in
Google Drive (agent owns Drive I/O); baci-backoffice stores metadata + links and is the per-order
context store.
- **Auth:** `Authorization: Bearer <AGENT_API_TOKEN>` → synthetic `agent@whatsapp` identity
  (`requireInboundAccess` accepts it; writes land in timelines as the agent). Set `AGENT_API_TOKEN`
  on Render to enable. QA-receive stays session-admin-only (a human at the warehouse).
- **`inbound_documents` table + checklist:** doc_type, status (required→received→approved→filed),
  drive_file_id/url, scope (shipment|company, e.g. POA is company-scoped). ShipmentEditor renders
  the checklist; board cards flag missing docs. Docs so far: 7501, Bill of Lading, Commercial
  Invoice, Packing List, POA (+extensible).
- **Agent endpoints** (server.js): `GET /api/inbound` (shipments + doc checklist), duplicate-by-
  reference guard on agent creates (409 with the existing shipment; `allowDuplicate:true` to
  override), shipment create/update, `POST /api/inbound/parse` (forward ORD/PKLIST → parsed lines),
  document register/status endpoints, SKU rematch.
- **Left to do:** (a) the gomehagent side — Drive upload + reference extraction + these API calls
  (that repo has its own Render deploy; see the `gomehagent-whatsapp-audit` memory); (b) confirm
  with owner: approve-docs-via-WhatsApp vs app-only, required-doc set per shipment type (sea/air),
  POA expiry handling; (c) past-ETA + missing-doc daily digests.

## 10. Backlog (rough priority)

Post-confirm quote editing (reload a confirmed draft order → cart → `draftOrderUpdate` in place —
spec in memory), inventory `inventory_levels/update` webhook registration for true-live push,
sales velocity / days-of-cover + "sells out before ETA", free-incoming (incoming minus promised
backorders), barcode backfill from ORD docs → scan receiving, publish shipments as native Shopify
Transfers (API verified present), quote-terms legal review, Resend magic-link auth, per-rep analytics.

## 11. Recent commit history (newest first)

`9c8dbea` Form stage: all-encompassing lookbook → curate → share/present (hero = logo over header
image; generic links; ShareFormSheet customer-optional; smoke asserts hero variants) ·
`fe0b515` blank-form fix + image-centric lookbook/form (pushed) · `aab5b5d` personalized form
links + lookbook · `14e578b` inbound SKU live-match + re-match · `594a5b6` shipment doc-checklist
UI · `337ad76` inbound documents + WhatsApp-agent API · `3dfcc36` health scopes diagnostics ·
`598a0a6` handoff rewrite · `34655b0` quote thumbnails + Due-Today · `caeaaa6` editable pending
review + pre-confirm quote · `404243e` RFQ fill-in + terms · `c929b7e` branding + lead time +
origin toggle · `842f7fb` bin placeholders · `2cfa8d3` status pills + quick-add · `41dfa7f` items
view · `4c58a6f` inbound tracker · `b28978e` RFQ draft flow · earlier: order form, checkout queue,
customer profile, 50% reprice, deposits — all in memory.

## 12. Order book + reservations (2026-11-17, branch `claude/baci-monthly-takeaway-34a2um`, NOT merged)

Phase 0 + first half of phase 1 of the procurement/tracking plan. Run `cd server && npm test`.

- **Order book** (`server/src/orderbook.js`; tables `orders`, `order_lines`, `allocations`):
  `createOrders` now records every order with its lines and returns `orderId`. Each unit gets an
  allocation: `stock` (ready units), `shipment` (reserved on a specific inbound line, earliest ETA
  first) or `unsourced` (needs ordering). A recording failure is logged and never fails the sale.
- **`reconcile()`** runs after every inbound change: releases reservations on cancelled/draft
  shipments, removed lines and short receipts (soft before firm, newest order first), then gives
  free incoming to waiting orders (firm first, oldest order first). `setOrderFirm` exists; nothing
  calls it yet (deposits are the next step).
- **Routes:** `GET /api/orders`, `GET /api/orders/:id`; `GET /api/inbound` lines carry `reserved`;
  `POST /api/inbound/:id/resync` retries the Shopify stock write for received-but-unsynced lines.
- **Fixes:** health `scopesOk` treats write_x as covering read_x; search matches variant names;
  stock shows immediately after a QA receive; duplicate-reference guard ignores case/punctuation;
  an empty receive is a 400.
- **Left as is, owner to decide:** the sales floor shows `max(Shopify incoming, app shipments)`.
  Summing would double count a shipment entered in both places.
- **Deposits = two Shopify invoices** (`server/src/deposits.js`; owner-approved 2026-11-17).
  `DraftOrderInput.deposit` (API 2026-07+) is Shopify Plus only and the store is not Plus. So a
  backorder now creates THREE drafts at most: ready, backorder (tag `deposit-invoiced`), and a
  DEPOSIT draft (tag `deposit-invoice`, one custom line, attribute `Deposit for: #Dnnn`).
  - Checkout queue: the deposit draft is what to collect now; the backorder draft shows nothing
    to collect until its balance is prepared (tag `balance-ready`).
  - `refreshDeposits()` (on `GET /api/orders`, at most every 30s) reads deposit drafts' status;
    paid = draft COMPLETED **and** the resulting order's `displayFinancialStatus` is `PAID`
    (needs `read_orders`, now in the requested scopes) -> `orders.deposit_draft.status='paid'` +
    reservations become firm. Completed-but-unpaid shows as `awaiting_payment`. Until the store
    re-approves the app for `read_orders` (`/api/health` -> `missingScopes`), a completed draft
    is taken as paid and marked `verified:false`.
  - **Owner step after deploy:** on Render set `SHOPIFY_SCOPES` to the list in `render.yaml` (or
    delete the variable), then in an incognito window open
    `/auth/shopify/install?shop=769684-2.myshopify.com` and approve.
  - **Orders tab** (`web/src/components/OrdersView.jsx`): every order, where each unit comes
    from, deposit status, and "Prepare balance invoice". The figures are shown in the app first;
    on confirmation `POST /api/orders/:id/balance` writes ONE order-level FIXED_AMOUNT discount
    on the backorder draft (volume discount + deposit credit; a draft has only one order-level
    discount) and records `orders.balance`. If Shopify's resulting total differs from ours by
    more than a cent the order shows a warning (`balance.mismatch`).
  - `DEPOSIT_INVOICES=false` restores the old single-draft behavior.
  - NOT verified against the live store (tested with a Shopify stand-in): custom line items on a
    draft, `draftOrderUpdate` with a FIXED_AMOUNT discount, and `nodes(ids:)` on DraftOrder.
    Verify with one real backorder before relying on it.

- **Availability before confirming (2026-11-17, branch, NOT merged):** `POST /api/orders/availability`
  (`previewAvailability` in `orderbook.js`) says, per cart line, units from stock, free incoming by
  shipment + ETA, and units on no shipment; read-only. `Cart.jsx` shows it under backorder lines,
  with in-stock substitutes. A shipment ETA is whatever is typed on the shipment (or sent by the
  WhatsApp agent); nothing reads arrival dates from email automatically yet.

- **Order page (2026-11-17, branch, NOT merged):** Orders tab = searchable list + a page per order
  (`OrdersView.jsx`): items and sources, money per draft as Shopify has it (`orders.payment`, refreshed
  on read by `refreshDeposits`), linked shipments with their document checklist, history.
  `order_events` records created / deposit_paid / balance_prepared / units_released / units_sourced /
  eta_changed; `needs_review` flags releases and later-or-removed ETAs (`noteEtaChange` on shipment
  update, `reconcile`). `POST /api/orders/:id/events/:eventId/review` marks one handled. Internal staff
  only: there is no client-facing view.

- **Document intake (2026-11-18, branch, NOT merged):** `server/src/intakeDocs.js` — `shipment_refs`
  (reference index: every number a shipment is known by, by kind; `refKey` normalises spelling;
  `matchRefs` scores by how specific the kind is) and `intake_documents` (inbox). `POST /api/intake`
  takes a file (multipart; `intake.js` reads Baci orders / invoices / packing lists, now with prices,
  made-in, HS code, cartons, weights, CBM and arithmetic checks) or JSON from a reader (agent token
  allowed). One clear match files itself and adds the documents other numbers to the shipment;
  otherwise it waits in Inbound > Documents (`DocumentsInbox.jsx`). `GET /api/agent/match` also
  searches the index. Extracted figures are stored on the document only; nothing is applied to stock,
  costs or ETAs yet. NOT built: reading other document types inside the app (needs an AI key), an
  email connection, and importing the existing Drive folders.

- **Apply a document to its shipment (2026-11-18, branch, NOT merged):** `applyPreview` /
  `applyDocument` in `intakeDocs.js` (`GET|POST /api/intake/:id/apply`). `inbound_lines` gained
  unit_cost, currency, made_in, hs_code, cartons, net_kg, gross_kg, cbm; `inbound_shipments` gained
  incoterm, payment_terms; `intake_documents.applied`. Adding lines and changing quantities are
  opt-in. The route re-runs `reconcile` and `noteEtaChange`.

- **Receive, one line at a time (2026-12-27, branch `claude/receive-one-line-at-a-time`, NOT merged):**
  - `ReceiveModal`: counts start blank and each line saves on its own. A saved line locks.
  - `receiveShipment` claims a line in the database (`received_at IS NULL`) before it calls
    Shopify, so a second tap or a second phone adds nothing (`skipped` in the reply). A shipment
    already `received` is refused. A blank or invalid count is a 400. A count above 1.5x expected
    is a 409 until it is sent with `confirmOver` (usually pieces counted for a set).
  - `inbound_lines.stock_key`: the idempotency key of the stock write. `@idempotent` is REQUIRED on
    `inventoryAdjustQuantities` from API 2026-04, which this app uses, and was never sent. The key
    is kept when Shopify did not answer (retry is safe) and replaced when Shopify refused. Shopify
    does not promise how long it remembers a key, so check the item's inventory history before
    retrying an unanswered write days later.
  - Work on one shipment is queued (`oneAtATime`), so the editor cannot overwrite a count.
  - `expected` must be in the unit Shopify sells. Supplier papers often list single pieces.
  - Bins typed on a line still REPLACE the product's `warehouse.bin_location` list (unchanged).
  - Tests: `server/test/receive.test.mjs`, in memory and on Postgres with `TEST_DATABASE_URL`. NOT
    verified against the live store: check the first saved line in Shopify's inventory history.
