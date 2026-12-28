import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import { cfg, scopesSatisfied, missingScopes, isCaptainEmail, isAdminEmail } from './config.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
import { buildSnapshot, snapshotResponse, publicFormResponse, personalizedFormResponse, availabilityResponse, loadSeed, cache } from './snapshot.js';
import { createOrders } from './orders.js';
import {
  listOrders, getOrder, reconcile, reservedUnitsByShipmentLine, previewAvailability, listEvents, reviewEvent, noteEtaChange,
} from './orderbook.js';
import { refreshDeposits, balancePreview, prepareBalance } from './deposits.js';
import {
  REF_KINDS, listIntake, ingestDocument, assignDocument, ignoreDocument, listRefs, addRef, removeRef, matchRefs, applyPreview, applyDocument,
} from './intakeDocs.js';
import { searchCustomers, upsertCustomer, saveContact, findContact, contactShape } from './customers.js';
import { readContactCard } from './contactScan.js';
import { listCheckoutQueue } from './checkout.js';
import { createPendingRow, savePending, listPending, getPending, markHandled } from './pending.js';
import { createLink, resolveLink } from './links.js';
import {
  createShipment,
  listShipments,
  getShipment,
  updateShipment,
  receiveShipment,
  resyncShipment,
  refreshRollup,
  findShipmentMatches,
  findDuplicateByReference,
  appendTimelineNote,
  rematchShipment,
  SHIPMENT_STATUSES,
} from './inbound.js';
import {
  createDocument,
  getDocument,
  updateDocument,
  listShipmentDocuments,
  listDocumentsForShipments,
  listCompanyDocuments,
  checklistFor,
  DOC_STATUSES,
} from './documents.js';
import multipart from '@fastify/multipart';
import { parseIntakeFile } from './intake.js';
import { addClient, clientCount, broadcast } from './stream.js';
import { verifyShopifyHmac, handleInventoryLevelUpdate } from './webhooks.js';
import {
  signSession,
  verifySession,
  requestMagicLink,
  consumeMagicLink,
  passwordLogin,
} from './auth.js';
import crypto from 'node:crypto';
import { pool, runMigrations } from './db.js';
import { getToken, saveToken, getGrantedScopes } from './tokens.js';
import { buildInstallUrl, verifyOAuthHmac, exchangeToken, SHOP_RE } from './oauth.js';

const app = Fastify({ logger: true });

await app.register(cors, { origin: cfg.appUrl, credentials: true });
await app.register(cookie);
await app.register(multipart, { limits: { fileSize: 25 * 1024 * 1024, files: 1 } });

// Keep the raw body for webhook HMAC verification while still parsing JSON.
app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
  req.rawBody = body;
  try {
    done(null, body ? JSON.parse(body) : {});
  } catch (err) {
    done(err);
  }
});

// App entry point: Shopify loads the App URL as "/?shop=...&hmac=..." right after install.
// If we don't have a token for that shop yet, kick off OAuth instead of serving the PWA.
app.addHook('onRequest', async (req, reply) => {
  if (req.method !== 'GET') return;
  const url = req.raw.url || '';
  if (!url.startsWith('/?')) return;
  const shop = new URLSearchParams(url.slice(2)).get('shop');
  if (!shop || !SHOP_RE.test(shop)) return;
  const token = await getToken(shop).catch(() => null);
  const granted = await getGrantedScopes(shop).catch(() => null);
  if (!token || !scopesSatisfied(granted)) {
    return reply.redirect(`/auth/shopify/install?shop=${encodeURIComponent(shop)}`);
  }
});

function requireAuth(req, reply, done) {
  if (cfg.authDisabled) {
    req.rep = { id: 0, email: 'dev@local', name: 'Dev Rep' };
    return done();
  }
  const payload = req.cookies?.session && verifySession(req.cookies.session);
  if (!payload) {
    reply.code(401).send({ error: 'unauthorized' });
    return;
  }
  req.rep = { id: payload.sub, email: payload.email, name: payload.name };
  done();
}

// Machine identity for the owner's WhatsApp agent: `Authorization: Bearer <AGENT_API_TOKEN>`.
// Only honored where this helper is used — the inbound + documents surface. The synthetic rep
// lands in every timeline/audit trail as agent@whatsapp so writes are attributable.
function agentIdentity(req) {
  if (!cfg.agentApiToken) return null;
  const m = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '');
  if (!m) return null;
  const given = Buffer.from(m[1]);
  const want = Buffer.from(cfg.agentApiToken);
  if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) return null;
  return { id: -1, email: 'agent@whatsapp', name: 'WhatsApp Agent', isAgent: true };
}

// Inbound/back-office gate: an admin session OR the WhatsApp agent's bearer token.
// (QA receive stays session-admin-only — stock writes need a human at the warehouse.)
function requireInboundAccess(req, reply, done) {
  const agent = agentIdentity(req);
  if (agent) {
    req.rep = agent;
    return done();
  }
  if (cfg.authDisabled) {
    req.rep = { id: 0, email: 'dev@local', name: 'Dev Rep' };
    return done();
  }
  const payload = req.cookies?.session && verifySession(req.cookies.session);
  if (!payload) {
    reply.code(401).send({ error: 'unauthorized' });
    return;
  }
  if (!isAdminEmail(payload.email)) {
    reply.code(403).send({ error: 'admin only' });
    return;
  }
  req.rep = { id: payload.sub, email: payload.email, name: payload.name };
  done();
}

// ---- Health & identity ----
let lastSyncError = null;

app.get('/api/health', async () => {
  const granted = await getGrantedScopes(cfg.shopifyStore).catch(() => null);
  return {
    ok: true,
    snapshotVersion: cache.version,
    products: cache.products.length,
    installed: !!(await getToken(cfg.shopifyStore).catch(() => null)),
    apiVersion: cfg.apiVersion,
    lastError: lastSyncError,
    streamClients: clientCount(),
    // Scope diagnostics: customer/inventory/metafield writes 400 with ACCESS_DENIED until the
    // token is re-authorized with every scope in cfg.scopes. scopesOk:false = re-auth needed.
    scopesOk: scopesSatisfied(granted),
    grantedScopes: granted || null,
    missingScopes: missingScopes(granted),
  };
});

app.get('/api/me', { preHandler: requireAuth }, async (req) => ({
  rep: { ...req.rep, isCaptain: isCaptainEmail(req.rep.email), isAdmin: isAdminEmail(req.rep.email) },
}));

// ---- Inbound shipments (back office: admin sessions + the WhatsApp agent's bearer token;
// reps never see this) ----
app.get('/api/inbound', { preHandler: requireInboundAccess }, async () => {
  const shipments = await listShipments();
  const docsByShip = await listDocumentsForShipments(shipments.map((s) => s.id));
  const reserved = await reservedUnitsByShipmentLine();
  const refs = await listRefs(shipments.map((x) => x.id));
  return {
    // Attach each shipment's document checklist so the board can flag missing customs docs
    // and the editor can render the checklist without a second round-trip per card.
    // `reserved` = units on each line already promised to client orders.
    shipments: shipments.map((s) => ({
      ...s,
      lines: s.lines.map((l) => ({ ...l, reserved: reserved.get(l.id) || 0 })),
      refs: refs.filter((r) => r.shipmentId === s.id),
      docs: checklistFor(docsByShip.get(s.id) || []),
    })),
    statuses: SHIPMENT_STATUSES,
  };
});

app.post('/api/inbound', { preHandler: requireInboundAccess }, async (req, reply) => {
  try {
    // Duplicate guard (agent writes only, so the app UI keeps its current behavior): the agent
    // must not silently create a twin of a shipment that already exists under the same
    // canonical reference. It gets the existing shipment back and must either update it or
    // retry with allowDuplicate:true after a human confirms it's genuinely new.
    if (req.rep.isAgent && req.body?.reference && req.body?.allowDuplicate !== true) {
      const dupe = await findDuplicateByReference(req.body.reference);
      if (dupe) {
        return reply.code(409).send({
          error: `A shipment with reference "${dupe.reference}" already exists (status: ${dupe.status}). Update it via POST /api/inbound/${dupe.id}, or pass allowDuplicate:true if this is genuinely a new shipment.`,
          duplicate: true,
          existing: dupe,
        });
      }
    }
    const ship = await createShipment(req.rep.email, req.body || {});
    await refreshRollup();
    await reconcile();
    return { ok: true, shipment: ship };
  } catch (err) {
    return reply.code(400).send({ error: String(err?.message || err) });
  }
});

app.post('/api/inbound/:id', { preHandler: requireInboundAccess }, async (req, reply) => {
  const before = await getShipment(req.params.id);
  const ship = await updateShipment(req.params.id, req.rep.email, req.body || {});
  if (!ship) return reply.code(404).send({ error: 'not found' });
  await refreshRollup();
  await noteEtaChange(before, ship); // orders holding units on it learn the new arrival date
  await reconcile();
  return { ok: true, shipment: ship };
});

// Re-resolve a shipment's unmatched SKUs against the cache + a live Shopify lookup (for SKUs
// added to Shopify after the shipment was created, or a stale snapshot at import time).
app.post('/api/inbound/:id/rematch', { preHandler: requireInboundAccess }, async (req, reply) => {
  const res = await rematchShipment(req.params.id, req.rep.email);
  if (!res) return reply.code(404).send({ error: 'not found' });
  await reconcile(); // newly matched lines are new supply for waiting orders
  return { ok: true, ...res };
});

// Parse a supplier ORD/PKLIST document (PDF or XLSX) into shipment lines for review.
app.post('/api/inbound/parse', { preHandler: requireInboundAccess }, async (req, reply) => {
  const file = await req.file();
  if (!file) return reply.code(400).send({ error: 'no file' });
  try {
    const buf = await file.toBuffer();
    return { ok: true, parsed: await parseIntakeFile(file.filename, buf) };
  } catch (err) {
    req.log.error({ err }, 'intake parse failed');
    return reply.code(400).send({ error: `Could not parse ${file.filename}: ${err?.message || err}` });
  }
});

// QA receive: counted / damaged / bins per line → good units up in Shopify (or queued on error).
// Deliberately NOT open to the agent token — stock writes need a human at the warehouse.
app.post('/api/inbound/:id/receive', { preHandler: requireAuth }, async (req, reply) => {
  if (!isAdminEmail(req.rep.email)) return reply.code(403).send({ error: 'admin only' });
  let ship;
  try {
    ship = await receiveShipment(req.params.id, req.rep.email, req.body || {});
  } catch (err) {
    return reply.code(err?.code === 'OVER_COUNT' ? 409 : 400).send({ error: String(err?.message || err), code: err?.code });
  }
  if (!ship) return reply.code(404).send({ error: 'not found' });
  await refreshRollup();
  await reconcile();
  const { skipped, ...shipment } = ship;
  return { ok: true, shipment, skipped };
});

// Retry the Shopify stock write for received lines that never synced. Same gate as receive.
app.post('/api/inbound/:id/resync', { preHandler: requireAuth }, async (req, reply) => {
  if (!isAdminEmail(req.rep.email)) return reply.code(403).send({ error: 'admin only' });
  const res = await resyncShipment(req.params.id, req.rep.email);
  if (!res) return reply.code(404).send({ error: 'not found' });
  await refreshRollup();
  await reconcile();
  return { ok: true, ...res };
});

// ---- Document intake + the reference index ----
// Open to admin sessions and to the agent token, like the rest of the inbound surface.

// Documents inbox: newest first, with the shipments each unclear document could belong to.
app.get('/api/intake', { preHandler: requireInboundAccess }, async () => ({
  documents: await listIntake(),
  refKinds: Object.fromEntries(Object.entries(REF_KINDS).map(([k, v]) => [k, v[0]])),
}));

// Take in a document. Multipart: the file itself (plus optional source / driveUrl / sender /
// subject fields) and the app reads it. JSON: what a reader already extracted, for document
// types the app does not parse: { filename, hash, docType, refs: [{kind,value}], extracted, ... }.
app.post('/api/intake', { preHandler: requireInboundAccess }, async (req, reply) => {
  try {
    let input;
    if (req.isMultipart()) {
      const file = await req.file();
      if (!file) return reply.code(400).send({ error: 'no file' });
      const buffer = await file.toBuffer();
      const f = Object.fromEntries(Object.entries(file.fields || {}).filter(([, v]) => v?.type === 'field').map(([k, v]) => [k, v.value]));
      input = { filename: file.filename, buffer, source: f.source, driveUrl: f.driveUrl, sender: f.sender, subject: f.subject, receivedAt: f.receivedAt || null };
    } else {
      const b = req.body || {};
      if (!b.filename) return reply.code(400).send({ error: 'filename required' });
      input = { filename: b.filename, hash: b.hash, refs: b.refs, docType: b.docType, extracted: b.extracted, source: b.source, driveUrl: b.driveUrl, sender: b.sender, subject: b.subject, receivedAt: b.receivedAt || null };
    }
    if (req.rep.isAgent && !input.source) input.source = 'email';
    const res = await ingestDocument(input, req.rep.email);
    return { ok: true, ...res };
  } catch (err) {
    req.log.error({ err }, 'intake failed');
    return reply.code(400).send({ error: String(err?.message || err) });
  }
});

// A person settles an unclear document: { shipmentId } or { create: true }.
app.post('/api/intake/:id/assign', { preHandler: requireInboundAccess }, async (req, reply) => {
  try {
    const res = await assignDocument(req.params.id, req.body || {}, req.rep.email);
    if (!res) return reply.code(404).send({ error: 'not found' });
    if (res.created) {
      await refreshRollup();
      await reconcile();
    }
    return { ok: true, ...res };
  } catch (err) {
    return reply.code(400).send({ error: String(err?.message || err) });
  }
});

// What applying a filed document would change on its shipment, then the confirmed change.
app.get('/api/intake/:id/apply', { preHandler: requireInboundAccess }, async (req, reply) => {
  try {
    const preview = await applyPreview(req.params.id);
    if (!preview) return reply.code(404).send({ error: 'not found' });
    return { preview };
  } catch (err) {
    return reply.code(400).send({ error: String(err?.message || err) });
  }
});
app.post('/api/intake/:id/apply', { preHandler: requireInboundAccess }, async (req, reply) => {
  try {
    const res = await applyDocument(req.params.id, { addMissing: req.body?.addMissing === true, setQuantities: req.body?.setQuantities === true }, req.rep.email);
    if (!res) return reply.code(404).send({ error: 'not found' });
    await refreshRollup();
    await noteEtaChange(res.before, res.shipment); // orders on this shipment learn a new arrival date
    await reconcile(); // changed quantities may free or release reserved units
    return { ok: true, document: res.document, shipment: res.shipment, summary: res.summary };
  } catch (err) {
    return reply.code(400).send({ error: String(err?.message || err) });
  }
});

app.post('/api/intake/:id/ignore', { preHandler: requireInboundAccess }, async (req, reply) => {
  const doc = await ignoreDocument(req.params.id, req.rep.email);
  if (!doc) return reply.code(404).send({ error: 'not found' });
  return { ok: true, document: doc };
});

// A shipment's reference numbers: add one by hand, or remove a wrong one.
app.post('/api/inbound/:id/refs', { preHandler: requireInboundAccess }, async (req, reply) => {
  if (!(await getShipment(req.params.id))) return reply.code(404).send({ error: 'not found' });
  try {
    return { ok: true, ref: await addRef(req.params.id, req.body || {}, req.rep.email) };
  } catch (err) {
    return reply.code(400).send({ error: String(err?.message || err) });
  }
});
app.post('/api/inbound/:id/refs/:refId/remove', { preHandler: requireInboundAccess }, async (req) => ({ ok: await removeRef(req.params.refId) }));

// ---- Shipment documents (customs/freight doc set; files live in Google Drive) ----

async function shipmentDocsResponse(shipmentId) {
  const documents = await listShipmentDocuments(shipmentId);
  return { documents, checklist: checklistFor(documents) };
}

app.get('/api/inbound/:id/documents', { preHandler: requireInboundAccess }, async (req, reply) => {
  if (!(await getShipment(req.params.id))) return reply.code(404).send({ error: 'not found' });
  return shipmentDocsResponse(req.params.id);
});

// Register a document against a shipment. Timeline-stamped so the ShipmentEditor history reads
// "Bill of Lading received via WhatsApp Agent".
app.post('/api/inbound/:id/documents', { preHandler: requireInboundAccess }, async (req, reply) => {
  const ship = await getShipment(req.params.id);
  if (!ship) return reply.code(404).send({ error: 'not found' });
  try {
    const doc = await createDocument(req.rep.email, { ...req.body, shipmentId: ship.id, scope: 'shipment' });
    await appendTimelineNote(ship.id, req.rep.email, `${doc.label} ${doc.status} via ${req.rep.name}`);
    return { ok: true, document: doc, ...(await shipmentDocsResponse(ship.id)) };
  } catch (err) {
    return reply.code(400).send({ error: String(err?.message || err) });
  }
});

// Update a document's status (received → approved → filed) / Drive link / notes.
app.post('/api/inbound/:id/documents/:docId', { preHandler: requireInboundAccess }, async (req, reply) => {
  const ship = await getShipment(req.params.id);
  if (!ship) return reply.code(404).send({ error: 'not found' });
  const existing = await getDocument(req.params.docId);
  if (!existing || existing.shipmentId !== ship.id) return reply.code(404).send({ error: 'document not found' });
  try {
    const doc = await updateDocument(req.params.docId, req.rep.email, req.body || {});
    if (req.body?.status && req.body.status !== existing.status) {
      await appendTimelineNote(ship.id, req.rep.email, `${doc.label} ${doc.status} by ${req.rep.name}`);
    }
    return { ok: true, document: doc, ...(await shipmentDocsResponse(ship.id)) };
  } catch (err) {
    return reply.code(400).send({ error: String(err?.message || err) });
  }
});

// Company-scoped standing documents (customs-broker POA etc.) — no shipment, optional expiry.
app.get('/api/documents', { preHandler: requireInboundAccess }, async () => ({
  documents: await listCompanyDocuments(),
}));

app.post('/api/documents', { preHandler: requireInboundAccess }, async (req, reply) => {
  try {
    return { ok: true, document: await createDocument(req.rep.email, { ...req.body, scope: 'company', shipmentId: null }) };
  } catch (err) {
    return reply.code(400).send({ error: String(err?.message || err) });
  }
});

app.post('/api/documents/:docId', { preHandler: requireInboundAccess }, async (req, reply) => {
  const existing = await getDocument(req.params.docId);
  if (!existing || existing.scope !== 'company') return reply.code(404).send({ error: 'document not found' });
  try {
    return { ok: true, document: await updateDocument(req.params.docId, req.rep.email, req.body || {}) };
  } catch (err) {
    return reply.code(400).send({ error: String(err?.message || err) });
  }
});

// ---- WhatsApp-agent context surface ----
// The agent's world model in one call: live shipments with their document checklists, plus the
// company-scoped standing docs. Received shipments drop out after 30 days; cancelled never show.

function agentShipmentSummary(ship, docs) {
  const daysLate =
    ship.eta && !['received', 'cancelled'].includes(ship.status)
      ? Math.max(0, Math.floor((Date.now() - new Date(`${ship.eta}T00:00:00Z`).getTime()) / 86400000))
      : 0;
  return {
    id: ship.id,
    status: ship.status,
    origin: ship.origin,
    reference: ship.reference,
    carrier: ship.carrier,
    tracking: ship.tracking,
    eta: ship.eta,
    daysLate,
    paymentStatus: ship.paymentStatus,
    paidAmount: ship.paidAmount,
    invoiceTotal: ship.invoiceTotal,
    notes: ship.notes,
    units: (ship.lines || []).reduce((n, l) => n + (l.expected || 0), 0),
    lineCount: (ship.lines || []).length,
    docs: checklistFor(docs || []),
    createdAt: ship.createdAt,
    updatedAt: ship.updatedAt,
  };
}

app.get('/api/agent/shipments', { preHandler: requireInboundAccess }, async () => {
  const cutoff = Date.now() - 30 * 86400000;
  const ships = (await listShipments()).filter(
    (s) =>
      s.status !== 'cancelled' &&
      (s.status !== 'received' || new Date(s.updatedAt || s.createdAt).getTime() > cutoff)
  );
  const docsByShip = await listDocumentsForShipments(ships.map((s) => s.id));
  return {
    shipments: ships.map((s) => agentShipmentSummary(s, docsByShip.get(s.id))),
    companyDocuments: await listCompanyDocuments(),
    requiredDocs: cfg.requiredDocs,
    statuses: SHIPMENT_STATUSES,
    docStatuses: DOC_STATUSES,
  };
});

// Full detail for one shipment (lines + timeline + documents) — what "status of 131/2026?" reads.
app.get('/api/agent/shipments/:id', { preHandler: requireInboundAccess }, async (req, reply) => {
  const ship = await getShipment(req.params.id);
  if (!ship) return reply.code(404).send({ error: 'not found' });
  const docs = await listShipmentDocuments(ship.id);
  return { shipment: { ...agentShipmentSummary(ship, docs), lines: ship.lines, timeline: ship.timeline }, documents: docs };
});

// Resolve which shipment a document / message belongs to (ref, container, tracking number).
app.get('/api/agent/match', { preHandler: requireInboundAccess }, async (req, reply) => {
  const query = String(req.query?.q || '').trim();
  if (!query) return reply.code(400).send({ error: 'q required' });
  const matches = await findShipmentMatches(query);
  // Also search the reference index: any of a shipment's numbers (packing list, forwarder
  // file, container, customs entry...) finds it, not just the one in its reference field.
  for (const c of await matchRefs([{ kind: 'other', value: query }])) {
    if (!matches.some((m) => m.shipment.id === c.shipment.id)) {
      matches.push({ shipment: c.shipment, matchedOn: c.matchedOn.map((x) => `${x.kind}: ${x.value}`) });
    }
  }
  const docsByShip = await listDocumentsForShipments(matches.map((m) => m.shipment.id));
  return {
    query,
    matches: matches.map((m) => ({
      ...agentShipmentSummary(m.shipment, docsByShip.get(m.shipment.id)),
      matchedOn: m.matchedOn,
    })),
  };
});

// ---- Auth ----
app.post('/api/auth/request', async (req, reply) => {
  const email = (req.body?.email || '').trim();
  if (!email) return reply.code(400).send({ error: 'email required' });
  try {
    await requestMagicLink(email);
  } catch (err) {
    req.log.error(err);
  }
  return { ok: true }; // never reveal whether the email exists
});

app.get('/auth/callback', async (req, reply) => {
  const token = req.query?.token;
  const rep = token && (await consumeMagicLink(token).catch(() => null));
  if (!rep) return reply.code(401).send('Invalid or expired link.');
  reply.setCookie('session', signSession(rep), {
    httpOnly: true,
    sameSite: 'lax',
    secure: !cfg.appUrl.startsWith('http://'),
    path: '/',
    maxAge: 60 * 60 * 24 * 30,
  });
  return reply.redirect(cfg.appUrl);
});

// Interim email + password login (no email service needed). Reads REP_LOGINS env JSON.
app.post('/api/auth/login', async (req, reply) => {
  const { email, password } = req.body || {};
  const rep = passwordLogin(email, password);
  if (!rep) return reply.code(401).send({ error: 'invalid credentials' });
  reply.setCookie('session', signSession(rep), {
    httpOnly: true,
    sameSite: 'lax',
    secure: !cfg.appUrl.startsWith('http://'),
    path: '/',
    maxAge: 60 * 60 * 24 * 30,
  });
  return { ok: true, rep: { email: rep.email, name: rep.name } };
});

app.post('/api/auth/logout', async (req, reply) => {
  reply.clearCookie('session', { path: '/' });
  return { ok: true };
});

// ---- Shopify OAuth install (Client ID + Secret → access token) ----
app.get('/auth/shopify/install', async (req, reply) => {
  const shop = String(req.query?.shop || cfg.shopifyStore || '').toLowerCase();
  if (!SHOP_RE.test(shop)) return reply.code(400).send('Add ?shop=your-store.myshopify.com');
  if (!cfg.apiKey || !cfg.apiSecret) {
    return reply.code(500).send('SHOPIFY_API_KEY / SHOPIFY_API_SECRET not configured');
  }
  const existing = await getToken(shop).catch(() => null);
  const granted = await getGrantedScopes(shop).catch(() => null);
  if (existing && scopesSatisfied(granted) && req.query?.reauth !== '1') {
    return reply.redirect(cfg.appUrl); // already installed with all required scopes
  }
  const state = crypto.randomBytes(16).toString('hex');
  reply.setCookie('oauth_state', state, {
    httpOnly: true,
    sameSite: 'lax',
    secure: !cfg.appUrl.startsWith('http://'),
    path: '/',
    maxAge: 600,
  });
  return reply.redirect(buildInstallUrl(shop, state));
});

app.get('/auth/shopify/callback', async (req, reply) => {
  const { shop, code, state } = req.query || {};
  if (!shop || !code) return reply.code(400).send('Missing shop or code');
  if (!SHOP_RE.test(String(shop))) return reply.code(400).send('Invalid shop');
  if (!state || state !== req.cookies?.oauth_state) return reply.code(403).send('OAuth state mismatch');
  if (!verifyOAuthHmac(req.query)) return reply.code(401).send('HMAC verification failed');
  try {
    const { access_token, scope } = await exchangeToken(String(shop), String(code));
    await saveToken(String(shop), access_token, scope);
    reply.clearCookie('oauth_state', { path: '/' });
    ensureLiveSync().catch((err) => req.log.error(err));
    return reply.redirect(cfg.appUrl);
  } catch (err) {
    req.log.error(err);
    return reply.code(500).send(`Install failed: ${err.message}`);
  }
});

// ---- Order capture ----
// Returns up to two draft orders: `ready` (in-stock lines, fulfillable now) and `backorder`
// (out-of-stock lines, flagged with the required deposit) — either may be null.
app.post('/api/orders', { preHandler: requireAuth }, async (req, reply) => {
  try {
    const result = await createOrders(req.rep, req.body || {});
    return { ok: true, ...result };
  } catch (err) {
    req.log.error({ err }, 'draft order failed');
    return reply.code(400).send({ error: String(err?.message || err) });
  }
});

// Availability check before confirming: where each cart line's units would come from.
app.post('/api/orders/availability', { preHandler: requireAuth }, async (req) => {
  const lines = Array.isArray(req.body?.lines) ? req.body.lines.slice(0, 500) : [];
  const stockOf = (variantId) => cache.availability.get(variantId) || 0;
  const preview = await previewAvailability(lines, stockOf);
  // For lines that cannot be fully covered, name the product's substitutes that ARE in stock.
  const byId = new Map(cache.products.map((p) => [p.id, p]));
  for (const line of preview) {
    line.alternatives = [];
    if (line.unavailable <= 0) continue;
    const product = cache.products.find((p) => p.variants.some((v) => v.id === line.variantId));
    for (const id of product?.substitutes || []) {
      const alt = byId.get(id);
      const inStock = (alt?.variants || []).reduce((n, v) => n + stockOf(v.id), 0);
      if (alt && inStock > 0) line.alternatives.push({ title: alt.title, inStock });
    }
  }
  return { lines: preview, leadTime: cfg.leadTimeText };
});

// The order book: recorded orders with, per line, where each unit comes from (stock, a named
// shipment, or not yet sourced).
const draftAdminUrl = (d) =>
  d?.id ? `https://admin.shopify.com/store/${String(cfg.shopifyStore || '').replace(/\.myshopify\.com$/i, '')}/draft_orders/${String(d.id).split('/').pop()}` : null;
const withMoney = (o) => ({
  ...o,
  money: balancePreview(o),
  readyDraft: o.readyDraft && { ...o.readyDraft, adminUrl: draftAdminUrl(o.readyDraft) },
  backorderDraft: o.backorderDraft && { ...o.backorderDraft, adminUrl: draftAdminUrl(o.backorderDraft) },
  depositDraft: o.depositDraft && { ...o.depositDraft, adminUrl: draftAdminUrl(o.depositDraft) },
});
app.get('/api/orders', { preHandler: requireAuth }, async () => {
  await refreshDeposits(); // pick up payments made in Shopify since the last look
  const orders = (await listOrders()).map(withMoney);
  const events = await listEvents(orders.map((o) => o.id));
  const names = new Map(orders.map((o) => [o.id, o.customer?.name || o.customer?.email || 'No customer']));
  return {
    orders: orders.map((o) => ({ ...o, attention: events.filter((e) => e.orderId === o.id && e.needsReview).length })),
    // Changes a person should look at before the client is told, newest first.
    attention: events.filter((e) => e.needsReview).reverse().map((e) => ({ ...e, customer: names.get(e.orderId) })),
  };
});
app.get('/api/orders/:id', { preHandler: requireAuth }, async (req, reply) => {
  const order = await getOrder(req.params.id);
  if (!order) return reply.code(404).send({ error: 'not found' });
  // The shipments this order's units are on, each with its customs-document checklist.
  const shipIds = [...new Set(order.lines.flatMap((l) => l.allocations.map((a) => a.shipment?.id).filter(Boolean)))];
  const docs = await listDocumentsForShipments(shipIds);
  const all = shipIds.length ? await listShipments() : [];
  const shipments = shipIds
    .map((id) => all.find((s) => s.id === id))
    .filter(Boolean)
    .map((s) => ({
      id: s.id, reference: s.reference, origin: s.origin, status: s.status, eta: s.eta, carrier: s.carrier, tracking: s.tracking,
      units: order.lines.flatMap((l) => l.allocations).filter((a) => a.shipment?.id === s.id).reduce((n, a) => n + a.quantity, 0),
      docs: checklistFor(docs.get(s.id) || []),
    }));
  return { order: { ...withMoney(order), shipments, events: await listEvents([order.id]) } };
});

// A person has dealt with a flagged change on an order (re-sourced it, told the client).
app.post('/api/orders/:id/events/:eventId/review', { preHandler: requireAuth }, async (req, reply) => {
  const ev = await reviewEvent(req.params.eventId, req.rep.email);
  if (!ev || ev.orderId !== req.params.id) return reply.code(404).send({ error: 'not found' });
  return { ok: true, event: ev };
});

// Prepare the balance invoice: credit the paid deposit on the backorder draft in Shopify.
// The app shows the figures first (GET /api/orders -> money); this is the confirmed write.
app.post('/api/orders/:id/balance', { preHandler: requireAuth }, async (req, reply) => {
  if (!isCaptainEmail(req.rep.email) && !isAdminEmail(req.rep.email)) {
    return reply.code(403).send({ error: 'checkout captain or admin only' });
  }
  try {
    const force = req.body?.force === true && isAdminEmail(req.rep.email);
    const res = await prepareBalance(req.params.id, req.rep.email, { force });
    if (!res) return reply.code(404).send({ error: 'not found' });
    return { ok: true, order: withMoney(res.order), balance: res.balance };
  } catch (err) {
    return reply.code(400).send({ error: String(err?.message || err) });
  }
});

// ---- Customer order form (the digitized paper form) ----
// Two entry paths, one shared pool:
//   kiosk — a rep's booth tablet in locked form mode (rep session cookie) → POST /api/order-forms
//   QR    — a customer's own phone via /?form=<code> (no session; per-event code) → /api/form/*
// Submissions never create Shopify objects directly; they land in pending_orders for rep review.

function formCodeOk(req) {
  const code = String(req.query?.code || '');
  return !!cfg.orderFormCode && code === cfg.orderFormCode;
}

async function acceptSubmission(reply, fields) {
  try {
    const row = createPendingRow(fields);
    await savePending(row);
    broadcast({ type: 'pending', id: row.id, at: Date.now() });
    return { ok: true, id: row.id };
  } catch (err) {
    return reply.code(400).send({ error: String(err?.message || err) });
  }
}

// Kiosk submission (rep-attributed, shared pool).
app.post('/api/order-forms', { preHandler: requireAuth }, async (req, reply) =>
  acceptSubmission(reply, {
    source: 'kiosk',
    // Kiosk is a rep-run device, so the rep's own choice of price-free presentation decides this.
    intent: req.body?.intent,
    repEmail: req.rep.email,
    repName: req.rep.name,
    customer: req.body?.customer,
    lines: req.body?.lines,
    notes: req.body?.notes,
  })
);

// Personalized customer form links: unique URL per customer (lookbook + curated collections +
// prefilled info). Submissions credit the rep who created the link.
app.post('/api/form-links', { preHandler: requireAuth }, async (req, reply) => {
  try {
    const link = await createLink(req.rep.email, req.body || {});
    return { ok: true, token: link.token, url: `${cfg.appUrl}/?form=${link.token}` };
  } catch (err) {
    req.log.error({ err }, 'form link create failed');
    return reply.code(400).send({ error: String(err?.message || err) });
  }
});

// Public (QR) catalog — code-gated; strips the rep-only negotiation config.
app.get('/api/form/catalog', async (req, reply) => {
  const link = await resolveLink(req.query?.code).catch(() => null);
  if (link) return personalizedFormResponse(link);
  if (!formCodeOk(req)) return reply.code(401).send({ error: 'invalid form code' });
  return publicFormResponse();
});

// Public (QR) submission — code-gated, unattributed (rep: none; the pool routes it).
app.post('/api/form/submit', async (req, reply) => {
  const link = await resolveLink(req.query?.code).catch(() => null);
  if (!link && !formCodeOk(req)) return reply.code(401).send({ error: 'invalid form code' });
  const submitted = req.body?.customer || {};
  const customer = link
    ? {
        company: submitted.company || link.customer?.company,
        contact: submitted.contact || link.customer?.contact,
        email: submitted.email || link.customer?.email,
        phone: submitted.phone || link.customer?.phone,
      }
    : submitted;
  return acceptSubmission(reply, {
    source: link ? 'link' : 'qr',
    // Decided by the LINK, never by the client: a price-free link can only produce a quote
    // request, whatever the posted body claims. Anything else would let a crafted request file
    // itself as a firm order from a customer who was never shown a price.
    intent: link?.pricing === 'none' ? 'quote' : req.body?.intent,
    repEmail: link?.createdBy || undefined,
    repName: link ? 'Form link' : undefined,
    customer,
    lines: req.body?.lines,
    notes: req.body?.notes,
  });
});

// Shared pending pool — every rep (and the captain) sees all submissions.
app.get('/api/pending', { preHandler: requireAuth }, async () => ({ pending: await listPending() }));

// Confirm: the reviewing rep's (possibly edited) payload goes through the NORMAL order pipeline
// (wholesale pricing, ready/backorder split, deposit tiers) and the pending row is closed out.
app.post('/api/pending/:id/confirm', { preHandler: requireAuth }, async (req, reply) => {
  const row = await getPending(req.params.id);
  if (!row) return reply.code(404).send({ error: 'not found' });
  if (row.status !== 'pending') return reply.code(409).send({ error: `already ${row.status}` });
  try {
    const result = await createOrders(req.rep, req.body || {}, { pendingId: row.id });
    await markHandled(row.id, { status: 'confirmed', by: req.rep.email, result });
    return { ok: true, ...result };
  } catch (err) {
    req.log.error({ err }, 'pending confirm failed');
    return reply.code(400).send({ error: String(err?.message || err) });
  }
});

app.post('/api/pending/:id/dismiss', { preHandler: requireAuth }, async (req, reply) => {
  const row = await getPending(req.params.id);
  if (!row) return reply.code(404).send({ error: 'not found' });
  if (row.status !== 'pending') return reply.code(409).send({ error: `already ${row.status}` });
  await markHandled(row.id, { status: 'dismissed', by: req.rep.email });
  return { ok: true };
});

// ---- Checkout-captain queue: the draft orders this app created, parsed with the amount to
// collect now + a deep link to the Shopify draft, for the one person running POS payments. ----
app.get('/api/checkout/queue', { preHandler: requireAuth }, async (req, reply) => {
  if (!isCaptainEmail(req.rep.email)) return reply.code(403).send({ error: 'not a checkout captain' });
  // The queue reads REAL draft orders from Shopify — without an installed token (local dev /
  // pre-OAuth) there's nothing to read; say so instead of erroring.
  if (!(await getToken(cfg.shopifyStore).catch(() => null))) {
    return { queue: [], notInstalled: true };
  }
  try {
    return { queue: await listCheckoutQueue() };
  } catch (err) {
    req.log.error({ err }, 'checkout queue failed');
    return reply.code(500).send({ error: String(err?.message || err) });
  }
});

// ---- Customer lookup (so reps can pick an existing customer instead of retyping their info
// and risking a duplicate Shopify customer record) ----
app.get('/api/customers/search', { preHandler: requireAuth }, async (req, reply) => {
  const q = String(req.query?.q || '').trim();
  if (q.length < 2) return { customers: [] };
  try {
    return { customers: await searchCustomers(q) };
  } catch (err) {
    req.log.error({ err }, 'customer search failed');
    return reply.code(500).send({ error: 'search failed' });
  }
});

// Create/update a wholesale customer profile (name/email/phone + b2b location/specialty/
// collections-of-interest + ship-to address). Returns the saved customer for the cart to attach.
app.post('/api/customers', { preHandler: requireAuth }, async (req, reply) => {
  const body = req.body || {};
  if (!body.email && !body.id) return reply.code(400).send({ error: 'email or id required' });
  try {
    return { customer: await upsertCustomer(body) };
  } catch (err) {
    req.log.error({ err }, 'customer upsert failed');
    return reply.code(400).send({ error: String(err?.message || err) });
  }
});

// ---- Show contacts: photo of a card or badge -> fields to check -> Shopify customer ----
app.post('/api/contacts/scan', { preHandler: requireAuth, bodyLimit: 8 * 1024 * 1024 }, async (req, reply) => {
  try {
    const contact = await readContactCard(req.body || {});
    // Knowing this up front saves the rep from checking fields for someone already on file.
    const found = await findContact(contact).catch(() => null);
    return { contact, existing: contactShape(found) };
  } catch (err) {
    if (!err?.status) req.log.error({ err }, 'card scan failed');
    return reply.code(err?.status || 500).send({ error: err?.status ? err.message : 'The scan failed. Try again.' });
  }
});

app.post('/api/contacts', { preHandler: requireAuth }, async (req, reply) => {
  try {
    return await saveContact(req.body || {}, req.rep.email);
  } catch (err) {
    req.log.error({ err }, 'contact save failed');
    return reply.code(400).send({ error: String(err?.message || err) });
  }
});

// ---- Catalog + live inventory ----
app.get('/api/snapshot', { preHandler: requireAuth }, async () => snapshotResponse());

app.get('/api/inventory', { preHandler: requireAuth }, async () => availabilityResponse());

// SSE live stream
app.get('/api/stream', { preHandler: requireAuth }, (req, reply) => {
  reply.hijack();
  reply.raw.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  reply.raw.write(`data: ${JSON.stringify({ type: 'hello', version: cache.version })}\n\n`);
  addClient(reply.raw);
  const hb = setInterval(() => {
    try {
      reply.raw.write(': ping\n\n');
    } catch {
      /* closed */
    }
  }, 25000);
  reply.raw.on('close', () => clearInterval(hb));
});

// ---- Shopify webhook: inventory_levels/update ----
app.post('/webhooks/shopify/inventory-levels', async (req, reply) => {
  const hmac = req.headers['x-shopify-hmac-sha256'];
  if (!verifyShopifyHmac(req.rawBody || '', hmac)) {
    return reply.code(401).send({ error: 'bad hmac' });
  }
  try {
    handleInventoryLevelUpdate(req.body);
  } catch (err) {
    req.log.error(err);
  }
  return reply.code(200).send({ ok: true });
});

// Build the snapshot + start the periodic rebuild once a token is available
// (on boot if already installed, or right after the OAuth callback).
let liveSyncStarted = false;
async function ensureLiveSync() {
  const token = await getToken(cfg.shopifyStore);
  if (!cfg.shopifyStore || !token) return false;
  try {
    await buildSnapshot();
    lastSyncError = null;
  } catch (err) {
    lastSyncError = String(err?.message || err).slice(0, 500);
    app.log.error({ err }, 'snapshot failed');
  }
  if (!liveSyncStarted) {
    liveSyncStarted = true;
    setInterval(() => {
      buildSnapshot()
        .then(() => { lastSyncError = null; })
        .catch((err) => {
          lastSyncError = String(err?.message || err).slice(0, 500);
          app.log.error({ err }, 'snapshot rebuild failed');
        });
    }, 10 * 60 * 1000);
  }
  return true;
}

// ---- Boot ----
async function start() {
  // In production, the same service serves the built PWA → one URL, mobile-reachable, same-origin.
  const webDist = path.resolve(__dirname, '../../web/dist');
  if (fs.existsSync(webDist)) {
    await app.register(fastifyStatic, { root: webDist });
    app.setNotFoundHandler((req, reply) => {
      const u = req.raw.url || '';
      if (u.startsWith('/api') || u.startsWith('/auth') || u.startsWith('/webhooks')) {
        return reply.code(404).send({ error: 'not found' });
      }
      return reply.sendFile('index.html'); // SPA fallback
    });
    app.log.info('Serving built PWA from web/dist');
  }

  if (pool) {
    await runMigrations()
      .then(() => app.log.info('db schema ensured'))
      .catch((err) => app.log.error({ err }, 'migration failed'));
  }

  // Prime the inbound-shipments overlay so the sales floor sees incoming/ETA from day one.
  await refreshRollup().catch((err) => app.log.warn({ err }, 'inbound rollup failed'));

  if (await ensureLiveSync()) {
    app.log.info('Live Shopify sync active.');
  } else if (cfg.shopifyStore && cfg.apiKey && cfg.apiSecret) {
    app.log.warn(`App not installed yet — open ${cfg.appUrl}/auth/shopify/install to authorize and start syncing.`);
    if (loadSeed()) app.log.info('Serving seed showcase data until installed.');
  } else if (loadSeed()) {
    app.log.info('No Shopify credentials — serving seed showcase data.');
  } else {
    app.log.warn('Shopify not configured — serving empty catalog.');
  }

  await app.listen({ port: cfg.port, host: '0.0.0.0' });
  app.log.info(`Baci rep API on :${cfg.port} (auth ${cfg.authDisabled ? 'DISABLED' : 'enabled'})`);
}

start().catch((err) => {
  app.log.error(err);
  process.exit(1);
});
