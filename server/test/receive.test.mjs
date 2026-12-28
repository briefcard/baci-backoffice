// Receiving: a stand-in for Shopify records every stock write, so these tests can prove that no
// path adds units twice or adds units nobody counted.   cd server && npm test
// Set TEST_DATABASE_URL to an EMPTY scratch Postgres database to run the same tests on Postgres.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';

process.env.DATABASE_URL = process.env.TEST_DATABASE_URL || '';
process.env.SHOPIFY_ADMIN_TOKEN = 'test-token';
process.env.SHOPIFY_STORE = 'example.myshopify.com';

let stock = 0; // units Shopify holds
let mode = 'ok'; // ok | refuse | lost (applied, but the answer never arrives)
const seen = new Map(); // key -> delta: Shopify applies a key once
const calls = [];
globalThis.fetch = async (_url, { body }) => {
  const { query, variables } = JSON.parse(body);
  const reply = (data) => ({ ok: true, json: async () => ({ data }) });
  if (query.includes('inventoryItem { id }')) return reply({ productVariant: { id: variables.id, product: { id: 'p' }, inventoryItem: { id: 'i' } } });
  if (query.includes('inventoryAdjustQuantities')) {
    assert.match(query, /@idempotent\(key: \$key\)/);
    assert.ok(variables.key, 'every stock write carries a key');
    const c = variables.input.changes[0];
    assert.ok('changeFromQuantity' in c);
    calls.push({ key: variables.key, delta: c.delta });
    if (mode === 'refuse') return reply({ inventoryAdjustQuantities: { userErrors: [{ message: 'refused' }] } });
    if (!seen.has(variables.key)) { seen.set(variables.key, c.delta); stock += c.delta; }
    if (mode === 'lost') throw new Error('socket hang up');
    return reply({ inventoryAdjustQuantities: { userErrors: [] } });
  }
  return reply({ metafieldsSet: { userErrors: [] } });
};

const { pool, runMigrations } = await import('../src/db.js');
await runMigrations();
after(() => pool?.end());
const { createShipment, updateShipment, receiveShipment, resyncShipment, getShipment } = await import('../src/inbound.js');

let n = 0;
const make = (...expected) => {
  stock = 0; mode = 'ok'; calls.length = 0;
  return createShipment('test', { reference: `R-${Date.now()}-${++n}`, status: 'arrived', lines: expected.map((e) => ({ sku: `S${++n}`, variantId: `gid://shopify/ProductVariant/r${n}`, expected: e })) });
};
const count = (ship, i, received, extra = {}) => receiveShipment(ship.id, 'test', { lines: [{ id: ship.lines[i].id, received, ...extra }] });

test('saving one line adds only that line, and the shipment stays open', async () => {
  const ship = await make(10, 20);
  const res = await count(ship, 0, 9, { damaged: 2, bins: [{ bin: 'k1a', qty: 7 }] });
  assert.equal(stock, 7);
  assert.equal(res.status, 'receiving');
  assert.equal(res.lines.filter((l) => l.receivedAt).length, 1);
  assert.equal((await count(ship, 1, 20)).status, 'received');
  assert.equal(stock, 27);
});

test('counting the same line again adds nothing', async () => {
  const ship = await make(10, 5);
  await count(ship, 0, 10);
  const again = await count(ship, 0, 8);
  assert.deepEqual(again.skipped, [ship.lines[0].id]);
  assert.equal(stock, 10);
  assert.equal((await getShipment(ship.id)).lines.find((l) => l.id === ship.lines[0].id).received, 10);
});

test('two phones saving the same line at once add it once', async () => {
  const ship = await make(10, 5);
  const both = await Promise.all([count(ship, 0, 10), count(ship, 0, 10)]);
  assert.equal(stock, 10);
  assert.equal(both.filter((r) => r.skipped.length).length, 1);
});

test('two phones saving different lines at once keep both counts', async () => {
  const ship = await make(10, 5, 7);
  await Promise.all([count(ship, 0, 10), count(ship, 1, 5), count(ship, 2, 7)]);
  assert.equal(stock, 22);
  const now = await getShipment(ship.id);
  assert.equal(now.status, 'received');
  assert.ok(now.lines.every((l) => l.receivedAt && l.shopifySynced));
});

test('a blank or invalid count saves nothing', async () => {
  const ship = await make(10, 5);
  for (const bad of [undefined, null, '', 'abc', -1, 2.5]) await assert.rejects(() => count(ship, 0, bad), /Enter the counted quantity/);
  await assert.rejects(() => count(ship, 0, 3, { damaged: 4 }), /Damaged is more than counted/);
  // One bad line in a group stops the whole group.
  await assert.rejects(() => receiveShipment(ship.id, 'test', { lines: [{ id: ship.lines[0].id, received: 10 }, { id: ship.lines[1].id }] }));
  assert.equal(calls.length, 0);
  assert.ok((await getShipment(ship.id)).lines.every((l) => !l.receivedAt));
});

test('pieces counted for a set are stopped until confirmed', async () => {
  const ship = await make(118, 5);
  await assert.rejects(() => count(ship, 0, 708), (e) => e.code === 'OVER_COUNT');
  assert.equal(stock, 0);
  await count(ship, 0, 708, { confirmOver: true });
  assert.equal(stock, 708);
});

test('a lost answer can be retried without adding the units twice', async () => {
  const ship = await make(10, 5);
  mode = 'lost';
  const res = await count(ship, 0, 10);
  assert.equal(res.lines.find((l) => l.id === ship.lines[0].id).shopifySynced, false);
  // Saving the editor in between must not lose the key or the count.
  await updateShipment(ship.id, 'test', { lines: res.lines.map(({ id, sku, title, expected, variantId }) => ({ id, sku, title, expected, variantId })) });
  mode = 'ok';
  const retry = await resyncShipment(ship.id, 'test');
  assert.equal(retry.synced, 1);
  assert.equal(calls[0].key, calls[1].key);
  assert.equal(stock, 10);
  await resyncShipment(ship.id, 'test');
  assert.equal(stock, 10);
});

test('a refused write is retried as a new request', async () => {
  const ship = await make(10, 5);
  mode = 'refuse';
  await count(ship, 0, 10);
  assert.equal(stock, 0);
  mode = 'ok';
  await resyncShipment(ship.id, 'test');
  assert.notEqual(calls[0].key, calls[1].key);
  assert.equal(stock, 10);
});

test('a shipment already marked received cannot add stock', async () => {
  const ship = await make(600);
  await updateShipment(ship.id, 'test', { status: 'received' });
  await assert.rejects(() => count(ship, 0, 600), /already received/);
  assert.equal(calls.length, 0);
});

test('saving the editor while a count is being saved keeps the count', async () => {
  const ship = await make(10, 5);
  const plain = ship.lines.map(({ id, sku, title, expected, variantId }) => ({ id, sku, title, expected, variantId }));
  await Promise.all([count(ship, 0, 10), updateShipment(ship.id, 'test', { notes: 'x', lines: plain })]);
  assert.equal((await count(ship, 0, 10)).skipped.length, 1);
  assert.equal(stock, 10);
});
