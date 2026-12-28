// Contacts: stand-ins for Claude and Shopify, so these tests send nothing anywhere.
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.ANTHROPIC_API_KEY = 'test-key';
process.env.SHOPIFY_ADMIN_TOKEN = 'test-token';
process.env.SHOPIFY_STORE = 'example.myshopify.com';

const EMPTY = { company: '', contactName: '', title: '', email: '', phone: '', website: '', address1: '', address2: '', city: '', province: '', zip: '', country: '' };
let card, claudeStatus, stop, people, writes, rejectPhone, rejectAddress;
beforeEach(() => { card = {}; claudeStatus = 200; stop = 'end_turn'; people = []; writes = []; rejectPhone = rejectAddress = false; });

globalThis.fetch = async (url, { body }) => {
  const b = JSON.parse(body);
  if (String(url).includes('anthropic')) {
    assert.equal(b.messages[0].content[0].type, 'image');
    if (claudeStatus !== 200) return { ok: false, status: claudeStatus, json: async () => ({ error: { type: 'x', message: 'secret reason' } }) };
    return { ok: true, json: async () => ({ stop_reason: stop, content: [{ type: 'text', text: JSON.stringify({ kind: 'contact', ...EMPTY, ...card }) }] }) };
  }
  const { query, variables: v } = b;
  const reply = (data) => ({ ok: true, json: async () => ({ data }) });
  if (query.includes('customers(')) return reply({ customers: { nodes: people } });
  if (query.includes('tagsAdd')) { writes.push(['tag', v]); return reply({ tagsAdd: { userErrors: [] } }); }
  if (query.includes('customerCreate')) {
    writes.push(['create', v.input]);
    if (rejectPhone && v.input.phone) return reply({ customerCreate: { customer: null, userErrors: [{ message: 'Phone is invalid' }] } });
    return reply({ customerCreate: { customer: { id: 'gid://shopify/Customer/1', displayName: 'New', tags: v.input.tags || [] }, userErrors: [] } });
  }
  if (query.includes('customerAddressCreate')) { writes.push(['address', v.address]); return reply({ customerAddressCreate: { userErrors: rejectAddress ? [{ message: 'bad' }] : [] } }); }
  throw new Error('unexpected call');
};

const { readContactCard, hasCardNumber } = await import('../src/contactScan.js');
const { saveContact, eventTag, toE164, isRepeatCustomer } = await import('../src/customers.js');
const photo = { data: 'aGk=', mediaType: 'image/jpeg' };

test('a business card comes back as clean fields', async () => {
  card = { company: ' Trove  Interiors ', contactName: 'Ashley Bunn', email: 'ASHLEY@Trove.com', phone: '919-555-0100' };
  const c = await readContactCard(photo);
  assert.equal(c.company, 'Trove Interiors');
  assert.equal(c.email, 'ashley@trove.com');
});
test('a payment card is refused, however it is labelled', async () => {
  card = { kind: 'payment_card' };
  await assert.rejects(readContactCard(photo), /payment card/);
  card = { company: 'BANK', contactName: 'A B', phone: '4111 1111 1111 1111' };
  await assert.rejects(readContactCard(photo), (e) => /payment card/.test(e.message) && !/4111/.test(e.message));
  assert.equal(hasCardNumber('+1 919 555 0100'), false);
});
test('an unreadable email is dropped, an empty or cut-short reading is refused', async () => {
  card = { company: 'X', email: 'not an email' };
  assert.equal((await readContactCard(photo)).email, '');
  card = {};
  await assert.rejects(readContactCard(photo), /No contact found/);
  card = { company: 'X' }; stop = 'max_tokens';
  await assert.rejects(readContactCard(photo), /could not be read/);
});
test('reps never see the provider error text', async () => {
  claudeStatus = 401;
  await assert.rejects(readContactCard(photo), (e) => e.status === 502 && !/secret/.test(e.message));
});
test('a new contact is created with the event tag, company and address', async () => {
  const r = await saveContact({ company: 'Trove', contactName: 'Ashley Ladd Bunn', email: 'a@t.com', phone: '(919) 555-0100', address1: '1 Main', city: 'Kitty Hawk', province: 'nc', event: 'Atlanta Market 2027' }, 'rep@x.com');
  assert.equal(r.existed, false);
  const [, input] = writes[0];
  assert.deepEqual(input.tags, ['atlanta-market-2027']);
  assert.equal(input.phone, '+19195550100');
  assert.equal(input.lastName, 'Bunn');
  assert.equal(input.metafields[0].value, 'Trove');
  assert.equal(writes[1][1].provinceCode, 'NC');
  assert.ok(!('emailMarketingConsent' in input));
});
test('an existing customer only gets the tag', async () => {
  people = [{ id: 'gid://shopify/Customer/9', displayName: 'Old', tags: [], defaultEmailAddress: { emailAddress: 'A@t.com' } }];
  const r = await saveContact({ email: 'a@t.com', contactName: 'Wrong Name', phone: '9195550100', event: 'Atlanta' });
  assert.equal(r.existed, true);
  assert.deepEqual(writes.map((w) => w[0]), ['tag']);
});
test('a near match on email is not treated as the same person', async () => {
  people = [{ id: 'gid://shopify/Customer/9', tags: [], defaultEmailAddress: { emailAddress: 'aa@t.com' } }];
  assert.equal((await saveContact({ email: 'a@t.com' })).existed, false);
});
test('a refused phone or address keeps the contact and says so', async () => {
  rejectPhone = rejectAddress = true;
  const r = await saveContact({ email: 'a@t.com', phone: '12', contactName: 'A B', address1: '1', city: 'X' });
  assert.equal(r.warnings.length, 2);
  assert.match(writes[1][1].note, /Phone: 12/);
});
test('an event name can never make someone a repeat customer', () => {
  assert.equal(isRepeatCustomer([eventTag('B2B Show 2027')]), false);
  assert.equal(eventTag('Atlanta Market 2027'), 'atlanta-market-2027');
  assert.equal(toE164('+39 02 1234567'), '+39021234567');
});
test('no email and no phone is refused before Shopify is called', async () => {
  await assert.rejects(saveContact({ company: 'X' }), /email or a phone/);
  assert.equal(writes.length, 0);
});
