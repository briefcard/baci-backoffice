// One order = one draft = one payment, pre-order items included. Shopify is a stand-in.
import test from 'node:test';
import assert from 'node:assert/strict';

delete process.env.DATABASE_URL;
delete process.env.PAY_IN_FULL;
process.env.SHOPIFY_ADMIN_TOKEN = 'test';
process.env.SHOPIFY_STORE = 'test.myshopify.com';
const { cfg } = await import('../src/config.js');
const { cache } = await import('../src/snapshot.js');
const { createOrders } = await import('../src/orders.js');
const { listOrders } = await import('../src/orderbook.js');
const { refreshDeposits } = await import('../src/deposits.js');
const { createShipment } = await import('../src/inbound.js');

const drafts = [];
let paid = null; // what Shopify says about the order the draft became
globalThis.fetch = async (_url, { body }) => {
  const { query, variables } = JSON.parse(body);
  let data = {};
  if (query.includes('draftOrderCreate')) {
    drafts.push(variables.input);
    const id = `gid://shopify/DraftOrder/${drafts.length}`;
    data = { draftOrderCreate: { draftOrder: { id, name: `#D${drafts.length}`, invoiceUrl: 'https://x/invoices/1', totalPriceSet: { presentmentMoney: { amount: '100.00' } } }, userErrors: [] } };
  } else if (query.includes('DraftStatus')) {
    data = { nodes: variables.ids.map((id) => ({ id, status: paid ? 'COMPLETED' : 'OPEN', completedAt: paid ? '2027-01-13T10:00:00Z' : null, order: paid && { id: 'o', name: '#2000', displayFinancialStatus: paid, displayFulfillmentStatus: 'UNFULFILLED' } })) };
  }
  return { ok: true, json: async () => ({ data }) };
};
cache.products = [
  { id: 'p1', title: 'Plate', variants: [{ id: 'A', sku: 'PLATE', title: 'Default Title', retailPrice: 100, available: 3 }] },
  { id: 'p2', title: 'Cup', variants: [{ id: 'B', sku: 'CUP', title: 'Default Title', retailPrice: 40, available: 0 }] },
];
const rep = { name: 'Rep', email: 'rep@test' };

test('in-stock and pre-order items go on one held draft for the full amount', async () => {
  await createShipment('test', { reference: 'PIF-1', status: 'ordered', lines: [{ sku: 'CUP', variantId: 'B', expected: 5 }] });
  const res = await createOrders(rep, { lines: [{ variantId: 'A', quantity: 5 }, { variantId: 'B', quantity: 2 }], notes: 'Call first' });
  assert.equal(drafts.length, 1);
  const d = drafts[0];
  assert.deepEqual(d.lineItems.map((l) => [l.variantId, l.quantity, l.appliedDiscount.value]), [['A', 5, 50], ['B', 2, 50]]);
  assert.ok(d.reserveInventoryUntil, 'units must be held or the payment page calls them sold out');
  assert.ok(d.tags.includes('pay-in-full') && d.tags.includes('has-preorder'));
  assert.ok(!d.tags.some((t) => /deposit|backorder|ready-to-ship/.test(t)));
  assert.match(d.note, /^Call first\n\n.*4 units\): PLATE x2, CUP x2\./);
  assert.deepEqual([res.backorder, res.deposit, res.ready.payInFull, res.ready.laterUnits], [null, undefined, true, 4]);
  const o = (await listOrders()).find((x) => x.id === res.orderId);
  assert.deepEqual(o.lines.map((l) => [l.readyQty, l.backorderQty]), [[3, 2], [0, 2]]);
});

test('units on the way are held for the order only once Shopify says it is paid', async () => {
  const firm = async () => (await listOrders())[0].lines.flatMap((l) => l.allocations).every((a) => a.firm);
  await refreshDeposits({ force: true });
  assert.equal(await firm(), false);
  paid = 'PENDING';
  await refreshDeposits({ force: true });
  assert.equal(await firm(), false);
  paid = 'PAID';
  assert.equal(await refreshDeposits({ force: true }), 1);
  assert.equal(await firm(), true);
  assert.equal(await refreshDeposits({ force: true }), 0); // not recorded twice
});

test('an order that is all in stock is one ready-to-ship draft', async () => {
  drafts.length = 0;
  await createOrders(rep, { lines: [{ variantId: 'A', quantity: 2 }] });
  assert.equal(drafts.length, 1);
  assert.ok(drafts[0].tags.includes('ready-to-ship') && !drafts[0].tags.includes('has-preorder'));
});

test('PAY_IN_FULL=false still makes ready, backorder and deposit drafts', async () => {
  drafts.length = 0;
  cfg.payInFull = false;
  const res = await createOrders(rep, { lines: [{ variantId: 'A', quantity: 5 }] });
  cfg.payInFull = true;
  assert.equal(drafts.length, 3);
  assert.ok(res.ready && res.backorder && res.deposit);
});
