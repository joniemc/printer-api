// server.js — 58mm, FONT_A (32 col), subtotal + ISV + total + abrir cajón
require('dotenv').config();

const fs = require('fs');
const iconv = require('iconv-lite');
const express = require('express');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const cors = require('cors');

const app = express();
app.use(express.json({ limit: '1mb' }));

// ---- ENV
const DEVICE = process.env.DEVICE || '/dev/usb/lp1';
const ENCODING = process.env.ENCODING || 'cp437';
const PRINTER_SHARE = process.env.PRINTER_SHARE || 'SATQ15U';
const USE_LPT = /^true$/i.test(process.env.USE_LPT || 'false');

// Cajón (configurable por ENV)
const OPEN_DRAWER = /^true$/i.test(process.env.OPEN_DRAWER || 'true'); // activar/desactivar apertura
const DRAWER_PIN  = Number(process.env.DRAWER_PIN || 0);   // 0=Drawer #1 (pin2), 1=Drawer #2 (pin5)
const PULSE_T1    = Number(process.env.PULSE_T1 || 0x32);  // ~100 ms (unidad ~2ms)
const PULSE_T2    = Number(process.env.PULSE_T2 || 0x32);  // ~100 ms

// ---- CORS
app.use(cors({
  origin: [
    'http://localhost:4200',
    'http://127.0.0.1:4200',
    'https://app.firulaishn.com',
    'https://unlatido.firulaishn.com'
  ]
}));

// ---- ESC/POS
const ESC = {
  INIT: Buffer.from([0x1b, 0x40]),
  FONT_A: Buffer.from([0x1b, 0x4d, 0x00]), // 32 columnas en 58mm
  ALIGN_LEFT:   Buffer.from([0x1b, 0x61, 0x00]),
  ALIGN_CENTER: Buffer.from([0x1b, 0x61, 0x01]),
  BOLD_ON:  Buffer.from([0x1b, 0x45, 0x01]),
  BOLD_OFF: Buffer.from([0x1b, 0x45, 0x00]),
  CUT_FULL: Buffer.from([0x1d, 0x56, 0x00])
};
const FEED = (n = 3) => Buffer.from('\n'.repeat(Math.max(0, n)), 'ascii');

// Comando para abrir cajón: ESC p m t1 t2
const escOpenDrawer = (m = DRAWER_PIN, t1 = PULSE_T1, t2 = PULSE_T2) =>
  Buffer.from([0x1B, 0x70, m & 0x01, t1 & 0xFF, t2 & 0xFF]);

// ---- Layout 32 columnas (1 espacio entre columnas)
// desc:12 + " " + qty:3 + " " + unit:7 + " " + total:7 = 32
const COLS = 32;
const GAP = ' ';
const L = { desc: 12, qty: 3, unit: 7, total: 7, cols: COLS };

// ---- Envío a impresora
async function writeToPrinter(buffers) {
  const payload = Buffer.concat(buffers);

  if (process.platform !== 'win32') {
    return new Promise((resolve, reject) => {
      const stream = fs.createWriteStream(DEVICE, { flags: 'a' });
      stream.on('error', reject);
      stream.on('open', () => { stream.write(payload); stream.end(resolve); });
    });
  }

  const tmpFile = path.join(os.tmpdir(), `escpos_${Date.now()}.bin`);
  fs.writeFileSync(tmpFile, payload);

  const dest = USE_LPT ? 'LPT1:' : `\\\\localhost\\${PRINTER_SHARE}`;
  await new Promise((resolve, reject) => {
    execFile('cmd.exe', ['/c', 'copy', '/b', tmpFile, dest], { windowsHide: true }, (err, stdout, stderr) => {
      try { fs.unlinkSync(tmpFile); } catch (_) {}
      if (err) return reject(new Error(stderr || stdout || String(err)));
      resolve();
    });
  });
}

// ---- Utils
const repeat = (s, n) => s.repeat(Math.max(0, n));

function padText(txt, len, align = 'L') {
  let s = (txt ?? '').toString();
  if (s.length > len) s = s.slice(0, len); // solo descripción se recorta
  if (align === 'R') return s.padStart(len, ' ');
  if (align === 'C') return s.padStart(Math.floor((len + s.length) / 2), ' ').padEnd(len, ' ');
  return s.padEnd(len, ' ');
}

// Números: NO cortar. Si no cabe, dejar que desborde antes que perder decimales.
function padNum(txt, len) {
  const s = (txt ?? '').toString();
  if (s.length > len) return s;
  return s.padStart(len, ' ');
}

function wrapDesc(desc, width) {
  const words = (desc ?? '').toString().split(/\s+/).filter(Boolean);
  const lines = [];
  let line = '';
  for (const w of words) {
    const test = line ? `${line} ${w}` : w;
    if (test.length <= width) line = test;
    else { if (line) lines.push(line); line = w; }
  }
  if (line) lines.push(line);
  return lines;
}

const nfHN = new Intl.NumberFormat('es-HN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const moneyDetail = (n) => (Number(n) || 0).toFixed(2);          // "1788.85" (ahorra ancho)
const moneyTotal  = (n) => 'L' + nfHN.format(Number(n) || 0);     // "L13,788.85"
const toNum = (n) => (Number.isFinite(+n) ? +n : 0);
const round2 = (x) => Math.round((Number(x) || 0) * 100) / 100;

// ---- Formateo ESC/POS (58mm, FONT_A, 32 cols)
function formatInvoiceESC(invoice) {
  const lf  = '\n';
  const enc = (s) => iconv.encode(s, ENCODING);
  const buffers = [];

  buffers.push(ESC.INIT, ESC.FONT_A);

  // Encabezado
  const invoiceNumber = invoice?.invoice_number ?? '';
  const dateFmt = invoice?.created_at ? new Date(invoice.created_at) : new Date();
  const dateStr = dateFmt.toLocaleString('es-HN', { hour12: false });

  buffers.push(
    ESC.ALIGN_CENTER, ESC.BOLD_ON, enc('Firulais HN'), FEED(1), ESC.BOLD_OFF,
    enc(`Factura: ${invoiceNumber}${lf}`),
    enc(`Fecha:   ${dateStr}${lf}`),
    FEED(1)
  );

  // Cabecera de tabla
  buffers.push(ESC.ALIGN_LEFT);
  const header =
    padText('Producto', L.desc, 'L') + GAP +
    padText('Cant', L.qty, 'R')      + GAP +
    padText('P.Uni', L.unit, 'R')    + GAP +
    padText('Importe', L.total, 'R') + lf +
    repeat('-', COLS) + lf;
  buffers.push(enc(header));

  // Filas
  (invoice?.invoice_details || []).forEach((d) => {
    const qty  = toNum(d.quantity);
    const unit = toNum(d.unit_price);                       // incluye ISV
    const line = d.total_amount != null ? toNum(d.total_amount) : qty * unit; // con ISV

    const descLines = wrapDesc(d.service_or_product ?? '', L.desc);

    descLines.forEach((dl, idx) => {
      if (idx === 0) {
        const unitStr = moneyDetail(unit);  // "255.55"
        const lineStr = moneyDetail(line);  // "1788.85"
        buffers.push(enc(
          padText(dl, L.desc, 'L') + GAP +
          padNum(String(qty), L.qty) + GAP +
          padNum(unitStr, L.unit) + GAP +
          padNum(lineStr, L.total) + lf
        ));
      } else {
        buffers.push(enc(
          padText(dl, L.desc, 'L') + GAP +
          padText('', L.qty, 'R') + GAP +
          padText('', L.unit, 'R') + GAP +
          padText('', L.total, 'R') + lf
        ));
      }
    });
  });

  buffers.push(enc(repeat('-', COLS) + lf));

  // Totales (precios incluyen ISV -> desglosar)
  const totalGeneral = (invoice?.total_amount != null)
    ? toNum(invoice.total_amount)
    : (invoice?.invoice_details || []).reduce((a, d) => {
        const q = toNum(d.quantity), u = toNum(d.unit_price);
        const l = d.total_amount != null ? toNum(d.total_amount) : q * u;
        return a + l;
      }, 0);

  const TAX_RATE = 0.15;
  let subtotal = round2(totalGeneral / (1 + TAX_RATE));     // antes de ISV
  let isv = round2(totalGeneral - subtotal);
  // Ajuste por redondeo:
  subtotal = round2(totalGeneral - isv);

  // Subtotal
  let label = 'Subtotal:';
  let value = moneyTotal(subtotal);
  let left = COLS - (label.length + value.length);
  buffers.push(enc(repeat(' ', Math.max(0, left)) + label + value + lf));

  // ISV 15%
  label = 'ISV 15%:';
  value = moneyTotal(isv);
  left = COLS - (label.length + value.length);
  buffers.push(enc(repeat(' ', Math.max(0, left)) + label + value + lf));

  // Total
  label = 'Total:';
  value = moneyTotal(totalGeneral);
  left = COLS - (label.length + value.length);
  buffers.push(ESC.BOLD_ON, enc(repeat(' ', Math.max(0, left)) + label + value + lf), ESC.BOLD_OFF);

  // Mensaje y apertura de cajón
  buffers.push(FEED(1), enc('¡Gracias por su compra!'), FEED(1));

  if (OPEN_DRAWER) {
    // Enviar pulso ANTES del corte (más fiable en varias impresoras)
    buffers.push(escOpenDrawer(DRAWER_PIN, PULSE_T1, PULSE_T2), FEED(1));
  }

  buffers.push(FEED(2), ESC.CUT_FULL);

  // Si tu modelo abre solo después del corte, puedes repetir:
  // if (OPEN_DRAWER) buffers.push(escOpenDrawer());

  return buffers;
}

// ---- Endpoint imprimir
app.post('/print/invoice', async (req, res) => {
  try {
    const invoice = req.body?.invoice;
    if (!invoice || !Array.isArray(invoice?.invoice_details) || !invoice.invoice_details.length) {
      return res.status(400).json({ ok: false, error: 'invoice con invoice_details requerido' });
    }

    const buffers = formatInvoiceESC(invoice);
    await writeToPrinter(buffers);
    const bytes = buffers.reduce((a, b) => a + b.length, 0);
    return res.json({ ok: true, bytes });
  } catch (err) {
    return res.status(500).json({ ok: false, error: String(err?.message || err) });
  }
});

// ---- Endpoint opcional: abrir cajón sin imprimir
app.post('/cashdrawer/open', async (req, res) => {
  try {
    const m  = Number(req.body?.m ?? DRAWER_PIN);
    const t1 = Number(req.body?.t1 ?? PULSE_T1);
    const t2 = Number(req.body?.t2 ?? PULSE_T2);
    await writeToPrinter([ESC.INIT, escOpenDrawer(m, t1, t2)]);
    res.json({ ok: true, m, t1, t2 });
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e?.message || e) });
  }
});

// ---- Arranque
const port = Number(process.env.PORT || 3001);
app.listen(port, () => console.log(`Printer API escuchando en :${port}`));
