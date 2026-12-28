// Customer search + resolve + profile upsert, so reps pick an existing Shopify customer instead
// of retyping their info (avoids duplicates) and can fill out a wholesale profile — location,
// specialty, collections of interest, plus the real ship-to address — right from the order flow.
//
// "Repeat"/B2B tier (for the backorder deposit) is decided SERVER-SIDE from the customer's live
// Shopify tags — never trusted from the client.
import { shopifyGraphQL } from './shopify.js';

const ONLINE_ONLY = 'ONLINE ONLY';

const CUSTOMER_FIELDS = `id displayName firstName lastName tags
  defaultEmailAddress { emailAddress }
  defaultPhoneNumber { phoneNumber }
  defaultAddress { address1 address2 city provinceCode zip countryCodeV2 }
  loc: metafield(namespace: "b2b", key: "location") { value }
  spec: metafield(namespace: "b2b", key: "specialty") { value }
  coi: metafield(namespace: "b2b", key: "collections_of_interest") { value }`;

const SEARCH_CUSTOMERS = `query($q: String!) {
  customers(first: 8, query: $q) { nodes { ${CUSTOMER_FIELDS} } }
}`;

const GET_CUSTOMER_BY_ID = `query($id: ID!) { customer(id: $id) { ${CUSTOMER_FIELDS} } }`;

const FIND_CUSTOMER_BY_EMAIL = `query($q: String!) {
  customers(first: 1, query: $q) { nodes { ${CUSTOMER_FIELDS} } }
}`;

const CUSTOMER_CREATE = `mutation($input: CustomerInput!) {
  customerCreate(input: $input) { customer { ${CUSTOMER_FIELDS} } userErrors { field message } }
}`;

const CUSTOMER_UPDATE = `mutation($input: CustomerInput!) {
  customerUpdate(input: $input) { customer { ${CUSTOMER_FIELDS} } userErrors { field message } }
}`;

const ADDRESS_CREATE = `mutation($customerId: ID!, $address: MailingAddressInput!) {
  customerAddressCreate(customerId: $customerId, address: $address, setAsDefault: true) {
    address { id } userErrors { field message }
  }
}`;

function parseList(value) {
  try {
    const v = JSON.parse(value || '[]');
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

function toClientShape(c) {
  if (!c) return null;
  const a = c.defaultAddress || {};
  return {
    id: c.id,
    name: c.displayName || [c.firstName, c.lastName].filter(Boolean).join(' ') || '',
    email: c.defaultEmailAddress?.emailAddress || '',
    phone: c.defaultPhoneNumber?.phoneNumber || '',
    isB2B: isRepeatCustomer(c.tags),
    location: c.loc?.value || '',
    specialty: c.spec?.value || '',
    collectionsOfInterest: parseList(c.coi?.value),
    onlineOnly: (c.loc?.value || '').trim().toUpperCase() === ONLINE_ONLY,
    address: {
      address1: a.address1 || '',
      address2: a.address2 || '',
      city: a.city || '',
      province: a.provinceCode || '',
      zip: a.zip || '',
      country: a.countryCodeV2 || 'US',
    },
  };
}

// "Repeat"/B2B tier = the Shopify customer record carries a tag containing "b2b" (owner's rule).
export function isRepeatCustomer(tags) {
  return Array.isArray(tags) && tags.some((t) => /b2b/i.test(String(t)));
}

// Map a fetched customer's defaultAddress node → a MailingAddressInput for a draft order's
// shipping/billing. Uses Shopify's already-normalized codes, so it's safe to send verbatim.
function defaultAddressToInput(a) {
  if (!a || !a.address1 || !a.city) return null;
  const out = { address1: a.address1, city: a.city };
  if (a.address2) out.address2 = a.address2;
  if (a.zip) out.zip = a.zip;
  if (a.provinceCode) out.provinceCode = a.provinceCode;
  if (a.countryCodeV2) out.countryCode = a.countryCodeV2;
  return out;
}

// Map the client's address shape ({address1,address2,city,province,zip,country}) → a
// MailingAddressInput. Fallback ship-to when a Shopify default address isn't available yet.
// provinceCode wants a code (FL), not a name — drop anything longer so a bad value can't fail
// the whole draft (Shopify can still infer the region from zip + country).
export function clientAddressToInput(a) {
  if (!a || !a.address1 || !a.city) return null;
  const out = { address1: String(a.address1).trim(), city: String(a.city).trim() };
  if (a.address2) out.address2 = String(a.address2).trim();
  if (a.zip) out.zip = String(a.zip).trim();
  const prov = String(a.province || '').trim();
  if (prov && prov.length <= 3) out.provinceCode = prov.toUpperCase();
  const country = String(a.country || '').trim();
  if (country) out.countryCode = country.toUpperCase();
  return out;
}

export async function searchCustomers(q) {
  const data = await shopifyGraphQL(SEARCH_CUSTOMERS, { q });
  return (data.customers?.nodes || []).map(toClientShape);
}

// Split a "First Last" style name into Shopify's first/last fields.
function splitName(name, input) {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (parts.length > 1) {
    input.firstName = parts.slice(0, -1).join(' ');
    input.lastName = parts[parts.length - 1];
  } else if (parts.length === 1) {
    input.firstName = parts[0];
  }
}

// Build the b2b.* metafield inputs from a profile, only for the fields actually provided.
function profileMetafields(profile) {
  const mf = [];
  const loc = profile.onlineOnly ? ONLINE_ONLY : (profile.location || '').trim();
  if (loc) mf.push({ namespace: 'b2b', key: 'location', type: 'single_line_text_field', value: loc });
  if ((profile.specialty || '').trim())
    mf.push({ namespace: 'b2b', key: 'specialty', type: 'single_line_text_field', value: profile.specialty.trim() });
  if (Array.isArray(profile.collectionsOfInterest) && profile.collectionsOfInterest.length)
    mf.push({
      namespace: 'b2b',
      key: 'collections_of_interest',
      type: 'list.single_line_text_field',
      value: JSON.stringify(profile.collectionsOfInterest),
    });
  return mf;
}

// If the rep entered a real street address (and the customer isn't online-only), write it as the
// customer's default Shopify address so orders ship there. Best-effort: never fails the upsert.
async function maybeSetAddress(customerId, profile) {
  const a = profile.address || {};
  if (profile.onlineOnly || !a.address1 || !a.city) return;
  const address = {
    address1: a.address1,
    city: a.city,
    zip: a.zip || undefined,
    provinceCode: a.province || undefined,
    countryCode: (a.country || 'US').toUpperCase(),
  };
  if (a.address2) address.address2 = a.address2;
  try {
    await shopifyGraphQL(ADDRESS_CREATE, { customerId, address });
  } catch {
    /* address is best-effort; the profile itself is already saved */
  }
}

async function findByEmail(email) {
  const found = await shopifyGraphQL(FIND_CUSTOMER_BY_EMAIL, { q: `email:${String(email).trim()}` });
  return found.customers?.nodes?.[0] || null;
}

// Create or update a full customer profile from the order flow. Matches an existing customer by
// id (rep picked one) or email (dedupe) before creating. Returns the saved customer client shape.
export async function upsertCustomer(profile = {}) {
  const email = String(profile.email || '').trim();
  let existing = null;
  if (profile.id) {
    existing = { id: profile.id };
  } else if (email) {
    const rec = await findByEmail(email);
    if (rec) existing = rec;
  }

  const input = { metafields: profileMetafields(profile) };
  if (email) input.email = email;
  if (profile.phone) input.phone = String(profile.phone).trim();
  splitName(profile.name, input);

  let saved;
  if (existing?.id) {
    input.id = existing.id;
    let res = await shopifyGraphQL(CUSTOMER_UPDATE, { input });
    if (res.customerUpdate?.userErrors?.length && input.phone) {
      delete input.phone; // phone formats are often rejected — retry without it
      res = await shopifyGraphQL(CUSTOMER_UPDATE, { input });
    }
    if (res.customerUpdate?.userErrors?.length) {
      throw new Error(res.customerUpdate.userErrors.map((e) => e.message).join('; '));
    }
    saved = res.customerUpdate?.customer;
  } else {
    let res = await shopifyGraphQL(CUSTOMER_CREATE, { input });
    if (res.customerCreate?.userErrors?.length && input.phone) {
      delete input.phone;
      res = await shopifyGraphQL(CUSTOMER_CREATE, { input });
    }
    if (res.customerCreate?.userErrors?.length) {
      throw new Error(res.customerCreate.userErrors.map((e) => e.message).join('; '));
    }
    saved = res.customerCreate?.customer;
  }

  if (saved?.id) await maybeSetAddress(saved.id, profile);
  // Re-fetch so the returned shape reflects the freshly-written address too.
  if (saved?.id) {
    const fresh = await shopifyGraphQL(GET_CUSTOMER_BY_ID, { id: saved.id }).catch(() => null);
    if (fresh?.customer) saved = fresh.customer;
  }
  return toClientShape(saved);
}

// Resolve a cart's `customer` field to a real Shopify customer for the draft order,
// server-authoritative. Returns { customerId, isRepeat, address } — isRepeat drives the deposit
// tier; address is the customer's default ship-to (MailingAddressInput) so the draft carries it.
export async function resolveCustomer(customer) {
  if (!customer) return { customerId: null, isRepeat: false, address: null };
  if (customer.id) {
    try {
      const data = await shopifyGraphQL(GET_CUSTOMER_BY_ID, { id: customer.id });
      if (data.customer)
        return {
          customerId: data.customer.id,
          isRepeat: isRepeatCustomer(data.customer.tags),
          address: defaultAddressToInput(data.customer.defaultAddress),
        };
    } catch {
      /* fall through to email path */
    }
  }
  if (!customer.email) return { customerId: null, isRepeat: false, address: null };
  try {
    const rec = await findByEmail(customer.email);
    if (rec) return { customerId: rec.id, isRepeat: isRepeatCustomer(rec.tags), address: defaultAddressToInput(rec.defaultAddress) };
  } catch {
    /* ignore */
  }
  return { customerId: null, isRepeat: false, address: null };
}

// ---- Show contacts: a person met at the booth, with or without an order ----

const FIND_CONTACT = `query($q: String!) {
  customers(first: 5, query: $q) { nodes { ${CUSTOMER_FIELDS} } }
}`;

const TAGS_ADD = `mutation($id: ID!, $tags: [String!]!) {
  tagsAdd(id: $id, tags: $tags) { userErrors { field message } }
}`;

const digits = (s) => String(s || '').replace(/\D/g, '');

// Shopify wants +<country><number>. Ten digits is a US/Canada number written the usual way.
export function toE164(phone) {
  const raw = String(phone || '').trim();
  if (!raw) return '';
  const d = digits(raw);
  if (raw.startsWith('+')) return `+${d}`;
  if (d.length === 10) return `+1${d}`;
  if (d.length === 11 && d.startsWith('1')) return `+${d}`;
  return raw;
}

// The event becomes a tag. "b2b" is replaced because any tag containing it marks a customer as
// a repeat buyer, which lowers their deposit.
export function eventTag(event) {
  const tag = String(event || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/b2b/g, 'trade').replace(/^-+|-+$/g, '').slice(0, 40);
  return /b2b/.test(tag) ? '' : tag;
}

// The customer who already has exactly this email (or, with no email, exactly this phone).
export async function findContact({ email, phone }) {
  const e = String(email || '').trim().toLowerCase();
  const p = toE164(phone);
  if (e) {
    const r = await shopifyGraphQL(FIND_CONTACT, { q: `email:"${e.replace(/["\\]/g, '')}"` });
    return (r.customers?.nodes || []).find((c) => (c.defaultEmailAddress?.emailAddress || '').toLowerCase() === e) || null;
  }
  if (digits(p).length >= 10) {
    const r = await shopifyGraphQL(FIND_CONTACT, { q: `phone:"${p.replace(/["\\]/g, '')}"` });
    return (r.customers?.nodes || []).find((c) => digits(c.defaultPhoneNumber?.phoneNumber) === digits(p)) || null;
  }
  return null;
}

export const contactShape = toClientShape;

// Save a contact to Shopify. Someone who is already a customer only gets the event tag: their
// saved name, phone and address are never overwritten by what a card says.
// Returns { customer, existed, warnings }.
export async function saveContact(c = {}, repEmail = '') {
  const email = String(c.email || '').trim().toLowerCase();
  const phone = toE164(c.phone);
  if (!email && !phone) throw new Error('Add an email or a phone number.');
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('That email does not look right.');
  const tag = eventTag(c.event);
  const warnings = [];

  const existing = await findContact({ email, phone });
  if (existing) {
    if (tag) {
      const r = await shopifyGraphQL(TAGS_ADD, { id: existing.id, tags: [tag] });
      const errs = r.tagsAdd?.userErrors || [];
      if (errs.length) throw new Error(errs.map((e) => e.message).join('; '));
    }
    if (c.notes) warnings.push('Already a customer, so your note was not saved.');
    return { customer: toClientShape(existing), existed: true, warnings };
  }

  const company = String(c.company || '').trim();
  const note = (withPhone) => [
    company && `Company: ${company}`,
    c.title && `Title: ${c.title}`,
    c.website && `Website: ${c.website}`,
    withPhone && `Phone: ${c.phone}`,
    c.event && `Met at: ${c.event}${repEmail ? ` (${repEmail})` : ''}`,
    c.notes,
  ].filter(Boolean).join('\n');

  const input = { note: note(false), metafields: [] };
  if (email) input.email = email;
  if (phone) input.phone = phone;
  if (tag) input.tags = [tag];
  if (company) input.metafields.push({ namespace: 'b2b', key: 'company', type: 'single_line_text_field', value: company });
  splitName(c.contactName || company, input);

  let r = (await shopifyGraphQL(CUSTOMER_CREATE, { input })).customerCreate;
  if (r?.userErrors?.length && phone && email) {
    // Shopify refuses some phone numbers. Keep the contact, and keep the number in the note.
    delete input.phone;
    input.note = note(true);
    r = (await shopifyGraphQL(CUSTOMER_CREATE, { input })).customerCreate;
    if (!r?.userErrors?.length) warnings.push('Shopify did not accept the phone number. It is in the note.');
  }
  if (r?.userErrors?.length) throw new Error(r.userErrors.map((e) => e.message).join('; '));
  if (!r?.customer?.id) throw new Error('Shopify did not save the contact.');

  if (c.address1 && c.city) {
    const address = { address1: c.address1, city: c.city, countryCode: String(c.country || 'US').toUpperCase() };
    if (c.address2) address.address2 = c.address2;
    if (c.zip) address.zip = c.zip;
    if (company) address.company = company;
    if (/^[a-z]{2,3}$/i.test(c.province || '')) address.provinceCode = c.province.toUpperCase();
    const a = await shopifyGraphQL(ADDRESS_CREATE, { customerId: r.customer.id, address }).catch(() => null);
    if (!a || a.customerAddressCreate?.userErrors?.length) warnings.push('The address was not saved. Add it in Shopify.');
  }
  return { customer: toClientShape(r.customer), existed: false, warnings };
}
