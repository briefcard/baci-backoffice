import React, { useEffect, useMemo, useState } from 'react';
import { cart, useCart } from '../cart.js';
import { money, maxAdditionalPct, round2, splitByAvailability, packSize, packLabel, pieces, moqOf, belowMinimum } from '../domain.js';
import { api } from '../api.js';
import { CustomerPicker } from './CustomerPicker.jsx';
import { PrintDoc, OrderCopyDoc } from './PrintDocs.jsx';
import { PayCode, canShowPayCode } from './PayCode.jsx';

const sum = (its) => its.reduce((s, i) => s + i.unit * i.qty, 0);

const fmtEta = (iso) =>
  new Date(`${iso}T12:00:00`).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });

// Also used to review a customer-submitted order form: `pendingId` switches the submit to the
// pending-confirm endpoint (which closes out the pool entry), with the buyer's info prefilled.
export function Cart({ config, availability, onClose, onFinished, onDiscard, pendingId, pendingIntent, initialCustomer, initialNotes }) {
  // A quote request arrives with no pricing seen by the customer — same review drawer, but the
  // rep is pricing an interest list rather than checking someone's own order back to them.
  const isQuote = pendingIntent === 'quote';
  const items = useCart();
  const currency = config?.currency || 'USD';
  const tiers = config?.tiers || [];
  const payInFull = !!config?.payInFull; // one order, one payment, pre-order items included
  const depositTiers = config?.depositPct || { new_customer: 40, repeat_customer: 30 };

  const { ready, backorder } = useMemo(() => splitByAvailability(items, availability), [items, availability]);

  const short = belowMinimum(items);
  const readySubtotal = round2(sum(ready));
  const backorderSubtotal = round2(sum(backorder));
  const combinedSubtotal = round2(readySubtotal + backorderSubtotal);
  const cap = maxAdditionalPct(combinedSubtotal, tiers);

  const [customer, setCustomer] = useState(initialCustomer || null);
  const [notes, setNotes] = useState(initialNotes || '');
  const [disc, setDisc] = useState(0);
  const [cardOnFile, setCardOnFile] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  // Availability beyond Miami stock for the cart's lines (free incoming by shipment, or none).
  const [avail, setAvail] = useState(null);
  const [availLead, setAvailLead] = useState('');
  const availKey = items.map((i) => `${i.variantId}:${i.qty}`).join(',');
  useEffect(() => {
    if (!backorder.length) {
      setAvail(null);
      return undefined;
    }
    let live = true;
    const t = setTimeout(async () => {
      try {
        const res = await api.orderAvailability(items.map((i) => ({ variantId: i.variantId, quantity: i.qty })));
        if (!live) return;
        setAvail(new Map(res.lines.map((l) => [l.variantId, l])));
        setAvailLead(res.leadTime || '');
      } catch {
        if (live) setAvail(null); // offline: the cart still works, just without this detail
      }
    }, 350);
    return () => {
      live = false;
      clearTimeout(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [availKey, backorder.length]);
  const [done, setDone] = useState(null);
  const [doneCtx, setDoneCtx] = useState(null); // snapshot of the order for the printable copy
  const [showPrint, setShowPrint] = useState(false);
  const [showCode, setShowCode] = useState(false);
  const [showQuote, setShowQuote] = useState(false); // pre-confirm quote PDF (client adjustments)
  const [askNoAddress, setAskNoAddress] = useState(false); // ship-to confirmation gate

  // Ship-to check. A missing address doesn't BLOCK the order (a rep on a booth floor has to be
  // able to take it), but the rep has to knowingly confirm it — otherwise the office discovers it
  // later and has to chase the customer before they can invoice, ship, or quote freight.
  // Online-only customers are exempt: no physical store is the whole point.
  const addressExempt = !!customer?.onlineOnly;
  const hasShipTo = !!(customer?.address?.address1 && customer?.address?.city);
  const needsAddressConfirm = !addressExempt && !hasShipTo;

  const applied = Math.min(Math.max(Number(disc) || 0, 0), cap);
  const readyTotal = readySubtotal * (1 - applied / 100);
  const backorderAfterVolume = backorderSubtotal * (1 - applied / 100);
  // Default the preview to the new-customer (higher) tier until a customer is picked, since
  // that's what the server will actually charge if the order is submitted with no customer set.
  const depositPct = customer?.isB2B ? depositTiers.repeat_customer : depositTiers.new_customer;
  const depositAmount = round2(backorderAfterVolume * (depositPct / 100));
  const balanceAmount = round2(backorderAfterVolume - depositAmount);
  const grandTotal = readyTotal + backorderAfterVolume;
  // Units about to be charged in full that no shipment covers.
  const unsourced = backorder.reduce((n, i) => n + (avail?.get(i.variantId)?.unavailable || 0), 0);

  const submit = async () => {
    setErr('');
    setBusy(true);
    try {
      const payload = {
        lines: items.map((i) => ({ variantId: i.variantId, quantity: i.qty })),
        // Send the structured address too — the server puts it on the draft's shipping/billing so
        // the office never re-types it (falls back to the customer's saved Shopify default).
        customer: customer
          ? {
              id: customer.id || undefined,
              name: customer.name,
              email: customer.email,
              phone: customer.phone,
              address: customer.address,
              // Lets the server skip the needs-address flag for customers with no physical store.
              onlineOnly: !!customer.onlineOnly,
            }
          : {},
        notes,
        repDiscountPct: applied,
        cardOnFile,
      };
      const res = pendingId ? await api.confirmPending(pendingId, payload) : await api.createOrder(payload);
      // Snapshot everything the printable client copy needs BEFORE the cart is cleared.
      setDoneCtx({
        lines: { ready, backorder },
        customer: customer ? { name: customer.name, email: customer.email, phone: customer.phone } : null,
        notes,
        appliedPct: applied,
        payInFull,
        result: res,
      });
      setDone(res);
      cart.clear();
    } catch (e) {
      setErr(e?.message || 'Could not create the order');
      setBusy(false);
    }
  };

  if (done) {
    const total = Number(done.ready?.total) || 0;
    const pay = done.ready?.payInFull
      ? { name: done.ready.name, customer: doneCtx?.customer?.name, invoiceUrl: done.ready.invoiceUrl, total, dueNow: total }
      : null;
    return (
      <div className="cart-overlay">
        <div className="cart">
          <div className="cart-done">
            <div className="big-check">✓</div>
            {done.ready && (
              <div className="done-order">
                <h2>Draft order {done.ready.name} created</h2>
                <div className="muted small">
                  {!pay
                    ? 'Ready to ship'
                    : `${money(total, currency)} to collect now${done.ready.laterUnits ? ` · ${done.ready.laterUnits} unit${done.ready.laterUnits === 1 ? '' : 's'} ship later` : ''}`}
                </div>
                {pay && canShowPayCode(pay) && (
                  <button className="primary" onClick={() => setShowCode(true)}>
                    Show payment code
                  </button>
                )}
                {done.ready.invoiceUrl && (
                  <a className="link" href={done.ready.invoiceUrl} target="_blank" rel="noreferrer">
                    Open in Shopify ▸
                  </a>
                )}
              </div>
            )}
            {done.backorder && (
              <div className="done-order">
                <h2>Draft order {done.backorder.name} created</h2>
                <div className="muted small">
                  Backorder · {done.backorder.customerTier} ·{' '}
                  {done.deposit
                    ? `balance ${money(done.backorder.balanceAmount, currency)} invoiced when the goods arrive`
                    : `deposit ${done.backorder.depositPct}% (${money(done.backorder.depositAmount, currency)}) due now, balance ${money(done.backorder.balanceAmount, currency)} due at fulfillment`}
                </div>
                {done.backorder.invoiceUrl && (
                  <a className="link" href={done.backorder.invoiceUrl} target="_blank" rel="noreferrer">
                    Open in Shopify ▸
                  </a>
                )}
              </div>
            )}
            {done.deposit && (
              <div className="done-order">
                <h2>Deposit invoice {done.deposit.name} created</h2>
                <div className="muted small">
                  {done.deposit.pct}% deposit · {money(done.deposit.amount, currency)} to collect now
                </div>
                {done.deposit.invoiceUrl && (
                  <a className="link" href={done.deposit.invoiceUrl} target="_blank" rel="noreferrer">
                    Open in Shopify ▸
                  </a>
                )}
              </div>
            )}
            {doneCtx && (
              <button className="secondary" onClick={() => setShowPrint(true)}>
                🖨 Print / save PDF for customer
              </button>
            )}
            <button className="primary" onClick={onFinished || onClose}>
              Done
            </button>
          </div>
        </div>
        {showCode && pay && <PayCode d={pay} currency={currency} onClose={() => setShowCode(false)} />}
        {showPrint && doneCtx && (
          <PrintDoc title="Order copy" onClose={() => setShowPrint(false)}>
            <OrderCopyDoc order={doneCtx} currency={currency} leadTime={config?.leadTime} depositPctHint={depositPct} />
          </PrintDoc>
        )}
      </div>
    );
  }

  // Where each backorder line would come from, shown under the line. Reps settle the order
  // with the client from this before confirming. Null when offline or not loaded yet.
  const sourceNote = (i) => {
    const a = avail?.get(i.variantId);
    if (!a) return null;
    const subs = (a.alternatives || []).slice(0, 3).map((s) => `${s.title} (${s.inStock} in stock)`);
    return (
      <div className="avail">
        {a.expected.map((e) => (
          <span className="avail-chip expected" key={e.shipment.id}>
            {e.quantity} expected{e.shipment.eta ? ` ${fmtEta(e.shipment.eta)}` : ', no arrival date yet'}
            {e.shipment.reference ? ` · ${e.shipment.reference}` : ''}
          </span>
        ))}
        {a.unavailable > 0 && (
          <span className="avail-chip none">
            {a.unavailable} not on any shipment — needs ordering{availLead ? ` (~${availLead})` : ''}
          </span>
        )}
        {a.unavailable > 0 && subs.length > 0 && <span className="avail-subs">In stock instead: {subs.join(', ')}</span>}
      </div>
    );
  };

  // A line can be split between in stock and pre-order, so step the item's whole quantity.
  const step = (variantId, by) => {
    const line = items.find((x) => x.variantId === variantId);
    if (line) cart.setQty(variantId, line.qty + by);
  };

  const renderLines = (its, withSource) =>
    its.map((i) => (
      <div className="citem-wrap" key={i.variantId}>
      <div className="citem">
        {i.image ? <img src={i.image} alt="" /> : <div className="ph" />}
        <div className="cinfo">
          <div className="ct">{i.title}</div>
          <div className="cs">
            {i.sku} · {money(i.unit, currency)} ea
            {packSize(i) > 1 && (
              <span className="cs-pack"> · {packLabel(i)} = {pieces(i, i.qty)} pcs</span>
            )}
          </div>
        </div>
        <div className="qty">
          <button onClick={() => step(i.variantId, -1)}>−</button>
          <span className="qn">{i.qty}</span>
          <button onClick={() => step(i.variantId, 1)}>+</button>
        </div>
        <div className="clt">{money(i.unit * i.qty, currency)}</div>
      </div>
      {withSource && sourceNote(i)}
      </div>
    ));

  return (
    <div className="cart-overlay" onClick={onClose}>
      <div className="cart" onClick={(e) => e.stopPropagation()}>
        <div className="cart-head">
          <strong>{isQuote ? 'Price this quote request' : pendingId ? 'Review order form' : 'Order'}</strong>
          <button className="x" onClick={onClose}>
            ✕
          </button>
        </div>
        <div className="cart-body">
          {/* Close the drawer back to the catalog to add more products; the cart bar reopens this
              same review (customer + pendingId preserved). The main lever for editing a pending
              order form beyond the items the customer originally submitted. */}
          <button className="add-products" onClick={onClose}>
            ＋ Add products{pendingId ? ' to this order' : ''}
          </button>
          {items.length === 0 && <div className="muted center">No items yet.</div>}

          {ready.length > 0 && (
            <>
              <div className="order-section-head">Ready to ship</div>
              {renderLines(ready)}
            </>
          )}

          {backorder.length > 0 && (
            <>
              <div className="order-section-head warn">{payInFull ? 'Pre-order — paid now, ships later' : 'Backorder — deposit required'}</div>
              {renderLines(backorder, true)}
            </>
          )}

          {items.length > 0 && (
            <>
              <div className="crow">
                <span>Subtotal</span>
                <strong>{money(combinedSubtotal, currency)}</strong>
              </div>
              {cap > 0 && (
                <div className="crow disc">
                  <span>
                    Volume discount <small>(up to {cap}%)</small>
                  </span>
                  <span>
                    <input
                      type="number"
                      min="0"
                      max={cap}
                      value={disc}
                      onChange={(e) => setDisc(e.target.value)}
                    />{' '}
                    %
                  </span>
                </div>
              )}

              {payInFull && unsourced > 0 && (
                <div className="min-warn">
                  <strong>
                    {unsourced} unit{unsourced === 1 ? '' : 's'} not on any shipment
                  </strong>
                  <div className="min-note">The buyer pays for these now. Confirm the supplier has them first.</div>
                </div>
              )}

              {!payInFull && backorder.length > 0 && (
                <div className="deposit-preview">
                  <div className="crow">
                    <span>
                      Deposit due now{' '}
                      <small>({depositPct}% · {customer?.isB2B ? 'repeat/B2B' : 'new customer'})</small>
                    </span>
                    <strong>{money(depositAmount, currency)}</strong>
                  </div>
                  <div className="crow muted small">
                    <span>Balance due at fulfillment</span>
                    <span>{money(balanceAmount, currency)}</span>
                  </div>
                  {!customer && (
                    <div className="muted small">Pick a customer below — an existing B2B account may lower this.</div>
                  )}
                </div>
              )}

              {applied > 0 && (
                <div className="crow">
                  <span>Total</span>
                  <strong>{money(grandTotal, currency)}</strong>
                </div>
              )}

              <div className="cfields">
                <CustomerPicker value={customer} onChange={setCustomer} mainCollections={config?.mainCollections || []} />
                <label className="cust-check">
                  <input type="checkbox" checked={cardOnFile} onChange={(e) => setCardOnFile(e.target.checked)} />
                  Card on file — save the card at the register (POS)
                </label>
                <textarea placeholder="Notes for this order" value={notes} onChange={(e) => setNotes(e.target.value)} rows={2} />
              </div>

              {needsAddressConfirm && (
                <div className="addr-warn">
                  No shipping address on file — the office will need it before this can be invoiced or shipped.
                </div>
              )}

              {/* Under-minimum lines are SHOWN, never blocking (owner's rule): a rep on a floor
                  has to be able to take the order, and the office resolves a short line after. */}
              {short.length > 0 && (
                <div className="min-warn">
                  <strong>
                    {short.length} line{short.length !== 1 ? 's' : ''} under the minimum
                  </strong>
                  {short.map(({ line, qty, min }) => (
                    <div className="min-row" key={line.variantId}>
                      <span>{line.sku || line.title}</span>
                      <span>
                        qty {qty} · min {min}
                      </span>
                      <button className="link" onClick={() => cart.setQty(line.variantId, min)}>
                        Raise to {min}
                      </button>
                    </div>
                  ))}
                  <div className="min-note">You can still submit — the office will confirm.</div>
                </div>
              )}

              {err && <div className="err">{err}</div>}
              <button
                className="primary"
                disabled={busy}
                onClick={() => (needsAddressConfirm ? setAskNoAddress(true) : submit())}
              >
                {busy ? 'Creating…' : `Create order${!payInFull && backorder.length ? 's' : ''} · ${money(grandTotal, currency)}`}
              </button>
              {/* Client-quote round-trips: export the branded quote BEFORE confirming, so the
                  rep can send it, take adjustments (close drawer, add items, reopen), re-send. */}
              <button className="secondary" onClick={() => setShowQuote(true)}>
                🖨 Quote PDF for customer
              </button>
              {pendingId && onDiscard && (
                <button className="link discard-link" onClick={onDiscard}>
                  Discard this review (keeps the pending form)
                </button>
              )}
            </>
          )}
        </div>
        {/* Ship-to gate: acknowledge, don't block. "Add address" just returns the rep to the
            cart, where the customer's Edit button opens the profile form with the address fields. */}
        {askNoAddress && (
          <div className="cart-overlay" onClick={() => setAskNoAddress(false)}>
            <div className="cart exit-gate" onClick={(e) => e.stopPropagation()}>
              <div className="cart-head">
                <strong>No shipping address</strong>
                <button className="x" onClick={() => setAskNoAddress(false)}>
                  ✕
                </button>
              </div>
              <div className="cart-body">
                <div className="muted small">
                  {customer
                    ? `${customer.name || customer.email} has no shipping address saved.`
                    : 'No customer is attached to this order, so there’s no shipping address.'}{' '}
                  The order will be created, but the office can’t invoice, estimate freight, or ship
                  until someone collects it — and it’ll be flagged <strong>needs-address</strong> in
                  Shopify.
                </div>
                <button className="primary" onClick={() => setAskNoAddress(false)}>
                  ‹ Add the address
                </button>
                <button
                  className="secondary"
                  disabled={busy}
                  onClick={() => {
                    setAskNoAddress(false);
                    submit();
                  }}
                >
                  Create without an address
                </button>
              </div>
            </div>
          </div>
        )}

        {showQuote && (
          <PrintDoc title="Customer quote" onClose={() => setShowQuote(false)}>
            <OrderCopyDoc
              order={{
                lines: { ready, backorder },
                customer: customer ? { name: customer.name, email: customer.email, phone: customer.phone } : null,
                notes,
                appliedPct: applied,
                payInFull,
                result: null,
              }}
              currency={currency}
              leadTime={config?.leadTime}
              depositPctHint={depositPct}
            />
          </PrintDoc>
        )}
      </div>
    </div>
  );
}
