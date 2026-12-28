import React, { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import * as sync from './sync.js';
import { api } from './api.js';
import { ProductCard } from './components/ProductCard.jsx';
import { BrowseView } from './components/BrowseView.jsx';
import { productRank, money, unitWholesalePrice, splitByAvailability } from './domain.js';
import { Cart } from './components/Cart.jsx';
import { CheckoutView } from './components/CheckoutView.jsx';
import { OrderFormView, ExitGate } from './components/OrderFormView.jsx';
import { ShareFormSheet } from './components/CustomerPicker.jsx';
import { ContactsView } from './components/ContactsView.jsx';
import { PendingView } from './components/PendingView.jsx';
import { OrdersView } from './components/OrdersView.jsx';
import { InboundView } from './components/InboundView.jsx';
import { PrintDoc, BlankFormDoc, OrderCopyDoc } from './components/PrintDocs.jsx';
import { Lookbook } from './components/Lookbook.jsx';
import { cart, useCart, cartCount, cartSubtotal } from './cart.js';

function useSync() {
  return useSyncExternalStore(sync.subscribe, sync.getState);
}

export default function App() {
  // PUBLIC entry: a customer scanned the booth QR (/?form=<event code>). No rep login — the
  // code gates a stripped catalog and the form submits into the shared pending pool.
  const formCode = new URLSearchParams(window.location.search).get('form');
  if (formCode != null) return <PublicOrderForm initialCode={formCode} />;
  return <RepApp />;
}

function RepApp() {
  const [auth, setAuth] = useState('checking'); // checking | in | out
  const [me, setMe] = useState(null);
  const loadMe = () =>
    api
      .me()
      .then((r) => {
        setMe(r.rep);
        setAuth('in');
        sync.init();
      })
      .catch(() => setAuth('out'));
  useEffect(() => {
    loadMe();
  }, []);

  if (auth === 'checking') return <div className="center muted">Loading…</div>;
  if (auth === 'out') return <Login onLoggedIn={loadMe} />;
  return <Shell me={me} />;
}

// Customer's own phone, via QR. Fetches the code-gated catalog; wrong/rotated code shows a
// friendly re-entry screen instead of an error wall.
function PublicOrderForm({ initialCode }) {
  const [code, setCode] = useState(initialCode);
  const [entry, setEntry] = useState(initialCode);
  const [catalog, setCatalog] = useState(null);
  const [state, setState] = useState('loading'); // loading | ready | badcode | error
  const [stage, setStage] = useState('auto'); // personalized links open on the lookbook first
  const [qty, setQty] = useState({}); // SHARED lookbook↔form order (variantId -> quantity)

  useEffect(() => {
    let dead = false;
    setState('loading');
    api
      .publicFormCatalog(code)
      .then((snap) => {
        if (dead) return;
        setCatalog(snap);
        setState('ready');
      })
      .catch((e) => {
        if (dead) return;
        setState(/401/.test(String(e?.message)) ? 'badcode' : 'error');
      });
    return () => {
      dead = true;
    };
  }, [code]);

  if (state === 'loading') return <div className="center muted">Loading the order form…</div>;

  if (state !== 'ready') {
    return (
      <div className="center">
        <div className="login">
          <h1>Baci Milano · Order Form</h1>
          <p className="muted small">
            {state === 'badcode'
              ? 'That show code isn’t valid — grab the current one from the booth.'
              : 'Could not load the form — check your signal and try again.'}
          </p>
          <input placeholder="Show code" value={entry} onChange={(e) => setEntry(e.target.value)} />
          <button className="primary" onClick={() => setCode(entry.trim())}>
            Open order form
          </button>
        </div>
      </div>
    );
  }

  const availability = {};
  for (const p of catalog.products || []) for (const v of p.variants) availability[v.id] = v.available ?? 0;

  // A price-free link has no order form behind it at all — the form is a pricing surface, and
  // the payload it would render has had every price stripped server-side. The lookbook IS the
  // whole experience: heart pieces, send the selection back as a quote request.
  const priceFree = catalog.config?.pricing === 'none';

  // Personalized links open on the lookbook (curated collections, big imagery) — now SHOPPABLE:
  // customers order directly on it, or tap through to the form (the qty state is shared, so
  // nothing is lost switching). Plain event codes go straight to the form.
  if (catalog.link && (priceFree || stage !== 'form')) {
    return (
      <Lookbook
        catalog={catalog}
        onStart={() => setStage('form')}
        cta="Browse the full order form ▸"
        availability={availability}
        qty={qty}
        onQty={setQty}
        mode="public"
        code={code}
        prefill={catalog.link}
        onReset={() => setQty({})}
      />
    );
  }

  return (
    <OrderFormView
      snapshot={catalog}
      config={catalog.config}
      availability={availability}
      mode="public"
      code={code}
      prefill={catalog.link || null}
      qty={qty}
      onQty={setQty}
      // Only offer the return trip when there IS a lookbook behind the form — a plain event-code
      // QR opens straight to the form and has nowhere to go back to.
      onBackToLookbook={catalog.link ? () => setStage('lookbook') : undefined}
    />
  );
}

function Login({ onLoggedIn }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (e) => {
    e.preventDefault();
    setErr('');
    setBusy(true);
    try {
      await api.login(email, password);
      onLoggedIn();
    } catch {
      setErr('Invalid email or password');
      setBusy(false);
    }
  };
  return (
    <div className="center">
      <div className="login">
        <h1>Baci Reps</h1>
        <form onSubmit={submit}>
          <input
            type="email"
            required
            placeholder="you@bacimilanousa.com"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
          <input
            type="password"
            required
            placeholder="Password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
          <button type="submit" disabled={busy}>
            {busy ? 'Signing in…' : 'Sign in'}
          </button>
          {err && <p className="err">{err}</p>}
        </form>
      </div>
    </div>
  );
}

function FreshnessBadge({ status, syncedAt }) {
  const t = syncedAt
    ? new Date(syncedAt).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })
    : '—';
  const map = {
    live: { cls: 'fresh live', text: `Live · synced ${t}` },
    reconnecting: { cls: 'fresh warn', text: `Reconnecting · as of ${t}` },
    offline: { cls: 'fresh off', text: `Offline · as of ${t}` },
  };
  const m = map[status] || map.offline;
  return <span className={m.cls}>{m.text}</span>;
}

function Shell({ me }) {
  const s = useSync();
  const [query, setQuery] = useState('');
  const [showCart, setShowCart] = useState(false);
  const [view, setView] = useState('browse'); // browse | pending | checkout | form (kiosk)
  const [pending, setPending] = useState(null);
  const [reviewing, setReviewing] = useState(null); // { pendingId, customer, notes }
  const [printing, setPrinting] = useState(null); // null | 'blank' | { order } (copy of current cart)
  const cartItems = useCart();
  const isCaptain = !!me?.isCaptain;
  const isAdmin = !!me?.isAdmin;

  const loadPending = useCallback(() => {
    api
      .pendingList()
      .then((r) => setPending(r.pending || []))
      .catch(() => {});
  }, []);

  // Refresh the pool on login, on SSE ping (a form just landed), and every 60s as a backstop.
  useEffect(() => {
    loadPending();
    window.addEventListener('pending-order', loadPending);
    const t = setInterval(loadPending, 60000);
    return () => {
      window.removeEventListener('pending-order', loadPending);
      clearInterval(t);
    };
  }, [loadPending]);

  const productIndex = useMemo(() => {
    const m = new Map();
    for (const p of s.snapshot?.products || []) m.set(p.id, p);
    return m;
  }, [s.snapshot]);

  const variantIndex = useMemo(() => {
    const m = new Map();
    for (const p of s.snapshot?.products || []) for (const v of p.variants) m.set(v.id, { product: p, variant: v });
    return m;
  }, [s.snapshot]);

  const results = useMemo(() => {
    const products = s.snapshot?.products || [];
    const q = query.trim().toLowerCase();
    if (!q) return [];
    const lowT = s.config?.lowThreshold ?? 10;
    return products
      .filter(
        (p) =>
          p.title.toLowerCase().includes(q) ||
          (p.productType || '').toLowerCase().includes(q) ||
          (p.materials || []).some((m) => m.toLowerCase().includes(q)) ||
          p.variants.some(
            (v) =>
              (v.sku || '').toLowerCase().includes(q) ||
              (v.title !== 'Default Title' && (v.title || '').toLowerCase().includes(q))
          )
      )
      .sort((a, b) => productRank(a, s.availability, lowT) - productRank(b, s.availability, lowT))
      .slice(0, 60);
  }, [query, s.snapshot, s.availability, s.config]);

  if (!s.snapshot) return <div className="center muted">Syncing catalog…</div>;

  // Form stage replaces the whole shell: all-encompassing lookbook → curate → share/present.
  if (view === 'form') {
    return (
      <FormStage
        snapshot={s.snapshot}
        config={s.config}
        availability={s.availability}
        me={me}
        onExit={() => setView('browse')}
      />
    );
  }

  // One pool, two tabs. Quote requests come off price-free lookbooks — the customer never saw a
  // price, so these are interest lists to be priced and quoted back, not orders to confirm.
  // Keeping them out of Pending stops a rep from confirming one as if it were a placed order.
  const orders = (pending || []).filter((p) => p.intent !== 'quote');
  const quotes = (pending || []).filter((p) => p.intent === 'quote');
  const pendingCount = orders.filter((p) => p.status === 'pending').length;
  const quoteCount = quotes.filter((p) => p.status === 'pending').length;
  const showCheckout = isCaptain && view === 'checkout';
  const showPending = view === 'pending';
  const showQuotes = view === 'quotes';
  const showOrders = view === 'orders';
  const showContacts = view === 'contacts';
  const showInbound = isAdmin && view === 'inbound';

  // A rep opened a submitted form: seed the normal cart with its lines (priced from the live
  // snapshot) and open the standard review drawer with the buyer's info prefilled.
  const openPending = (p) => {
    const pct = s.config?.discountPct ?? 50;
    cart.clear();
    let skipped = 0;
    for (const l of p.lines || []) {
      const hit = variantIndex.get(l.variantId);
      if (!hit) {
        skipped++;
        continue;
      }
      const { product, variant } = hit;
      cart.add({
        variantId: variant.id,
        productId: product.id,
        title: product.title,
        sku: variant.sku,
        image: product.image,
        unit: unitWholesalePrice(variant, pct),
        msrp: variant.retailPrice,
        origin: product.countryOfOrigin,
        casePack: variant.casePack,
        moq: variant.moq,
        qty: Number(l.quantity) || 1,
      });
    }
    if (skipped > 0) window.alert(`${skipped} submitted item(s) are no longer in the catalog and were skipped.`);
    // Land the review on the Browse tab (not the Pending list) so closing the drawer reveals the
    // catalog + cart bar — the rep can add products to the pending order, then reopen the review.
    setView('browse');
    const c = p.customer || {};
    const hasCustomer = c.company || c.contact || c.email || c.phone;
    setReviewing({
      pendingId: p.id,
      intent: p.intent,
      customer: hasCustomer
        ? {
            id: null,
            name: c.company || c.contact || '',
            email: c.email || '',
            phone: c.phone || '',
            isB2B: false,
            location: '',
            specialty: '',
            collectionsOfInterest: [],
            onlineOnly: false,
            address: { address1: '', address2: '', city: '', province: '', zip: '', country: 'US' },
          }
        : null,
      notes: [c.contact && c.company ? `Contact: ${c.contact}` : '', p.notes || ''].filter(Boolean).join('\n'),
    });
    setShowCart(true);
  };

  const dismissPending = async (p) => {
    if (!window.confirm('Dismiss this order form? It will not become an order.')) return;
    try {
      await api.dismissPending(p.id);
    } catch {
      /* list refresh will reconcile */
    }
    loadPending();
  };

  // Closing the drawer does NOT end a pending review — the rep can browse, ADD more items
  // (client asked for adjustments), and reopen via the cart bar with the client still attached.
  // The review ends only on confirm (finishReview) or an explicit discard.
  const closeCart = () => setShowCart(false);

  const finishReview = () => {
    setShowCart(false);
    if (reviewing) {
      setReviewing(null);
      loadPending();
    }
  };

  const discardReview = () => {
    cart.clear();
    setReviewing(null);
    setShowCart(false);
  };

  return (
    <div className="app">
      <header>
        <div className="hrow">
          <strong>Baci Reps</strong>
          <span className="badges">
            <button
              className="hbtn"
              title={cartItems.length ? 'Print a copy of the current order' : 'Print the blank order form'}
              onClick={() =>
                setPrinting(
                  cartItems.length
                    ? { order: { lines: splitByAvailability(cartItems, s.availability), customer: null, notes: '', appliedPct: 0, result: null } }
                    : 'blank'
                )
              }
            >
              🖨
            </button>
            <button className="hbtn" onClick={() => setView('form')} title="Hand the tablet to a customer">
              📋 Form
            </button>
            {s.snapshot.showcase && (
              <span className="showcase-pill">Showcase · {s.snapshot.products.length}</span>
            )}
            <FreshnessBadge status={s.status} syncedAt={s.syncedAt} />
          </span>
        </div>
        <div className="tabs">
          <button className={view === 'browse' ? 'tab active' : 'tab'} onClick={() => setView('browse')}>
            Browse
          </button>
          <button className={showPending ? 'tab active' : 'tab'} onClick={() => setView('pending')}>
            Pending{pendingCount > 0 ? ` · ${pendingCount}` : ''}
          </button>
          <button className={showQuotes ? 'tab active' : 'tab'} onClick={() => setView('quotes')}>
            Quotes{quoteCount > 0 ? ` · ${quoteCount}` : ''}
          </button>
          <button className={showOrders ? 'tab active' : 'tab'} onClick={() => setView('orders')}>
            Orders
          </button>
          <button className={showContacts ? 'tab active' : 'tab'} onClick={() => setView('contacts')}>
            Contacts
          </button>
          {isCaptain && (
            <button className={view === 'checkout' ? 'tab active' : 'tab'} onClick={() => setView('checkout')}>
              Checkout
            </button>
          )}
          {isAdmin && (
            <button className={view === 'inbound' ? 'tab active' : 'tab'} onClick={() => setView('inbound')}>
              Inbound
            </button>
          )}
        </div>
        {!showCheckout && !showPending && !showQuotes && !showOrders && !showInbound && !showContacts && (
          <input
            className="search"
            placeholder="Search SKU, name, or type…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            autoFocus
          />
        )}
      </header>
      <main>
        {showContacts ? (
          <ContactsView />
        ) : showInbound ? (
          <InboundView snapshot={s.snapshot} />
        ) : showCheckout ? (
          <CheckoutView config={s.config} />
        ) : showPending ? (
          <PendingView pending={orders} onOpen={openPending} onDismiss={dismissPending} />
        ) : showQuotes ? (
          <PendingView pending={quotes} onOpen={openPending} onDismiss={dismissPending} intent="quote" />
        ) : showOrders ? (
          <OrdersView canPrepare={isCaptain || isAdmin} currency={s.config?.currency} />
        ) : query.trim() ? (
          <>
            {results.map((p) => (
              <ProductCard
                key={p.id}
                product={p}
                availability={s.availability}
                config={s.config}
                productIndex={productIndex}
              />
            ))}
            {results.length === 0 && <div className="center muted">No matches.</div>}
          </>
        ) : (
          <BrowseView
            products={s.snapshot.products}
            availability={s.availability}
            config={s.config}
            productIndex={productIndex}
          />
        )}
      </main>

      {!showCheckout && !showPending && !showOrders && !showInbound && !showContacts && cartItems.length > 0 && (
        <button className="cartbar" onClick={() => setShowCart(true)}>
          <span>
            {cartCount(cartItems)} item{cartCount(cartItems) !== 1 ? 's' : ''}
          </span>
          <span>Review order · {money(cartSubtotal(cartItems), s.config?.currency || 'USD')}</span>
        </button>
      )}
      {showCart && (
        <Cart
          config={s.config}
          availability={s.availability}
          pendingId={reviewing?.pendingId}
          pendingIntent={reviewing?.intent}
          initialCustomer={reviewing?.customer}
          initialNotes={reviewing?.notes}
          onClose={closeCart}
          onFinished={finishReview}
          onDiscard={reviewing ? discardReview : undefined}
        />
      )}
      {printing === 'blank' && (
        <PrintDoc title="Blank order form" onClose={() => setPrinting(null)}>
          <BlankFormDoc snapshot={s.snapshot} config={s.config} />
        </PrintDoc>
      )}
      {printing && printing !== 'blank' && (
        <PrintDoc title="Order copy" onClose={() => setPrinting(null)}>
          <OrderCopyDoc order={{ ...printing.order, payInFull: s.config?.payInFull }} currency={s.config?.currency || 'USD'} leadTime={s.config?.leadTime} depositPctHint={s.config?.depositPct?.new_customer} />
        </PrintDoc>
      )}
    </div>
  );
}

// The Form stage — the selling surface behind the 📋 Form button. Opens on the ALL-encompassing
// lookbook (every catalogue collection), which the rep sculpts down with the curation chips.
// From the same curated state it forks two ways:
//   🔗 Share    → a form link carrying this curation (recipient optional; blank = generic
//                 logo-over-hero lookbook), created via the existing ShareFormSheet.
//   Present ▸  → locks THIS tablet into the customer-facing lookbook → order form (kiosk
//                 mode); escaping either requires the rep password (ExitGate).
function FormStage({ snapshot, config, availability, me, onExit }) {
  const [excluded, setExcluded] = useState(() => new Set()); // collection handles hidden by the rep
  const [stage, setStage] = useState('curate'); // curate | present | form
  const [share, setShare] = useState(false);
  const [lockAsk, setLockAsk] = useState(false);
  const [qty, setQty] = useState({}); // SHARED lookbook↔form order (variantId -> quantity)
  // Present price-free at the booth too: same heart-and-quote flow the shared link gives, for a
  // buyer standing in front of you who shouldn't be shown trade pricing yet.
  const [priceFree, setPriceFree] = useState(false);

  const all = config?.formCollections || [];

  // Same trim the server applies to personalized links: products filtered to the kept
  // collections, section list to match. Untouched curation passes the full catalog through
  // (including "Everything else" items that live outside the catalogue collections).
  const filtered = useMemo(() => {
    const sel = all.filter((c) => !excluded.has(c.handle));
    // Kiosk runs on the rep's own logged-in device, so the full-price snapshot is legitimately
    // in memory here; price-free is a presentation choice, not a data boundary. (On a SHARED
    // link the prices are stripped server-side instead — see snapshot.stripPricing.)
    const pricing = priceFree ? 'none' : undefined;
    if (sel.length === all.length) return { products: snapshot.products, config: { ...config, pricing } };
    const set = new Set(sel.map((c) => c.handle));
    return {
      products: (snapshot.products || []).filter((p) => (p.collections || []).some((c) => set.has(c.handle))),
      config: { ...config, formCollections: sel, pricing },
    };
  }, [snapshot, config, all, excluded, priceFree]);

  const toggle = (handle) =>
    setExcluded((s) => {
      const n = new Set(s);
      if (n.has(handle)) n.delete(handle);
      else n.add(handle);
      return n;
    });

  if (stage === 'form') {
    return (
      <OrderFormView
        snapshot={{ ...snapshot, products: filtered.products }}
        config={filtered.config}
        availability={availability}
        mode="kiosk"
        me={me}
        onExit={onExit}
        qty={qty}
        onQty={setQty}
        // Presented at the booth: back returns to the customer-facing lookbook, not the rep's
        // curation screen, so the customer never sees the rep tooling.
        onBackToLookbook={() => setStage('present')}
      />
    );
  }

  if (stage === 'present') {
    return (
      <>
        <Lookbook
          catalog={filtered}
          onStart={() => setStage('form')}
          cta="Browse the full order form ▸"
          availability={availability}
          qty={qty}
          onQty={setQty}
          mode="kiosk"
          onReset={() => setQty({})}
        />
        <button className="lb-lock" onClick={() => setLockAsk(true)} aria-label="Rep: exit presentation">
          🔒
        </button>
        {lockAsk && (
          <ExitGate
            me={me}
            onExit={() => {
              setLockAsk(false);
              setStage('curate');
            }}
            onCancel={() => setLockAsk(false)}
          />
        )}
      </>
    );
  }

  // --- curate ---
  const selCount = all.length - excluded.size;
  return (
    <div className="curate-wrap">
      <div className="curate-bar">
        <div className="curate-row">
          <button className="hbtn" onClick={onExit} aria-label="Close form stage">
            ✕
          </button>
          <strong>
            Form · {selCount}/{all.length} collections
          </strong>
          <span className="curate-actions">
            <button
              className={priceFree ? 'hbtn on' : 'hbtn'}
              onClick={() => setPriceFree((v) => !v)}
              aria-pressed={priceFree}
              title={priceFree ? 'Prices hidden — customers heart pieces for a quote' : 'Prices showing'}
            >
              {priceFree ? '♡ No prices' : '$ Prices on'}
            </button>
            <button className="hbtn" onClick={() => setShare(true)}>
              🔗 Share
            </button>
            <button className="hbtn curate-go" onClick={() => setStage('present')}>
              Present ▸
            </button>
          </span>
        </div>
        <div className="chips curate-chips">
          {all.map((c) => (
            <button
              key={c.handle}
              className={excluded.has(c.handle) ? 'chip' : 'chip on'}
              onClick={() => toggle(c.handle)}
            >
              {c.title}
            </button>
          ))}
        </div>
      </div>
      <Lookbook
        catalog={filtered}
        onStart={() => setStage('present')}
        cta="Present at kiosk ▸"
        availability={availability}
        qty={qty}
        onQty={setQty}
        mode="kiosk"
        onReset={() => setQty({})}
      />
      {share && (
        <ShareFormSheet
          mainCollections={all}
          initialSelected={excluded.size ? filtered.config.formCollections.map((c) => c.handle) : []}
          initialPricing={priceFree ? 'none' : 'wholesale'}
          onClose={() => setShare(false)}
        />
      )}
    </div>
  );
}
