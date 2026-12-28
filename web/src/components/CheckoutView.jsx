import React, { useCallback, useEffect, useState } from 'react';
import { api } from '../api.js';
import { money } from '../domain.js';
import { PayCode, canShowPayCode } from './PayCode.jsx';

// The checkout captain's home base: a live list of orders reps captured in this app, each row
// showing who it's for, whether it ships now or is a deposit-backorder, and the exact amount to
// collect right now — with a one-tap deep link into the Shopify draft to take payment at POS.
export function CheckoutView({ config }) {
  const currency = config?.currency || 'USD';
  const [queue, setQueue] = useState(null);
  const [err, setErr] = useState('');
  const [notInstalled, setNotInstalled] = useState(false);
  const [refreshedAt, setRefreshedAt] = useState(null);

  const load = useCallback(async () => {
    try {
      const res = await api.checkoutQueue();
      setQueue(res.queue || []);
      setNotInstalled(!!res.notInstalled);
      setErr('');
      setRefreshedAt(Date.now());
    } catch (e) {
      setErr(e?.message || 'Could not load the checkout queue');
    }
  }, []);

  useEffect(() => {
    load();
    const id = setInterval(load, 20000); // keep it fresh while the captain works the register
    return () => clearInterval(id);
  }, [load]);

  if (queue == null && !err) return <div className="center muted">Loading checkout queue…</div>;

  if (notInstalled) {
    return (
      <div className="checkout">
        <div className="co-explain">
          <h3>Checkout — how it works</h3>
          <p>
            This tab is the payment queue for the person at the register. Every order a rep
            confirms becomes a Shopify <strong>draft order</strong>, and it appears here with the{' '}
            <strong>exact amount to collect now</strong> — the full order total,
            including items that ship later. The buyer scans the payment code and pays once, and
            the draft becomes a real paid order.
          </p>
          <p className="muted">
            It's empty because this app isn't connected to the live Shopify store yet (no orders
            to read). Once deployed &amp; installed, confirmed orders show up here in real time.
          </p>
        </div>
      </div>
    );
  }

  const open = (queue || []).filter((d) => !d.completed);
  const completed = (queue || []).filter((d) => d.completed);
  const dueTotal = open.reduce((s, d) => s + (Number(d.dueNow) || 0), 0);

  const refreshedText = refreshedAt
    ? new Date(refreshedAt).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })
    : '—';

  return (
    <div className="checkout">
      <div className="checkout-head">
        <div>
          <strong>To collect</strong>{' '}
          <span className="muted small">
            {open.length} order{open.length !== 1 ? 's' : ''} · {money(dueTotal, currency)} due now
          </span>
        </div>
        <button className="link" onClick={load}>
          Refresh · {refreshedText}
        </button>
      </div>

      {err && <div className="err">{err}</div>}

      {open.length === 0 && !err && <div className="center muted">Nothing waiting to collect. 🎉</div>}

      {open.map((d) => (
        <CheckoutRow key={d.id} d={d} currency={currency} />
      ))}

      {completed.length > 0 && (
        <>
          <div className="checkout-head done-head">
            <strong>Completed</strong>
            <span className="muted small">{completed.length}</span>
          </div>
          {completed.map((d) => (
            <CheckoutRow key={d.id} d={d} currency={currency} completed />
          ))}
        </>
      )}
    </div>
  );
}

function CheckoutRow({ d, currency, completed }) {
  const [showCode, setShowCode] = useState(false);
  const isBackorder = d.type === 'backorder';
  const isDeposit = d.type === 'deposit';
  // A backorder whose deposit is on its own invoice has nothing to collect until its balance
  // invoice is prepared in the Orders tab.
  const waiting = isBackorder && d.depositInvoiced && !d.balanceReady;
  return (
    <div className={`co-row ${completed ? 'is-done' : ''}`}>
      <div className="co-main">
        <div className="co-line1">
          <span className="co-name">{d.name}</span>
          <span className={`badge ${isBackorder || isDeposit ? 'warn' : 'ready'}`}>
            {isDeposit ? 'Deposit' : isBackorder ? (d.balanceReady ? 'Balance' : d.depositInvoiced ? 'Backorder' : 'Deposit') : d.type === 'ready' ? 'Ready' : 'Order'}
          </span>
          {d.cardOnFile && <span className="badge card">💳 Save card</span>}
          {completed && <span className="badge done">Paid</span>}
        </div>
        <div className="co-line2 muted small">
          {d.customer || 'No customer'}
          {d.rep ? ` · ${d.rep}` : ''}
          {isBackorder && d.customerTier ? ` · ${d.customerTier}` : ''}
        </div>
        {d.shipsLater && <div className="co-line3 small">Paid in full now · {d.shipsLater} ship later</div>}
        {isDeposit && d.depositFor && <div className="co-line3 small">Deposit for backorder {d.depositFor}</div>}
        {waiting && (
          <div className="co-line3 small">
            Nothing to collect yet. The balance is invoiced from the Orders tab once the goods arrive.
          </div>
        )}
        {isBackorder && d.balanceReady && <div className="co-line3 small">Balance after the deposit already paid</div>}
        {isBackorder && !d.depositInvoiced && (
          <div className="co-line3 small">
            Deposit {d.depositPct != null ? `${d.depositPct}% ` : ''}
            <strong>{money(d.depositAmount ?? d.dueNow, currency)}</strong> now · balance{' '}
            {money(d.balanceAmount, currency)} at fulfillment
          </div>
        )}
      </div>
      <div className="co-right">
        <div className="co-due">
          <span className="co-due-lbl">{completed ? 'Total' : 'Collect now'}</span>
          <span className="co-due-amt">{money(d.dueNow, currency)}</span>
        </div>
        {!waiting && canShowPayCode(d) && (
          <button type="button" className="primary small pay-btn" onClick={() => setShowCode(true)}>
            Show payment code
          </button>
        )}
        {!completed && !waiting && (
          <a className="link pay-link" href={d.adminUrl} target="_blank" rel="noreferrer">
            Open in Shopify
          </a>
        )}
      </div>
      {showCode && <PayCode d={d} currency={currency} onClose={() => setShowCode(false)} />}
    </div>
  );
}
