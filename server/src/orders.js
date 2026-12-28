// Create Shopify draft order(s) from a rep's cart. Pricing is server-authoritative (from the
// live snapshot cache): each line gets a wholesale discount; the rep's capped volume discount
// (if any) is applied at the order level. Rep identity is stamped on tags + custom attributes.
//
// A cart can mix items that are in stock now with items that aren't. Per line, we split the
// requested quantity into a "ready" portion (covered by live stock) and a "backorder" portion
// (the shortfall). By default (cfg.payInFull) both go on ONE draft order charged in full, and the
// split is kept in the order book. With PAY_IN_FULL=false they become separate drafts, the
// backorder one with a deposit.
import { shopifyGraphQL } from './shopify.js';
import { cache } from './snapshot.js';
import { round2, maxAdditionalPct } from './domain.js';
import { resolveCustomer, clientAddressToInput } from './customers.js';
import { cfg } from './config.js';
import { recordOrder } from './orderbook.js';

const clamp = (n, lo, hi) => Math.min(Math.max(n, lo), hi);

const DRAFT_ORDER_CREATE = `
mutation CreateDraft($input: DraftOrderInput!) {
  draftOrderCreate(input: $input) {
    draftOrder {
      id
      name
      invoiceUrl
      totalPriceSet { presentmentMoney { amount currencyCode } }
    }
    userErrors { field message }
  }
}`;

function findVariant(variantId) {
  for (const p of cache.products) for (const v of p.variants) if (v.id === variantId) return { ...v, productTitle: p.title };
  return null;
}

// Split each requested line by live stock into a "ready now" qty and a "backorder" (shortfall) qty.
function splitLines(lines) {
  const ready = [];
  const backorder = [];
  for (const l of lines || []) {
    const v = findVariant(l.variantId);
    if (!v) continue;
    const qty = Math.max(1, Math.floor(Number(l.quantity) || 1));
    const avail = Math.max(0, Math.floor(Number(v.available) || 0));
    const readyQty = Math.min(avail, qty);
    const backorderQty = qty - readyQty;
    if (readyQty > 0) ready.push({ v, qty: readyQty });
    if (backorderQty > 0) backorder.push({ v, qty: backorderQty });
  }
  return { ready, backorder };
}

// Ready + backorder entries as one entry per variant, in-stock items first.
function mergeLines(ready, backorder) {
  const out = new Map();
  for (const { v, qty } of [...ready, ...backorder]) out.set(v.id, { v, qty: (out.get(v.id)?.qty || 0) + qty });
  return [...out.values()];
}

// Price a set of {v, qty} entries at wholesale (override or global %). Returns Shopify line
// items (with the per-line wholesale discount applied) plus the wholesale subtotal.
function priceLines(entries, discountPct) {
  let subtotal = 0;
  const unitPrices = new Map(); // variantId -> wholesale unit price
  const lineItems = entries.map(({ v, qty }) => {
    const retail = Number(v.retailPrice) || 0;
    const hasOverride = v.wholesaleOverride != null && v.wholesaleOverride !== '';
    const unit = hasOverride ? Number(v.wholesaleOverride) : round2(retail * (1 - discountPct / 100));
    subtotal += unit * qty;
    const discPct = retail > 0 ? clamp(round2((1 - unit / retail) * 100), 0, 100) : 0;
    unitPrices.set(v.id, unit);
    return {
      variantId: v.id,
      quantity: qty,
      appliedDiscount: { valueType: 'PERCENTAGE', value: discPct, title: 'Wholesale' },
    };
  });
  return { lineItems, subtotal: round2(subtotal), unitPrices };
}

async function submitDraftOrder({ lineItems, tags, customAttributes, note, customerId, customer, volumeDiscountPct, reserveUntil, shippingAddress }) {
  const input = { lineItems, note: note || '', tags, customAttributes };
  if (reserveUntil) input.reserveInventoryUntil = reserveUntil;
  if (customer?.phone) input.phone = String(customer.phone).trim();
  if (customerId) input.purchasingEntity = { customerId };
  else if (customer?.email) input.email = String(customer.email).trim();
  // Carry the ship-to onto the draft so the office can invoice / take payment / estimate shipping
  // WITHOUT re-typing the address. Shopify does NOT auto-copy the customer's address to a draft,
  // so we set it explicitly; if we have no address but do have a customer, let Shopify pull their
  // saved default. Billing mirrors shipping (B2B: same address unless the office changes it).
  if (shippingAddress) {
    input.shippingAddress = shippingAddress;
    input.billingAddress = shippingAddress;
  } else if (customerId) {
    input.useCustomerDefaultAddress = true;
  }
  if (volumeDiscountPct > 0) {
    input.appliedDiscount = { valueType: 'PERCENTAGE', value: round2(volumeDiscountPct), title: `Volume ${volumeDiscountPct}%` };
  }
  const data = await shopifyGraphQL(DRAFT_ORDER_CREATE, { input });
  const r = data.draftOrderCreate;
  if (r.userErrors?.length) throw new Error(r.userErrors.map((e) => e.message).join('; '));
  return {
    name: r.draftOrder.name,
    id: r.draftOrder.id,
    invoiceUrl: r.draftOrder.invoiceUrl,
    total: r.draftOrder.totalPriceSet?.presentmentMoney?.amount,
  };
}

const DRAFT_ORDER_UPDATE = `
mutation UpdateDraft($id: ID!, $input: DraftOrderInput!) {
  draftOrderUpdate(id: $id, input: $input) {
    draftOrder { id name totalPriceSet { presentmentMoney { amount currencyCode } } }
    userErrors { field message }
  }
}`;

export async function updateDraftOrder(id, input) {
  const data = await shopifyGraphQL(DRAFT_ORDER_UPDATE, { id, input });
  const r = data.draftOrderUpdate;
  if (r.userErrors?.length) throw new Error(r.userErrors.map((e) => e.message).join('; '));
  return { id: r.draftOrder.id, name: r.draftOrder.name, total: r.draftOrder.totalPriceSet?.presentmentMoney?.amount };
}

const draftStatusQuery = (withOrder) => `
query DraftStatus${withOrder ? 'WithOrder' : ''}($ids: [ID!]!) {
  nodes(ids: $ids) { ... on DraftOrder { id status completedAt${withOrder ? ' order { id name displayFinancialStatus displayFulfillmentStatus }' : ''} } }
}`;

// Status of draft orders by id: Map id -> { status: OPEN | INVOICE_SENT | COMPLETED,
// completedAt, order: { id, name, financialStatus } | null, verified }.
// `verified` = the payment status of the resulting order could be read (needs the read_orders
// scope). Without that scope the query is retried without the order, and verified is false.
export async function draftOrderStatuses(ids) {
  const out = new Map();
  let withOrder = true;
  for (let i = 0; i < ids.length; i += 50) {
    const chunk = ids.slice(i, i + 50);
    let data;
    try {
      data = await shopifyGraphQL(draftStatusQuery(withOrder), { ids: chunk });
    } catch (err) {
      if (!withOrder) throw err;
      withOrder = false; // most likely read_orders is not granted yet
      data = await shopifyGraphQL(draftStatusQuery(false), { ids: chunk });
    }
    for (const n of data.nodes || []) {
      if (!n?.id) continue;
      out.set(n.id, {
        status: n.status,
        completedAt: n.completedAt,
        order: n.order
          ? { id: n.order.id, name: n.order.name, financialStatus: n.order.displayFinancialStatus, fulfillmentStatus: n.order.displayFulfillmentStatus }
          : null,
        verified: withOrder,
      });
    }
  }
  return out;
}

// `opts.pendingId` links the recorded order to the form submission it came from.
export async function createOrders(rep, body = {}, opts = {}) {
  const { lines, customer = {}, notes, repDiscountPct, cardOnFile } = body;
  const discountPct = cache.config?.discountPct ?? 50;

  const { ready, backorder } = splitLines(lines);
  if (ready.length === 0 && backorder.length === 0) throw new Error('No valid line items');

  const { lineItems: readyItems, subtotal: readySubtotal, unitPrices: readyPrices } = priceLines(ready, discountPct);
  const { lineItems: backItems, subtotal: backSubtotal, unitPrices: backPrices } = priceLines(backorder, discountPct);
  const totalSubtotal = round2(readySubtotal + backSubtotal);

  // Resolve the customer once (shared across both draft orders); tags come back fresh from
  // Shopify, never from the client, so the deposit tier can't be spoofed by the rep. Also pull
  // the customer's default ship-to so the draft carries it (Shopify-normalized codes; safe to send).
  const { customerId, isRepeat, address: defaultAddress } = await resolveCustomer(customer.id || customer.email ? customer : null);
  // Prefer the Shopify-normalized default; fall back to the address the rep just entered on the cart.
  const shipAddress = defaultAddress || clientAddressToInput(customer.address);
  const tiers = cache.config?.depositPct || { new_customer: 40, repeat_customer: 30 };
  const depositPct = isRepeat ? Number(tiers.repeat_customer) : Number(tiers.new_customer);

  // The volume-discount ladder is one deal-size negotiation lever; compute the cap off the
  // COMBINED subtotal (ready + backorder) so splitting into two orders can't change the tier,
  // then apply the same rep-chosen % to each resulting order's own subtotal.
  const cap = maxAdditionalPct(totalSubtotal, cache.config?.tiers || []);
  const applied = clamp(Number(repDiscountPct) || 0, 0, cap);

  const repName = rep?.name || rep?.email || 'unknown';
  const baseTags = ['b2b-app', `rep:${repName}`];
  // The rep confirmed there's no ship-to (booth floor: never block the sale). Flag the draft so
  // the office can filter `tag:needs-address` in Shopify and chase it before invoicing/shipping.
  // Online-only customers are exempt — no physical store is expected.
  const missingAddress = !shipAddress && !customer.onlineOnly;
  if (missingAddress) baseTags.push('needs-address');
  // Card-on-file is collected at POS (captain saves the card via the reader) — the app only flags
  // it on the draft so the captain knows to do it at checkout. No card data ever touches the app.
  if (cardOnFile) baseTags.push('card-on-file');
  const baseAttrs = [
    { key: 'Sales rep', value: repName },
    { key: 'Rep email', value: rep?.email || '' },
  ];
  if (customer.name) baseAttrs.push({ key: 'Customer', value: String(customer.name) });
  if (customer.phone) baseAttrs.push({ key: 'Phone', value: String(customer.phone) });
  if (missingAddress) baseAttrs.push({ key: 'Needs address', value: 'Rep confirmed no ship-to at order time — collect before invoicing/shipping' });
  if (cardOnFile) baseAttrs.push({ key: 'Card on file', value: 'Save card at register (POS)' });

  const result = { ready: null, backorder: null };
  // Oversell guard: hold the draft's units so other reps / the online store can't sell them while
  // payment is being collected. Expires automatically if never completed.
  const reserveUntil =
    cfg.reserveHours > 0 ? new Date(Date.now() + cfg.reserveHours * 3600 * 1000).toISOString() : null;

  if (cfg.payInFull) {
    // One line per item (in-stock + pre-order units together), one draft, one payment.
    // The hold also covers the pre-order units: without it Shopify's payment page tells the buyer
    // they are sold out and drops them from the order (checked on the live store 2026-12-27).
    const later = backorder.map(({ v, qty }) => `${v.sku || v.productTitle} x${qty}`);
    const laterUnits = backorder.reduce((n, { qty }) => n + qty, 0);
    const laterNote = later.length
      ? `One payment covers the whole order. Ships later, not in stock when ordered (${laterUnits} unit${laterUnits === 1 ? '' : 's'}): ${later.join(', ')}.`
      : '';
    result.ready = await submitDraftOrder({
      lineItems: priceLines(mergeLines(ready, backorder), discountPct).lineItems,
      tags: [...baseTags, 'pay-in-full', later.length ? 'has-preorder' : 'ready-to-ship'],
      customAttributes: later.length ? [...baseAttrs, { key: 'Ships later', value: `${laterUnits} unit${laterUnits === 1 ? '' : 's'}` }] : baseAttrs,
      note: [notes, laterNote].filter(Boolean).join('\n\n'),
      customerId,
      customer,
      volumeDiscountPct: applied,
      reserveUntil,
      shippingAddress: shipAddress,
    });
    result.ready.payInFull = true;
    result.ready.laterUnits = laterUnits;
  }

  if (!cfg.payInFull && readyItems.length) {
    result.ready = await submitDraftOrder({
      lineItems: readyItems,
      tags: [...baseTags, 'ready-to-ship'],
      customAttributes: baseAttrs,
      note: notes || '',
      customerId,
      customer,
      volumeDiscountPct: applied,
      reserveUntil,
      shippingAddress: shipAddress,
    });
  }

  if (!cfg.payInFull && backItems.length) {
    const backAfterVolume = round2(backSubtotal * (1 - applied / 100));
    const depositAmount = round2(backAfterVolume * (depositPct / 100));
    const balanceAmount = round2(backAfterVolume - depositAmount);
    const tierLabel = isRepeat ? 'Repeat (B2B-tagged)' : 'New customer';
    const depositNote =
      `BACKORDER — do not fulfill until stock arrives. ` +
      `Deposit required: ${depositPct}% ($${depositAmount.toFixed(2)}) due now (${tierLabel}); ` +
      `balance $${balanceAmount.toFixed(2)} due when items ship.`;

    const invoiceDeposit = cfg.depositInvoices && depositAmount > 0;
    const backTags = [...baseTags, 'backorder', 'deposit-required', `deposit-pct:${depositPct}`];
    // 'deposit-invoiced' tells the checkout queue the money to collect now is on the separate
    // deposit draft, not on this one.
    if (invoiceDeposit) backTags.push('deposit-invoiced');
    result.backorder = await submitDraftOrder({
      lineItems: backItems,
      tags: backTags,
      customAttributes: [
        ...baseAttrs,
        { key: 'Customer tier', value: tierLabel },
        { key: 'Deposit required', value: `${depositPct}% ($${depositAmount.toFixed(2)})` },
        { key: 'Balance due at fulfillment', value: `$${balanceAmount.toFixed(2)}` },
      ],
      note: notes ? `${notes}\n\n${depositNote}` : depositNote,
      customerId,
      customer,
      volumeDiscountPct: applied,
      shippingAddress: shipAddress,
    });
    result.backorder.depositPct = depositPct;
    result.backorder.depositAmount = depositAmount;
    result.backorder.balanceAmount = balanceAmount;
    result.backorder.customerTier = tierLabel;
    result.backorder.subtotal = backSubtotal;
    result.backorder.tags = backTags;

    if (invoiceDeposit) {
      // The deposit is its own draft order with one custom line, paid now. The goods stay on
      // the backorder draft, which is credited with the deposit when the balance is prepared.
      try {
        result.deposit = await submitDraftOrder({
          lineItems: [
            {
              title: `Deposit ${depositPct}% — backorder ${result.backorder.name}`,
              originalUnitPrice: depositAmount,
              quantity: 1,
              taxable: false,
              requiresShipping: false,
            },
          ],
          tags: [...baseTags, 'deposit-invoice'],
          customAttributes: [
            ...baseAttrs,
            { key: 'Deposit for', value: result.backorder.name },
            { key: 'Customer tier', value: tierLabel },
          ],
          note: `Deposit for backorder ${result.backorder.name}. Balance $${balanceAmount.toFixed(2)} is invoiced when the goods arrive.`,
          customerId,
          customer,
          volumeDiscountPct: 0,
          shippingAddress: shipAddress,
        });
        result.deposit.amount = depositAmount;
        result.deposit.pct = depositPct;
        result.deposit.status = 'open';
      } catch (err) {
        // No deposit draft: put the backorder draft back to the single-draft flow so the
        // checkout queue still shows the deposit to collect on it.
        console.error('[orders] deposit draft failed for', result.backorder.name, err);
        result.deposit = null;
        result.backorder.tags = backTags.filter((t) => t !== 'deposit-invoiced');
        await updateDraftOrder(result.backorder.id, { tags: result.backorder.tags }).catch((e) =>
          console.error('[orders] could not untag', result.backorder.name, e)
        );
      }
    }
  }

  // Record the order and reserve where each unit comes from. The drafts already exist in
  // Shopify at this point, so a failure here must never fail the sale: log it and carry on.
  try {
    const byVariant = new Map();
    const entry = (v) => {
      if (!byVariant.has(v.id)) {
        byVariant.set(v.id, {
          variantId: v.id,
          sku: v.sku,
          title: [v.productTitle, v.title !== 'Default Title' ? v.title : null].filter(Boolean).join(' — '),
          unitPrice: readyPrices.get(v.id) ?? backPrices.get(v.id) ?? null,
          readyQty: 0,
          backorderQty: 0,
        });
      }
      return byVariant.get(v.id);
    };
    for (const { v, qty } of ready) entry(v).readyQty += qty;
    for (const { v, qty } of backorder) entry(v).backorderQty += qty;
    result.orderId = await recordOrder({
      rep,
      customer: { id: customerId || null, name: customer.name || null, email: customer.email || null, phone: customer.phone || null, isRepeat: !!isRepeat },
      entries: [...byVariant.values()],
      result: { ready: result.ready, backorder: result.backorder, deposit: result.deposit || null },
      pendingId: opts.pendingId,
      notes,
      volumeDiscountPct: applied,
      subtotal: totalSubtotal,
    });
  } catch (err) {
    console.error('[orderbook] could not record order', result.ready?.name, result.backorder?.name, err);
  }

  return result;
}
