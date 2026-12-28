import ExcelJS from 'exceljs';
import { unitWholesalePrice, round2, packSize, pieces, moqOf } from './domain.js';
import { buildFormSections } from './formSections.js';
import { BRAND_LOGO, RFQ_TERMS, quoteTerms, orderTotals } from './components/PrintDocs.jsx';

// Branded .xlsx versions of the three print documents (quote/order copy, blank order form,
// supplier RFQ). Same data and the same math as the printed copy, but the money columns are
// live formulas — a buyer who edits a quantity in Excel or Numbers sees the totals follow.
// Loaded on demand (dynamic import from PrintDoc) so ExcelJS never weighs on the app shell.

const BLUE = 'FF2B1AFE';
const INK = 'FF111111';
const MUTED = 'FF666666';
const INPUT = 'FFFFF6D5'; // pale yellow = "type here"
const USD = '"$"#,##0.00';
const COMPANY = [
  'Baci Milano USA, LLC · 1835 E Hallandale Beach Blvd STE 834, Hallandale Beach, FL 33009',
  '305.600.0099 · info@bacimilanousa.com · www.bacimilanousa.com',
];

const fill = (argb) => ({ type: 'pattern', pattern: 'solid', fgColor: { argb } });
const thin = { style: 'thin', color: { argb: 'FFBBBBBB' } };
const todayLong = () => new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });
const todayIso = () => new Date().toISOString().slice(0, 10);
const colLetter = (n) => String.fromCharCode(64 + n);
const itemName = (p, v) => `${p.title}${v.title && v.title !== 'Default Title' ? ` — ${v.title}` : ''}`;

async function loadLogo() {
  try {
    const blob = await (await fetch(BRAND_LOGO, { mode: 'cors' })).blob();
    const bmp = await createImageBitmap(blob);
    return { buffer: await blob.arrayBuffer(), width: bmp.width, height: bmp.height };
  } catch {
    return null; // offline or blocked: the band falls back to the name in type
  }
}

function newSheet(wb, name, widths) {
  const ws = wb.addWorksheet(name, {
    views: [{ showGridLines: false }],
    pageSetup: {
      paperSize: 1, // US Letter
      orientation: 'portrait',
      fitToPage: true,
      fitToWidth: 1,
      fitToHeight: 0,
      margins: { left: 0.4, right: 0.4, top: 0.5, bottom: 0.5, header: 0.2, footer: 0.2 },
    },
  });
  ws.columns = widths.map((width) => ({ width }));
  ws.properties.defaultRowHeight = 16;
  return ws;
}

// Blue band with the white logo + document subtitle, then the company lines and any meta lines.
function brandHeader(wb, ws, ncols, subtitle, logo, metaLines = []) {
  const last = colLetter(ncols);
  for (let r = 1; r <= 3; r++) {
    ws.getRow(r).height = 20;
    for (let c = 1; c <= ncols; c++) ws.getCell(r, c).fill = fill(BLUE);
  }
  if (logo) {
    const h = 44;
    const id = wb.addImage({ buffer: logo.buffer, extension: 'png' });
    ws.addImage(id, { tl: { col: 0.15, row: 0.4 }, ext: { width: Math.round((logo.width / logo.height) * h), height: h } });
  } else {
    const c = ws.getCell('A2');
    c.value = 'BACI MILANO';
    c.font = { bold: true, size: 16, color: { argb: 'FFFFFFFF' } };
  }
  ws.mergeCells(`${colLetter(ncols - 3)}2:${last}2`);
  const sub = ws.getCell(`${colLetter(ncols - 3)}2`);
  sub.value = subtitle;
  sub.font = { bold: true, size: 11, color: { argb: 'FFFFFFFF' } };
  sub.alignment = { horizontal: 'right', vertical: 'middle' };

  let r = 4;
  for (const line of [...COMPANY, ...metaLines]) {
    ws.mergeCells(`A${r}:${last}${r}`);
    const c = ws.getCell(`A${r}`);
    c.value = line;
    c.font = { size: 9, color: { argb: MUTED } };
    r++;
  }
  return r + 1; // next free row, after a spacer
}

function headerRow(ws, r, labels, rightFrom) {
  labels.forEach((label, i) => {
    const c = ws.getCell(r, i + 1);
    c.value = label;
    c.font = { bold: true, size: 10, color: { argb: 'FFFFFFFF' } };
    c.fill = fill(BLUE);
    c.alignment = { horizontal: i + 1 >= rightFrom ? 'right' : 'left', vertical: 'middle' };
  });
  ws.getRow(r).height = 18;
}

function sectionTitle(ws, r, ncols, text, { size = 13, color = BLUE, italic = false } = {}) {
  ws.mergeCells(`A${r}:${colLetter(ncols)}${r}`);
  const c = ws.getCell(`A${r}`);
  c.value = text;
  c.font = { bold: !italic, italic, size, color: { argb: color } };
  if (!italic) ws.getRow(r).height = 22;
}

function bodyRow(ws, r, ncols) {
  for (let c = 1; c <= ncols; c++) {
    const cell = ws.getCell(r, c);
    cell.border = { bottom: thin };
    cell.font = cell.font || { size: 10, color: { argb: INK } };
    cell.alignment = { vertical: 'middle', wrapText: c === 2, ...(cell.alignment || {}) };
  }
}

// Label right-aligned in `labelCol` (spills left over empty cells), value in the next column.
function totalRow(ws, r, labelCol, label, value, { bold = false, color = INK, size = 10, top = false, fmt = USD } = {}) {
  const l = ws.getCell(r, labelCol);
  l.value = label;
  l.alignment = { horizontal: 'right' };
  l.font = { bold, size, color: { argb: color } };
  const v = ws.getCell(r, labelCol + 1);
  v.value = value;
  v.numFmt = fmt;
  v.font = { bold, size, color: { argb: color } };
  if (top) {
    l.border = { top: { style: 'thin', color: { argb: color === INK ? 'FF999999' : color } } };
    v.border = l.border;
  }
}

function textBlock(ws, r, ncols, heading, lines) {
  sectionTitle(ws, r++, ncols, heading, { size: 10, color: INK });
  for (const line of lines) {
    ws.mergeCells(`A${r}:${colLetter(ncols)}${r}`);
    const c = ws.getCell(`A${r}`);
    c.value = line;
    c.font = { size: 9, color: { argb: 'FF333333' } };
    c.alignment = { wrapText: true, vertical: 'top' };
    ws.getRow(r).height = Math.max(16, Math.ceil(line.length / 170) * 13);
    r++;
  }
  return r + 1;
}

// ---- Product photos ----
// Fetched small from the Shopify CDN (a thumbnail, not the master) and embedded in a Photo
// column, as on the printed copy. Excel only embeds PNG/JPEG/GIF, and the CDN negotiates
// format off the Accept header — so ask for PNG/JPEG, and redraw anything else as PNG.
const THUMB_PX = 160;
const PHOTO_PT = 46; // row height for a row that carries a photo
const PHOTO_BOX = 56; // px the photo is fitted into

const thumbUrl = (u) => `${u}${u.includes('?') ? '&' : '?'}width=${THUMB_PX}`;

function sniff(bytes) {
  if (bytes[0] === 0x89 && bytes[1] === 0x50) return 'png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return 'jpeg';
  if (bytes[0] === 0x47 && bytes[1] === 0x49) return 'gif';
  return null;
}

async function loadImage(url) {
  try {
    const res = await fetch(thumbUrl(url), { mode: 'cors', headers: { Accept: 'image/png,image/jpeg' } });
    if (!res.ok) return null;
    const blob = await res.blob();
    const bmp = await createImageBitmap(blob);
    let buffer = await blob.arrayBuffer();
    let extension = sniff(new Uint8Array(buffer));
    if (!extension && typeof OffscreenCanvas !== 'undefined') {
      const canvas = new OffscreenCanvas(bmp.width, bmp.height);
      canvas.getContext('2d').drawImage(bmp, 0, 0);
      buffer = await (await canvas.convertToBlob({ type: 'image/png' })).arrayBuffer();
      extension = 'png';
    }
    return extension ? { buffer, extension, width: bmp.width, height: bmp.height } : null;
  } catch {
    return null; // offline or one bad image: that row just has no photo
  }
}

async function loadImages(urls) {
  const unique = [...new Set(urls.filter(Boolean))];
  const out = new Map();
  let next = 0;
  const worker = async () => {
    while (next < unique.length) {
      const url = unique[next++];
      out.set(url, await loadImage(url));
    }
  };
  await Promise.all(Array.from({ length: 8 }, worker));
  return out;
}

// One workbook image per distinct photo, placed centered in column A of row r.
function placePhoto(wb, ws, r, url, images, ids) {
  const img = url && images.get(url);
  ws.getRow(r).height = PHOTO_PT;
  if (!img) return;
  if (!ids.has(url)) ids.set(url, wb.addImage({ buffer: img.buffer, extension: img.extension }));
  const scale = Math.min(PHOTO_BOX / img.width, PHOTO_BOX / img.height);
  const w = Math.round(img.width * scale);
  const h = Math.round(img.height * scale);
  ws.addImage(ids.get(url), { tl: { col: 0.08, row: r - 1 + 0.06 }, ext: { width: w, height: h }, editAs: 'oneCell' });
}

const f = (formula, result) => ({ formula, result });
const sumOf = (ranges) => (ranges.length ? `SUM(${ranges.join(',')})` : '0');
const PHOTO_W = 9;

// ---- Quote / order copy ----
// A Photo | B Item | C SKU | D Pack | E Qty | F Pieces | G MSRP | H Unit | I Total | J Retail value
async function buildOrder(wb, { order, leadTime = '6–10 weeks', depositPctHint = null }, logo) {
  const t = orderTotals(order, depositPctHint);
  const { customer, notes, result } = order;
  const submitted = !!(result?.ready || result?.backorder);
  const ws = newSheet(wb, submitted ? 'Order' : 'Quote', [PHOTO_W, 40, 16, 9, 7, 8, 12, 12, 13, 14]);
  const NC = 10;
  const meta = [todayLong()];
  if (result?.ready?.name) meta.push(`Order ref: ${result.ready.name}${result.ready.payInFull ? '' : ' (ready to ship)'}`);
  if (result?.backorder?.name) meta.push(`Order ref: ${result.backorder.name} (backorder)`);
  if (!submitted) meta.push('Pending confirmation — not yet an order');
  const who = [customer?.name, customer?.email, customer?.phone].filter(Boolean);
  if (who.length) meta.push(`Prepared for: ${who.join(' · ')}`);
  let r = brandHeader(wb, ws, NC, submitted ? 'WHOLESALE ORDER SUMMARY' : 'WHOLESALE ORDER — DRAFT', logo, meta);
  const images = await loadImages([...t.ready, ...t.backorder].map((l) => l.image));
  const ids = new Map();

  const totalCols = [];
  const retailCols = [];
  const blocks = { ready: [], backorder: [] };
  const section = (key, title, lines) => {
    if (!lines.length) return;
    sectionTitle(ws, r++, NC, title);
    headerRow(ws, r++, ['', 'Item', 'SKU', 'Pack', 'Qty', 'Pieces', 'MSRP', 'Unit', 'Total', 'Retail value'], 5);
    const first = r;
    for (const l of lines) {
      const pack = packSize(l);
      ws.getCell(r, 2).value = l.title;
      ws.getCell(r, 3).value = l.sku || '—';
      ws.getCell(r, 4).value = pack > 1 ? `×${pack}` : 'each';
      ws.getCell(r, 5).value = l.qty;
      ws.getCell(r, 6).value = f(`E${r}*${pack}`, pieces(l, l.qty));
      ws.getCell(r, 7).value = l.msrp != null ? l.msrp : null;
      ws.getCell(r, 8).value = l.unit;
      ws.getCell(r, 9).value = f(`E${r}*H${r}`, round2(l.unit * l.qty));
      ws.getCell(r, 10).value = l.msrp != null ? f(`E${r}*G${r}`, round2(l.msrp * l.qty)) : null;
      for (const c of [7, 8, 9, 10]) ws.getCell(r, c).numFmt = USD;
      for (const c of [4, 5, 6]) ws.getCell(r, c).alignment = { horizontal: 'right' };
      bodyRow(ws, r, NC);
      placePhoto(wb, ws, r, l.image, images, ids);
      r++;
    }
    totalCols.push(`I${first}:I${r - 1}`);
    retailCols.push(`J${first}:J${r - 1}`);
    blocks[key] = [`I${first}:I${r - 1}`];
    r++;
  };
  section('ready', 'Ready to ship', t.ready);
  section('backorder', `${order.payInFull ? 'Pre-order' : 'Backorder'} — ships in approx. ${leadTime}`, t.backorder);

  const L = 8; // label column; values land in I
  const pct = t.appliedPct || 0;
  if (t.retailTotal > 0) {
    totalRow(ws, r++, L,
      `Retail Value Total (MSRP)${t.retailMissing > 0 ? ` · excl. ${t.retailMissing} item${t.retailMissing !== 1 ? 's' : ''} without MSRP` : ''}`,
      f(sumOf(retailCols), t.retailTotal), { color: MUTED });
  }
  const subRow = r;
  totalRow(ws, r++, L, 'Subtotal', f(sumOf(totalCols), t.subtotal));
  let discRow = null;
  if (pct > 0) {
    discRow = r;
    totalRow(ws, r++, L, `Volume discount (${pct}%)`, f(`-ROUND(I${subRow}*${pct}/100,2)`, -round2(t.subtotal - t.afterVolume)));
  }
  totalRow(ws, r++, L, 'Total', f(discRow ? `I${subRow}+I${discRow}` : `I${subRow}`, t.afterVolume), { bold: true, size: 12, top: true });

  if (t.backorder.length && t.dueToday != null) {
    const keep = `(1-${pct}/100)`;
    const readyRow = r + 1;
    const depRow = r + 2;
    // Once submitted the server's deposit figures are the record — write them as values.
    const serverDeposit = result?.backorder?.depositAmount != null;
    totalRow(ws, r++, L, 'DUE TODAY', f(`I${readyRow}+I${depRow}`, t.dueToday), { bold: true, size: 12, color: BLUE, top: true });
    totalRow(ws, r++, L, 'Ready to ship',
      f(blocks.ready.length ? `ROUND(${sumOf(blocks.ready)}*${keep},2)` : '0', t.readyAfterVolume), { color: MUTED });
    totalRow(ws, r++, L,
      `Backorder deposit (${t.depositPct}%${result?.backorder?.customerTier ? ` · ${result.backorder.customerTier}` : ''})`,
      serverDeposit ? t.depositAmount : f(`ROUND(${sumOf(blocks.backorder)}*${keep}*${t.depositPct}/100,2)`, t.depositAmount),
      { color: MUTED });
    totalRow(ws, r++, L, 'Due before shipment (backorder balance)',
      serverDeposit ? t.balanceAmount : f(`ROUND(${sumOf(blocks.backorder)}*${keep},2)-I${depRow}`, t.balanceAmount));
  }
  r++;
  if (notes) r = textBlock(ws, r, NC, 'NOTES', [notes]);
  r = textBlock(ws, r, NC, 'TERMS & CONDITIONS', quoteTerms(leadTime, order.payInFull));
  textBlock(ws, r, NC, 'QUESTIONS OR CHANGES', ['Your Baci Milano sales rep · 305.600.0099 · GS@BaciMilanoUSA.com']);

  const name = customer?.name ? ` - ${customer.name}` : '';
  const ref = result?.ready?.name || result?.backorder?.name;
  return submitted ? `Baci Milano Order ${ref || ''}${name} - ${todayIso()}` : `Baci Milano Quote${name} - ${todayIso()}`;
}

// ---- Blank order form: cover fields + full catalog with qty cells that total themselves ----
// A Photo | B Item | C SKU | D Pack | E Min | F MSRP | G Wholesale | H Qty | I Line total | J Retail value
async function buildForm(wb, { snapshot, config }, logo) {
  const pct = config?.discountPct ?? 50;
  const sections = buildFormSections(snapshot?.products || [], config?.formCollections || []);
  const ws = newSheet(wb, 'Order form', [PHOTO_W, 40, 16, 9, 7, 12, 12, 9, 13, 14]);
  const NC = 10;
  let r = brandHeader(wb, ws, NC, 'CURATED U.S. SELECTIONS · ORDER FORM', logo,
    [`Printed ${todayLong()} — wholesale pricing current as of this date`]);
  const images = await loadImages(sections.flatMap((s) => s.products.map((p) => p.image)));
  const ids = new Map();

  // Two field blocks side by side: customer (A:B label, C:E) | delivery & order (G label, H:J).
  const left = ['Company name', 'Address', 'City', 'State / ZIP', 'Phone', 'E-mail', 'Buyer name'];
  const right = ['Delivery address', 'City', 'State / ZIP', 'Phone', 'Delivery date', 'Payment', 'Sales rep', 'Note'];
  sectionTitle(ws, r, 5, 'CUSTOMER', { size: 10, color: INK });
  ws.mergeCells(`G${r}:J${r}`);
  ws.getCell(`G${r}`).value = 'DELIVERY (if different) & ORDER';
  ws.getCell(`G${r}`).font = { bold: true, size: 10 };
  r++;
  for (let i = 0; i < Math.max(left.length, right.length); i++, r++) {
    const field = (labelFrom, labelTo, from, to, label) => {
      if (!label) return;
      if (labelFrom !== labelTo) ws.mergeCells(`${labelFrom}${r}:${labelTo}${r}`);
      const l = ws.getCell(`${labelFrom}${r}`);
      l.value = label;
      l.font = { size: 9, color: { argb: MUTED } };
      ws.mergeCells(`${from}${r}:${to}${r}`);
      const v = ws.getCell(`${from}${r}`);
      v.fill = fill(INPUT);
      v.border = { bottom: thin };
    };
    field('A', 'B', 'C', 'E', left[i]);
    field('G', 'G', 'H', 'J', right[i]);
  }
  r++;

  const lineCols = [];
  const retailCols = [];
  const qtyCols = [];
  for (const s of sections) {
    sectionTitle(ws, r++, NC, s.title);
    headerRow(ws, r++, ['', 'Item', 'SKU', 'Pack', 'Min', 'MSRP', 'Wholesale', 'Qty', 'Line total', 'Retail value'], 4);
    const first = r;
    for (const g of s.groups) {
      sectionTitle(ws, r++, NC, g.type, { size: 9, color: MUTED, italic: true });
      for (const p of g.products) {
        p.variants.forEach((v, i) => {
          const pack = packSize(v);
          ws.getCell(r, 2).value = itemName(p, v);
          ws.getCell(r, 3).value = v.sku || '—';
          ws.getCell(r, 4).value = pack > 1 ? `×${pack}` : 'each';
          ws.getCell(r, 5).value = moqOf(v) > 0 ? moqOf(v) : null;
          ws.getCell(r, 6).value = v.retailPrice;
          ws.getCell(r, 7).value = unitWholesalePrice(v, pct);
          ws.getCell(r, 8).fill = fill(INPUT);
          ws.getCell(r, 9).value = f(`IF(H${r}="","",H${r}*G${r})`, '');
          ws.getCell(r, 10).value = f(`IF(H${r}="","",H${r}*F${r})`, '');
          for (const c of [6, 7, 9, 10]) ws.getCell(r, c).numFmt = USD;
          for (const c of [4, 5, 8]) ws.getCell(r, c).alignment = { horizontal: 'right' };
          bodyRow(ws, r, NC);
          // The photo sits on the product's first row, as on the printed form.
          if (i === 0) placePhoto(wb, ws, r, p.image, images, ids);
          r++;
        });
      }
    }
    lineCols.push(`I${first}:I${r - 1}`);
    retailCols.push(`J${first}:J${r - 1}`);
    qtyCols.push(`H${first}:H${r - 1}`);
    r++;
  }
  totalRow(ws, r++, 8, 'Total units', f(sumOf(qtyCols), 0), { fmt: '0' });
  totalRow(ws, r++, 8, 'Retail Value Total (MSRP)', f(sumOf(retailCols), 0), { color: MUTED });
  totalRow(ws, r++, 8, 'Order total (wholesale)', f(sumOf(lineCols), 0), { bold: true, size: 12, top: true });
  r++;
  textBlock(ws, r, NC, 'HOW TO USE THIS FORM', [
    'Type quantities in the yellow Qty column; line totals and the order total update on their own.',
    'Pricing is per unit. Pack is what one unit contains: "×6" means one unit is a set of six pieces, so a quantity of 2 is 12 pieces. Min is the minimum quantity per item.',
    'Totals, availability, and volume pricing are confirmed by your Baci Milano sales rep.',
  ]);
  return `Baci Milano Order Form - ${todayIso()}`;
}

// ---- Supplier RFQ: our quantities, their unit cost ----
// A Photo | B Item | C SKU | D Pack | E Qty | F Pieces | G Unit cost* | H Total*
async function buildRFQ(wb, { reference, origin, notes, lines, skuIndex }, logo) {
  const rows = (lines || []).filter((l) => (l.expected || 0) > 0);
  const hitOf = (l) => skuIndex?.get((l.sku || '').toLowerCase());
  const ws = newSheet(wb, 'RFQ', [PHOTO_W, 40, 18, 9, 8, 9, 13, 14]);
  const NC = 8;
  const meta = [todayLong()];
  if (reference) meta.push(`Our reference: ${reference}`);
  if (origin) meta.push(`To: ${origin}`);
  let r = brandHeader(wb, ws, NC, 'PURCHASE ORDER — REQUEST FOR QUOTE', logo, meta);
  const images = await loadImages(rows.map((l) => hitOf(l)?.product?.image));
  const ids = new Map();
  headerRow(ws, r++, ['', 'Item', 'SKU', 'Pack', 'Qty', 'Pieces', 'Unit cost*', 'Total*'], 4);
  const first = r;
  for (const l of rows) {
    const hit = hitOf(l);
    const pack = hit?.variant ? packSize(hit.variant) : 1;
    ws.getCell(r, 2).value = l.title || hit?.product?.title || '';
    ws.getCell(r, 3).value = l.sku;
    ws.getCell(r, 4).value = pack > 1 ? `×${pack}` : 'each';
    ws.getCell(r, 5).value = l.expected;
    ws.getCell(r, 6).value = f(`E${r}*${pack}`, l.expected * pack);
    ws.getCell(r, 7).fill = fill(INPUT);
    ws.getCell(r, 8).value = f(`IF(G${r}="","",E${r}*G${r})`, '');
    for (const c of [7, 8]) ws.getCell(r, c).numFmt = '#,##0.00';
    for (const c of [4, 5, 6]) ws.getCell(r, c).alignment = { horizontal: 'right' };
    bodyRow(ws, r, NC);
    placePhoto(wb, ws, r, hit?.product?.image, images, ids);
    r++;
  }
  const units = rows.reduce((n, l) => n + l.expected, 0);
  const pcs = rows.reduce((n, l) => {
    const v = hitOf(l)?.variant;
    return n + l.expected * (v ? packSize(v) : 1);
  }, 0);
  const end = Math.max(first, r - 1);
  r++;
  totalRow(ws, r++, 7, 'Total units requested', f(`SUM(E${first}:E${end})`, units), { fmt: '0' });
  totalRow(ws, r++, 7, 'Total pieces', f(`SUM(F${first}:F${end})`, pcs), { fmt: '0' });
  totalRow(ws, r++, 7, 'Quote total*', f(`SUM(H${first}:H${end})`, 0), { bold: true, size: 12, top: true, fmt: '#,##0.00' });
  r++;
  if (notes) r = textBlock(ws, r, NC, 'NOTES', [notes]);
  textBlock(ws, r, NC, 'TERMS & CONDITIONS', RFQ_TERMS);
  const ref = String(reference || '').replace(/^RFQ\s*/i, '');
  return `Baci Milano RFQ${ref ? ` ${ref}` : ''}`;
}

const BUILDERS = { order: buildOrder, form: buildForm, rfq: buildRFQ };

export async function buildWorkbook(kind, props) {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Baci Milano USA';
  wb.created = new Date();
  const logo = await loadLogo();
  const base = await BUILDERS[kind](wb, props, logo);
  const filename = `${base.replace(/[\\/:*?"<>|]+/g, '-').replace(/\s+/g, ' ').trim()}.xlsx`;
  return { wb, filename };
}

export async function downloadSheet(kind, props) {
  const { wb, filename } = await buildWorkbook(kind, props);
  const blob = new Blob([await wb.xlsx.writeBuffer()], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
  const file = new File([blob], filename, { type: blob.type });
  // On a phone or tablet, hand the file to the share sheet (Mail, WhatsApp, Files…);
  // on a desktop, a plain download.
  if (window.matchMedia?.('(pointer: coarse)').matches && navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: filename });
      return;
    } catch (e) {
      if (e?.name === 'AbortError') return;
    }
  }
  const url = URL.createObjectURL(blob);
  const a = Object.assign(document.createElement('a'), { href: url, download: filename });
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
