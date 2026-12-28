import React, { useState } from 'react';
import { createPortal } from 'react-dom';
import { unitWholesalePrice, money, round2, packSize, packLabel, pieces, moqOf } from '../domain.js';
import { buildFormSections } from '../formSections.js';

// Printable documents, rendered as a full-screen PREVIEW overlay (portaled to <body>, outside
// the app shell) with an explicit Print / Save-as-PDF button. What you see in the preview is
// exactly what prints: in print media the app root is hidden and only this document renders.
// This replaces the old auto-window.print() approach, which fought the PWA's mobile layout.
//
// Two documents share the wrapper:
//   BlankFormDoc — the empty order form: cover page with fill-in blanks (like the paper form's
//                  page 1) + the full catalog with MSRP, wholesale unit price, and empty qty boxes.
//   OrderCopyDoc — a client-shareable copy of a drafted order (lines, totals, deposit terms).

// Which spreadsheet a document can also be saved as, read off the document element itself so
// every PrintDoc call site gets the button without passing anything new.
function sheetKindOf(child) {
  if (child?.type === OrderCopyDoc) return 'order';
  if (child?.type === BlankFormDoc) return 'form';
  if (child?.type === RFQDoc) return 'rfq';
  return null;
}

export function PrintDoc({ title, children, onClose }) {
  const [sheetBusy, setSheetBusy] = useState(false);
  const doc = React.Children.toArray(children)[0];
  const sheetKind = sheetKindOf(doc);
  const saveSheet = async () => {
    setSheetBusy(true);
    try {
      const { downloadSheet } = await import('../sheets.js');
      await downloadSheet(sheetKind, doc.props);
    } catch (e) {
      window.alert(`Could not build the spreadsheet: ${e?.message || e}`);
    } finally {
      setSheetBusy(false);
    }
  };
  return createPortal(
    <div className="printdoc">
      <div className="printdoc-toolbar">
        <strong>{title}</strong>
        <span style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          {sheetKind && (
            <button className="primary small" disabled={sheetBusy} onClick={saveSheet}>
              {sheetBusy ? 'Building…' : '📊 Spreadsheet'}
            </button>
          )}
          <button className="primary small" onClick={() => window.print()}>
            🖨 Print / Save as PDF
          </button>
          <button className="pd-close" onClick={onClose}>
            ✕ Close
          </button>
        </span>
      </div>
      <div className="printdoc-pages">{children}</div>
    </div>,
    document.body
  );
}

// Brand assets from bacimilanousa.com: white logo on the site's electric-blue theme color.
export const BRAND_LOGO = 'https://bacimilanousa.com/cdn/shop/files/Baci_Logo_-_White.png?height=108';

function DocHeader({ subtitle }) {
  return (
    <div className="pf-brand">
      <div className="pf-band">
        <img className="pf-logo" src={BRAND_LOGO} alt="Baci Milano" />
        <div className="pf-band-sub">{subtitle}</div>
      </div>
      <div className="pf-co">
        Baci Milano USA, LLC · 1835 E Hallandale Beach Blvd STE 834, Hallandale Beach, FL 33009
        <br />
        305.600.0099 · info@bacimilanousa.com · www.bacimilanousa.com
      </div>
    </div>
  );
}

// ---- The empty order form (cover page + catalog with blank qty boxes) ----

// Cover-page blanks mirroring the paper form's first page (company / delivery / terms blocks).
const COVER_COMPANY = ['COMPANY NAME', 'ADDRESS', 'CITY', 'STATE / ZIP', 'PHONE', 'E-MAIL', 'BUYER NAME'];
const COVER_DELIVERY = ['DELIVERY ADDRESS', 'CITY', 'STATE / ZIP', 'PHONE'];
const COVER_TERMS = ['DELIVERY DATE', 'PAYMENT', 'SALES REP', 'NOTE', ''];

function CoverBlock({ heading, labels }) {
  return (
    <div className="pf-block">
      <div className="pf-block-head">{heading}</div>
      {labels.map((label, i) => (
        <div className="pf-field" key={`${label}-${i}`}>
          <span>{label}</span>
          <span className="pf-line" />
        </div>
      ))}
    </div>
  );
}

export function BlankFormDoc({ snapshot, config }) {
  const currency = config?.currency || 'USD';
  const pct = config?.discountPct ?? 50;
  const sections = buildFormSections(snapshot?.products || [], config?.formCollections || []);
  const today = new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });

  return (
    <>
      <div className="pf-cover">
        <DocHeader subtitle="CURATED U.S. SELECTIONS · ORDER FORM" />
        <div className="pf-date">Printed {today} — wholesale pricing current as of print date</div>
        <CoverBlock heading="CUSTOMER" labels={COVER_COMPANY} />
        <CoverBlock heading="DELIVERY (if different)" labels={COVER_DELIVERY} />
        <CoverBlock heading="ORDER" labels={COVER_TERMS} />
      </div>

      {sections.map((s) => (
        <section className="pf-section" key={s.handle}>
          <div className="pf-section-head">
            <h2>{s.title}</h2>
            <span>CATALOGUE: {s.title.toUpperCase()}</span>
          </div>
          {s.groups.map((g) => (
            <div key={g.type}>
              <div className="pf-group-head">{g.type}</div>
              <table>
                <thead>
                  <tr>
                    <th className="pf-th-img" />
                    <th>Item</th>
                    <th className="pf-th-sku">SKU</th>
                    <th className="pf-th-pack">Pack / min</th>
                    <th className="pf-th-price">MSRP</th>
                    <th className="pf-th-price">Wholesale</th>
                    <th className="pf-th-qty">Qty</th>
                  </tr>
                </thead>
                <tbody>
                  {g.products.map((p) =>
                    p.variants.map((v, i) => (
                      <tr key={v.id}>
                        <td className="pf-td-img">{i === 0 && p.image ? <img src={p.image} alt="" /> : null}</td>
                        <td>
                          <div className="pf-item">
                            {p.title}
                            {v.title && v.title !== 'Default Title' ? ` — ${v.title}` : ''}
                          </div>
                          <div className="pf-type">{(p.materials || [])[0] || ''}</div>
                        </td>
                        <td className="pf-td-sku">{v.sku || '—'}</td>
                        {/* Prices below are PER UNIT, and for a set one unit is the whole set —
                            so the pack has to sit right beside them or the form reads wrong. */}
                        <td className="pf-td-pack">
                          <div className="pf-pack">{packSize(v) > 1 ? `×${packSize(v)}` : 'each'}</div>
                          {moqOf(v) > 0 && <div className="pf-moq">min {moqOf(v)}</div>}
                        </td>
                        <td className="pf-td-price pf-msrp">{money(v.retailPrice, currency)}</td>
                        <td className="pf-td-price">{money(unitWholesalePrice(v, pct), currency)}</td>
                        <td className="pf-td-qty">
                          <span className="pf-qtybox" />
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          ))}
        </section>
      ))}

      <div className="pf-foot">
        Wholesale order form — pricing per unit. <strong>Pack</strong> is what one unit contains:
        &ldquo;&times;6&rdquo; means one unit is a set of six pieces, so a quantity of 2 is 12
        pieces. <strong>Min</strong> is the minimum quantity per item. Totals, availability, and
        volume pricing are confirmed by your Baci Milano sales rep.
      </div>
    </>
  );
}

export const RFQ_TERMS = [
  '* Unit cost and total columns are to be completed by the supplier — please quote in EUR or USD, stating currency and incoterms (e.g. FOB port).',
  'Please confirm unit pricing, availability, packing (units per carton), and the earliest ship date / ETA for the quantities above. Where a pack size is shown, quantities are in those packs — please confirm it matches your cartoning.',
  'Quantities are requested amounts and become binding only upon our written purchase-order confirmation.',
  'Please reply referencing our RFQ number above.',
];

// ---- Supplier-facing order form / RFQ (from an inbound shipment draft) ----
// Baci Milano USA is the BUYER here: SKU, item, photo, quantity, and a blank unit-cost column
// for the supplier to quote. Print → Save as PDF → email to Turkey/Italy.
export function RFQDoc({ reference, origin, notes, lines, skuIndex }) {
  const today = new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });
  const rows = (lines || []).filter((l) => (l.expected || 0) > 0);
  const total = rows.reduce((n, l) => n + l.expected, 0);
  const packOf = (l) => {
    const v = skuIndex?.get((l.sku || '').toLowerCase())?.variant;
    return v ? packSize(v) : 1;
  };
  const totalPieces = rows.reduce((n, l) => n + pieces({ casePack: packOf(l) }, l.expected), 0);
  return (
    <>
      <div className="pf-copyhead">
        <DocHeader subtitle="PURCHASE ORDER — REQUEST FOR QUOTE" />
        <div className="pf-meta">
          <div>{today}</div>
          {reference && <div>Our reference: {reference}</div>}
          {origin && <div>To: {origin}</div>}
        </div>
      </div>

      <section className="pf-section">
        <table>
          <thead>
            <tr>
              <th className="pf-th-img" />
              <th>Item</th>
              <th className="pf-th-sku">SKU</th>
              <th className="pf-th-pack">Pack</th>
              <th className="pf-th-qty">Qty</th>
              <th className="pf-th-price">Unit cost*</th>
              <th className="pf-th-price">Total*</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((l) => {
              const hit = skuIndex?.get((l.sku || '').toLowerCase());
              const p = hit?.product;
              // Our case pack, stated so the supplier confirms or corrects it against their own
              // cartoning — the terms below ask them to do exactly that.
              const pack = hit?.variant ? packSize(hit.variant) : 1;
              return (
                <tr key={l.id || l.sku}>
                  <td className="pf-td-img">{p?.image ? <img src={p.image} alt="" /> : null}</td>
                  <td>
                    <div className="pf-item">{l.title || p?.title || ''}</div>
                  </td>
                  <td className="pf-td-sku">{l.sku}</td>
                  <td className="pf-td-pack">
                    <div className="pf-pack">{pack > 1 ? `×${pack}` : 'each'}</div>
                  </td>
                  <td className="pf-td-qty pf-qty-num">
                    {l.expected}
                    {pack > 1 && <div className="pf-pieces">{pieces(hit.variant, l.expected)} pcs</div>}
                  </td>
                  <td className="pf-td-price"><span className="pf-fillline">$</span></td>
                  <td className="pf-td-price"><span className="pf-fillline">$</span></td>
                </tr>
              );
            })}
          </tbody>
        </table>
        <div className="pf-meta" style={{ marginTop: 8 }}>
          <div>
            Total units requested: {total} across {rows.length} item{rows.length !== 1 ? 's' : ''}
            {totalPieces !== total && ` — ${totalPieces} pieces at the pack sizes shown`}
          </div>
        </div>
      </section>

      {notes && (
        <div className="pf-notes">
          <div className="pf-block-head">NOTES</div>
          <div>{notes}</div>
        </div>
      )}

      <div className="pf-terms">
        <div className="pf-block-head">TERMS &amp; CONDITIONS</div>
        <ul>
          {RFQ_TERMS.map((t, i) => (
            <li key={i}>{t}</li>
          ))}
        </ul>
      </div>

      <div className="pf-foot">
        Baci Milano USA, LLC · GS@BaciMilanoUSA.com · 305.600.0099 · 1835 E Hallandale Beach Blvd STE 834, Hallandale Beach, FL 33009
      </div>
    </>
  );
}

// ---- A client-shareable copy of a drafted order ----
// `order` = { lines: { ready, backorder }, customer, notes, appliedPct, result }
//   result (when submitted) = createOrders response: { ready: {name…}, backorder: {name, depositPct,
//   depositAmount, balanceAmount, customerTier…} } — server-authoritative deposit figures win.

function LinesTable({ lines, currency, showOrigin }) {
  return (
    <table>
      <thead>
        <tr>
          <th className="pf-th-img" />
          <th>Item</th>
          <th className="pf-th-sku">SKU</th>
          <th className="pf-th-qty">Qty</th>
          <th className="pf-th-price">MSRP</th>
          <th className="pf-th-price">Unit</th>
          <th className="pf-th-price">Total</th>
        </tr>
      </thead>
      <tbody>
        {lines.map((l) => (
          <tr key={l.variantId}>
            <td className="pf-td-img">{l.image ? <img src={l.image} alt="" /> : null}</td>
            <td>
              <div className="pf-item">{l.title}</div>
              {/* A quote a customer signs off on must state what a line's quantity buys: the
                  unit price beside it is the price of ONE pack, not of one piece. */}
              {packSize(l) > 1 && <div className="pf-type">{packLabel(l)}</div>}
              {showOrigin && l.origin && <div className="pf-type">Made in {l.origin}</div>}
            </td>
            <td className="pf-td-sku">{l.sku || '—'}</td>
            <td className="pf-td-qty pf-qty-num">
              {l.qty}
              {packSize(l) > 1 && <div className="pf-pieces">{pieces(l, l.qty)} pcs</div>}
            </td>
            <td className="pf-td-price pf-msrp">{l.msrp != null ? money(l.msrp, currency) : '—'}</td>
            <td className="pf-td-price">{money(l.unit, currency)}</td>
            <td className="pf-td-price">{money(round2(l.unit * l.qty), currency)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

// The quote's money, computed once for both the printed copy and the spreadsheet.
export function orderTotals(order, depositPctHint = null) {
  const { lines, appliedPct = 0, result, payInFull } = order;
  if (payInFull) depositPctHint = null; // no deposit: the whole total is due at order
  const ready = lines?.ready || [];
  const backorder = lines?.backorder || [];
  const sum = (its) => round2(its.reduce((s, i) => s + i.unit * i.qty, 0));
  const readySub = sum(ready);
  const backSub = sum(backorder);
  const subtotal = round2(readySub + backSub);
  // What the same lines sell for at MSRP — the client's resale value, shown beside what they pay.
  // A line saved before carts carried msrp has none; it is left out and the row says so.
  const allLines = [...ready, ...backorder];
  const retailTotal = round2(allLines.reduce((s, i) => s + (i.msrp != null ? i.msrp * i.qty : 0), 0));
  const retailMissing = allLines.filter((i) => i.msrp == null).length;
  const afterVolume = round2(subtotal * (1 - appliedPct / 100));
  const backAfterVolume = round2(backSub * (1 - appliedPct / 100));
  const depositPct = result?.backorder?.depositPct ?? depositPctHint;
  const depositAmount = result?.backorder?.depositAmount ?? (depositPct != null ? round2(backAfterVolume * (depositPct / 100)) : null);
  const balanceAmount = result?.backorder?.balanceAmount ?? (depositAmount != null ? round2(backAfterVolume - depositAmount) : null);
  const readyAfterVolume = round2(readySub * (1 - appliedPct / 100));
  // What the client pays NOW: everything shipping today + the deposit securing the backorder.
  const dueToday = depositAmount != null ? round2(readyAfterVolume + depositAmount) : null;
  return {
    ready, backorder, appliedPct, subtotal, retailTotal, retailMissing, afterVolume,
    readyAfterVolume, depositPct, depositAmount, balanceAmount, dueToday,
  };
}

export function OrderCopyDoc({ order, currency = 'USD', leadTime = '6–10 weeks', depositPctHint = null }) {
  // Country of origin on the invoice — available when needed, OFF by default.
  const [showOrigin, setShowOrigin] = useState(false);
  const { customer, notes, result } = order;
  const {
    ready, backorder, appliedPct, subtotal, retailTotal, retailMissing, afterVolume,
    readyAfterVolume, depositPct, depositAmount, balanceAmount, dueToday,
  } = orderTotals(order, depositPctHint);
  const today = new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });
  const submitted = !!(result?.ready || result?.backorder);

  return (
    <>
      <div className="pf-copyhead">
        <DocHeader subtitle={submitted ? 'WHOLESALE ORDER SUMMARY' : 'WHOLESALE ORDER — DRAFT'} />
        <div className="pf-meta">
          <div>{today}</div>
          {result?.ready?.name && <div>Order ref: {result.ready.name}{result.ready.payInFull ? '' : ' (ready to ship)'}</div>}
          {result?.backorder?.name && <div>Order ref: {result.backorder.name} (backorder)</div>}
          {!submitted && <div className="pf-draft-note">Pending confirmation — not yet an order</div>}
        </div>
        {(customer?.name || customer?.email || customer?.phone) && (
          <div className="pf-custblock">
            <div className="pf-block-head">PREPARED FOR</div>
            {customer.name && <div>{customer.name}</div>}
            {customer.email && <div>{customer.email}</div>}
            {customer.phone && <div>{customer.phone}</div>}
          </div>
        )}
      </div>

      <label className="doc-toggle">
        <input type="checkbox" checked={showOrigin} onChange={(e) => setShowOrigin(e.target.checked)} />
        Show country of origin on this document
      </label>

      {ready.length > 0 && (
        <section className="pf-section">
          <div className="pf-section-head">
            <h2>Ready to ship</h2>
          </div>
          <LinesTable lines={ready} currency={currency} showOrigin={showOrigin} />
        </section>
      )}

      {backorder.length > 0 && (
        <section className="pf-section">
          <div className="pf-section-head">
            <h2>{order.payInFull ? 'Pre-order' : 'Backorder'} — ships in approx. {leadTime}</h2>
          </div>
          <LinesTable lines={backorder} currency={currency} showOrigin={showOrigin} />
        </section>
      )}

      <div className="pf-totals">
        {retailTotal > 0 && (
          <div className="pf-msrp">
            <span>
              Retail Value Total (MSRP)
              {retailMissing > 0 && ` · excl. ${retailMissing} item${retailMissing !== 1 ? 's' : ''} without MSRP`}
            </span>
            <span>{money(retailTotal, currency)}</span>
          </div>
        )}
        <div>
          <span>Subtotal</span>
          <strong>{money(subtotal, currency)}</strong>
        </div>
        {appliedPct > 0 && (
          <div>
            <span>Volume discount ({appliedPct}%)</span>
            <strong>−{money(round2(subtotal - afterVolume), currency)}</strong>
          </div>
        )}
        <div className="pf-grand">
          <span>Total</span>
          <strong>{money(afterVolume, currency)}</strong>
        </div>
        {backorder.length > 0 && dueToday != null && (
          <>
            <div className="pf-due">
              <span>DUE TODAY</span>
              <strong>{money(dueToday, currency)}</strong>
            </div>
            <div className="pf-subrow">
              <span>Ready to ship</span>
              <span>{money(readyAfterVolume, currency)}</span>
            </div>
            <div className="pf-subrow">
              <span>
                Backorder deposit ({depositPct}%{result?.backorder?.customerTier ? ` · ${result.backorder.customerTier}` : ''})
              </span>
              <span>{money(depositAmount, currency)}</span>
            </div>
            <div className="pf-due2">
              <span>Due before shipment (backorder balance)</span>
              <strong>{money(balanceAmount, currency)}</strong>
            </div>
          </>
        )}
      </div>

      {notes && (
        <div className="pf-notes">
          <div className="pf-block-head">NOTES</div>
          <div>{notes}</div>
        </div>
      )}

      <div className="pf-terms">
        <div className="pf-block-head">TERMS &amp; CONDITIONS</div>
        <ul>
          {quoteTerms(leadTime, order.payInFull).map((t, i) => (
            <li key={i}>{t}</li>
          ))}
        </ul>
      </div>

      <div className="pf-foot">
        Questions or changes — your Baci Milano sales rep · 305.600.0099 · GS@BaciMilanoUSA.com ·
        Baci Milano USA, LLC · 1835 E Hallandale Beach Blvd STE 834, Hallandale Beach, FL 33009
      </div>
    </>
  );
}

// Quote terms / timelines / cost exclusions printed in the customer PDF footer. Wholesale
// boilerplate — OWNER SHOULD REVIEW the exact wording with legal/ops before relying on it.
export const quoteTerms = (leadTime, payInFull) => [
  'Prices are wholesale, quoted in U.S. dollars, and EXCLUDE freight/shipping, insurance, duties, and any applicable state or local taxes unless expressly stated on this document.',
  'This quote is valid for 7 days from the date above. All items are subject to prior sale and to availability at time of order confirmation.',
  'In-stock ("ready to ship") items typically ship within 3–5 business days of cleared payment.',
  `${payInFull ? 'Pre-order' : 'Backordered'} items typically ship in ${leadTime} from order confirmation; any ship/arrival dates shown are good-faith estimates and may change.`,
  payInFull
    ? 'Payment in full is due at order, including pre-order items. Pre-order items ship separately when they arrive, with no further payment for the goods.'
    : 'Backorder deposits are applied to the balance due at fulfillment; the remaining balance is due before the backordered goods ship.',
  'This document is a quotation, not an invoice or confirmed order, until accepted by Baci Milano USA and payment terms are met.',
];
