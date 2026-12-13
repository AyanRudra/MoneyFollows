// Bank statement PDFs: positioned text in, statement rows out.
//
// The app reads the PDF on the device with pdf.js and hands over every word with its place on the
// page, taken from the page's drawing operators so table cells set close together stay apart. This
// module does the layout work, dependency-free so the app and Deno share it:
//   1. lines from baselines, then the column header, over several lines ("Withdrawal" / "Amount" / "(INR)"),
//   2. column boundaries in the white space between columns, found from the rows, not the header words,
//   3. entries: a line with a date starts one; narration lines and dates that wrap above or below join it,
//   4. direction from the debit or credit column, a Cr/Dr mark, a sign, a type column or the wording,
//   5. the running balance, which settles each direction exactly and shows whether a row was missed.
// Statements without a header row (some wallet apps) fall back to reading date-led lines.

import type { ISODate, Minor } from './types.ts';
import { parseCsvDate, serializeCsv } from './csv.ts';
import { cleanPayee, titleCase } from './text.ts';

/** One run of text, top-left origin, in PDF points. */
export interface PdfTextItem {
  /** 1-based page number. */
  page: number;
  str: string;
  /** Left edge. */
  x: number;
  /** Baseline, measured down from the top of the page. */
  y: number;
  w: number;
  /** Font size. */
  h: number;
}

/** A pdf.js text item, as `page.getTextContent()` returns it. */
export interface PdfJsTextItem {
  str: string;
  transform: number[];
  width: number;
}

export type StatementDirection = 'debit' | 'credit';

export interface StatementRow {
  page: number;
  date: ISODate;
  /** The full narration, wrapped lines joined. */
  description: string;
  /** The merchant or person pulled out of the narration. */
  payee: string;
  ref: string | null;
  /** Always positive; `direction` says which way it went. */
  amount: Minor;
  direction: StatementDirection;
  /** Signed running balance after this entry, when the statement prints one. */
  balance: Minor | null;
}

export type BalanceCheck =
  /** Every entry moved the running balance by exactly its amount (and it ends on the closing balance). */
  | { status: 'ok'; checked: number }
  /** Some entries don't match the balance: a row may be missing or misread. */
  | { status: 'mismatch'; breaks: number; difference: Minor | null }
  /** The statement prints no balance to check against. */
  | { status: 'unknown' };

export interface StatementHints {
  bank: string | null;
  last4: string | null;
  card: boolean;
}

export interface StatementRead {
  rows: StatementRow[];
  pages: number;
  /** `columns`: read under a header row. `lines`: date-led lines. `none`: no entries found. */
  layout: 'columns' | 'lines' | 'none';
  opening: Minor | null;
  closing: Minor | null;
  check: BalanceCheck;
  hints: StatementHints;
  /** Lines that started with a date but had no amount that could be read. */
  unread: number;
  /** False for a scan: pages with no text to read. */
  hasText: boolean;
}

// ---------------------------------------------------------------------------------------------
// pdf.js positions

/**
 * Places pdf.js text on the page: top-left origin, points, upright text only (diagonal watermarks
 * and vertical labels are dropped). `viewport` is `page.getViewport({ scale: 1 }).transform`.
 */
export function pdfTextItems(page: number, viewport: number[], items: PdfJsTextItem[]): PdfTextItem[] {
  const [va, vb, vc, vd, ve, vf] = viewport;
  const out: PdfTextItem[] = [];
  for (const it of items) {
    if (!it.str || !it.str.trim()) continue;
    const [a, b, c, d, e, f] = it.transform;
    // viewport x item, the same product as pdf.js `Util.transform`.
    const ta = va * a + vc * b;
    const tb = vb * a + vd * b;
    const tc = va * c + vc * d;
    const td = vb * c + vd * d;
    const size = Math.hypot(tc, td);
    if (!(size > 0) || !(ta > 0) || Math.abs(tb) > ta * 0.05 || Math.abs(tc) > size * 0.05) continue;
    out.push({
      page,
      str: it.str.replace(/\s+/g, ' '),
      x: va * e + vc * f + ve,
      y: vb * e + vd * f + vf,
      w: Math.max(0, it.width),
      h: size,
    });
  }
  return out;
}

/** The pdf.js operator codes `pdfGlyphItems` follows (pass `pdfjs.OPS`). */
export interface PdfOpCodes {
  save: number;
  restore: number;
  transform: number;
  beginText: number;
  setFont: number;
  setTextMatrix: number;
  moveText: number;
  setLeadingMoveText: number;
  nextLine: number;
  setLeading: number;
  setCharSpacing: number;
  setWordSpacing: number;
  setHScale: number;
  setTextRise: number;
  showText: number;
  paintFormXObjectBegin: number;
  paintFormXObjectEnd: number;
}

interface OpGlyph {
  unicode?: string;
  width?: number;
  isSpace?: boolean;
  vmetric?: unknown;
}

type Matrix = [number, number, number, number, number, number];
const mul = (m: Matrix, n: ArrayLike<number>): Matrix => [
  m[0] * n[0] + m[2] * n[1],
  m[1] * n[0] + m[3] * n[1],
  m[0] * n[2] + m[2] * n[3],
  m[1] * n[2] + m[3] * n[3],
  m[0] * n[4] + m[2] * n[5] + m[4],
  m[1] * n[4] + m[3] * n[5] + m[5],
];

/**
 * Words with exact positions, from the page's operator list (`page.getOperatorList()`). pdf.js's
 * `getTextContent()` joins neighbouring table cells into one item when they sit close together
 * ("Narration Chq./Ref.No."), which hides the column gap; following the glyphs the way the canvas
 * renderer does keeps every word where it is. `size` is the viewport's width and height.
 */
export function pdfGlyphItems(
  page: number,
  viewport: number[],
  size: [number, number],
  ops: PdfOpCodes,
  fnArray: ArrayLike<number>,
  argsArray: ArrayLike<unknown>,
  fontMatrix: (fontName: string) => ArrayLike<number> | undefined,
): PdfTextItem[] {
  interface State {
    ctm: Matrix;
    tm: Matrix | null;
    x: number;
    y: number;
    lineX: number;
    lineY: number;
    leading: number;
    charSpacing: number;
    wordSpacing: number;
    hScale: number;
    rise: number;
    fontSize: number;
    fontDirection: number;
    fm0: number;
  }
  let s: State = {
    ctm: [viewport[0], viewport[1], viewport[2], viewport[3], viewport[4], viewport[5]],
    tm: null,
    x: 0,
    y: 0,
    lineX: 0,
    lineY: 0,
    leading: 0,
    charSpacing: 0,
    wordSpacing: 0,
    hScale: 1,
    rise: 0,
    fontSize: 0,
    fontDirection: 1,
    fm0: 0.001,
  };
  const stack: State[] = [];
  const out: PdfTextItem[] = [];
  const num = (v: unknown, fallback = 0) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);
  const moveText = (tx: number, ty: number) => {
    s.x = s.lineX += tx;
    s.y = s.lineY += ty;
  };

  for (let i = 0; i < fnArray.length; i++) {
    const fn = fnArray[i];
    const args = (argsArray[i] ?? []) as unknown[];
    if (fn === ops.save) stack.push({ ...s });
    else if (fn === ops.restore) s = stack.pop() ?? s;
    else if (fn === ops.transform) s.ctm = mul(s.ctm, args.map((a) => num(a)));
    else if (fn === ops.paintFormXObjectBegin) {
      stack.push({ ...s });
      const m = args[0] as ArrayLike<number> | null;
      if (m && m.length === 6) s.ctm = mul(s.ctm, m);
    } else if (fn === ops.paintFormXObjectEnd) s = stack.pop() ?? s;
    else if (fn === ops.beginText) {
      s.tm = null;
      s.x = s.lineX = s.y = s.lineY = 0;
    } else if (fn === ops.setFont) {
      const sizeArg = num(args[1]);
      s.fontDirection = sizeArg < 0 ? -1 : 1;
      s.fontSize = Math.abs(sizeArg);
      const fm = typeof args[0] === 'string' ? fontMatrix(args[0]) : undefined;
      s.fm0 = fm && Number.isFinite(fm[0]) && fm[0] !== 0 ? fm[0] : 0.001;
    } else if (fn === ops.setTextMatrix) {
      const m = (args.length === 1 ? args[0] : args) as ArrayLike<number>;
      s.tm = [num(m[0], 1), num(m[1]), num(m[2]), num(m[3], 1), num(m[4]), num(m[5])];
      s.x = s.lineX = s.y = s.lineY = 0;
    } else if (fn === ops.moveText) moveText(num(args[0]), num(args[1]));
    else if (fn === ops.setLeadingMoveText) {
      s.leading = num(args[1]);
      moveText(num(args[0]), num(args[1]));
    } else if (fn === ops.nextLine) moveText(0, s.leading);
    else if (fn === ops.setLeading) s.leading = -num(args[0]);
    else if (fn === ops.setCharSpacing) s.charSpacing = num(args[0]);
    else if (fn === ops.setWordSpacing) s.wordSpacing = num(args[0]);
    else if (fn === ops.setHScale) s.hScale = num(args[0], 100) / 100;
    else if (fn === ops.setTextRise) s.rise = num(args[0]);
    else if (fn === ops.showText) {
      const glyphs = args[0] as Array<OpGlyph | number> | undefined;
      if (!glyphs?.length || !s.fontSize) continue;
      const m = s.tm ? mul(s.ctm, s.tm) : s.ctm;
      const scaleX = Math.hypot(m[0], m[1]);
      const sizePx = s.fontSize * Math.hypot(m[2], m[3]);
      const upright = m[0] > 0 && Math.abs(m[1]) <= m[0] * 0.05 && Math.abs(m[2]) <= Math.abs(m[3]) * 0.05;
      const hScale = s.hScale * s.fontDirection;
      const startX = s.x;
      let adv = 0;
      let word = '';
      let wordStart = 0;
      let wordEnd = 0;
      const flush = () => {
        if (word.trim() && upright && sizePx > 0) {
          const ox = startX + wordStart * hScale;
          const px = m[0] * ox + m[2] * (s.y + s.rise) + m[4];
          const py = m[1] * ox + m[3] * (s.y + s.rise) + m[5];
          if (px >= -1 && px <= size[0] + 1 && py >= -1 && py <= size[1] + sizePx) {
            out.push({ page, str: word.normalize('NFKC'), x: px, y: py, w: Math.max(0, (wordEnd - wordStart) * Math.abs(hScale) * scaleX), h: sizePx });
          }
        }
        word = '';
      };
      for (const g of glyphs) {
        if (typeof g === 'number') {
          const shift = (-g * s.fontSize) / 1000;
          // Kerning stays inside a word; a jump wider than a thin space ends it.
          if (Math.abs(shift * hScale * scaleX) > 0.12 * sizePx) flush();
          adv += shift;
          continue;
        }
        if (g.vmetric) {
          word = '';
          break;
        }
        const ch = typeof g.unicode === 'string' ? g.unicode : '';
        const width = num(g.width) * s.fontSize * s.fm0 + ((g.isSpace ? s.wordSpacing : 0) + s.charSpacing) * s.fontDirection;
        if (!ch.trim()) {
          flush();
        } else {
          if (!word) wordStart = adv;
          word += ch;
          wordEnd = adv + width;
        }
        adv += width;
      }
      flush();
      s.x += adv * hScale;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Money and dates

export interface MoneyToken {
  minor: Minor;
  /** -1 for "-500", "(500)" or "500-"; 1 for an explicit "+500"; 0 when unsigned. */
  sign: -1 | 0 | 1;
  /** From a "Cr" or "Dr" mark. */
  hint: StatementDirection | null;
  /** Written like money (decimals, grouping, ₹ or a Cr/Dr mark), not a bare integer like a reference. */
  strong: boolean;
}

/** Exact integer parse of a printed amount: "₹1,25,000.50", "1,200.00 Cr", "(500.00)", "- Rs.320". */
export function parseMoneyToken(raw: string): MoneyToken | null {
  let s = raw.replace(/[   ]/g, ' ').trim();
  if (!s || s.length > 40) return null;
  let sign: -1 | 0 | 1 = 0;
  let hint: StatementDirection | null = null;
  let strong = false;

  const mark = /\(?\s*(cr|dr|credit|debit)\.?\s*\)?$/i.exec(s);
  if (mark && mark.index > 0) {
    const before = s.slice(0, mark.index).trimEnd();
    if (/[\d)]$/.test(before)) {
      hint = mark[1][0].toLowerCase() === 'c' ? 'credit' : 'debit';
      strong = true;
      s = before;
    }
  }
  if (/^\(.*\)$/.test(s)) {
    sign = -1;
    s = s.slice(1, -1).trim();
  }
  if (/[-−]$/.test(s)) {
    sign = -1;
    s = s.slice(0, -1).trim();
  }
  for (let guard = 0; guard < 4; guard++) {
    // "`" is the rupee sign in old Rupee fonts that map ₹ to the backtick.
    const lead = /^(?:([-−–+])|(₹|`|rs\.?|inr))\s*/i.exec(s);
    if (!lead) break;
    if (lead[1]) sign = lead[1] === '+' ? 1 : -1;
    else strong = true;
    s = s.slice(lead[0].length);
  }
  // Indian (1,25,000) or international (125,000) grouping; "12,34" is neither.
  const num = /^(\d{1,3}(?:,\d{2})*,\d{3}|\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?$/.exec(s);
  if (!num) return null;
  const int = num[1].replace(/,/g, '');
  if (int.length > 12) return null;
  if (num[1].includes(',') || num[2] !== undefined) strong = true;
  const minor = Number(int) * 100 + Number((num[2] ?? '').padEnd(2, '0'));
  return { minor, sign, hint, strong };
}

const MONTH_NAMES = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
/** 1-12 for a month name or its abbreviation ("Nov", "Sept", "November"), else undefined. */
function monthOf(word: string): number | undefined {
  const w = word.toLowerCase();
  if (w.length < 3) return undefined;
  const i = MONTH_NAMES.findIndex((m) => m.startsWith(w));
  return i >= 0 ? i + 1 : undefined;
}

const DATE_SRC =
  '\\d{4}-\\d{2}-\\d{2}|\\d{1,2}[/.-]\\d{1,2}[/.-]\\d{2,4}|\\d{1,2}(?:st|nd|rd|th)?[\\s/-]+[A-Za-z]{3,9}\\.?[\\s,/-]+\\d{2,4}|[A-Za-z]{3,9}\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?,?\\s+\\d{4}';
const LEADING_DATE = new RegExp(`^(?:${DATE_SRC})(?!\\d)`);
// The date is group 1; no lookbehind, which Safari before 16.4 can't compile.
const ANY_DATE_SRC = `(?:^|[^\\d/.-])(${DATE_SRC})(?!\\d)`;
const HAS_DATE = new RegExp(ANY_DATE_SRC);
const TIME_ONLY = /^\d{1,2}[:.]\d{2}(?::\d{2})?\s*(?:[ap]\.?\s?m\.?)?$/i;
/** What a date column may hold on a wrapped line: a time ("08:15 pm") or a year cut off the date above. */
const DATE_TAIL = /^(?:\d{1,2}[:.]\d{2}(?::\d{2})?\s*(?:[ap]\.?\s?m\.?)?|\d{4}|\d{2})$/i;

function toDate(text: string): ISODate | null {
  const norm = text.replace(/(\d)(?:st|nd|rd|th)\b/i, '$1').replace(/([A-Za-z]{3,9})\./, '$1');
  const date = parseCsvDate(norm);
  if (!date) return null;
  // Month names must be real ones ("12 Ref 2026" is not a date).
  const word = /[A-Za-z]{3,9}/.exec(norm);
  if (word && !monthOf(word[0])) return null;
  return date;
}

/** A date at the start of `text`, and what follows it. */
function leadingDate(text: string): { date: ISODate; rest: string } | null {
  const t = text.trim();
  const m = LEADING_DATE.exec(t);
  if (!m) return null;
  const date = toDate(m[0]);
  return date ? { date, rest: t.slice(m[0].length).replace(/^[\s,]+/, '') } : null;
}

/** "07 Nov", "Nov 07" or "07/11" with the year taken from the statement. */
function yearlessDate(text: string, latest: ISODate | null): ISODate | null {
  if (!latest) return null;
  const t = text.trim().replace(/(\d)(?:st|nd|rd|th)\b/i, '$1');
  let day: number | undefined;
  let month: number | undefined;
  let m = /^(\d{1,2})[\s/-]+([A-Za-z]{3,9})\.?$/.exec(t);
  if (m) [day, month] = [Number(m[1]), monthOf(m[2])];
  else if ((m = /^([A-Za-z]{3,9})\.?\s+(\d{1,2})$/.exec(t))) [day, month] = [Number(m[2]), monthOf(m[1])];
  else if ((m = /^(\d{1,2})[/.-](\d{1,2})$/.exec(t))) [day, month] = [Number(m[1]), Number(m[2])];
  if (!day || !month || month > 12 || day > 31) return null;
  let year = Number(latest.slice(0, 4));
  const mmdd = `${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  // A December entry on a January statement belongs to the year before.
  if (mmdd > latest.slice(5)) year -= 1;
  const date = `${year}-${mmdd}`;
  return parseCsvDate(date) === date ? date : null;
}

// ---------------------------------------------------------------------------------------------
// Lines, runs and cells

interface Run {
  x0: number;
  x1: number;
  text: string;
  h: number;
}

interface Line {
  page: number;
  y: number;
  h: number;
  runs: Run[];
  text: string;
}

const median = (values: number[]): number => {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};

/** Text pieces closer than a small fraction of the font size belong to one run. */
function toRuns(items: PdfTextItem[]): Run[] {
  const sorted = [...items].sort((a, b) => a.x - b.x);
  const runs: Run[] = [];
  for (const it of sorted) {
    const last = runs[runs.length - 1];
    const gap = last ? it.x - last.x1 : Infinity;
    if (last && gap < Math.max(0.6, 0.12 * Math.min(last.h, it.h))) {
      last.text += it.str;
      last.x1 = Math.max(last.x1, it.x + it.w);
    } else {
      runs.push({ x0: it.x, x1: it.x + it.w, text: it.str, h: it.h });
    }
  }
  for (const r of runs) r.text = r.text.replace(/\s+/g, ' ').trim();
  return runs.filter((r) => r.text);
}

function joinRuns(runs: Run[]): string {
  return runs.map((r) => r.text).join(' ').replace(/\s+/g, ' ').trim();
}

/** Groups runs separated by less than `factor` x font size: words into cells. */
function cellsOf(runs: Run[], factor: number): Run[] {
  const cells: Run[] = [];
  for (const r of runs) {
    const last = cells[cells.length - 1];
    if (last && r.x0 - last.x1 <= Math.max(2, factor * Math.min(last.h, r.h))) {
      last.text = `${last.text} ${r.text}`;
      last.x1 = Math.max(last.x1, r.x1);
    } else {
      cells.push({ ...r });
    }
  }
  return cells;
}

function buildLines(items: PdfTextItem[]): Line[] {
  const sorted = items
    .filter((i) => i.str.trim() && Number.isFinite(i.x) && Number.isFinite(i.y) && i.h > 0)
    .sort((a, b) => a.page - b.page || a.y - b.y || a.x - b.x);
  const groups: Array<{ page: number; y: number; h: number; items: PdfTextItem[] }> = [];
  for (const it of sorted) {
    const g = groups[groups.length - 1];
    if (g && g.page === it.page && Math.abs(it.y - g.y) <= Math.max(1, 0.45 * Math.min(g.h, it.h))) g.items.push(it);
    else groups.push({ page: it.page, y: it.y, h: it.h, items: [it] });
  }
  return groups.map((g) => {
    const runs = toRuns(g.items);
    return { page: g.page, y: g.y, h: median(g.items.map((i) => i.h)), runs, text: joinRuns(runs) };
  });
}

// ---------------------------------------------------------------------------------------------
// The header row and its columns

type Role = 'date' | 'valueDate' | 'desc' | 'ref' | 'debit' | 'credit' | 'amount' | 'balance' | 'type' | 'other';

interface Column {
  role: Role;
  x0: number;
  x1: number;
  label: string;
}

const MONEY_ROLES: ReadonlySet<Role> = new Set(['debit', 'credit', 'amount', 'balance']);

function roleOf(label: string): Role | null {
  const t = label.toLowerCase().replace(/\s+/g, ' ').trim();
  if (!t || t.length > 36 || /\d/.test(t.replace(/\bs\.?\s?no\b/, ''))) return null;
  if (/\bvalue\s*(?:date|dt)\b/.test(t)) return 'valueDate';
  if (/\b(?:dr|cr)\s*\/\s*(?:dr|cr)\b/.test(t) || /^(?:txn\.?\s*|transaction\s*)?type$/.test(t)) return 'type';
  if (/\b(?:balance|bal)\b/.test(t)) return 'balance';
  const debit = /\b(?:withdrawals?|debits?|dr|paid out|money out)\b/.test(t);
  const credit = /\b(?:deposits?|credits?|cr|paid in|money in)\b/.test(t);
  if (debit && credit) return 'amount';
  if (debit) return 'debit';
  if (credit) return 'credit';
  if (/\b(?:amount|amt)\b|₹|\binr\b|\brs\b/.test(t)) return 'amount';
  if (/\b(?:date|dt)\b/.test(t)) return 'date';
  if (/\b(?:ref|reference|chq|cheque|check|utr|instrument)\b|transaction id|txn id/.test(t)) return 'ref';
  if (/\b(?:narration|particulars|description|details|remarks|transaction|merchant|payee)\b/.test(t)) return 'desc';
  if (/\b(?:s\.?\s?no|sl\.?\s?no|sr\.?\s?no|serial|branch|init|br)\b|^#$/.test(t)) return 'other';
  return null;
}

function mergeRuns(runs: Run[]): Run {
  return { x0: runs[0].x0, x1: runs[runs.length - 1].x1, text: joinRuns(runs), h: runs[0].h };
}

/**
 * Header words set closer than a normal cell gap ("Value Description") still split where the rows
 * below leave a river of white space between them, with figures or text under both sides. A stray
 * line across the gap (a footer sentence) doesn't block it.
 */
function splitByRivers(cell: Run, runs: Run[], below: Line[]): Run[] {
  const words = runs.filter((r) => r.x0 >= cell.x0 - 0.5 && r.x1 <= cell.x1 + 0.5);
  if (words.length < 2) return [cell];
  const centred = (l: Line, x0: number, x1: number) =>
    l.runs.some((r) => {
      const c = (r.x0 + r.x1) / 2;
      return c >= x0 && c <= x1;
    });
  const rows = below.filter((l) => centred(l, cell.x0, cell.x1));
  if (rows.length < 2) return [cell];
  const out: Run[] = [];
  let start = 0;
  for (let k = 0; k < words.length - 1; k++) {
    const mid = (words[k].x1 + words[k + 1].x0) / 2;
    const covered = rows.filter((l) => l.runs.some((r) => r.x0 < mid && r.x1 > mid)).length;
    if (covered > Math.floor(0.1 * rows.length)) continue;
    const need = Math.max(1, 0.3 * rows.length);
    const left = rows.filter((l) => centred(l, words[start].x0, words[k].x1)).length;
    const right = rows.filter((l) => centred(l, words[k + 1].x0, words[words.length - 1].x1)).length;
    if (left < need || right < need) continue;
    out.push(mergeRuns(words.slice(start, k + 1)));
    start = k + 1;
  }
  out.push(mergeRuns(words.slice(start)));
  return out;
}

/** A merged header cell whose words name different columns ("Debit Credit") splits at the widest gap. */
function splitHeaderCell(cell: Run, runs: Run[]): Run[] {
  const inside = runs.filter((r) => r.x0 >= cell.x0 - 0.5 && r.x1 <= cell.x1 + 0.5);
  if (inside.length < 2) return [cell];
  const roles = inside.map((r) => roleOf(r.text));
  const anchored = roles.some((r) => r === 'debit' || r === 'credit' || r === 'balance');
  // "Amt." or "(INR)" only qualifies the word next to it.
  const effective = roles.map((r) => (r === 'amount' && anchored ? null : r));
  const anchors = effective.map((r, i) => (r === null ? -1 : i)).filter((i) => i >= 0);
  const cuts: number[] = [];
  for (let a = 1; a < anchors.length; a++) {
    const [from, to] = [anchors[a - 1], anchors[a]];
    if (effective[from] === effective[to]) continue;
    // Words between two named ones go with the nearer: cut at the widest gap ("Deposit Amt. | Closing Balance").
    let cut = to;
    for (let k = from + 1; k <= to; k++) {
      if (inside[k].x0 - inside[k - 1].x1 > inside[cut].x0 - inside[cut - 1].x1) cut = k;
    }
    cuts.push(cut);
  }
  if (!cuts.length) return [cell];
  const out: Run[] = [];
  let start = 0;
  for (const c of [...cuts, inside.length]) {
    out.push(mergeRuns(inside.slice(start, c)));
    start = c;
  }
  return out;
}

function headerCells(line: Line, below: Line[]): Run[] {
  return cellsOf(line.runs, 0.6)
    .flatMap((c) => splitByRivers(c, line.runs, below))
    .flatMap((c) => splitHeaderCell(c, line.runs));
}

const overlaps = (a: { x0: number; x1: number }, b: { x0: number; x1: number }) => a.x0 < b.x1 + 1 && b.x0 < a.x1 + 1;

function looksLikeData(text: string): boolean {
  return HAS_DATE.test(text) || text.split(' ').some((w) => parseMoneyToken(w)?.strong);
}

function columnsFrom(cells: Run[]): Column[] | null {
  const cols = cells.map((c) => ({ role: roleOf(c.text) ?? 'other', x0: c.x0, x1: c.x1, label: c.text }) as Column);
  const named = cols.filter((c) => roleOf(c.label) !== null).length;
  const has = (role: Role) => cols.some((c) => c.role === role);
  const hasDate = has('date') || has('valueDate');
  // A balance alone is a summary box ("Statement date | Opening balance | Closing balance").
  const hasMoney = has('debit') || has('credit') || has('amount') || (has('balance') && has('desc'));
  return hasDate && hasMoney && named >= 3 ? cols : null;
}

/**
 * Columns from a header printed over one or more lines ("Withdrawal" / "Amount" / "(INR )"). The
 * line with the most cells sets the columns; words on the other lines join the column they sit over.
 * Below that line, a line with only narration text under the narration column ("CME CORP") is an
 * entry carried over from the page before, not the header: the header ends above it.
 */
function headerColumns(block: Line[], below: Line[]): { columns: Column[]; last: number } | null {
  const lists = block.map((line) => headerCells(line, below));
  let base = 0;
  lists.forEach((cells, i) => {
    if (cells.length > lists[base].length) base = i;
  });
  interface Col {
    x0: number;
    x1: number;
    parts: Array<{ y: number; text: string }>;
  }
  const cols: Col[] = lists[base].map((c) => ({ x0: c.x0, x1: c.x1, parts: [{ y: block[base].y, text: c.text }] }));
  const label = (c: Col) => [...c.parts].sort((a, b) => a.y - b.y).map((p) => p.text).join(' ');
  let last = block.length - 1;
  for (let li = 0; li < block.length; li++) {
    if (li === base) continue;
    const line = block[li];
    if (li > base) {
      const adds = lists[li].filter((e) => {
        const hits = cols.filter((c) => overlaps(c, e));
        // Under the narration column only a header word ("Details") counts: anything else is an entry's text.
        if (hits.length === 1 && roleOf(label(hits[0])) === 'desc') return roleOf(e.text) === 'desc';
        return hits.length === 0 ? roleOf(e.text) !== null : hits.length === 1;
      });
      if (!adds.length) {
        last = li - 1;
        break;
      }
    }
    for (const e of lists[li]) {
      const hits = cols.filter((c) => overlaps(c, e));
      // A label over two columns is a group title ("Amount" over Debit and Credit): leave it out.
      if (hits.length > 1) continue;
      if (hits.length === 0) {
        if (roleOf(e.text) === null) continue;
        cols.push({ x0: e.x0, x1: e.x1, parts: [{ y: line.y, text: e.text }] });
        cols.sort((a, b) => a.x0 - b.x0);
        continue;
      }
      const target = hits[0];
      const before = roleOf(label(target));
      target.parts.push({ y: line.y, text: e.text });
      if (before !== null && roleOf(label(target)) === null) {
        target.parts.pop();
        continue;
      }
      // Grow toward the neighbours by at most half the gap, so a wide label can't swallow a column.
      const i = cols.indexOf(target);
      const left = i > 0 ? (cols[i - 1].x1 + target.x0) / 2 : -Infinity;
      const right = i < cols.length - 1 ? (target.x1 + cols[i + 1].x0) / 2 : Infinity;
      target.x0 = Math.max(left, Math.min(target.x0, e.x0));
      target.x1 = Math.min(right, Math.max(target.x1, e.x1));
    }
  }
  const columns = columnsFrom(cols.map((c) => ({ x0: c.x0, x1: c.x1, text: label(c), h: block[base].h })));
  return columns ? { columns, last } : null;
}

interface Header {
  columns: Column[];
  /** Index of the header's last line. */
  last: number;
}

function findHeader(lines: Line[], from: number, to: number): Header | null {
  for (let i = from; i < to; i++) {
    const line = lines[i];
    if (!line.runs.length || looksLikeData(line.text)) continue;
    // Header lines sit close together and carry no figures.
    let j = i;
    while (
      j + 1 < to &&
      j - i < 5 &&
      lines[j + 1].y - lines[j].y <= 1.5 * Math.max(lines[j].h, lines[j + 1].h) &&
      !/\d/.test(lines[j + 1].text) &&
      !looksLikeData(lines[j + 1].text)
    )
      j++;
    const below = lines.slice(j + 1, Math.min(to, j + 41));
    for (let end = j; end >= i; end--) {
      const found = headerColumns(lines.slice(i, end + 1), below);
      if (found) return { columns: found.columns.sort((a, b) => a.x0 - b.x0), last: i + found.last };
    }
  }
  return null;
}

/**
 * Boundaries between neighbouring columns go in the widest gap of white space between their header
 * words, judged by the rows below: right-aligned amounts and long narrations both stay whole.
 */
function boundaries(cols: Column[], rows: Line[]): number[] {
  const cells = rows.flatMap((l) => cellsOf(l.runs, 0.6));
  const out: number[] = [];
  for (let i = 0; i < cols.length - 1; i++) {
    const lo = cols[i].x1;
    const hi = cols[i + 1].x0;
    if (hi - lo < 1.5) {
      out.push((lo + hi) / 2);
      continue;
    }
    const steps = Math.min(400, Math.ceil((hi - lo) / 0.5));
    const counts: number[] = [];
    for (let s = 0; s <= steps; s++) {
      const p = lo + ((hi - lo) * s) / steps;
      counts.push(cells.reduce((n, c) => (c.x0 < p - 0.25 && c.x1 > p + 0.25 ? n + 1 : n), 0));
    }
    const least = Math.min(...counts);
    let best = { start: 0, len: -1 };
    for (let s = 0; s <= steps; ) {
      if (counts[s] !== least) {
        s++;
        continue;
      }
      let e = s;
      while (e + 1 <= steps && counts[e + 1] === least) e++;
      if (e - s > best.len) best = { start: s, len: e - s };
      s = e + 1;
    }
    out.push(lo + ((hi - lo) * (best.start + best.len / 2)) / steps);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Table lines and entries

interface TLine {
  page: number;
  y: number;
  h: number;
  text: string;
  date: ISODate | null;
  desc: string;
  ref: string;
  type: string;
  debit: MoneyToken | null;
  credit: MoneyToken | null;
  amount: MoneyToken | null;
  balance: MoneyToken | null;
  /** Could carry on an entry's narration (text only in the narration, reference or amount columns). */
  continues: boolean;
  /** Text in the date column, kept to join a date that wraps over lines ("14-" / "11-" / "2026"). */
  dateText: string;
  /** The date came without a year. */
  guessed: boolean;
  /** Has text in the narration, reference or amount columns. */
  body: boolean;
  /** Right edge of the narration text on this line. */
  descX1: number | null;
  /** First character of the narration on this line. */
  descFirst: string;
  /** The narration's average character width on this line, in ems. */
  descEm: number | null;
  /** The narration fills the line, so a word may carry on at the start of the next. */
  full: boolean;
  /** Held the rest of a date that wrapped from the line above. */
  dateTail: boolean;
}

interface Draft {
  page: number;
  date: ISODate;
  /** The line with the date. */
  head: TLine;
  lines: TLine[];
}

const NOISE =
  /^(?:page\s*(?:no\.?\s*)?\d+(?:\s*(?:of|\/)\s*\d+)?|\d+\s*(?:of|\/)\s*\d+)$|statement summary|grand total|^total\b|totals?\s*:|end of (?:the )?statement|computer[- ]generated|system[- ]generated|does not require (?:a |any )?signature|registered office|regd\.? office|customer care|toll[- ]free|https?:\/\/|www\.|for any (?:queries|query|discrepanc)|abbreviations? used|^\*|disclaimer|important (?:information|notice)|^note\s*:|this is an? (?:auto|computer|system)|^(?:domestic|international) transactions?$|reward points?/i;
const OPENING = /opening\s*bal(?:ance)?|balance\s*(?:b\/f|brought forward|forward)|brought\s*forward|\bb\/f\b|previous\s*balance|balance as on/i;
const CLOSING = /closing\s*bal(?:ance)?|balance\s*c\/f|carried\s*forward|\bc\/f\b/i;

function zoneOf(x: number, bounds: number[]): number {
  let i = 0;
  while (i < bounds.length && x >= bounds[i]) i++;
  return i;
}

function columnLine(line: Line, cols: Column[], bounds: number[], latest: ISODate | null): TLine {
  const byCol: Run[][] = cols.map(() => []);
  for (const r of line.runs) byCol[zoneOf((r.x0 + r.x1) / 2, bounds)].push(r);
  const runsOf = (role: Role) => cols.flatMap((c, i) => (c.role === role ? byCol[i] : []));
  const text = (role: Role) => joinRuns(runsOf(role));
  // Two date columns (transaction and value date): the first one with text.
  const firstText = (role: Role) => {
    const i = cols.findIndex((c, k) => c.role === role && byCol[k].length > 0);
    return i < 0 ? '' : joinRuns(byCol[i]);
  };
  const money = (role: Role) => {
    const t = text(role);
    if (!t) return null;
    const whole = parseMoneyToken(t);
    if (whole) return whole;
    // A stray word in a money column ("1,200.00 Dr" split oddly): the last number that parses.
    const words = t.split(' ');
    for (let i = words.length - 1; i >= 0; i--) {
      const tok = parseMoneyToken(words.slice(i).join(' ')) ?? parseMoneyToken(words[i]);
      if (tok) return tok;
    }
    return null;
  };

  const dateText = firstText('date') || firstText('valueDate');
  const lead = dateText ? leadingDate(dateText) : null;
  const yearless = !lead && dateText ? yearlessDate(dateText, latest) : null;
  const date = lead?.date ?? yearless;
  let desc = text('desc');
  if (lead?.rest && !TIME_ONLY.test(lead.rest)) desc = `${lead.rest} ${desc}`.trim();
  const descRuns = runsOf('desc');

  // A wrapped line keeps to the narration, reference and amount columns; text running through the
  // date column (a footer, a section title) ends the entry instead.
  const body = cols.some((c, i) => byCol[i].length > 0 && (c.role === 'desc' || c.role === 'ref' || MONEY_ROLES.has(c.role)));
  const balanceLine = desc.length <= 32 && (OPENING.test(desc) || CLOSING.test(desc));
  const continues = !date && (!dateText || DATE_TAIL.test(dateText)) && body && !balanceLine;

  return {
    page: line.page,
    y: line.y,
    h: line.h,
    text: line.text,
    date,
    desc,
    ref: text('ref'),
    type: text('type'),
    debit: money('debit'),
    credit: money('credit'),
    amount: money('amount'),
    balance: money('balance'),
    continues,
    dateText,
    guessed: Boolean(yearless),
    body,
    descX1: descRuns.length ? Math.max(...descRuns.map((r) => r.x1)) : null,
    descFirst: desc.charAt(0),
    descEm: descRuns.length
      ? descRuns.reduce((w, r) => w + (r.x1 - r.x0), 0) / Math.max(1, descRuns.reduce((n, r) => n + r.text.length, 0)) / line.h
      : null,
    full: false,
    dateTail: false,
  };
}

/** A piece of a date: a day, a month name, a year, with separators ("14-", "Nov", "2 Nov"). */
function isDateBit(text: string): boolean {
  if (!text || text.length > 12 || !/^[\dA-Za-z]/.test(text)) return false;
  const words = text.split(/[-/., ]+/).filter(Boolean);
  return words.length > 0 && words.length <= 3 && words.every((w) => /^\d{1,4}$/.test(w) || monthOf(w) !== undefined);
}

/**
 * A date that wraps in a narrow column ("2" / "Nov" / "2026") joins back onto its first line, also
 * when the row breaks across a page (`lines` runs over every page).
 */
function joinWrappedDates(lines: TLine[], latest: ISODate | null): void {
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if ((l.date && !l.guessed) || !isDateBit(l.dateText)) continue;
    let text = l.dateText;
    let found: { date: ISODate; k: number; guessed: boolean } | null = null;
    for (let k = 1; k <= 2 && i + k < lines.length; k++) {
      const n = lines[i + k];
      const prev = lines[i + k - 1];
      const near = n.page === prev.page ? n.y - prev.y <= 2 * Math.max(n.h, l.h) : n.page === prev.page + 1;
      if ((n.date && !n.guessed) || !isDateBit(n.dateText) || !near) break;
      text = /[-/.]$/.test(text) ? text + n.dateText : `${text} ${n.dateText}`;
      const lead = leadingDate(text);
      if (lead && !lead.rest) {
        found = { date: lead.date, k, guessed: false };
        break;
      }
      if (!l.date) {
        const guess = yearlessDate(text, latest);
        if (guess) found = { date: guess, k, guessed: true };
      }
    }
    if (!found) continue;
    l.date = found.date;
    l.guessed = found.guessed;
    l.dateText = text;
    l.continues = false;
    for (let m = 1; m <= found.k; m++) {
      const n = lines[i + m];
      n.date = null;
      n.guessed = false;
      n.dateText = '';
      n.continues = n.body;
      n.dateTail = true;
    }
    i += found.k;
  }
}

/** For pages without a header row: a line that starts with a date, then text, then amounts. */
function freeLine(line: Line): TLine {
  const lead = leadingDate(line.text);
  const cells = cellsOf(line.runs, 0.6);
  const moneyCells: MoneyToken[] = [];
  const words: string[] = [];
  let type = '';
  let consumed = lead ? line.text.length - lead.rest.length : 0;
  for (const c of cells) {
    let t = c.text;
    if (consumed > 0) {
      const take = Math.min(consumed, t.length);
      consumed -= take + 1;
      t = t.slice(take).trim();
      if (!t) continue;
    }
    const tok = parseMoneyToken(t);
    if (tok?.strong) moneyCells.push(tok);
    else if (/^(?:dr|cr|debit|credit)$/i.test(t)) type = t;
    else if (!TIME_ONLY.test(t)) words.push(t);
  }
  const amount = moneyCells.length >= 2 ? moneyCells[moneyCells.length - 2] : (moneyCells[0] ?? null);
  const balance = moneyCells.length >= 2 ? moneyCells[moneyCells.length - 1] : null;
  return {
    page: line.page,
    y: line.y,
    h: line.h,
    text: line.text,
    date: lead?.date ?? null,
    desc: words.join(' '),
    ref: '',
    type,
    debit: null,
    credit: null,
    amount,
    balance,
    continues: !lead && moneyCells.length === 0 && words.length > 0,
    dateText: '',
    guessed: false,
    body: words.length > 0 || moneyCells.length > 0,
    descX1: null,
    descFirst: '',
    descEm: null,
    full: false,
    dateTail: false,
  };
}

interface PageLines {
  page: number;
  lines: TLine[];
  /** True when the page printed the header row again, so lines above its first entry are table lines. */
  headed: boolean;
}

/** Joins wrapped lines to entries. See the note at the top for the layouts this handles. */
function assemble(pages: PageLines[]): Draft[] {
  const drafts: Draft[] = [];
  let centred = 0;
  let below = 0;
  // Lines before an entry with nothing above them to join: decided once the layout is known.
  const loose: Array<{ orphans: TLine[]; next: Draft; prev: Draft | null; top: boolean; headed: boolean; lh: number }> = [];

  for (const { lines, headed } of pages) {
    if (!lines.length) continue;
    const gaps = lines.slice(1).map((l, i) => l.y - lines[i].y).filter((g) => g > 0 && g < 4 * lines[0].h);
    const lh = median(gaps) || 1.25 * median(lines.map((l) => l.h));
    let prev: Draft | null = null;
    let pending: TLine[] = [];
    let anchorIsTop = true;

    const attachDown = (draft: Draft, orphans: TLine[], from: number) => {
      let y = from;
      for (const o of orphans) {
        if (o.y - y > 2.2 * lh) break;
        draft.lines.push(o);
        y = o.y;
      }
    };

    const close = (next: Draft | null) => {
      if (!pending.length) return;
      if (prev && next) {
        const ys = [prev.head.y, ...pending.map((o) => o.y), next.head.y];
        const g = ys.slice(1).map((y, i) => y - ys[i]);
        const max = Math.max(...g);
        let k = g.length - 1;
        while (k > 0 && g[k] < 0.85 * max) k--;
        if (k < g.length - 1) centred++;
        else if (g.length > 1 && g[k] > 1.15 * Math.min(...g)) below++;
        attachDown(prev, pending.slice(0, k), prev.head.y);
        const up = pending.slice(k);
        let y = next.head.y;
        const kept: TLine[] = [];
        for (let j = up.length - 1; j >= 0; j--) {
          if (y - up[j].y > 2.2 * lh) break;
          kept.unshift(up[j]);
          y = up[j].y;
        }
        next.lines.unshift(...kept);
      } else if (prev) {
        attachDown(prev, pending, prev.head.y);
      } else if (next) {
        loose.push({ orphans: pending, next, prev: drafts.length > 1 ? drafts[drafts.length - 2] : null, top: anchorIsTop, headed, lh });
      }
      pending = [];
    };

    for (const line of lines) {
      if (line.date) {
        const draft: Draft = { page: line.page, date: line.date, head: line, lines: [line] };
        drafts.push(draft);
        close(draft);
        prev = draft;
        anchorIsTop = false;
      } else if (line.continues && !NOISE.test(line.text)) {
        pending.push(line);
      } else {
        close(null);
        prev = null;
        anchorIsTop = false;
      }
    }
    close(null);
  }

  // Orphans before an entry (after the header, a "B/F" line or a section title): the top half of a
  // vertically centred row, or (rows that start at the top of their cell, at the top of a page) the
  // rest of the previous page's last entry.
  const isCentred = centred > below;
  for (const o of loose) {
    if (isCentred) {
      let y = o.next.head.y;
      for (let j = o.orphans.length - 1; j >= 0 && y - o.orphans[j].y <= 2.2 * o.lh; j--) {
        o.next.lines.unshift(o.orphans[j]);
        y = o.orphans[j].y;
      }
    } else if (o.top && (o.headed || o.orphans.some((l) => l.dateTail)) && o.prev && o.orphans.every((l) => !l.debit && !l.credit && !l.amount)) {
      o.prev.lines.push(...o.orphans);
    }
  }
  for (const d of drafts) d.lines.sort((a, b) => a.page - b.page || a.y - b.y);
  return drafts;
}

// ---------------------------------------------------------------------------------------------
// Entries to rows

const LABEL_START = /^(?:utr|rrn|transaction|txn|ref(?:erence)?|paid|received|sent|debited|credited|order|cheque|chq|upi\s+(?:ref|id))\b/i;

/**
 * Joins a narration's lines. Statements that cut long narrations at the column edge mid-word
 * ("UPI-BLU" / "E TOKAI") are joined without a space where the line ran to the edge.
 */
function joinFragments(parts: Array<{ text: string; full: boolean }>): string {
  let out = '';
  let full = false;
  for (const part of parts) {
    const p = part.text.trim();
    if (!p) continue;
    if (!out) {
      out = p;
      full = part.full;
      continue;
    }
    const wordy = /[A-Za-z0-9@._-]$/.test(out) && /^[A-Za-z0-9@._-]/.test(p);
    const cut = full && wordy && !LABEL_START.test(p);
    // A separator at the end of a line ("UPI-" / "SWIGGY") or the start of the next carries on without a space.
    const joined =
      (/[^\s][-/]$/.test(out) && /^[A-Za-z0-9]/.test(p) && !LABEL_START.test(p)) || (/[A-Za-z0-9]$/.test(out) && /^[-/][A-Za-z0-9]/.test(p));
    out += cut || joined ? p : ` ${p}`;
    full = part.full;
  }
  return out;
}

function joinRefs(parts: string[]): string {
  return parts
    .map((p) => p.trim())
    .filter(Boolean)
    .reduce((acc, p) => (acc && /[A-Za-z0-9]$/.test(acc) && /^[A-Za-z0-9]/.test(p) ? acc + p : acc ? `${acc} ${p}` : p), '');
}

function cleanRef(ref: string): string | null {
  const r = ref.replace(/[^A-Za-z0-9]/g, '');
  // A reference has figures in it: UTRs, RRNs and cheque numbers do, "TRANSFER" and "-" don't.
  if (r.length < 6 || /^(.)\1+$/.test(r) || (r.match(/\d/g) ?? []).length < 6) return null;
  return r.slice(0, 40);
}

/**
 * A reference printed on more than one row isn't one: SBI puts its UPI pool account ("TRANSFER TO
 * 4897694162092") on every UPI row, and treating it as a reference would mark them all duplicates.
 */
function dropSharedRefs(rows: StatementRow[]): void {
  const counts = new Map<string, number>();
  for (const r of rows) if (r.ref) counts.set(r.ref, (counts.get(r.ref) ?? 0) + 1);
  for (const r of rows) {
    if (r.ref && (counts.get(r.ref) ?? 0) > 1) {
      const own = refFromNarration(r.description);
      r.ref = own && own !== r.ref ? own : null;
    }
  }
}

/** A reference written in the narration: "UTR No. 4310…", "Transaction ID T26…", or a UPI RRN. */
export function refFromNarration(text: string): string | null {
  const labelled = /\b(?:utr|rrn|upi\s*ref(?:erence)?|ref(?:erence)?|transaction\s*id|txn\s*id)\s*(?:no\.?|number|#)?\s*[:.-]?\s*([A-Za-z]{0,4}\d[A-Za-z0-9]{7,30})\b/i.exec(text);
  if (labelled) return cleanRef(labelled[1]);
  // UPI and IMPS narrations carry the 12-digit RRN first; later numbers can be account numbers,
  // which repeat every month and must never become a reference.
  if (/^(?:(?:to|by)\s*transfer\s*-\s*)?(?:upi|imps|mmt)\b/i.test(text.trim())) {
    const rrn = /(?:^|[^\dA-Za-z])(\d{12})(?![\d@A-Za-z])/.exec(text);
    if (rrn) return cleanRef(rrn[1]);
  }
  return null;
}

function directionFromWords(text: string): StatementDirection | null {
  const t = text.trim().toLowerCase();
  if (/^(?:paid to|sent to|money sent|payment to|transfer(?:red)? to|debited|purchase|spent|bill paid|recharge)/.test(t)) return 'debit';
  if (/^(?:received from|money received|credited|refund|cashback|reversal|deposit|interest|salary)/.test(t)) return 'credit';
  return null;
}

function directionFromType(text: string): StatementDirection | null {
  const t = text.trim().toLowerCase();
  if (/^(?:dr|debit|withdrawal|paid|sent|out)\b/.test(t)) return 'debit';
  if (/^(?:cr|credit|deposit|received|in|refund)\b/.test(t)) return 'credit';
  return null;
}

const signedBalance = (tok: MoneyToken): Minor => (tok.sign < 0 || tok.hint === 'debit' ? -tok.minor : tok.minor);

function finish(d: Draft): StatementRow | null {
  const description = joinFragments(d.lines.map((l) => ({ text: l.desc, full: l.full })));
  const first = <K extends 'debit' | 'credit' | 'amount' | 'balance'>(key: K): MoneyToken | null => {
    const own = d.head[key];
    if (own && (key === 'balance' || own.minor > 0)) return own;
    for (const l of d.lines) {
      const tok = l[key];
      if (tok && (key === 'balance' || tok.minor > 0)) return tok;
    }
    return null;
  };
  const debit = first('debit');
  const credit = first('credit');
  const amt = first('amount');
  let amount = 0;
  let direction: StatementDirection | null = null;
  if (debit && !credit) [amount, direction] = [debit.minor, 'debit'];
  else if (credit && !debit) [amount, direction] = [credit.minor, 'credit'];
  else if (amt) {
    amount = amt.minor;
    direction =
      amt.hint ??
      (amt.sign < 0 ? 'debit' : amt.sign > 0 ? 'credit' : null) ??
      directionFromType(d.lines.map((l) => l.type).join(' ')) ??
      directionFromWords(description);
  }
  if (!(amount > 0)) return null;
  const bal = first('balance');
  const ref = cleanRef(joinRefs(d.lines.map((l) => l.ref))) ?? refFromNarration(description);
  return {
    page: d.page,
    date: d.date,
    description,
    payee: narrationPayee(description),
    ref,
    amount,
    direction: direction ?? 'debit',
    balance: bal ? signedBalance(bal) : null,
  };
}

// ---------------------------------------------------------------------------------------------
// Opening and closing balances, and the running-balance check

function lineMoney(line: Line): Array<{ tok: MoneyToken; x: number }> {
  const out: Array<{ tok: MoneyToken; x: number }> = [];
  for (const c of cellsOf(line.runs, 0.6)) {
    const words = c.text.split(' ');
    // "Balance as on 1 Nov 2026 : 12,500.00" is one cell: the figure is at its end.
    const tok = [c.text, words.slice(-2).join(' '), words[words.length - 1]].map(parseMoneyToken).find((t) => t?.strong);
    if (tok) out.push({ tok, x: words.length > 1 ? c.x1 : (c.x0 + c.x1) / 2 });
  }
  return out;
}

/** The first figure within a few words after `from` ("Balance as on 1 Nov 2026 : 12,500.00"). */
function moneyAfter(text: string, from: number): MoneyToken | null {
  const words = text.slice(from).split(/\s+/).filter(Boolean).slice(0, 8);
  for (let i = 0; i < words.length; i++) {
    const two = i + 1 < words.length ? parseMoneyToken(`${words[i]} ${words[i + 1]}`) : null;
    if (two?.strong) return two;
    const one = parseMoneyToken(words[i]);
    if (one?.strong) return one;
  }
  return null;
}

/** "Opening balance: 10,000.00 Closing balance: 9,000.00", or a label row with its values on the next line (HDFC's summary). */
function findBalances(lines: Line[]): { opening: Minor | null; closing: Minor | null } {
  let opening: Minor | null = null;
  let closing: Minor | null = null;
  lines.forEach((line, i) => {
    const close = CLOSING.exec(line.text);
    let open = OPENING.exec(line.text);
    // "Closing balance as on …" is not an opening balance.
    if (open && close && open.index >= close.index && open.index < close.index + close[0].length + 2) open = null;
    if (!open && !close) return;
    const o = open ? moneyAfter(line.text, open.index + open[0].length) : null;
    const c = close ? moneyAfter(line.text, close.index + close[0].length) : null;
    if (o && opening === null) opening = signedBalance(o);
    if (c) closing = signedBalance(c);
    if ((!open || o) && (!close || c)) return;
    const next = lines[i + 1];
    if (!next || next.page !== line.page || next.y - line.y > 3 * line.h) return;
    const values = lineMoney(next);
    if (!values.length) return;
    const nearest = (re: RegExp) => {
      const label = cellsOf(line.runs, 0.6).find((cell) => re.test(cell.text));
      if (!label) return null;
      const cx = (label.x0 + label.x1) / 2;
      return values.reduce((best, v) => (Math.abs(v.x - cx) < Math.abs(best.x - cx) ? v : best));
    };
    const no = open && !o ? nearest(OPENING) : null;
    const nc = close && !c ? nearest(CLOSING) : null;
    if (no && opening === null) opening = signedBalance(no.tok);
    if (nc) closing = signedBalance(nc.tok);
  });
  return { opening, closing };
}

/**
 * Walks the entries oldest first (statements printed newest first are detected), lets each exact
 * balance step settle the direction, and reports whether every step and the closing balance agree.
 */
export function settleBalances(rows: StatementRow[], opening: Minor | null, closing: Minor | null): BalanceCheck {
  const signed = (r: StatementRow) => (r.direction === 'credit' ? r.amount : -r.amount);
  const withBalance = rows.filter((r) => r.balance !== null).length;
  if (withBalance >= 2 || (withBalance >= 1 && opening !== null)) {
    let forward = 0;
    let reverse = 0;
    for (let i = 1; i < rows.length; i++) {
      const a = rows[i - 1].balance;
      const b = rows[i].balance;
      if (a === null || b === null) continue;
      if (Math.abs(b - a) === rows[i].amount) forward++;
      if (Math.abs(a - b) === rows[i - 1].amount) reverse++;
    }
    const chron = reverse > forward ? [...rows].reverse() : rows;
    let running: Minor | null = opening;
    let breaks = 0;
    let checked = 0;
    for (const r of chron) {
      if (r.balance !== null && running !== null) {
        const step = r.balance - running;
        if (step === -r.amount) r.direction = 'debit';
        else if (step === r.amount) r.direction = 'credit';
        else breaks++;
        if (Math.abs(step) === r.amount) checked++;
      }
      running = r.balance ?? (running === null ? null : running + signed(r));
    }
    let difference: Minor | null = null;
    if (closing !== null && running !== null && running !== closing) {
      breaks++;
      difference = closing - running;
    }
    if (breaks) return { status: 'mismatch', breaks, difference };
    return checked ? { status: 'ok', checked } : { status: 'unknown' };
  }
  if (opening !== null && closing !== null && rows.length) {
    const net = rows.reduce((s, r) => s + signed(r), 0);
    return net === closing - opening ? { status: 'ok', checked: rows.length } : { status: 'mismatch', breaks: 1, difference: closing - opening - net };
  }
  return { status: 'unknown' };
}

// ---------------------------------------------------------------------------------------------
// Who the money went to

const LEAD_WORDS = new Set([
  'upi', 'imps', 'neft', 'rtgs', 'pos', 'ach', 'nach', 'ecs', 'mmt', 'bil', 'bbps', 'atw', 'nwd', 'eaw', 'inf', 'inb', 'ib', 'mb',
  'cms', 'vps', 'me', 'dc', 'si', 'tpt', 'ecom', 'onl', 'vin', 'ipay', 'nfs', 'tp', 'd', 'c', 'dr', 'cr', 'p2m', 'p2a', 'p2p', 'by',
  'to', 'transfer', 'trf', 'ft', 'inward', 'outward', 'mob', 'ref', 'no', 'txn', 'paid', 'pay', 'payment', 'from', 'sent',
]);
const FILLER_WORDS = new Set([
  ...LEAD_WORDS, 'for', 'via', 'ph', 'phone', 'na', 'null', 'none', 'ok', 'self', 'other', 'others', 'using', 'collect', 'request',
  'intent', 'upiintent', 'qr', 'fund', 'funds', 'debit', 'credit', 'mobile', 'net', 'banking', 'transaction', 'the', 'app', 'and',
]);
const BANK_CODES = new Set([
  'yesb', 'hdfc', 'icic', 'sbin', 'utib', 'kkbk', 'pytm', 'airp', 'idfb', 'indb', 'barb', 'punb', 'cnrb', 'ubin', 'fdrl', 'ibkl', 'ciub',
  'kvbl', 'ratn', 'aubl', 'esfb', 'jiop', 'fino', 'bkid', 'ioba', 'ucba', 'mahb', 'cbin', 'idib', 'psib', 'sibl', 'karb', 'tmbl', 'dbss',
  'scbl', 'hsbc', 'citi', 'axis', 'sbi', 'icici', 'kotak', 'paytm', 'ybl', 'okaxis', 'okhdfcbank', 'okicici', 'oksbi', 'apl', 'ibl', 'axl',
]);

function usefulToken(token: string): string | null {
  const t = token.trim();
  if (!t || t.includes('@')) return null;
  if (/^[A-Z]{4}0[A-Z0-9]{6}$/i.test(t)) return null; // IFSC
  const digits = (t.match(/\d/g) ?? []).length;
  if (/\d/.test(t) && (/[xX*•]{3,}/.test(t) || digits >= 5)) return null; // masked cards, references, dates
  if (/^(?=.*\d)(?=.*[A-Za-z])[A-Za-z0-9]{5,}$/.test(t)) return null; // terminal and transaction codes
  if (/\bbank\b/i.test(t) || BANK_CODES.has(t.toLowerCase())) return null;
  const words = t.split(/\s+/);
  let start = 0;
  while (start < words.length && LEAD_WORDS.has(words[start].toLowerCase().replace(/[.:]/g, ''))) start++;
  const rest = words.slice(start).filter((w) => !/^\d+$/.test(w));
  if (!rest.length || rest.every((w) => FILLER_WORDS.has(w.toLowerCase().replace(/[.:]/g, '')))) return null;
  const out = rest.join(' ');
  return out.replace(/[^A-Za-z]/g, '').length >= 3 ? out : null;
}

/**
 * The merchant or person in a bank narration: "UPI-SWIGGY-swiggy@ybl-YESB0YBLUPI-4310…" is Swiggy,
 * "NEFT CR-HDFC0000001-ACME CORP PVT LTD-SALARY" is Acme Corp Pvt Ltd, "Paid to Asha Rao" is Asha Rao.
 */
export function narrationPayee(raw: string): string {
  const text = raw.replace(/\s+/g, ' ').trim();
  if (!text) return '';
  const app =
    /^(?:paid to|sent to|money sent to|payment to|transfer(?:red)? to|received from|money received from|refund from|cashback from)\s+(.+?)(?=\s+(?:transaction id|txn id|utr|upi ref|upi id|ref(?:erence)? no|paid by|debited from|credited to|order id|bank ref)\b|$)/i.exec(
      text,
    );
  if (app) return cleanPayee(app[1]).slice(0, 60);
  if (/^(?:atw|atm|nwd|eaw|cash\s*wdl|atm\s*wdl|cash withdrawal)\b/i.test(text)) return 'ATM withdrawal';

  const structured = /^(?:(?:to|by)\s*transfer\b|upi|imps|neft|rtgs|pos|ach|nach|ecs|mmt|bil|bbps|inf|inb|ib|mb|cms|vps|me\s*dc|tpt|ecom|onl|vin|ipay)\b/i.test(text);
  const tokens = text.split(structured ? /\s*[/|*\\]+\s*|\s*-+\s*|\s+:\s+/ : /\s*[/|*\\]+\s*|\s+-+\s+/);
  for (const token of tokens) {
    const useful = usefulToken(token);
    if (useful) return cleanPayee(useful).slice(0, 60);
  }
  const vpa = /([A-Za-z][A-Za-z._-]{2,})\d*@[A-Za-z]+/.exec(text);
  if (vpa) {
    const name = vpa[1].replace(/[._-]+/g, ' ').trim();
    if (name.replace(/\s/g, '').length >= 3) return titleCase(name.toLowerCase()).slice(0, 60);
  }
  return cleanPayee(text).slice(0, 60);
}

// ---------------------------------------------------------------------------------------------
// Which account the statement is for

const BANKS: Array<[RegExp, string]> = [
  [/\bhdfc\s*bank\b/i, 'HDFC Bank'],
  [/\bicici\s*bank\b/i, 'ICICI Bank'],
  [/\bstate bank of india\b|\bsbi\b/i, 'SBI'],
  [/\baxis\s*bank\b/i, 'Axis Bank'],
  [/\bkotak\b/i, 'Kotak'],
  [/\byes\s*bank\b/i, 'Yes Bank'],
  [/\bidfc\s*first\b/i, 'IDFC First'],
  [/\bindusind\b/i, 'IndusInd'],
  [/\bbank of baroda\b/i, 'Bank of Baroda'],
  [/\bpunjab national bank\b|\bpnb\b/i, 'PNB'],
  [/\bcanara\s*bank\b/i, 'Canara Bank'],
  [/\bunion bank\b/i, 'Union Bank'],
  [/\bfederal\s*bank\b/i, 'Federal Bank'],
  [/\brbl\s*bank\b/i, 'RBL Bank'],
  [/\bau small finance\b/i, 'AU Bank'],
  [/\bidbi\b/i, 'IDBI Bank'],
  [/\bindian overseas bank\b/i, 'Indian Overseas Bank'],
  [/\bcentral bank of india\b/i, 'Central Bank'],
  [/\bbank of india\b/i, 'Bank of India'],
  [/\bindian bank\b/i, 'Indian Bank'],
  [/\bstandard chartered\b/i, 'Standard Chartered'],
  [/\bhsbc\b/i, 'HSBC'],
  [/\bcitibank\b/i, 'Citibank'],
  [/\bamerican express\b/i, 'American Express'],
  [/\bairtel payments\b/i, 'Airtel Payments Bank'],
  [/\bpaytm\b/i, 'Paytm'],
  [/\bphonepe\b/i, 'PhonePe'],
  [/\bgoogle pay\b/i, 'Google Pay'],
  [/\bbandhan\b/i, 'Bandhan Bank'],
  [/\bsouth indian bank\b/i, 'South Indian Bank'],
  [/\bkarnataka bank\b/i, 'Karnataka Bank'],
];

/** The bank, the account or card's last four digits, and whether it's a card statement. */
export function statementHints(text: string): StatementHints {
  let bank: string | null = null;
  let at = Infinity;
  for (const [re, name] of BANKS) {
    const m = re.exec(text);
    if (m && m.index < at) [bank, at] = [name, m.index];
  }
  const number = /(?:a\/?c|account|acct|card)\s*(?:no\.?|number|num|#)?\s*[:.-]?\s*((?:[0-9Xx*•]{2,}[\s-]?){1,6})/i.exec(text);
  const digits = number ? /(\d{4})\D*$/.exec(number[1].trim()) : null;
  const card = /credit card|card statement|card no|card number|minimum amount due|total amount due/i.test(text);
  return { bank, last4: digits ? digits[1] : null, card };
}

// ---------------------------------------------------------------------------------------------
// The whole statement

function readColumns(byPage: Line[][], latest: ISODate | null): { drafts: Draft[]; headerSeen: boolean; firstHeaderIndex: number } {
  const pages: PageLines[] = [];
  let carried: { cols: Column[]; bounds: number[] } | null = null;
  let headerSeen = false;
  let firstHeaderIndex = -1;
  for (const lines of byPage) {
    const header = findHeader(lines, 0, lines.length);
    let body: Line[];
    let headed = false;
    if (header) {
      const rest = lines.slice(header.last + 1);
      const bounds = boundaries(header.columns, rest);
      carried = { cols: header.columns, bounds };
      body = rest;
      headed = true;
      if (!headerSeen) firstHeaderIndex = header.last;
      headerSeen = true;
    } else if (carried) {
      body = lines;
    } else {
      pages.push({ page: lines[0]?.page ?? 0, lines: [], headed: false });
      continue;
    }
    const { cols, bounds } = carried;
    pages.push({ page: lines[0]?.page ?? 0, lines: body.map((l) => columnLine(l, cols, bounds, latest)), headed });
  }
  const all = pages.flatMap((p) => p.lines);
  joinWrappedDates(all, latest);
  // Dates printed without a year take it from the latest full date, which wrapped dates can supply.
  const best = all.reduce<ISODate | null>((acc, l) => (l.date && !l.guessed && (!acc || l.date > acc) ? l.date : acc), latest);
  if (best !== latest) {
    for (const l of all) if (l.date && l.guessed) l.date = yearlessDate(l.dateText, best) ?? l.date;
  }
  const drafts = assemble(pages);
  markCutLines(drafts);
  return { drafts, headerSeen, firstHeaderIndex };
}

/**
 * Some statements cut long narrations at the column edge mid-word ("UPI-BLU" / "E TOKAI"). Then the
 * lines that wrap all end within about a character of one edge; word-wrapped narrations end ragged.
 */
function markCutLines(drafts: Draft[]): void {
  const pairs: Array<[TLine, TLine]> = [];
  for (const d of drafts) {
    const withText = d.lines.filter((l) => l.desc && l.descX1 !== null);
    for (let i = 0; i + 1 < withText.length; i++) pairs.push([withText[i], withText[i + 1]]);
  }
  if (pairs.length < 3) return;
  const ends = pairs.map(([l]) => l.descX1 as number).sort((a, b) => a - b);
  const lo = ends[Math.floor(0.1 * (ends.length - 1))];
  const hi = ends[Math.ceil(0.9 * (ends.length - 1))];
  const h = median(pairs.map(([l]) => l.h));
  const edge = ends[ends.length - 1];
  // In a fixed-width font every character is as wide as the average; otherwise estimate the one that didn't fit.
  const ems = pairs.map(([l]) => l.descEm).filter((e): e is number => e !== null && e > 0).sort((a, b) => a - b);
  const mono = ems.length >= 3 && ems[Math.ceil(0.9 * (ems.length - 1))] - ems[Math.floor(0.1 * (ems.length - 1))] <= 0.04 * median(ems) ? median(ems) : null;
  const widthOf = (next: TLine) => (mono ?? charWidth(next.descFirst)) * next.h;
  if (hi - lo <= 1.1 * h) {
    // Cut at the edge, unless the next line's first character would still have fitted: then a space was dropped there.
    for (const [l, next] of pairs) l.full = (l.descX1 as number) >= lo - 0.3 * h && edge - (l.descX1 as number) < widthOf(next);
    return;
  }
  // Word-wrapped narrations break inside a word only when it is wider than the column on its own
  // ("UPI/DR/431866612910/AMAZO" / "N PAY"): a line that is one long token, ending closer to the edge
  // than the width of the character that didn't fit. A word wrap ("…/RAHUL" / "SHARMA") leaves more.
  for (const [l, next] of pairs) {
    const t = l.desc.trim();
    l.full = !/\s/.test(t) && t.length >= 8 && edge - (l.descX1 as number) < 0.95 * widthOf(next);
  }
}

/** Helvetica's character widths in thousandths of an em (Arial matches), by width group. */
const WIDTHS: Array<[string, number]> = [
  ["iljI.,:;!|'/", 250],
  ['ftr-()[]* ', 320],
  ['cksvxyzJ', 500],
  ['abdeghnopqu0123456789$#_?L', 556],
  ['FTZ', 611],
  ['ABEKPSVXY&', 667],
  ['CDHNUR', 722],
  ['OQGw', 778],
  ['mM%', 850],
  ['W@', 970],
];

/** Width of a character in ems: close enough for the fonts statements use. */
function charWidth(ch: string): number {
  for (const [chars, w] of WIDTHS) if (ch && chars.includes(ch)) return w / 1000;
  return 0.556;
}

function readFree(byPage: Line[][]): Draft[] {
  return assemble(byPage.map((lines) => ({ page: lines[0]?.page ?? 0, lines: lines.map(freeLine), headed: false })));
}

function toRows(drafts: Draft[]): { rows: StatementRow[]; unread: number; opening: Minor | null; closing: Minor | null } {
  const rows: StatementRow[] = [];
  let unread = 0;
  let opening: Minor | null = null;
  let closing: Minor | null = null;
  for (const d of drafts) {
    const desc = d.lines.map((l) => l.desc).join(' ').trim();
    const movement = d.lines.some((l) => (l.debit?.minor ?? 0) > 0 || (l.credit?.minor ?? 0) > 0 || (l.amount?.minor ?? 0) > 0);
    // "01/11/2026 Opening Balance … 10,000.00": a balance line inside the table, not an entry.
    if (desc.length <= 48 && (OPENING.test(desc) || CLOSING.test(desc))) {
      const tok = d.head.balance ?? d.head.amount ?? d.head.credit ?? d.head.debit;
      if (tok) {
        if (OPENING.test(desc) && opening === null) opening = signedBalance(tok);
        if (CLOSING.test(desc)) closing = signedBalance(tok);
      }
      continue;
    }
    // A statement period ("01/11/2026 to 30/11/2026") starts with a date but isn't an entry.
    if (/^(?:to|till|-|–)\s/i.test(desc) && HAS_DATE.test(desc)) continue;
    const row = finish(d);
    if (row) rows.push(row);
    else if (desc || movement) unread++;
  }
  return { rows, unread, opening, closing };
}

/** Reads every entry of a statement from the text of its pages. */
export function readStatement(items: PdfTextItem[]): StatementRead {
  const pages = items.reduce((n, i) => Math.max(n, i.page), 0);
  const textChars = items.reduce((n, i) => n + i.str.replace(/\s/g, '').length, 0);
  const lines = buildLines(items);
  const empty: StatementRead = {
    rows: [],
    pages,
    layout: 'none',
    opening: null,
    closing: null,
    check: { status: 'unknown' },
    hints: { bank: null, last4: null, card: false },
    unread: 0,
    hasText: textChars >= 20,
  };
  if (!lines.length) return empty;

  const byPage: Line[][] = [];
  for (const l of lines) {
    const last = byPage[byPage.length - 1];
    if (last && last[0].page === l.page) last.push(l);
    else byPage.push([l]);
  }

  // Year for dates printed without one: the latest full date anywhere in the statement.
  let latest: ISODate | null = null;
  for (const l of lines) {
    for (const m of l.text.matchAll(new RegExp(ANY_DATE_SRC, 'g'))) {
      const d = toDate(m[1]);
      if (d && (!latest || d > latest)) latest = d;
    }
  }

  const columns = readColumns(byPage, latest);
  let layout: StatementRead['layout'] = 'columns';
  let read = toRows(columns.drafts);
  if (!read.rows.length) {
    const free = toRows(readFree(byPage));
    if (free.rows.length) {
      read = free;
      layout = 'lines';
    } else {
      layout = 'none';
    }
  }

  dropSharedRefs(read.rows);
  const summary = findBalances(lines);
  const opening = read.opening ?? summary.opening;
  const closing = summary.closing ?? read.closing;
  const check = settleBalances(read.rows, opening, closing);

  const firstPage = byPage[0] ?? [];
  const headerAt = columns.headerSeen && columns.firstHeaderIndex >= 0 ? columns.firstHeaderIndex : Math.min(firstPage.length, 40);
  const preamble = firstPage.slice(0, Math.max(1, headerAt)).map((l) => l.text).join('\n');
  let hints = statementHints(preamble);
  if (!hints.bank || !hints.last4) {
    const page1 = statementHints(firstPage.map((l) => l.text).join('\n'));
    hints = { bank: hints.bank ?? page1.bank, last4: hints.last4 ?? page1.last4, card: hints.card || page1.card };
  }
  // Wallet statements (PhonePe, Paytm) can name themselves only in the footer of the last page.
  if (!hints.bank) hints = { ...hints, bank: statementHints(lines.map((l) => l.text).join('\n')).bank };

  return { ...empty, rows: read.rows, layout, opening, closing, check, hints, unread: read.unread };
}

// ---------------------------------------------------------------------------------------------
// Into the CSV import

function decimal(minor: Minor): string {
  const abs = Math.abs(Math.trunc(minor));
  return `${minor < 0 ? '-' : ''}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

/** Statement rows as CSV the import already understands: Date, Payee, Narration, Ref No., Debit, Credit. */
export function statementCsv(rows: StatementRow[]): string {
  const hasRef = rows.some((r) => r.ref);
  const headers = ['Date', 'Payee', 'Narration', ...(hasRef ? ['Ref No.'] : []), 'Debit', 'Credit'];
  return serializeCsv(
    headers,
    rows.map((r) => ({
      Date: r.date,
      Payee: r.payee,
      Narration: r.description,
      'Ref No.': r.ref ?? '',
      Debit: r.direction === 'debit' ? decimal(r.amount) : '',
      Credit: r.direction === 'credit' ? decimal(r.amount) : '',
    })),
  );
}
