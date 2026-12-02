// PDF output. The Stundennachweis is a fixed customer document, so its
// wording does not follow the interface language.
import { t } from './i18n.js';
import { showToast } from './ui.js';
import { state, getEntry } from './store.js';
import { formatHoursHHMM, isoWeek, weekDates, weekRangeStr } from './dates.js';

async function loadHtml2Pdf() {
  const mod = await import('html2pdf.js');
  return mod.default || mod;
}

export const safeFilePart = (s) => String(s).replace(/\s+/g, '_').replace(/[^\p{L}\p{N}_.-]/gu, '');

/** Everybody with hours on the project in that week, split per day. */
export function collectProjectWeek(projectId, weekStart) {
  const dates = weekDates(weekStart);
  const rows = [];
  let total = 0;

  for (const person of state.users) {
    let hasAny = false;
    let personSum = 0;
    let work = 0;
    let travel = 0;
    const days = dates.map((date) => {
      const entry = getEntry(person.id, date);
      if (!projectId || entry.projectId !== projectId) return { delo: 0, deloOstalo: 0, odmor: 0, sigma: 0 };
      const w = entry.workHours;
      const tr = entry.travelHours;
      if (w > 0 || tr > 0) hasAny = true;
      personSum += w + tr;
      work += w;
      travel += tr;
      return { delo: w, deloOstalo: tr, odmor: w > 0 ? 0.5 : 0, sigma: w + tr };
    });
    if (hasAny) {
      rows.push({ person, days, personSum, work, travel });
      total += personSum;
    }
  }
  return { rows, total };
}

// ---------------------------------------------------------------------------
// Stundennachweis as a vector PDF. Drawn straight with jsPDF instead of
// screenshotting HTML: html2canvas put the text half a line below its cell
// borders and squeezed out word spaces, so every value overlapped the lines.
// Sizes are in mm on A4 landscape.

const INK = [15, 23, 42]; // #0f172a
const MUTED = [51, 65, 85]; // #334155
const SOFT = [71, 85, 105]; // #475569
const LINE = [51, 65, 85];
const RULE = [148, 163, 184]; // #94a3b8
const HEAD_BG = [226, 232, 240]; // #e2e8f0
const SUM_BG = [241, 245, 249]; // #f1f5f9
const LABEL_BG = [248, 250, 252]; // #f8fafc

const DAY_LABELS = ['Montag', 'Deinstag', 'Mittwoch', 'Donnerstag', 'Freitag', 'Samstag', 'Sonntag'];
const AZ_ROWS = [
  ['Delo', 'delo'],
  ['Delo ostalo', 'deloOstalo'],
  ['Odmor', 'odmor'],
  ['Σ', 'sigma'],
];

const PAGE = { w: 297, h: 210, margin: 10 };
const ROW_H = 5.6; // one AZ row
const ROW_H_MIN = 4.6; // squeeze this far before starting a new page
const HEAD_H = 9;
const META_H = 6.2;
const TOTAL_H = 6.5;
const SIG_H = 23;
const FOOT_H = 6;

let fontCache = null;
async function loadFonts() {
  if (fontCache) return fontCache;
  const base = import.meta.env.BASE_URL || '/';
  const toB64 = (buf) => {
    let s = '';
    const bytes = new Uint8Array(buf);
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(s);
  };
  const [regular, bold] = await Promise.all(
    ['Inter-400Regular.ttf', 'Inter-700Bold.ttf'].map(async (f) => {
      const res = await fetch(`${base}fonts/${f}`);
      if (!res.ok) throw new Error(`Font ${f}: ${res.status}`);
      return toB64(await res.arrayBuffer());
    }),
  );
  fontCache = { regular, bold };
  return fontCache;
}

/** Signature as PNG data URL plus its pixel size (works for data: and http URLs). */
function loadImage(src) {
  return new Promise((resolve) => {
    if (!src) return resolve(null);
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      try {
        const c = document.createElement('canvas');
        c.width = img.naturalWidth;
        c.height = img.naturalHeight;
        c.getContext('2d').drawImage(img, 0, 0);
        resolve({ data: c.toDataURL('image/png'), w: img.naturalWidth, h: img.naturalHeight });
      } catch {
        resolve(null);
      }
    };
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

function makeDrawer(pdf) {
  const font = (weight = 'normal', size = 8, color = INK) => {
    pdf.setFont('Inter', weight);
    pdf.setFontSize(size);
    pdf.setTextColor(...color);
  };
  /** Box with optional fill, text centred vertically; align left/center/right. */
  const cell = (x, y, w, h, text = '', { align = 'center', fill = null, weight = 'normal', size = 8, color = INK, pad = 1.6, border = true } = {}) => {
    if (fill) {
      pdf.setFillColor(...fill);
      pdf.rect(x, y, w, h, 'F');
    }
    if (border) {
      pdf.setDrawColor(...LINE);
      pdf.setLineWidth(0.2);
      pdf.rect(x, y, w, h, 'S');
    }
    if (text === '' || text == null) return;
    font(weight, size, color);
    const lines = pdf.splitTextToSize(String(text), w - pad * 2);
    const lineH = (size * 0.3528) * 1.2;
    const top = y + h / 2 - ((lines.length - 1) * lineH) / 2;
    const tx = align === 'left' ? x + pad : align === 'right' ? x + w - pad : x + w / 2;
    lines.forEach((ln, i) => pdf.text(ln, tx, top + i * lineH, { align, baseline: 'middle' }));
  };
  return { font, cell };
}

function drawPageHeader(pdf, d, { weekStart, company, location, project }) {
  const { margin: m, w } = PAGE;
  const right = w - m;
  let y = m;

  d.font('bold', 15);
  pdf.text('SCARA-Tec', m, y + 4.5);
  d.font('bold', 7.5, MUTED);
  pdf.text('SCARA-Tec d.o.o.', m, y + 9);
  d.font('normal', 7.5, MUTED);
  pdf.text('Gozdna ulica 2 C, SI-2311 Hoče', m, y + 12.3);
  pdf.text('PE: Slovenija vas 77, SI-2288 Hajdina', m, y + 15.6);

  d.font('bold', 8.5, MUTED);
  pdf.text(weekRangeStr(weekStart), right, y + 3.5, { align: 'right' });
  d.font('bold', 13);
  const kw = String(isoWeek(weekStart).week);
  pdf.setFontSize(15);
  const kwW = pdf.getTextWidth(kw);
  pdf.text(kw, right, y + 10.5, { align: 'right' });
  pdf.setFontSize(13);
  pdf.text('STUNDENNACHWEIS KW: ', right - kwW, y + 10.5, { align: 'right' });

  y += 18;
  pdf.setDrawColor(...INK);
  pdf.setLineWidth(0.6);
  pdf.line(m, y, right, y);
  y += 2.5;

  const fullW = w - m * 2;
  const labelW = fullW * 0.18;
  [
    ['Auftraggeber:', company],
    ['Baustelle:', location],
    ['Projekt:', project],
  ].forEach(([label, value]) => {
    d.cell(m, y, labelW, META_H, label, { align: 'left', fill: LABEL_BG, weight: 'bold', size: 8 });
    d.cell(m + labelW, y, fullW - labelW, META_H, value || '', { align: 'left', weight: 'bold', size: 8 });
    y += META_H;
  });
  return y + 2.5;
}

function columns() {
  const fullW = PAGE.w - PAGE.margin * 2;
  const nr = 9;
  const name = 46;
  const az = 22;
  const sum = 22;
  const day = (fullW - nr - name - az - sum) / 7;
  const xs = [PAGE.margin];
  [nr, name, az, ...Array(7).fill(day), sum].forEach((cw) => xs.push(xs[xs.length - 1] + cw));
  return { xs, widths: [nr, name, az, ...Array(7).fill(day), sum], fullW };
}

function drawTableHead(d, y, col) {
  const heads = ['Nr.', 'Name / Vorname', 'AZ', ...DAY_LABELS, 'Std.\nSumme'];
  heads.forEach((h, i) => {
    const align = i === 1 || i === 2 ? 'left' : 'center';
    d.cell(col.xs[i], y, col.widths[i], HEAD_H, h, { align, fill: HEAD_BG, weight: 'bold', size: 8 });
  });
  return y + HEAD_H;
}

function drawWorker(pdf, d, y, col, r, idx, rh) {
  const blockH = rh * 4;
  AZ_ROWS.forEach(([label, key], k) => {
    const ry = y + rh * k;
    const sigma = key === 'sigma';
    const fill = sigma ? SUM_BG : null;
    const weight = sigma ? 'bold' : 'normal';
    d.cell(col.xs[2], ry, col.widths[2], rh, label, { align: 'left', fill, weight, size: 7.5 });
    r.days.forEach((day, j) => {
      d.cell(col.xs[3 + j], ry, col.widths[3 + j], rh, formatHoursHHMM(day[key]), { fill, weight, size: 7.5 });
    });
  });
  d.cell(col.xs[0], y, col.widths[0], blockH, String(idx + 1), { weight: 'bold', size: 8 });
  d.cell(col.xs[1], y, col.widths[1], blockH, r.person.name, { align: 'left', weight: 'bold', size: 8 });
  d.cell(col.xs[10], y, col.widths[10], blockH, formatHoursHHMM(r.personSum), { weight: 'bold', size: 9 });
  return y + blockH;
}

function drawSignatures(pdf, d, y, { sig, leaderName, userImg, kundeImg }) {
  const { margin: m, w } = PAGE;
  const gap = 6;
  const boxW = (w - m * 2 - gap) / 2;
  const box = (x, title, img, caption) => {
    pdf.setDrawColor(...LINE);
    pdf.setLineWidth(0.2);
    pdf.rect(x, y, boxW, SIG_H, 'S');
    d.font('bold', 8);
    pdf.text(title, x + 3, y + 4.5);
    if (img) {
      const maxH = 10;
      const maxW = boxW - 6;
      const ratio = Math.min(maxH / img.h, maxW / img.w);
      pdf.addImage(img.data, 'PNG', x + 3, y + 6, img.w * ratio, img.h * ratio);
    }
    pdf.setDrawColor(...RULE);
    pdf.line(x + 3, y + SIG_H - 6, x + boxW - 3, y + SIG_H - 6);
    d.font('normal', 7.5, MUTED);
    pdf.text(caption, x + 3, y + SIG_H - 2.5);
  };
  box(m, 'Vodja delovišča Scara-Tec:', userImg, sig.userSignedBy || leaderName || '');
  box(m + boxW + gap, 'Baulaiter AG:', kundeImg, sig.kundeSignature ? 'Potpisano (Baulaiter AG)' : 'Nije potpisano');
}

function drawFooter(pdf, d, page, pages) {
  const { margin: m, w, h } = PAGE;
  const y = h - m - 2.5;
  pdf.setDrawColor(...RULE);
  pdf.setLineWidth(0.2);
  pdf.line(m, y - 3, w - m, y - 3);
  d.font('normal', 6.5, SOFT);
  pdf.text('+386 (0) 59 77 915 • info@scara-tec.si • www.scara-tec.si', m, y);
  pdf.text('TRR: SI56 0287 8026 3295 750 • SWIFT: LJBASI2X (NLB d.d.) • Matična št.: 8588163000 • ID za DDV: SI38769620', w - m, y, { align: 'right' });
  if (pages > 1) pdf.text(`${page} / ${pages}`, w / 2, y, { align: 'center' });
}

/** Splits workers over pages; the total and signatures go on the last page. */
function planPages(count, firstTop) {
  const bottom = PAGE.h - PAGE.margin - FOOT_H;
  const tableRoom = bottom - firstTop - HEAD_H;
  const lastExtra = TOTAL_H + 3 + SIG_H;
  const fit = (rh) => Math.floor((tableRoom - lastExtra) / (rh * 4));
  // One page if the crew fits at a readable row height.
  for (let rh = ROW_H; rh >= ROW_H_MIN - 1e-9; rh -= 0.2) {
    if (count <= fit(rh)) return { rh, pages: [count] };
  }
  const rh = ROW_H_MIN;
  const perPage = Math.floor(tableRoom / (rh * 4));
  const lastCap = fit(rh);
  const pages = [];
  let left = count;
  while (left > lastCap) {
    const n = Math.min(perPage, left - 1);
    pages.push(n);
    left -= n;
  }
  pages.push(left);
  return { rh, pages };
}

export async function renderStundennachweisPdf(data, filename) {
  const { rows, total, sig } = data;
  const [{ jsPDF }, fonts, userImg, kundeImg] = await Promise.all([
    import('jspdf'),
    loadFonts(),
    loadImage(sig.userSignature),
    loadImage(sig.kundeSignature),
  ]);

  const pdf = new jsPDF({ unit: 'mm', format: 'a4', orientation: 'landscape', compress: true });
  pdf.addFileToVFS('Inter-Regular.ttf', fonts.regular);
  pdf.addFont('Inter-Regular.ttf', 'Inter', 'normal');
  pdf.addFileToVFS('Inter-Bold.ttf', fonts.bold);
  pdf.addFont('Inter-Bold.ttf', 'Inter', 'bold');
  pdf.setProperties({ title: filename.replace(/\.pdf$/, ''), creator: 'SCARA-Tec' });

  const d = makeDrawer(pdf);
  const col = columns();

  // Measure where the table starts (same on every page).
  const firstTop = drawPageHeader(pdf, d, data);
  const plan = planPages(rows.length, firstTop);

  let idx = 0;
  plan.pages.forEach((n, p) => {
    if (p > 0) {
      pdf.addPage();
      drawPageHeader(pdf, d, data);
    }
    let y = drawTableHead(d, firstTop, col);
    for (let i = 0; i < n; i += 1, idx += 1) y = drawWorker(pdf, d, y, col, rows[idx], idx, plan.rh);

    if (p === plan.pages.length - 1) {
      const sumX = col.xs[10];
      d.cell(PAGE.margin, y, sumX - PAGE.margin, TOTAL_H, 'KW Std. zusammen:', { align: 'right', fill: HEAD_BG, weight: 'bold', size: 8.5 });
      d.cell(sumX, y, col.widths[10], TOTAL_H, formatHoursHHMM(total), { fill: HEAD_BG, weight: 'bold', size: 9 });
      drawSignatures(pdf, d, y + TOTAL_H + 3, { ...data, userImg, kundeImg });
    }
    drawFooter(pdf, d, p + 1, plan.pages.length);
  });

  pdf.save(filename);
}

/** The site leader's weekly table, printed as it appears on screen. */
export async function renderElementToPdf(element, filename) {
  const opt = {
    margin: [8, 8, 8, 8],
    filename,
    image: { type: 'jpeg', quality: 0.98 },
    html2canvas: { scale: 2, useCORS: true, logging: false },
    jsPDF: { unit: 'mm', format: 'a4', orientation: 'landscape' },
  };
  document.body.classList.add('pdf-mode');
  try {
    const html2pdf = await loadHtml2Pdf();
    await html2pdf().set(opt).from(element).save();
  } catch (err) {
    console.error('PDF export error:', err);
    showToast(t('pdf.error'), true);
  } finally {
    document.body.classList.remove('pdf-mode');
  }
}

/**
 * Builds and saves the Stundennachweis for one project week.
 * filterMode: 'all' | 'signed' | 'unsigned' (by client signature).
 */
export async function downloadStundennachweis({ projectId, project, weekStart, sig, filterMode, company, location, leaderName, fileLabel }) {
  const kw = isoWeek(weekStart).week;
  const signed = Boolean(sig.kundeSignature);

  if (filterMode === 'signed' && !signed) {
    showToast(t('pdf.noSigned', { project, kw }), true);
    return;
  }

  const { rows, total } = collectProjectWeek(projectId, weekStart);
  const include = filterMode === 'all' || (filterMode === 'signed' && signed) || (filterMode === 'unsigned' && !signed);
  if (!include || rows.length === 0) {
    showToast(t('pdf.noHours', { kw }), true);
    return;
  }

  try {
    await renderStundennachweisPdf(
      { weekStart, company, location, project, rows, total, sig, leaderName },
      `Stundennachweis_KW${kw}_${safeFilePart(fileLabel)}_${filterMode}.pdf`,
    );
    showToast(t('pdf.done'));
  } catch (err) {
    console.error('PDF export error:', err);
    showToast(t('pdf.error'), true);
  }
}
