import React, { useEffect, useMemo, useState } from 'react';
import { api } from '../api.js';
import { PrintDoc, RFQDoc } from './PrintDocs.jsx';
import { DocumentsInbox, ShipmentRefs } from './DocumentsInbox.jsx';

// Back-office inbound shipment tracker (ADMIN ONLY — reps never see this tab).
// Lanes: Ordered → In transit → Arrived → Receiving → Received. Each shipment carries origin,
// references, ETA, a status timeline, and SKU lines. "Receive" runs the QA intake that replaces
// the Google Sheet: counted / damaged / bin locations per line; good units push to Shopify.
const LANES = [
  ['draft', 'RFQ draft'],
  ['ordered', 'Ordered'],
  ['in_transit', 'In transit'],
  ['arrived', 'Arrived'],
  ['receiving', 'Receiving'],
  ['received', 'Received'],
];

const fmtDate = (d) => {
  if (!d) return '—';
  try {
    return new Date(d + (d.length === 10 ? 'T00:00:00' : '')).toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
    });
  } catch {
    return d;
  }
};

const daysLate = (eta) => {
  if (!eta) return 0;
  return Math.floor((Date.now() - new Date(eta + 'T00:00:00').getTime()) / 86400000);
};

export function InboundView({ snapshot }) {
  const [ships, setShips] = useState(null);
  const [mode, setMode] = useState('board'); // board | items | docs
  const [editing, setEditing] = useState(null); // shipment object | 'new' | {prefill}
  const [receiving, setReceiving] = useState(null); // shipment object
  const [quickAdd, setQuickAdd] = useState(null); // item row from ItemsView
  const [parsing, setParsing] = useState(false);
  const [err, setErr] = useState('');

  // Import a supplier ORD / packing-list document → parsed lines open in the editor for review.
  const importFile = async (file) => {
    if (!file) return;
    setParsing(true);
    setErr('');
    try {
      const { parsed } = await api.inboundParse(file);
      // WHEN / WHO / WHERE pulled from the document itself → prefilled into the shipment record.
      const noteLines = [
        `Imported from ${parsed.filename} — ${parsed.matchedCount} matched, ${parsed.unmatchedCount} unmatched`,
        parsed.docDate && `Document date: ${parsed.docDate}`,
        parsed.customerPo && `Customer PO: ${parsed.customerPo}`,
        parsed.fob && `FOB: ${parsed.fob}`,
        parsed.madeIn?.length && `Goods made in: ${parsed.madeIn.join(', ')}`,
        parsed.linked?.length && `Linked doc(s): ${parsed.linked.join(', ')}`,
        parsed.supplierNote && `Supplier note: ${parsed.supplierNote}`,
      ].filter(Boolean);
      setEditing({
        prefill: {
          origin: parsed.origin || '',
          reference: parsed.reference || '',
          // A packing list means goods are packed & moving; a pro-forma is still at "ordered".
          status: parsed.docType === 'packing_list' ? 'in_transit' : 'ordered',
          invoiceTotal: parsed.invoiceTotal ?? '',
          notes: noteLines.join('\n'),
          lines: parsed.lines.map((l) => ({
            id: crypto.randomUUID(),
            sku: l.sku,
            variantId: l.variantId,
            title: l.title,
            expected: l.expected,
          })),
        },
      });
    } catch (e) {
      setErr(e?.message || 'Could not parse the file');
    } finally {
      setParsing(false);
    }
  };

  const load = async () => {
    try {
      const r = await api.inboundList();
      setShips(r.shipments || []);
      setErr('');
    } catch (e) {
      setErr(/403/.test(String(e?.message)) ? 'Admin access required.' : 'Could not load shipments.');
      setShips([]);
    }
  };
  useEffect(() => {
    load();
  }, []);

  const skuIndex = useMemo(() => {
    const m = new Map();
    for (const p of snapshot?.products || [])
      for (const v of p.variants) if (v.sku) m.set(v.sku.toLowerCase(), { product: p, variant: v });
    return m;
  }, [snapshot]);

  if (ships == null) return <div className="center muted">Loading shipments…</div>;

  const open = ships.filter((x) => x.status !== 'received' && x.status !== 'cancelled');
  const totalUnits = (ship) => ship.lines.reduce((n, l) => n + (l.expected || 0), 0);

  return (
    <div className="inbound">
      <div className="checkout-head">
        <div>
          <strong>Inbound shipments</strong>{' '}
          <span className="muted small">
            {open.length} open · {open.reduce((n, x) => n + totalUnits(x), 0)} units on the way
          </span>
        </div>
        <span className="inb-head-actions">
          <label className="secondary small-btn inb-import">
            {parsing ? 'Parsing…' : '📄 Import ORD/PKLIST'}
            <input
              type="file"
              accept=".pdf,.xlsx,.xls"
              hidden
              disabled={parsing}
              onChange={(e) => {
                importFile(e.target.files?.[0]);
                e.target.value = '';
              }}
            />
          </label>
          <button className="primary small" onClick={() => setEditing('new')}>
            + New shipment
          </button>
        </span>
      </div>
      {err && <div className="err">{err}</div>}

      <div className="tabs inb-mode">
        <button className={mode === 'board' ? 'tab active' : 'tab'} onClick={() => setMode('board')}>
          Shipments board
        </button>
        <button className={mode === 'items' ? 'tab active' : 'tab'} onClick={() => setMode('items')}>
          Items on the way
        </button>
        <button className={mode === 'docs' ? 'tab active' : 'tab'} onClick={() => setMode('docs')}>
          Documents
        </button>
      </div>

      {mode === 'docs' ? (
        <DocumentsInbox ships={ships} onChanged={load} />
      ) : mode === 'items' ? (
        <ItemsView
          ships={ships}
          snapshot={snapshot}
          onOpenShipment={(shipId) => {
            const ship = ships.find((x) => x.id === shipId);
            if (ship) setEditing(ship);
          }}
          onQuickAdd={setQuickAdd}
        />
      ) : (
      <KanbanBoard
        ships={ships}
        onMove={async (ship, status) => {
          const label = LANES.find(([k]) => k === status)?.[1] || status;
          if (!window.confirm(`Confirm: move ${ship.reference || ship.origin || 'shipment'} to "${label}"?`)) return;
          try {
            await api.inboundUpdate(ship.id, { status, statusNote: 'Moved on board' });
          } catch (e) {
            setErr(e?.message || 'Move failed');
          }
          load();
        }}
        onOpen={setEditing}
        onReceive={setReceiving}
      />
      )}

      {ships.length === 0 && (
        <div className="center muted">No shipments yet — add the ones currently on the water/air.</div>
      )}

      {editing && (
        <ShipmentEditor
          shipment={editing === 'new' || editing.prefill ? null : editing}
          prefill={editing.prefill || null}
          skuIndex={skuIndex}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            load();
          }}
        />
      )}
      {quickAdd && (
        <QuickAddSheet
          item={quickAdd}
          ships={ships}
          onClose={() => setQuickAdd(null)}
          onDone={() => {
            setQuickAdd(null);
            load();
          }}
        />
      )}
      {receiving && (
        <ReceiveModal
          knownBins={[...new Set([
            ...ships.flatMap((x) => x.lines.flatMap((l) => (l.bins || []).map((b) => b.bin))),
            ...(snapshot?.products || []).flatMap((p) => p.binLocation || []),
          ])].sort()}
          skuIndex={skuIndex}
          shipment={receiving}
          onClose={() => setReceiving(null)}
          onDone={() => {
            setReceiving(null);
            load();
          }}
        />
      )}
    </div>
  );
}

// "+ Order" from the Items view: the item lands on the ACTIVE order form (a shipment in
// 'draft' status — the RFQ being built). If none exists, one is created. From the draft,
// "Export RFQ" produces the supplier-ready PDF / CSV; moving it to "Ordered" = it was sent.
function QuickAddSheet({ item, ships, onClose, onDone }) {
  const draft = (ships || []).find((x) => x.status === 'draft');
  const [qty, setQty] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  const save = async () => {
    if (!Number(qty)) {
      setErr('Enter the quantity to order.');
      return;
    }
    setBusy(true);
    setErr('');
    const line = {
      id: crypto.randomUUID(),
      sku: item.sku,
      variantId: item.key,
      title: item.title,
      expected: Math.max(1, Math.floor(Number(qty) || 0)),
    };
    try {
      if (draft) {
        await api.inboundUpdate(draft.id, { lines: [...draft.lines, line], statusNote: `Added ${item.sku} ×${qty}` });
      } else {
        await api.inboundCreate({
          status: 'draft',
          reference: `RFQ ${new Date().toISOString().slice(0, 10)}`,
          notes: 'Order form draft — export as RFQ and move to "Ordered" once sent to the supplier.',
          lines: [line],
        });
      }
      onDone();
    } catch (e) {
      setErr(e?.message || 'Could not add');
      setBusy(false);
    }
  };

  return (
    <div className="cart-overlay" onClick={onClose}>
      <div className="cart exit-gate" onClick={(e) => e.stopPropagation()}>
        <div className="cart-head">
          <strong>Order {item.sku}</strong>
          <button className="x" onClick={onClose}>✕</button>
        </div>
        <div className="cart-body">
          <div className="muted small">{item.title} — currently {item.available} in stock, nothing inbound.</div>
          <label className="inbound-field">
            <span>Qty</span>
            <input type="number" min="1" placeholder="Units to order" value={qty} onChange={(e) => setQty(e.target.value)} autoFocus />
          </label>
          <div className="muted small">
            {draft
              ? `Adds to the active order form “${draft.reference || 'RFQ draft'}” (${draft.lines.length} item${draft.lines.length !== 1 ? 's' : ''} so far).`
              : 'Starts a new order form (RFQ draft) with this item.'}
          </div>
          {err && <div className="err">{err}</div>}
          <button className="primary" disabled={busy} onClick={save}>
            {busy ? 'Adding…' : draft ? 'Add to order form' : 'Start order form'}
          </button>
        </div>
      </div>
    </div>
  );
}

// Item-level view of everything on the way: photo, collection, current stock, expected units,
// and each shipment's stage + ETA — searchable, filterable, sortable. Built for talking to a
// customer: "what's coming, when?" — plus the flip side: what's LOW with nothing ordered yet.
function ItemsView({ ships, snapshot, onOpenShipment, onQuickAdd }) {
  const lowT = snapshot?.config?.lowThreshold ?? 10;
  const [q, setQ] = useState('');
  const [coll, setColl] = useState('');
  const [filter, setFilter] = useState('incoming'); // incoming | needs | all
  const [sort, setSort] = useState('eta');

  const rows = useMemo(() => {
    const OPEN = ['draft', 'ordered', 'in_transit', 'arrived', 'receiving'];
    const byVariant = new Map();
    for (const ship of ships || []) {
      if (!OPEN.includes(ship.status)) continue;
      for (const l of ship.lines) {
        if (!l.variantId || l.receivedAt) continue;
        if (!byVariant.has(l.variantId)) byVariant.set(l.variantId, []);
        byVariant.get(l.variantId).push({
          shipId: ship.id,
          ref: ship.reference || ship.origin || '—',
          status: ship.status,
          eta: ship.eta,
          qty: l.expected,
        });
      }
    }
    const out = [];
    for (const p of snapshot?.products || []) {
      for (const v of p.variants) {
        const inc = byVariant.get(v.id) || [];
        // "In cart" (on the RFQ draft) is a shopping-list note, NOT a confirmed order:
        // it must not remove an item from the low/out-of-stock view or count as "on the way".
        const confirmed = inc.filter((x) => x.status !== 'draft');
        const expected = confirmed.reduce((n, x) => n + x.qty, 0);
        const draftQty = inc.filter((x) => x.status === 'draft').reduce((n, x) => n + x.qty, 0);
        const draftShipId = inc.find((x) => x.status === 'draft')?.shipId || null;
        const available = v.available ?? 0;
        const etas = confirmed.map((x) => x.eta).filter(Boolean).sort();
        out.push({
          key: v.id,
          image: p.image,
          title: p.title,
          sku: v.sku,
          collection: p.design || p.collections?.[0]?.title || '—',
          available,
          expected,
          draftQty,
          draftShipId,
          shipments: inc,
          eta: etas[0] || null,
          low: available < lowT,
          needsOrder: available < lowT && expected === 0,
        });
      }
    }
    return out;
  }, [ships, snapshot, lowT]);

  const collections = useMemo(() => [...new Set(rows.map((r) => r.collection))].sort(), [rows]);

  const shown = rows
    .filter((r) =>
      filter === 'incoming' ? r.expected > 0 : filter === 'needs' ? r.needsOrder : true
    )
    .filter((r) => !coll || r.collection === coll)
    .filter(
      (r) =>
        !q.trim() ||
        r.title.toLowerCase().includes(q.trim().toLowerCase()) ||
        (r.sku || '').toLowerCase().includes(q.trim().toLowerCase())
    )
    .sort((a, b) => {
      if (sort === 'eta') return (a.eta || '9999') < (b.eta || '9999') ? -1 : 1;
      if (sort === 'expected') return b.expected - a.expected;
      if (sort === 'stock') return a.available - b.available;
      return a.title.localeCompare(b.title);
    });

  const STATUS_SHORT = { draft: 'RFQ draft', ordered: 'Ordered', in_transit: 'Transit', arrived: 'Arrived', receiving: 'Receiving' };

  return (
    <div className="items-view">
      <div className="items-filters">
        <input className="search" placeholder="Search item or SKU…" value={q} onChange={(e) => setQ(e.target.value)} />
        <div className="items-filter-row">
          <div className="chips">
            <button className={filter === 'incoming' ? 'chip on' : 'chip'} onClick={() => setFilter('incoming')}>
              On the way
            </button>
            <button className={filter === 'needs' ? 'chip on' : 'chip'} onClick={() => setFilter('needs')}>
              ⚠ Low / out of stock
            </button>
            <button className={filter === 'all' ? 'chip on' : 'chip'} onClick={() => setFilter('all')}>
              All items
            </button>
          </div>
          <select value={coll} onChange={(e) => setColl(e.target.value)}>
            <option value="">All collections</option>
            {collections.map((c) => (
              <option key={c} value={c}>{c}</option>
            ))}
          </select>
          <select value={sort} onChange={(e) => setSort(e.target.value)}>
            <option value="eta">Soonest ETA</option>
            <option value="expected">Most expected</option>
            <option value="stock">Lowest stock</option>
            <option value="title">A–Z</option>
          </select>
        </div>
      </div>

      <div className="muted small items-count">
        {shown.length} item{shown.length !== 1 ? 's' : ''}
        {filter === 'incoming' ? ` · ${shown.reduce((n, r) => n + r.expected, 0)} units on the way` : ''}
      </div>

      {shown.map((r) => {
        // The one-glance status pill: what should the owner SAY to a customer about this item?
        const confirmed = r.shipments.filter((sh) => sh.status !== 'draft');
        const noEtaShip = confirmed.find((sh) => !sh.eta);
        const pill =
          confirmed.length > 0
            ? r.eta
              ? { cls: 'ready', txt: `Arriving ${fmtDate(r.eta)}` }
              : { cls: 'warn', txt: 'Ordered — no ETA' }
            : r.draftQty > 0
              ? { cls: 'cart', txt: `🛒 In cart · ${r.draftQty}` }
              : r.needsOrder
                ? { cls: 'pay-unpaid', txt: 'Needs ordering' }
                : null;
        return (
          <div className="item-row" key={r.key}>
            {r.image ? <img className="fimg" src={r.image} alt="" loading="lazy" /> : <div className="fimg ph" />}
            <div className="item-main">
              <div className="item-line1">
                <strong>{r.title}</strong>
                {pill && <span className={`badge ${pill.cls}`}>{pill.txt}</span>}
              </div>
              <div className="muted small">
                {r.sku} · {r.collection}
              </div>
              <div className="item-chips">
                {r.shipments.map((sh, i) => (
                  <button
                    className="chip ship-chip"
                    key={i}
                    title="Open this shipment"
                    onClick={() => onOpenShipment?.(sh.shipId)}
                  >
                    {STATUS_SHORT[sh.status] || sh.status} · {sh.qty}u{sh.eta ? ` · ${fmtDate(sh.eta)}` : ' · no ETA ⚠'}
                    {sh.eta && daysLate(sh.eta) > 0 ? ` · ${daysLate(sh.eta)}d late` : ''} ▸
                  </button>
                ))}
              </div>
            </div>
            <div className="item-nums">
              <div className={`stocknum ${r.available <= 0 ? 'out' : r.low ? 'low' : 'in'}`}>
                <span className="num">{Math.max(r.available, 0)}</span>
                <span className="lbl">in stock</span>
              </div>
              {r.expected > 0 ? (
                <div className="item-expected">
                  +{r.expected}
                  <span>{r.eta ? fmtDate(r.eta) : 'expected'}</span>
                </div>
              ) : r.draftQty > 0 ? (
                <button
                  className="secondary small-btn item-order-btn"
                  title="Open the order form"
                  onClick={() => onOpenShipment?.(r.draftShipId)}
                >
                  🛒 In cart · {r.draftQty}
                </button>
              ) : (
                <button className="primary small item-order-btn" onClick={() => onQuickAdd?.(r)}>
                  + Order
                </button>
              )}
              {noEtaShip && (
                <button className="secondary small-btn" onClick={() => onOpenShipment?.(noEtaShip.shipId)}>
                  Set ETA
                </button>
              )}
            </div>
          </div>
        );
      })}
      {shown.length === 0 && <div className="center muted">Nothing matches.</div>}
    </div>
  );
}

const money0 = (n) =>
  n == null ? null : new Intl.NumberFormat('en-US', { style: 'currency', currency: 'EUR' }).format(n);

function PayBadge({ ship }) {
  const m = {
    paid: ['pay-paid', 'PAID'],
    deposit_paid: ['pay-deposit', ship.paidAmount != null ? `DEP ${money0(ship.paidAmount)}` : 'DEPOSIT PAID'],
    unpaid: ['pay-unpaid', 'UNPAID'],
  }[ship.paymentStatus || 'unpaid'];
  return <span className={`badge ${m[0]}`}>{m[1]}</span>;
}

// Kanban board: columns per status, cards draggable between them (desktop) with ◀ ▶ buttons as
// the touch-friendly equivalent. Every move asks for confirmation — moving to "In transit" etc.
// is a deliberate act that stamps the timeline. Receiving/Received are guarded: stock only moves
// through the QA Receive flow, so drops into those columns open it instead of skipping QA.
function KanbanBoard({ ships, onMove, onOpen, onReceive }) {
  const cols = LANES.filter(([k]) => k !== 'cancelled');
  const byCol = (k) => ships.filter((x) => x.status === k);

  const requestMove = (ship, target) => {
    if (target === ship.status) return;
    if (target === 'received' || target === 'receiving') return onReceive(ship); // QA gate
    onMove(ship, target);
  };

  return (
    <div className="kanban">
      {cols.map(([key, label]) => (
        <div
          key={key}
          className="kcol"
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault();
            const id = e.dataTransfer.getData('text/ship');
            const ship = ships.find((x) => x.id === id);
            if (ship) requestMove(ship, key);
          }}
        >
          <div className="kcol-head">
            {label} <span className="muted small">{byCol(key).length}</span>
          </div>
          {byCol(key).map((ship) => {
            const late = key !== 'received' ? daysLate(ship.eta) : 0;
            const idx = cols.findIndex(([k]) => k === key);
            return (
              <div
                key={ship.id}
                className="kcard"
                draggable
                onDragStart={(e) => e.dataTransfer.setData('text/ship', ship.id)}
              >
                <div className="kcard-top" onClick={() => onOpen(ship)}>
                  <strong>{ship.reference || ship.origin || 'Shipment'}</strong>
                  <PayBadge ship={ship} />
                </div>
                <div className="muted small" onClick={() => onOpen(ship)}>
                  {ship.origin && ship.reference ? `${ship.origin} · ` : ''}
                  ETA {fmtDate(ship.eta)}
                  {late > 0 ? ` · ${late}d late` : ''} · {ship.lines.reduce((n, l) => n + (l.expected || 0), 0)}u
                  {ship.invoiceTotal != null ? ` · ${money0(ship.invoiceTotal)}` : ''}
                  {ship.lines.some((l) => l.syncError) ? ' · ⚠' : ''}
                  {ship.docs && !ship.docs.complete ? ` · 📄${ship.docs.missing.length}` : ''}
                  {ship.docs && ship.docs.complete ? ' · 📄✅' : ''}
                </div>
                <div className="kmove">
                  <button disabled={idx === 0} onClick={() => requestMove(ship, cols[idx - 1]?.[0])}>◀</button>
                  {(key === 'in_transit' || key === 'arrived' || key === 'receiving') && (
                    <button className="krcv" onClick={() => onReceive(ship)}>Receive</button>
                  )}
                  <button disabled={idx === cols.length - 1} onClick={() => requestMove(ship, cols[idx + 1]?.[0])}>▶</button>
                </div>
              </div>
            );
          })}
        </div>
      ))}
    </div>
  );
}

// Customs/freight document checklist for a shipment. The WhatsApp agent registers docs
// (files live in Google Drive); this is the human view — what's in, what's still required,
// and one-tap received → approved → filed. Required set = CI / Packing List / BL / 7501.
const DOC_STATUS_FLOW = ['required', 'received', 'approved', 'filed'];
const DOC_STATUS_LABEL = { required: 'Required', received: 'Received', approved: 'Approved', filed: 'Filed' };
const DOC_ADD_TYPES = [
  ['commercial_invoice', 'Commercial Invoice'],
  ['packing_list', 'Packing List'],
  ['bill_of_lading', 'Bill of Lading'],
  ['7501', 'CBP 7501'],
  ['arrival_notice', 'Arrival Notice'],
  ['isf', 'ISF (10+2)'],
  ['delivery_order', 'Delivery Order'],
  ['freight_invoice', 'Freight Invoice'],
];

function DocumentChecklist({ shipmentId }) {
  const [data, setData] = useState(null);
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');
  const [addType, setAddType] = useState('commercial_invoice');
  const [addUrl, setAddUrl] = useState('');

  const load = async () => {
    try {
      setData(await api.inboundDocs(shipmentId));
    } catch (e) {
      setErr(e?.message || 'Could not load documents');
    }
  };
  useEffect(() => {
    load();
  }, [shipmentId]);

  // Advance/register a checklist item. Virtual 'required' rows (no docId) get created on first
  // set; real rows get their status updated.
  const setStatus = async (item, status) => {
    setBusy(item.docType);
    setErr('');
    try {
      if (item.docId) await api.inboundDocUpdate(shipmentId, item.docId, { status });
      else await api.inboundDocCreate(shipmentId, { docType: item.docType, status });
      await load();
    } catch (e) {
      setErr(e?.message || 'Update failed');
    } finally {
      setBusy('');
    }
  };

  const addDoc = async () => {
    setBusy('add');
    setErr('');
    try {
      await api.inboundDocCreate(shipmentId, {
        docType: addType,
        status: 'received',
        driveUrl: addUrl.trim() || undefined,
      });
      setAddUrl('');
      await load();
    } catch (e) {
      setErr(e?.message || 'Could not add document');
    } finally {
      setBusy('');
    }
  };

  if (!data) return <div className="muted small">Loading documents…</div>;
  const { checklist } = data;

  return (
    <div className="doc-checklist">
      <div className="lane-head">
        Customs documents{' '}
        {checklist.complete ? (
          <span className="doc-pill filed">✅ complete</span>
        ) : (
          <span className="doc-pill required">{checklist.missing.length} missing</span>
        )}
      </div>
      {checklist.items.map((item) => (
        <div className="doc-row" key={item.docType}>
          <div className="doc-row-main">
            <span className={`doc-pill ${item.status}`}>{DOC_STATUS_LABEL[item.status]}</span>
            <span className="doc-label">
              {item.label}
              {item.required && <span className="muted small"> · required</span>}
            </span>
            {item.driveUrl && (
              <a className="link doc-link" href={item.driveUrl} target="_blank" rel="noreferrer">
                📄 open
              </a>
            )}
          </div>
          <div className="doc-actions">
            {DOC_STATUS_FLOW.filter((s) => s !== 'required' && s !== item.status).map((s) => (
              <button
                key={s}
                className="link"
                disabled={busy === item.docType}
                onClick={() => setStatus(item, s)}
              >
                {s === 'received' ? 'mark received' : s === 'approved' ? 'approve' : 'file'}
              </button>
            ))}
          </div>
        </div>
      ))}
      <div className="inb-add doc-add">
        <select value={addType} onChange={(e) => setAddType(e.target.value)}>
          {DOC_ADD_TYPES.map(([k, l]) => (
            <option key={k} value={k}>{l}</option>
          ))}
        </select>
        <input placeholder="Drive link (optional)" value={addUrl} onChange={(e) => setAddUrl(e.target.value)} />
        <button className="secondary small-btn" disabled={busy === 'add'} onClick={addDoc}>
          {busy === 'add' ? '…' : 'Add'}
        </button>
      </div>
      {err && <div className="err">{err}</div>}
    </div>
  );
}

function ShipmentEditor({ shipment, prefill, skuIndex, onClose, onSaved }) {
  const init = shipment || prefill;
  const [origin, setOrigin] = useState(init?.origin || '');
  const [reference, setReference] = useState(init?.reference || '');
  const [carrier, setCarrier] = useState(init?.carrier || '');
  const [tracking, setTracking] = useState(init?.tracking || '');
  const [eta, setEta] = useState(init?.eta || '');
  const [status, setStatus] = useState(init?.status || 'ordered');
  const [statusNote, setStatusNote] = useState('');
  const [notes, setNotes] = useState(init?.notes || '');
  const [paymentStatus, setPaymentStatus] = useState(init?.paymentStatus || 'unpaid');
  const [paidAmount, setPaidAmount] = useState(init?.paidAmount ?? '');
  const [invoiceTotal, setInvoiceTotal] = useState(init?.invoiceTotal ?? '');
  const [lines, setLines] = useState(init?.lines || []);
  const [skuInput, setSkuInput] = useState('');
  const [qtyInput, setQtyInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [showRFQ, setShowRFQ] = useState(false);
  const [copied, setCopied] = useState(false);
  const [rematching, setRematching] = useState(false);
  const [rematchMsg, setRematchMsg] = useState('');

  const unmatchedCount = lines.filter((l) => !l.variantId).length;

  const rematch = async () => {
    if (!shipment) return;
    setRematching(true);
    setRematchMsg('');
    setErr('');
    try {
      const res = await api.inboundRematch(shipment.id);
      setLines(res.shipment.lines);
      setRematchMsg(
        res.newlyMatched > 0
          ? `Matched ${res.newlyMatched} SKU${res.newlyMatched > 1 ? 's' : ''} to Shopify.`
          : 'No new matches — those SKUs are not in Shopify.'
      );
    } catch (e) {
      setErr(e?.message || 'Re-match failed');
    } finally {
      setRematching(false);
    }
  };

  const unsyncedCount = lines.filter((l) => l.receivedAt && !l.shopifySynced).length;
  const resync = async () => {
    if (!shipment) return;
    setRematching(true);
    setRematchMsg('');
    setErr('');
    try {
      const res = await api.inboundResync(shipment.id);
      setLines(res.shipment.lines);
      setRematchMsg(
        res.failed > 0
          ? `${res.synced} line${res.synced === 1 ? '' : 's'} added to Shopify stock; ${res.failed} still failing.`
          : `${res.synced} line${res.synced === 1 ? '' : 's'} added to Shopify stock.`
      );
    } catch (e) {
      setErr(e?.message || 'Shopify sync failed');
    } finally {
      setRematching(false);
    }
  };

  const copyCsv = async () => {
    const csv = ['SKU,Item,Qty', ...lines.filter((l) => l.expected > 0).map((l) => `${l.sku},"${(l.title || '').replace(/"/g, '""')}",${l.expected}`)].join('\n');
    try {
      await navigator.clipboard.writeText(csv);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      window.prompt('Copy the CSV below:', csv);
    }
  };

  const addLine = () => {
    const sku = skuInput.trim();
    if (!sku) return;
    const hit = skuIndex.get(sku.toLowerCase());
    setLines((ls) => [
      ...ls,
      {
        id: crypto.randomUUID(),
        sku: hit?.variant.sku || sku,
        variantId: hit?.variant.id || null,
        title: hit?.product.title || null,
        expected: Math.max(1, Math.floor(Number(qtyInput) || 1)),
      },
    ]);
    setSkuInput('');
    setQtyInput('');
  };

  const save = async () => {
    setBusy(true);
    setErr('');
    try {
      const body = { origin, reference, carrier, tracking, eta, notes, status, statusNote, lines, paymentStatus, paidAmount, invoiceTotal };
      if (shipment) await api.inboundUpdate(shipment.id, body);
      else await api.inboundCreate(body);
      onSaved();
    } catch (e) {
      setErr(e?.message || 'Could not save');
      setBusy(false);
    }
  };

  return (
    <div className="cart-overlay" onClick={onClose}>
      <div className="cart" onClick={(e) => e.stopPropagation()}>
        <div className="cart-head">
          <strong>{shipment ? `Shipment ${shipment.reference || ''}` : 'New shipment'}</strong>
          <button className="x" onClick={onClose}>✕</button>
        </div>
        <div className="cart-body">
          <div className="cfields">
            <input placeholder="Origin (e.g. Baci Milano HQ — Italy)" value={origin} onChange={(e) => setOrigin(e.target.value)} />
            <input placeholder="Reference (PO / invoice / container #)" value={reference} onChange={(e) => setReference(e.target.value)} />
            <div className="cust-addr-row inbound-row2">
              <input placeholder="Carrier" value={carrier} onChange={(e) => setCarrier(e.target.value)} />
              <input placeholder="Tracking #" value={tracking} onChange={(e) => setTracking(e.target.value)} />
            </div>
            <label className="inbound-field">
              <span>ETA</span>
              <input type="date" value={eta || ''} onChange={(e) => setEta(e.target.value)} />
            </label>
            <label className="inbound-field">
              <span>Status</span>
              <select value={status} onChange={(e) => setStatus(e.target.value)}>
                {LANES.map(([k, l]) => (
                  <option key={k} value={k}>{l}</option>
                ))}
                <option value="cancelled">Cancelled</option>
              </select>
            </label>
            <input placeholder="Status note (e.g. cleared customs 7/2)" value={statusNote} onChange={(e) => setStatusNote(e.target.value)} />
            <label className="inbound-field">
              <span>Payment</span>
              <select value={paymentStatus} onChange={(e) => setPaymentStatus(e.target.value)}>
                <option value="unpaid">Unpaid</option>
                <option value="deposit_paid">Deposit / partial paid</option>
                <option value="paid">Paid in full</option>
              </select>
            </label>
            <div className="cust-addr-row inbound-row2">
              <input type="number" step="0.01" placeholder="Amount paid (€)" value={paidAmount} onChange={(e) => setPaidAmount(e.target.value)} />
              <input type="number" step="0.01" placeholder="Invoice total (€)" value={invoiceTotal} onChange={(e) => setInvoiceTotal(e.target.value)} />
            </div>
            <textarea placeholder="Notes" rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} />
          </div>

          <div className="lane-head">Items</div>
          {lines.map((l, i) => (
            <div className="inb-line" key={l.id || i}>
              <div className="inb-line-main">
                <span className="fsku">{l.sku}</span>
                <span className={l.variantId ? 'small' : 'small err-inline'}>
                  {l.title || (l.variantId ? '' : 'not in catalog')}
                </span>
                {(l.unitCost != null || l.madeIn || l.cbm != null) && (
                  <span className="small muted">
                    {[
                      l.unitCost != null ? `${l.currency === 'EUR' || !l.currency ? '€' : `${l.currency} `}${Number(l.unitCost).toFixed(2)} each` : null,
                      l.madeIn ? `made in ${l.madeIn[0]}${l.madeIn.slice(1).toLowerCase()}` : null,
                      l.hsCode ? `tariff ${l.hsCode}` : null,
                      l.cartons != null ? `${l.cartons} cartons` : null,
                      l.cbm != null ? `${l.cbm} m³` : null,
                    ].filter(Boolean).join(' · ')}
                  </span>
                )}
                {l.reserved > 0 && (
                  <span className="small muted">
                    {l.reserved} of {l.expected} reserved for client orders
                  </span>
                )}
              </div>
              <input
                className="fqty"
                type="number"
                min="0"
                value={l.expected}
                onChange={(e) =>
                  setLines((ls) => ls.map((x, j) => (j === i ? { ...x, expected: Number(e.target.value) || 0 } : x)))
                }
              />
              <button className="link" onClick={() => setLines((ls) => ls.filter((_, j) => j !== i))}>✕</button>
            </div>
          ))}
          <div className="inb-add">
            <input placeholder="SKU" value={skuInput} onChange={(e) => setSkuInput(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && addLine()} />
            <input className="fqty" type="number" placeholder="Qty" value={qtyInput} onChange={(e) => setQtyInput(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && addLine()} />
            <button className="secondary small-btn" onClick={addLine}>Add</button>
          </div>
          {shipment && unmatchedCount > 0 && (
            <div className="rematch-row">
              <span className="small err-inline">{unmatchedCount} SKU{unmatchedCount > 1 ? 's' : ''} not in catalog</span>
              <button type="button" className="link" disabled={rematching} onClick={rematch}>
                {rematching ? 'Matching…' : '↻ Re-match to Shopify'}
              </button>
            </div>
          )}
          {shipment && unsyncedCount > 0 && (
            <div className="rematch-row">
              <span className="small err-inline">
                {unsyncedCount} received line{unsyncedCount > 1 ? 's' : ''} not yet in Shopify stock
              </span>
              <button type="button" className="link" disabled={rematching} onClick={resync}>
                {rematching ? 'Syncing…' : '↻ Retry Shopify sync'}
              </button>
            </div>
          )}
          {rematchMsg && <div className="muted small">{rematchMsg}</div>}

          {shipment?.id && <ShipmentRefs shipment={shipment} />}

          {shipment?.id && <DocumentChecklist shipmentId={shipment.id} />}

          {shipment?.timeline?.length > 0 && (
            <>
              <div className="lane-head">Timeline</div>
              {[...shipment.timeline].reverse().map((t, i) => (
                <div className="muted small tl-row" key={i}>
                  {fmtDate(t.at?.slice(0, 10))} — {t.status}{t.note ? ` · ${t.note}` : ''} {t.by ? `(${t.by})` : ''}
                </div>
              ))}
            </>
          )}

          {lines.length > 0 && (
            <div className="rfq-actions">
              <button type="button" className="secondary small-btn" onClick={() => setShowRFQ(true)}>
                📄 Export / share RFQ
              </button>
              <button type="button" className="secondary small-btn" onClick={copyCsv}>
                {copied ? '✓ Copied' : 'Copy CSV'}
              </button>
            </div>
          )}

          {err && <div className="err">{err}</div>}
          <button className="primary" disabled={busy} onClick={save}>
            {busy ? 'Saving…' : 'Save shipment'}
          </button>
        </div>
        {showRFQ && (
          <PrintDoc title={`RFQ ${reference || ''}`} onClose={() => setShowRFQ(false)}>
            <RFQDoc reference={reference} origin={origin} notes={notes} lines={lines} skuIndex={skuIndex} />
          </PrintDoc>
        )}
      </div>
    </div>
  );
}

// The QA intake (replaces the Google Sheet), one line at a time: counted, damaged, and bin
// locations with qty per bin. "Save" on a line adds its good units (counted − damaged) to Shopify
// at Miami and its bin codes to the product's warehouse.bin_location metafield. Counts start
// blank, so nothing reaches stock that nobody typed; a saved line locks, and the server refuses a
// second count of it. knownBins = every location ID used so far, offered as type-ahead; any NEW
// code typed here is accepted (upper-cased server-side) and joins the list for next time.
export function ReceiveModal({ shipment, onClose, onDone, knownBins = [], skuIndex }) {
  const [lines, setLines] = useState(shipment.lines);
  const [drafts, setDrafts] = useState({}); // line id -> what is being typed
  const [busy, setBusy] = useState(null); // line id being saved
  const [errs, setErrs] = useState({}); // line id -> message
  const [over, setOver] = useState({}); // line id -> true when a large count needs confirming
  const [find, setFind] = useState('');
  const [changed, setChanged] = useState(false);

  const blank = { received: '', damaged: '', bins: [{ bin: '', qty: '' }] };
  const draftOf = (id) => drafts[id] || blank;
  const edit = (id, patch) => {
    setDrafts((d) => ({ ...d, [id]: { ...(d[id] || blank), ...patch } }));
    setErrs((e) => ({ ...e, [id]: '' }));
    setOver((o) => ({ ...o, [id]: false }));
  };
  const editBin = (id, bi, patch) => edit(id, { bins: draftOf(id).bins.map((b, k) => (k === bi ? { ...b, ...patch } : b)) });

  const typed = lines.some((l) => !l.receivedAt && draftOf(l.id).received !== '');
  const close = () => {
    if (typed && !window.confirm('You have counts that are not saved. Close anyway?')) return;
    (changed ? onDone : onClose)();
  };

  const save = async (line) => {
    if (busy) return;
    const d = draftOf(line.id);
    const good = Number(d.received) - (Number(d.damaged) || 0);
    const bins = d.bins.filter((b) => b.bin.trim());
    setBusy(line.id);
    setErrs((e) => ({ ...e, [line.id]: '' }));
    try {
      const res = await api.inboundReceive(shipment.id, {
        lines: [{
          id: line.id,
          received: Number(d.received),
          damaged: Number(d.damaged) || 0,
          // One bin with no quantity = everything went there.
          bins: bins.map((b) => ({ bin: b.bin, qty: b.qty === '' && bins.length === 1 ? good : Number(b.qty) || 0 })),
          confirmOver: !!over[line.id],
        }],
      });
      setLines(res.shipment.lines);
      setChanged(true);
      setDrafts((x) => ({ ...x, [line.id]: undefined }));
      setOver((o) => ({ ...o, [line.id]: false }));
      if (res.skipped?.includes(line.id)) {
        setErrs((e) => ({ ...e, [line.id]: 'Already counted by someone else. Your count was not added.' }));
      }
    } catch (e) {
      if (e?.status === 409) setOver((o) => ({ ...o, [line.id]: true }));
      setErrs((x) => ({ ...x, [line.id]: e?.detail || e?.message || 'Not saved' }));
    } finally {
      setBusy(null);
    }
  };

  const done = lines.filter((l) => l.receivedAt).length;
  const want = find.trim().toLowerCase();
  const shown = lines
    .filter((l) => !want || `${l.sku} ${l.title || ''}`.toLowerCase().includes(want))
    .sort((a, b) => Number(!!a.receivedAt) - Number(!!b.receivedAt));

  return (
    <div className="cart-overlay" onClick={close}>
      <div className="cart" onClick={(e) => e.stopPropagation()}>
        <div className="cart-head">
          <strong>Receive · {shipment.reference || shipment.origin || 'shipment'}</strong>
          <button className="x" onClick={close}>✕</button>
        </div>
        <div className="cart-body">
          <datalist id="bin-options">
            {knownBins.map((b) => (
              <option key={b} value={b} />
            ))}
          </datalist>
          <div className="rcv-top">
            <strong>{done} of {lines.length} lines counted</strong>
            <input className="rcv-find" placeholder="Find an item" value={find} onChange={(e) => setFind(e.target.value)} />
          </div>
          <div className="muted small">Count in the unit we sell. A set of 6 counts as 1.</div>
          {shown.length === 0 && <div className="muted center">No items match.</div>}
          {shown.map((l) => {
            if (l.receivedAt) {
              const good = Math.max(0, (l.received || 0) - (l.damaged || 0));
              return (
                <div className="rcv-line saved" key={l.id}>
                  <div className="rcv-head">
                    <span className="fsku">{l.sku}</span>
                    <span className="small muted">{l.title || ''} · counted {l.received} of {l.expected}{l.damaged ? ` · ${l.damaged} damaged` : ''}</span>
                  </div>
                  {l.shopifySynced ? (
                    <span className="rcv-good">✓ {good} added to Shopify</span>
                  ) : (
                    <span className="err small">Counted, but not in Shopify yet: {l.syncError || 'no answer'}. Open the shipment to retry.</span>
                  )}
                  {errs[l.id] && <div className="err small">{errs[l.id]}</div>}
                </div>
              );
            }
            const d = draftOf(l.id);
            const n = Number(d.received);
            const ready = d.received !== '' && Number.isInteger(n) && n >= 0;
            const good = Math.max(0, n - (Number(d.damaged) || 0));
            const diff = n - (l.expected || 0);
            // Placeholder = where this SKU lives in Shopify now (warehouse.bin_location).
            const cur = skuIndex?.get((l.sku || '').toLowerCase())?.product?.binLocation || [];
            return (
              <div className="rcv-line" key={l.id}>
                <div className="rcv-head">
                  <span className="fsku">{l.sku}</span>
                  <span className="small muted">{l.title || ''} · expected {l.expected}</span>
                </div>
                <div className="rcv-nums">
                  <label>
                    Counted
                    <input className="fqty" type="number" inputMode="numeric" min="0" value={d.received} onChange={(e) => edit(l.id, { received: e.target.value })} />
                  </label>
                  <label>
                    Damaged
                    <input className="fqty" type="number" inputMode="numeric" min="0" placeholder="0" value={d.damaged} onChange={(e) => edit(l.id, { damaged: e.target.value })} />
                  </label>
                  {ready && diff !== 0 && <span className="rcv-diff">{diff > 0 ? `${diff} more than expected` : `${-diff} short`}</span>}
                </div>
                <div className="rcv-bins">
                  {d.bins.map((b, bi) => (
                    <span className="rcv-bin" key={bi}>
                      <input
                        list="bin-options"
                        placeholder={cur[bi] || cur.join(', ') || 'Location (1D4)'}
                        value={b.bin}
                        onChange={(e) => editBin(l.id, bi, { bin: e.target.value })}
                      />
                      {d.bins.length > 1 && (
                        <input className="fqty" type="number" inputMode="numeric" min="0" placeholder="Qty" value={b.qty} onChange={(e) => editBin(l.id, bi, { qty: e.target.value })} />
                      )}
                    </span>
                  ))}
                  <button className="link" onClick={() => edit(l.id, { bins: [...d.bins, { bin: '', qty: '' }] })}>
                    + bin
                  </button>
                </div>
                {errs[l.id] && <div className="err small">{errs[l.id]}</div>}
                <button className="primary" disabled={!ready || !!busy} onClick={() => save(l)}>
                  {busy === l.id ? 'Saving…' : !ready ? 'Enter a count' : over[l.id] ? `Yes, add ${good} to Shopify` : `Save · add ${good} to Shopify`}
                </button>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
