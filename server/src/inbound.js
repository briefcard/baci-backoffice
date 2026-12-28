// Inbound shipment tracking (admin-only back office). Postgres-backed with the same in-memory
// dev fallback pattern as pending.js. This is the logistics source of truth: what's on the way
// from each facility, when it lands, and the QA'd intake (counted / damaged / binned) that
// replaces the Google Sheet.
//
// It also FEEDS THE SALES FLOOR: open shipments roll up to per-variant incoming totals and an
// earliest ETA, which the snapshot overlays onto variants — so reps see reliable
// "BackOrder · <date>" info without any Shopify writes. On receive, good units are pushed to
// Shopify stock (+ bin codes to the warehouse.bin_location product metafield) when scopes
// allow; otherwise the write queues (shopify_synced=false) until the scope re-auth lands.
import crypto from 'node:crypto';
import { pool, q } from './db.js';
import { cfg } from './config.js';
import { shopifyGraphQL } from './shopify.js';
import { getToken } from './tokens.js';
import { cache, setInboundOverlay } from './snapshot.js';
import { broadcast } from './stream.js';
import { stockState } from './domain.js';

const memShipments = new Map(); // id -> shipment (with .lines[]) when no DATABASE_URL

// 'draft' = an order form / RFQ being built — NOT yet promised to the sales floor: the
// incoming/ETA overlay for reps only counts confirmed statuses (OPEN_STATUSES below).
export const SHIPMENT_STATUSES = ['draft', 'ordered', 'in_transit', 'arrived', 'receiving', 'received', 'cancelled'];
const OPEN_STATUSES = ['ordered', 'in_transit', 'arrived', 'receiving'];

const s = (v, n = 300) => (v == null ? null : String(v).slice(0, n));
const num = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));

function sanitizeLines(lines) {
  const out = [];
  for (const l of Array.isArray(lines) ? lines : []) {
    const sku = s(l?.sku, 64);
    if (!sku) continue;
    out.push({
      id: l.id || crypto.randomUUID(),
      variantId: l.variantId ? String(l.variantId) : null,
      sku,
      title: s(l.title, 200),
      expected: Math.max(0, Math.floor(Number(l.expected) || 0)),
      received: l.received == null ? null : Math.max(0, Math.floor(Number(l.received) || 0)),
      damaged: Math.max(0, Math.floor(Number(l.damaged) || 0)),
      bins: Array.isArray(l.bins)
        ? l.bins
            .map((b) => ({ bin: s(b?.bin, 24)?.trim().toUpperCase() || null, qty: Math.max(0, Math.floor(Number(b?.qty) || 0)) }))
            .filter((b) => b.bin)
        : [],
      shopifySynced: !!l.shopifySynced,
      syncError: l.syncError || null,
      stockKey: s(l.stockKey, 64),
      receivedAt: l.receivedAt || null,
      receivedBy: l.receivedBy || null,
      // from supplier documents (see intakeDocs.applyDocument)
      unitCost: num(l.unitCost),
      currency: s(l.currency, 3),
      madeIn: s(l.madeIn, 40),
      hsCode: s(l.hsCode, 14),
      cartons: num(l.cartons),
      netKg: num(l.netKg),
      grossKg: num(l.grossKg),
      cbm: num(l.cbm),
    });
  }
  return out;
}

// Try to resolve a SKU to a variant in the live catalog cache (case-insensitive).
export function matchSku(sku) {
  const want = String(sku || '').trim().toLowerCase();
  if (!want) return null;
  for (const p of cache.products) {
    for (const v of p.variants) {
      if ((v.sku || '').trim().toLowerCase() === want) return { product: p, variant: v };
    }
  }
  return null;
}

// Live Shopify fallback for SKUs the snapshot cache doesn't know yet (e.g. a product added to
// Shopify since the last 10-min snapshot rebuild). Batched search by SKU; returns a Map keyed by
// lower-cased SKU -> { variantId, title, sku }. Case-insensitive, exact SKU (validated live:
// `sku:` is an exact token match, not a prefix). Safe no-op when the store isn't installed.
const LOOKUP_BY_SKU = `query($q: String!) {
  productVariants(first: 100, query: $q) {
    edges { node { id sku product { title } } }
  }
}`;

export async function lookupVariantsBySkuLive(skus) {
  const out = new Map();
  const unique = [...new Set(
    (skus || []).map((s) => String(s || '').trim()).filter(Boolean)
  )];
  if (!unique.length) return out;
  if (!(await getToken(cfg.shopifyStore).catch(() => null))) return out; // not installed
  const CHUNK = 40; // keep the search string well under Shopify's query-length limit
  for (let i = 0; i < unique.length; i += CHUNK) {
    const batch = unique.slice(i, i + CHUNK);
    const q = batch.map((s) => `sku:"${s.replace(/"/g, ' ')}"`).join(' OR ');
    let data;
    try {
      data = await shopifyGraphQL(LOOKUP_BY_SKU, { q });
    } catch {
      continue; // a bad batch shouldn't sink the rest
    }
    for (const edge of data?.productVariants?.edges || []) {
      const v = edge.node;
      const key = String(v.sku || '').trim().toLowerCase();
      if (key && !out.has(key)) out.set(key, { variantId: v.id, title: v.product?.title || null, sku: v.sku });
    }
  }
  return out;
}

// Resolve a set of shipment lines to Shopify variants: cache first, then ONE batched live lookup
// for whatever the cache missed. Mutates & returns the same line objects (variantId/title filled).
export async function resolveLines(lines) {
  const list = Array.isArray(lines) ? lines : [];
  const misses = [];
  for (const l of list) {
    if (l.variantId) continue;
    const hit = matchSku(l.sku);
    if (hit) {
      l.variantId = hit.variant.id;
      l.title = l.title || hit.product.title;
    } else {
      misses.push(l);
    }
  }
  if (misses.length) {
    const live = await lookupVariantsBySkuLive(misses.map((l) => l.sku));
    for (const l of misses) {
      const hit = live.get(String(l.sku || '').trim().toLowerCase());
      if (hit) {
        l.variantId = hit.variantId;
        l.title = l.title || hit.title;
      }
    }
  }
  return list;
}

// ---- CRUD ----

export async function createShipment(by, body = {}) {
  const now = new Date().toISOString();
  const lines = await resolveLines(sanitizeLines(body.lines));
  const ship = {
    id: crypto.randomUUID(),
    status: SHIPMENT_STATUSES.includes(body.status) ? body.status : 'ordered',
    origin: s(body.origin),
    reference: s(body.reference),
    carrier: s(body.carrier, 100),
    tracking: s(body.tracking, 200),
    eta: body.eta ? s(body.eta, 10) : null,
    notes: s(body.notes, 2000),
    paymentStatus: ['unpaid', 'deposit_paid', 'paid'].includes(body.paymentStatus) ? body.paymentStatus : 'unpaid',
    paidAmount: body.paidAmount != null && body.paidAmount !== '' ? Number(body.paidAmount) : null,
    invoiceTotal: body.invoiceTotal != null && body.invoiceTotal !== '' ? Number(body.invoiceTotal) : null,
    incoterm: s(body.incoterm, 40),
    paymentTerms: s(body.paymentTerms, 120),
    timeline: [{ at: now, status: body.status || 'ordered', note: 'Created', by }],
    createdBy: by,
    createdAt: now,
    updatedAt: now,
    lines,
  };
  if (!pool) {
    memShipments.set(ship.id, ship);
    return ship;
  }
  await q(
    `INSERT INTO inbound_shipments (id, status, origin, reference, carrier, tracking, eta, notes, timeline, created_by, created_at, updated_at, payment_status, paid_amount, invoice_total, incoterm, payment_terms)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$11,$12,$13,$14,$15,$16)`,
    [ship.id, ship.status, ship.origin, ship.reference, ship.carrier, ship.tracking, ship.eta, ship.notes, JSON.stringify(ship.timeline), by, now, ship.paymentStatus, ship.paidAmount, ship.invoiceTotal, ship.incoterm, ship.paymentTerms]
  );
  for (const l of lines) await insertLine(ship.id, l);
  return ship;
}

async function insertLine(shipmentId, l) {
  await q(
    `INSERT INTO inbound_lines (id, shipment_id, variant_id, sku, title, expected, received, damaged, bins, shopify_synced, sync_error, received_at, received_by,
       unit_cost, currency, made_in, hs_code, cartons, net_kg, gross_kg, cbm, stock_key)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22)`,
    [l.id, shipmentId, l.variantId, l.sku, l.title, l.expected, l.received, l.damaged, JSON.stringify(l.bins), l.shopifySynced, l.syncError, l.receivedAt, l.receivedBy,
      l.unitCost ?? null, l.currency ?? null, l.madeIn ?? null, l.hsCode ?? null, l.cartons ?? null, l.netKg ?? null, l.grossKg ?? null, l.cbm ?? null, l.stockKey ?? null]
  );
}

function rowToShipment(r, lines) {
  return {
    id: r.id,
    status: r.status,
    origin: r.origin,
    reference: r.reference,
    carrier: r.carrier,
    tracking: r.tracking,
    eta: r.eta instanceof Date ? r.eta.toISOString().slice(0, 10) : r.eta,
    notes: r.notes,
    paymentStatus: r.payment_status || 'unpaid',
    paidAmount: r.paid_amount != null ? Number(r.paid_amount) : null,
    invoiceTotal: r.invoice_total != null ? Number(r.invoice_total) : null,
    incoterm: r.incoterm || null,
    paymentTerms: r.payment_terms || null,
    timeline: r.timeline || [],
    createdBy: r.created_by,
    createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : r.created_at,
    updatedAt: r.updated_at instanceof Date ? r.updated_at.toISOString() : r.updated_at,
    lines: (lines || []).map((l) => ({
      id: l.id,
      variantId: l.variant_id,
      sku: l.sku,
      title: l.title,
      expected: l.expected,
      received: l.received,
      damaged: l.damaged,
      bins: l.bins || [],
      shopifySynced: l.shopify_synced,
      syncError: l.sync_error,
      stockKey: l.stock_key || null,
      receivedAt: l.received_at instanceof Date ? l.received_at.toISOString() : l.received_at,
      receivedBy: l.received_by,
      unitCost: num(l.unit_cost),
      currency: l.currency || null,
      madeIn: l.made_in || null,
      hsCode: l.hs_code || null,
      cartons: num(l.cartons),
      netKg: num(l.net_kg),
      grossKg: num(l.gross_kg),
      cbm: num(l.cbm),
    })),
  };
}

export async function listShipments() {
  if (!pool) {
    return [...memShipments.values()].sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  }
  const { rows } = await q('SELECT * FROM inbound_shipments ORDER BY created_at DESC LIMIT 300');
  const { rows: lineRows } = await q(
    'SELECT * FROM inbound_lines WHERE shipment_id = ANY($1::text[])',
    [rows.map((r) => r.id)]
  );
  const byShip = new Map();
  for (const l of lineRows) {
    if (!byShip.has(l.shipment_id)) byShip.set(l.shipment_id, []);
    byShip.get(l.shipment_id).push(l);
  }
  return rows.map((r) => rowToShipment(r, byShip.get(r.id)));
}

export async function getShipment(id) {
  if (!pool) return memShipments.get(id) || null;
  const { rows } = await q('SELECT * FROM inbound_shipments WHERE id = $1', [id]);
  if (!rows[0]) return null;
  const { rows: lines } = await q('SELECT * FROM inbound_lines WHERE shipment_id = $1', [id]);
  return rowToShipment(rows[0], lines);
}

// Work on one shipment runs one step at a time. Saving a count and saving the editor both read
// the shipment, then write it; interleaved, the second write would undo the first, and a line
// that lost its "received" mark could be added to stock again.
const queues = new Map(); // shipment id -> tail of its queue
function oneAtATime(id, fn) {
  const run = (queues.get(id) || Promise.resolve()).then(fn);
  const tail = run.catch(() => {});
  queues.set(id, tail);
  tail.then(() => { if (queues.get(id) === tail) queues.delete(id); });
  return run;
}

// Update header fields / status (+timeline entry) / replace lines.
export function updateShipment(id, by, body = {}) {
  return oneAtATime(id, () => applyUpdate(id, by, body));
}

async function applyUpdate(id, by, body) {
  const ship = await getShipment(id);
  if (!ship) return null;
  const now = new Date().toISOString();
  const next = { ...ship };
  for (const k of ['origin', 'reference', 'carrier', 'tracking', 'notes', 'incoterm', 'paymentTerms']) {
    if (body[k] !== undefined) next[k] = s(body[k], k === 'notes' ? 2000 : 300);
  }
  if (body.eta !== undefined) next.eta = body.eta ? s(body.eta, 10) : null;
  if (body.paymentStatus !== undefined && ['unpaid', 'deposit_paid', 'paid'].includes(body.paymentStatus)) {
    if (body.paymentStatus !== ship.paymentStatus) {
      next.timeline = [
        ...(next.timeline || ship.timeline),
        { at: now, status: ship.status, note: `Payment: ${body.paymentStatus.replace('_', ' ')}`, by },
      ];
    }
    next.paymentStatus = body.paymentStatus;
  }
  if (body.paidAmount !== undefined)
    next.paidAmount = body.paidAmount === '' || body.paidAmount == null ? null : Number(body.paidAmount);
  if (body.invoiceTotal !== undefined)
    next.invoiceTotal = body.invoiceTotal === '' || body.invoiceTotal == null ? null : Number(body.invoiceTotal);
  if (body.status && SHIPMENT_STATUSES.includes(body.status) && body.status !== ship.status) {
    next.status = body.status;
    next.timeline = [
      ...(next.timeline || ship.timeline),
      { at: now, status: body.status, note: s(body.statusNote, 500) || null, by },
    ];
  } else if (body.statusNote) {
    next.timeline = [
      ...(next.timeline || ship.timeline),
      { at: now, status: ship.status, note: s(body.statusNote, 500), by },
    ];
  }
  if (body.lines !== undefined) {
    next.lines = (await resolveLines(sanitizeLines(body.lines))).map((l) => {
      // keep receive state from the existing line with the same id
      const prev = ship.lines.find((x) => x.id === l.id);
      // The editor sends back sku / title / expected; keep what supplier documents supplied.
      for (const k of ['unitCost', 'currency', 'madeIn', 'hsCode', 'cartons', 'netKg', 'grossKg', 'cbm']) {
        if (l[k] == null && prev?.[k] != null) l[k] = prev[k];
      }
      if (prev?.receivedAt) {
        l.received = prev.received;
        l.damaged = prev.damaged;
        l.bins = prev.bins;
        l.shopifySynced = prev.shopifySynced;
        l.syncError = prev.syncError;
        l.stockKey = prev.stockKey;
        l.receivedAt = prev.receivedAt;
        l.receivedBy = prev.receivedBy;
      }
      return l;
    });
  }
  next.updatedAt = now;

  if (!pool) {
    memShipments.set(id, next);
    return next;
  }
  await q(
    `UPDATE inbound_shipments SET status=$2, origin=$3, reference=$4, carrier=$5, tracking=$6, eta=$7, notes=$8, timeline=$9, updated_at=$10, payment_status=$11, paid_amount=$12, invoice_total=$13, incoterm=$14, payment_terms=$15 WHERE id=$1`,
    [id, next.status, next.origin, next.reference, next.carrier, next.tracking, next.eta, next.notes, JSON.stringify(next.timeline), now, next.paymentStatus || 'unpaid', next.paidAmount ?? null, next.invoiceTotal ?? null, next.incoterm ?? null, next.paymentTerms ?? null]
  );
  if (body.lines !== undefined) {
    await q('DELETE FROM inbound_lines WHERE shipment_id = $1', [id]);
    for (const l of next.lines) await insertLine(id, l);
  }
  return next;
}

// ---- QA receive: counted / damaged / binned, then push good units to Shopify ----

const VARIANT_INV_ITEM = `query($id: ID!) {
  productVariant(id: $id) { id product { id } inventoryItem { id } }
}`;

// The key makes the write safe to repeat: Shopify applies one key once, and answers a repeat with
// the first result. Required for this mutation from API 2026-04.
const ADJUST = `mutation($input: InventoryAdjustQuantitiesInput!, $key: String!) {
  inventoryAdjustQuantities(input: $input) @idempotent(key: $key) {
    inventoryAdjustmentGroup { reason }
    userErrors { field message }
  }
}`;

const SET_BINS = `mutation($metafields: [MetafieldsSetInput!]!) {
  metafieldsSet(metafields: $metafields) {
    metafields { id }
    userErrors { field message }
  }
}`;

// Reflect units just added in Shopify on the sales floor right away, instead of waiting for the
// next snapshot rebuild (or an inventory webhook, when one is registered).
function noteStockAdded(variantId, delta) {
  const available = (cache.availability.get(variantId) || 0) + delta;
  cache.availability.set(variantId, available);
  for (const p of cache.products) {
    const v = p.variants.find((x) => x.id === variantId);
    if (v) v.available = available;
  }
  broadcast({ type: 'inventory', variantId, available, state: stockState(available, cache.config?.lowThreshold) });
}

// Push one received line into Shopify: +accepted units at the sellable location, and merge the
// bin codes into the product's warehouse.bin_location metafield. Returns { ok, error }.
async function pushLineToShopify(line) {
  if (!line.variantId) return { ok: false, error: 'SKU not matched to a Shopify variant' };
  const accepted = Math.max(0, (line.received ?? 0) - (line.damaged ?? 0));
  try {
    const v = await shopifyGraphQL(VARIANT_INV_ITEM, { id: line.variantId });
    const invItem = v.productVariant?.inventoryItem?.id;
    const productId = v.productVariant?.product?.id;
    if (!invItem) return { ok: false, error: 'variant has no inventory item' };

    if (accepted > 0) {
      const res = await shopifyGraphQL(ADJUST, {
        input: {
          reason: 'received',
          name: 'available',
          // changeFromQuantity null = add to whatever is there now; online orders keep moving it.
          changes: [{ inventoryItemId: invItem, locationId: cfg.sellableLocationIds[0], delta: accepted, changeFromQuantity: null }],
        },
        key: line.stockKey,
      });
      const errs = res.inventoryAdjustQuantities?.userErrors;
      // Shopify answered and refused, so nothing was added: the next try is a new request.
      // (When no answer came back we keep the key, because the units may have been added.)
      if (errs?.length) {
        line.stockKey = crypto.randomUUID();
        return { ok: false, error: errs.map((e) => e.message).join('; ') };
      }
      noteStockAdded(line.variantId, accepted);
    }

    if (productId && line.bins?.length) {
      const codes = [...new Set(line.bins.map((b) => b.bin))];
      await shopifyGraphQL(SET_BINS, {
        metafields: [
          {
            ownerId: productId,
            namespace: 'warehouse',
            key: 'bin_location',
            type: 'list.single_line_text_field',
            value: JSON.stringify(codes),
          },
        ],
      }).catch(() => {}); // bins are best-effort; stock adjustment is the critical write
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err?.message || err).slice(0, 300) };
  }
}

const whole = (v) => (typeof v === 'number' || (typeof v === 'string' && v.trim() !== '') ? Number(v) : NaN);

// Check one submitted count against its line. Throws with a message for the person counting.
function readCount(line, u) {
  const received = whole(u.received);
  if (!Number.isInteger(received) || received < 0) throw new Error(`Enter the counted quantity for ${line.sku}`);
  const damaged = u.damaged == null || u.damaged === '' ? 0 : whole(u.damaged);
  if (!Number.isInteger(damaged) || damaged < 0) throw new Error(`Damaged must be a whole number for ${line.sku}`);
  if (damaged > received) throw new Error(`Damaged is more than counted for ${line.sku}`);
  // Far more than expected usually means single pieces were counted for something sold as a set.
  if (line.expected > 0 && received > line.expected * 1.5 && u.confirmOver !== true) {
    const err = new Error(`${line.sku}: counted ${received}, expected ${line.expected}. Count sets as 1, then confirm if it is right.`);
    err.code = 'OVER_COUNT';
    throw err;
  }
  const bins = Array.isArray(u.bins)
    ? u.bins.map((b) => ({ bin: s(b?.bin, 24)?.trim().toUpperCase() || null, qty: Math.max(0, Math.floor(Number(b?.qty) || 0)) })).filter((b) => b.bin)
    : line.bins;
  return { received, damaged, bins };
}

// Save counts: body.lines = [{ id, received, damaged, bins, confirmOver }]. Each line is counted
// once. The count is claimed in the database BEFORE Shopify is called, so a second tap, a second
// phone or a retry finds it taken and adds nothing. Returns the shipment, plus `skipped` = ids of
// lines someone had already counted.
export function receiveShipment(id, by, body = {}) {
  return oneAtATime(id, () => applyReceive(id, by, body));
}

async function applyReceive(id, by, body) {
  const ship = await getShipment(id);
  if (!ship) return null;
  if (ship.status === 'received') throw new Error('This shipment is already received, so nothing was added to stock');
  if (ship.status === 'cancelled') throw new Error('This shipment is cancelled');
  const updates = new Map((body.lines || []).map((l) => [l.id, l]));
  const asked = ship.lines.filter((l) => updates.has(l.id));
  if (!asked.length) throw new Error('No lines to receive');

  const skipped = asked.filter((l) => l.receivedAt).map((l) => l.id);
  // Check every count first, so one bad number saves nothing.
  const todo = asked.filter((l) => !l.receivedAt).map((line) => ({ line, count: readCount(line, updates.get(line.id)) }));
  let saved = 0;

  for (const { line, count } of todo) {
    Object.assign(line, count, { receivedAt: new Date().toISOString(), receivedBy: by, stockKey: crypto.randomUUID(), shopifySynced: false, syncError: null });
    if (pool) {
      const { rowCount } = await q(
        `UPDATE inbound_lines SET received=$2, damaged=$3, bins=$4, received_at=$5, received_by=$6, stock_key=$7, shopify_synced=false, sync_error=$8
         WHERE id=$1 AND received_at IS NULL`,
        [line.id, line.received, line.damaged, JSON.stringify(line.bins), line.receivedAt, by, line.stockKey, 'Not confirmed by Shopify yet']
      );
      if (!rowCount) {
        skipped.push(line.id);
        continue;
      }
    }
    saved += 1;
    await syncLine(line);
  }
  if (!saved) return { ...(await getShipment(id)), skipped };

  const now = new Date().toISOString();
  ship.status = ship.lines.every((l) => l.receivedAt) ? 'received' : 'receiving';
  ship.timeline = [...ship.timeline, { at: now, status: ship.status, note: `Received ${saved} line(s)`, by }];
  ship.updatedAt = now;
  if (pool) {
    await q(`UPDATE inbound_shipments SET status=$2, timeline=$3, updated_at=$4 WHERE id=$1`, [id, ship.status, JSON.stringify(ship.timeline), now]);
    return { ...(await getShipment(id)), skipped };
  }
  memShipments.set(id, ship);
  return { ...ship, skipped };
}

// Send one counted line to Shopify and record how it went.
async function syncLine(line) {
  const push = await pushLineToShopify(line);
  line.shopifySynced = push.ok;
  line.syncError = push.ok ? null : push.error;
  if (pool) {
    await q('UPDATE inbound_lines SET variant_id=$2, title=$3, shopify_synced=$4, sync_error=$5, stock_key=$6 WHERE id=$1', [
      line.id, line.variantId, line.title, line.shopifySynced, line.syncError, line.stockKey,
    ]);
  }
  return push.ok;
}

// Retry the Shopify write for lines that were counted in but never reached Shopify (unmatched
// SKU at the time, a missing scope, a network error). Unmatched SKUs are re-resolved first.
// Only lines with shopifySynced=false are touched, so a line is never added to stock twice.
export function resyncShipment(id, by) {
  return oneAtATime(id, () => applyResync(id, by));
}

async function applyResync(id, by) {
  const ship = await getShipment(id);
  if (!ship) return null;
  const pending = ship.lines.filter((l) => l.receivedAt && !l.shopifySynced);
  if (!pending.length) return { shipment: ship, synced: 0, failed: 0 };
  await resolveLines(pending.filter((l) => !l.variantId));
  let synced = 0;
  for (const line of pending) {
    line.stockKey = line.stockKey || crypto.randomUUID(); // counted before keys were stored
    if (await syncLine(line)) synced += 1;
  }
  const now = new Date().toISOString();
  ship.timeline = [
    ...ship.timeline,
    { at: now, status: ship.status, note: `Shopify sync retried: ${synced} of ${pending.length} line(s) synced`, by },
  ];
  ship.updatedAt = now;
  if (pool) await q('UPDATE inbound_shipments SET timeline=$2, updated_at=$3 WHERE id=$1', [id, JSON.stringify(ship.timeline), now]);
  else memShipments.set(id, ship);
  return { shipment: ship, synced, failed: pending.length - synced };
}

// ---- Reference matching (WhatsApp-agent surface) ----
// Shipment refs appear in many shapes across supplier docs: "131/2026", "PKLIST_131_2026",
// "ORD 131-2026", "Orders 113/2026" buried in notes. Extract canonical number/year pairs plus
// the raw token so container/tracking codes still match by substring.

export function refTokens(str) {
  const out = new Set();
  const up = String(str || '').toUpperCase();
  if (!up.trim()) return out;
  for (const m of up.matchAll(/(\d{1,4})\s*[/\-_. ]\s*(20\d{2})/g)) {
    out.add(`${Number(m[1])}/${m[2]}`);
  }
  return out;
}

// Find shipments a query (ref / container / tracking number) plausibly belongs to.
// Returns [{ shipment, matchedOn: ['reference'|'tracking'|'notes'] }], strongest first.
export async function findShipmentMatches(query) {
  const raw = String(query || '').trim().toUpperCase();
  if (!raw) return [];
  const qTokens = refTokens(raw);
  const matches = [];
  for (const ship of await listShipments()) {
    if (ship.status === 'cancelled') continue;
    const matchedOn = [];
    const shipTokens = refTokens(ship.reference);
    if ([...qTokens].some((t) => shipTokens.has(t))) matchedOn.push('reference');
    else if (ship.reference && raw.length >= 3 && ship.reference.toUpperCase().includes(raw)) matchedOn.push('reference');
    if (ship.tracking && raw.length >= 4 && ship.tracking.toUpperCase().includes(raw)) matchedOn.push('tracking');
    const noteTokens = refTokens(ship.notes);
    if ([...qTokens].some((t) => noteTokens.has(t))) matchedOn.push('notes');
    if (matchedOn.length) matches.push({ shipment: ship, matchedOn });
  }
  // reference hits outrank tracking outrank notes; then most recently updated first
  const rank = (m) => (m.matchedOn.includes('reference') ? 0 : m.matchedOn.includes('tracking') ? 1 : 2);
  matches.sort((a, b) => rank(a) - rank(b) || (a.shipment.updatedAt < b.shipment.updatedAt ? 1 : -1));
  return matches;
}

// "ORD-981", "ord 981" and "Ord_981" are the same reference.
const refKey = (str) => String(str || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

// Duplicate guard for agent-created shipments: same canonical reference on any live shipment.
export async function findDuplicateByReference(reference) {
  const tokens = refTokens(reference);
  const raw = String(reference || '').trim().toUpperCase();
  if (!raw) return null;
  for (const ship of await listShipments()) {
    if (ship.status === 'cancelled') continue;
    const shipTokens = refTokens(ship.reference);
    if ([...tokens].some((t) => shipTokens.has(t))) return ship;
    if (ship.reference && refKey(ship.reference) === refKey(raw)) return ship;
  }
  return null;
}

// Append an audited note to a shipment's timeline without touching anything else
// (used for document events: "Bill of Lading received via WhatsApp").
export async function appendTimelineNote(id, by, note) {
  return updateShipment(id, by, { statusNote: note });
}

// Re-run SKU resolution (cache + live Shopify) on a shipment's still-unmatched lines. For when
// a SKU was added to Shopify after the shipment was created, or the snapshot was stale on import.
// Returns { shipment, newlyMatched }. Only touches lines with no variantId (receive state safe).
export async function rematchShipment(id, by) {
  const ship = await getShipment(id);
  if (!ship) return null;
  const unmatched = ship.lines.filter((l) => !l.variantId);
  if (!unmatched.length) return { shipment: ship, newlyMatched: 0 };
  await resolveLines(unmatched); // mutates the line objects in place
  const newlyMatched = unmatched.filter((l) => l.variantId);
  if (!newlyMatched.length) return { shipment: ship, newlyMatched: 0 };

  if (!pool) {
    memShipments.set(id, ship);
  } else {
    for (const l of newlyMatched) {
      await q('UPDATE inbound_lines SET variant_id=$2, title=$3 WHERE id=$1', [l.id, l.variantId, l.title]);
    }
  }
  const now = new Date().toISOString();
  ship.timeline = [
    ...ship.timeline,
    { at: now, status: ship.status, note: `Re-matched ${newlyMatched.length} SKU(s) to Shopify`, by },
  ];
  ship.updatedAt = now;
  if (pool) {
    await q('UPDATE inbound_shipments SET timeline=$2, updated_at=$3 WHERE id=$1', [id, JSON.stringify(ship.timeline), now]);
  }
  await refreshRollup();
  return { shipment: ship, newlyMatched: newlyMatched.length };
}

// ---- Sales-floor rollup: per-variant incoming + earliest ETA from OPEN shipments ----
// The snapshot overlays this so reps see reliable BackOrder info with zero Shopify writes.

let rollupCache = { incoming: new Map(), eta: new Map(), at: 0 };

export async function refreshRollup() {
  const incoming = new Map();
  const eta = new Map();
  const ships = await listShipments().catch(() => []);
  for (const ship of ships) {
    if (!OPEN_STATUSES.includes(ship.status)) continue;
    for (const l of ship.lines) {
      if (!l.variantId || l.receivedAt) continue;
      incoming.set(l.variantId, (incoming.get(l.variantId) || 0) + l.expected);
      if (ship.eta) {
        const cur = eta.get(l.variantId);
        if (!cur || ship.eta < cur) eta.set(l.variantId, ship.eta);
      }
    }
  }
  rollupCache = { incoming, eta, at: Date.now() };
  setInboundOverlay(rollupCache); // feed the sales-floor snapshot immediately
  return rollupCache;
}

export function getRollup() {
  return rollupCache;
}
