import { describe, expect, it } from 'vitest';
import {
  narrationPayee,
  parseMoneyToken,
  pdfGlyphItems,
  pdfTextItems,
  readStatement,
  refFromNarration,
  settleBalances,
  statementCsv,
  statementHints,
  type PdfOpCodes,
  type PdfTextItem,
  type StatementRow,
} from '../supabase/functions/_shared/core/pdfstatement.ts';
import { parseCsv } from '../supabase/functions/_shared/core/csv.ts';

// Synthetic pages: every character is CW points wide, so a cell's words land where a PDF would put them.
const H = 9;
const CW = 4.5;

type Cell = [x: number, text: string] | [x: number, text: string, align: 'right'];

function line(page: number, y: number, cells: Cell[]): PdfTextItem[] {
  const out: PdfTextItem[] = [];
  for (const [x, text, align] of cells) {
    const start = align === 'right' ? x - text.length * CW : x;
    let at = 0;
    for (const word of text.split(' ')) {
      if (word) out.push({ page, str: word, x: start + at * CW, y, w: word.length * CW, h: H });
      at += word.length + 1;
    }
  }
  return out;
}

const pages = (...lines: PdfTextItem[][]) => lines.flat();

function row(r: StatementRow) {
  return [r.date, r.direction, r.amount, r.balance];
}

describe('core/pdfstatement — money and words', () => {
  it('parses printed amounts exactly, with their marks', () => {
    expect(parseMoneyToken('₹1,25,000.50')).toEqual({ minor: 12500050, sign: 0, hint: null, strong: true });
    expect(parseMoneyToken('1,200.00 Cr')).toMatchObject({ minor: 120000, hint: 'credit', strong: true });
    expect(parseMoneyToken('3,195.58(Dr)')).toMatchObject({ minor: 319558, hint: 'debit' });
    expect(parseMoneyToken('(500.00)')).toMatchObject({ minor: 50000, sign: -1 });
    expect(parseMoneyToken('500.00-')).toMatchObject({ minor: 50000, sign: -1 });
    expect(parseMoneyToken('- Rs.320')).toMatchObject({ minor: 32000, sign: -1, strong: true });
    expect(parseMoneyToken('`450.00')).toMatchObject({ minor: 45000, strong: true });
    // A bare integer could be a reference: it parses but isn't money-shaped.
    expect(parseMoneyToken('431054261922')).toMatchObject({ strong: false });
    expect(parseMoneyToken('12,34')).toBeNull();
    expect(parseMoneyToken('UPI')).toBeNull();
  });

  it('finds the payee in common narrations', () => {
    expect(narrationPayee('UPI-SWIGGY-swiggy@axisbank-UTIB0000123-431054261922-PAYMENT FROM PHONE')).toBe('Swiggy');
    expect(narrationPayee('NEFT CR-HDFC0000001-ACME CORP PVT LTD-SALARY NOV')).toBe('Acme Corp Pvt Ltd');
    expect(narrationPayee('TO TRANSFER-UPI/DR/431054261922/BMRC METRO/SBIN/bmrc@sbi/Payment--')).toBe('Bmrc Metro');
    expect(narrationPayee('Paid to BLUE TOKAI COFFEE Transaction ID T2611431285895824 UTR No. 431285895824')).toBe('Blue Tokai Coffee');
    expect(narrationPayee('ATM WDL 1234 MG ROAD')).toBe('ATM withdrawal');
    expect(narrationPayee('UPI/431201626181/Payment from Ph/bluetokai@ybl/YESB BANK LIMITED/ICI431201')).toBe('Bluetokai');
  });

  it('takes a reference from the narration, but never an account number', () => {
    expect(refFromNarration('Paid to JIO Transaction ID T2611431285895824 UTR No. 431285895824')).toBe('T2611431285895824');
    expect(refFromNarration('UTR No. 431285895824')).toBe('431285895824');
    expect(refFromNarration('UPI/431201626181/Payment from Ph/bluetokai@ybl')).toBe('431201626181');
    expect(refFromNarration('NEFT TO 123456789012 ACME')).toBeNull();
  });

  it('reads the bank, the last four digits and whether it is a card statement', () => {
    expect(statementHints('HDFC BANK LIMITED\nAccount No : 50100123451234')).toEqual({ bank: 'HDFC Bank', last4: '1234', card: false });
    expect(statementHints('Axis Bank Credit Card Statement\nCard No: 4315 XXXX XXXX 9876')).toEqual({ bank: 'Axis Bank', last4: '9876', card: true });
    expect(statementHints('Account Number: XXXXXXXX4321')).toEqual({ bank: null, last4: '4321', card: false });
  });
});

describe('core/pdfstatement — running balance', () => {
  const base = (date: string, amount: number, balance: number | null): StatementRow => ({
    page: 1,
    date,
    description: '',
    payee: '',
    ref: null,
    amount,
    direction: 'debit',
    balance,
  });

  it('settles each direction from the balance step', () => {
    const rows = [base('2026-11-01', 25000, 975000), base('2026-11-02', 5000000, 5975000), base('2026-11-03', 200000, 5775000)];
    expect(settleBalances(rows, 1000000, 5775000)).toEqual({ status: 'ok', checked: 3 });
    expect(rows.map((r) => r.direction)).toEqual(['debit', 'credit', 'debit']);
  });

  it('walks a newest-first statement backwards', () => {
    const rows = [base('2026-11-03', 200000, 5775000), base('2026-11-02', 5000000, 5975000), base('2026-11-01', 25000, 975000)];
    expect(settleBalances(rows, 1000000, null)).toEqual({ status: 'ok', checked: 3 });
    expect(rows.map((r) => r.direction)).toEqual(['debit', 'credit', 'debit']);
  });

  it('reports a missing row as a mismatch', () => {
    const rows = [base('2026-11-01', 25000, 975000), base('2026-11-03', 200000, 5775000)];
    expect(settleBalances(rows, 1000000, 5775000)).toMatchObject({ status: 'mismatch', breaks: 1 });
  });

  it('checks the net movement when there is no running balance', () => {
    const rows = [base('2026-11-01', 25000, null), { ...base('2026-11-02', 100000, null), direction: 'credit' as const }];
    expect(settleBalances(rows, 1000000, 1075000)).toEqual({ status: 'ok', checked: 2 });
    expect(settleBalances(rows, 1000000, 1000000)).toEqual({ status: 'mismatch', breaks: 1, difference: -75000 });
  });
});

describe('core/pdfstatement — tables', () => {
  it('reads separate debit and credit columns, a wrapped narration and the balances around the table', () => {
    const items = pages(
      line(1, 40, [[30, 'Axis Bank']]),
      line(1, 52, [[30, 'Account No: XXXXXXXX4321']]),
      line(1, 64, [[30, 'Opening Balance: 10,000.00']]),
      line(1, 90, [[30, 'Date'], [80, 'Narration'], [250, 'Ref No.'], [390, 'Withdrawal', 'right'], [460, 'Deposit', 'right'], [540, 'Balance', 'right']]),
      line(1, 106, [[30, '01/11/2026'], [80, 'UPI-SWIGGY-swiggy@axisbank'], [250, '431000000001'], [390, '250.00', 'right'], [540, '9,750.00', 'right']]),
      line(1, 118, [[30, '02/11/2026'], [80, 'NEFT CR-ACME CORP PVT LTD'], [250, 'N3051234567'], [460, '50,000.00', 'right'], [540, '59,750.00', 'right']]),
      line(1, 130, [[80, '-SALARY NOV']]),
      line(1, 142, [[30, '03/11/2026'], [80, 'ATM WDL 1234 MG ROAD'], [390, '2,000.00', 'right'], [540, '57,750.00', 'right']]),
      line(1, 170, [[30, 'Closing Balance: 57,750.00']]),
    );
    const read = readStatement(items);
    expect(read.layout).toBe('columns');
    expect(read.rows.map(row)).toEqual([
      ['2026-11-01', 'debit', 25000, 975000],
      ['2026-11-02', 'credit', 5000000, 5975000],
      ['2026-11-03', 'debit', 200000, 5775000],
    ]);
    expect(read.rows.map((r) => r.payee)).toEqual(['Swiggy', 'Acme Corp Pvt Ltd', 'ATM withdrawal']);
    expect(read.rows[1].description).toBe('NEFT CR-ACME CORP PVT LTD-SALARY NOV');
    expect(read.rows[0].ref).toBe('431000000001');
    expect([read.opening, read.closing]).toEqual([1000000, 5775000]);
    expect(read.check).toEqual({ status: 'ok', checked: 3 });
    expect(read.hints).toEqual({ bank: 'Axis Bank', last4: '4321', card: false });
    expect(read.unread).toBe(0);
  });

  it('builds the header from several lines and joins vertically centred rows', () => {
    const items = pages(
      line(1, 90, [[335, 'Withdrawal'], [405, 'Deposit']]),
      line(1, 101, [[30, 'Sl'], [60, 'Date'], [140, 'Transaction Remarks'], [490, 'Balance']]),
      line(1, 112, [[30, 'No.'], [340, 'Amount'], [405, 'Amount'], [495, '(INR)']]),
      line(1, 130, [[140, 'B/F'], [540, '10,000.00', 'right']]),
      line(1, 150, [[140, 'UPI/431000000002/']]),
      line(1, 162, [[30, '1'], [60, '01/11/2026'], [140, 'SWIGGY/swiggy@axis'], [390, '250.00', 'right'], [460, '0.00', 'right'], [540, '9,750.00', 'right']]),
      line(1, 174, [[140, 'bank/AXIS BANK']]),
      line(1, 198, [[140, 'NEFT-N3051234567-']]),
      line(1, 210, [[30, '2'], [60, '02/11/2026'], [140, 'ACME CORP PVT LTD-'], [390, '0.00', 'right'], [460, '50,000.00', 'right'], [540, '59,750.00', 'right']]),
      line(1, 222, [[140, 'SALARY']]),
      line(1, 246, [[140, 'UPI/431000000003/']]),
      line(1, 258, [[30, '3'], [60, '03/11/2026'], [140, 'ZOMATO/zomato@hdfc'], [390, '450.00', 'right'], [460, '0.00', 'right'], [540, '59,300.00', 'right']]),
      line(1, 270, [[140, 'bank/HDFC BANK']]),
    );
    const read = readStatement(items);
    expect(read.rows.map(row)).toEqual([
      ['2026-11-01', 'debit', 25000, 975000],
      ['2026-11-02', 'credit', 5000000, 5975000],
      ['2026-11-03', 'debit', 45000, 5930000],
    ]);
    // Every wrapped line ends at one edge, so "swiggy@axis" / "bank" was cut mid-word.
    expect(read.rows[0].description).toBe('UPI/431000000002/SWIGGY/swiggy@axisbank/AXIS BANK');
    expect(read.rows[1].description).toBe('NEFT-N3051234567-ACME CORP PVT LTD-SALARY');
    expect(read.opening).toBe(1000000);
    expect(read.check).toEqual({ status: 'ok', checked: 3 });
  });

  it('ends the header above an entry carried over from the page before', () => {
    const header = (page: number, y: number) => [
      ...line(page, y, [[30, 'Date'], [80, 'Transaction'], [390, 'Withdrawal', 'right'], [460, 'Deposit', 'right'], [540, 'Balance', 'right']]),
      ...line(page, y + 11, [[80, 'Details']]),
    ];
    const items = pages(
      header(1, 90),
      line(1, 116, [[30, '01/11/2026'], [80, 'UPI-SWIGGY-swiggy@axisbank'], [390, '250.00', 'right'], [540, '9,750.00', 'right']]),
      line(1, 128, [[30, '02/11/2026'], [80, 'NEFT CR-HDFC0000001-'], [460, '50,000.00', 'right'], [540, '59,750.00', 'right']]),
      header(2, 90),
      line(2, 116, [[80, 'ACME CORP PVT LTD']]),
      line(2, 128, [[80, '-SALARY NOV']]),
      line(2, 140, [[30, '03/11/2026'], [80, 'ATM WDL'], [390, '2,000.00', 'right'], [540, '57,750.00', 'right']]),
    );
    const read = readStatement(items);
    expect(read.rows.map((r) => r.description)).toEqual(['UPI-SWIGGY-swiggy@axisbank', 'NEFT CR-HDFC0000001-ACME CORP PVT LTD-SALARY NOV', 'ATM WDL']);
    expect(read.rows.map((r) => r.amount)).toEqual([25000, 5000000, 200000]);
  });

  it('joins dates that wrap in a narrow column, also across a page break', () => {
    const header = (page: number, y: number) =>
      line(page, y, [[30, 'Date'], [80, 'Description'], [330, 'Debit', 'right'], [400, 'Credit', 'right'], [480, 'Balance', 'right']]);
    const items = pages(
      line(1, 60, [[30, 'Balance as on 1 Nov 2026 : 10,000.00']]),
      header(1, 100),
      line(1, 116, [[30, '1'], [80, 'UPI/DR/431000000011/SWIGGY'], [330, '250.00', 'right'], [480, '9,750.00', 'right']]),
      line(1, 128, [[30, 'Nov'], [80, '/swiggy@axisbank']]),
      line(1, 140, [[30, '2026']]),
      line(1, 760, [[30, '2'], [80, 'NEFT/ACME CORP'], [400, '50,000.00', 'right'], [480, '59,750.00', 'right']]),
      line(1, 772, [[30, 'Nov']]),
      header(2, 40),
      line(2, 56, [[30, '2026'], [80, '/SALARY']]),
      line(2, 80, [[30, '3'], [80, 'ATM WDL'], [330, '2,000.00', 'right'], [480, '57,750.00', 'right']]),
      line(2, 92, [[30, 'Nov']]),
      line(2, 104, [[30, '2026']]),
    );
    const read = readStatement(items);
    expect(read.rows.map(row)).toEqual([
      ['2026-11-01', 'debit', 25000, 975000],
      ['2026-11-02', 'credit', 5000000, 5975000],
      ['2026-11-03', 'debit', 200000, 5775000],
    ]);
    expect(read.rows[1].description).toBe('NEFT/ACME CORP/SALARY');
    expect(read.pages).toBe(2);
    expect(read.opening).toBe(1000000);
  });

  it('joins a narration cut mid-word at the column edge without spaces', () => {
    const items = pages(
      line(1, 90, [[30, 'Date'], [80, 'Narration'], [260, 'Withdrawal', 'right'], [330, 'Deposit', 'right'], [410, 'Balance', 'right']]),
      line(1, 106, [[30, '01/11/26'], [80, 'UPI-SWIG'], [260, '250.00', 'right'], [410, '9,750.00', 'right']]),
      line(1, 118, [[80, 'GY-swigg']]),
      line(1, 130, [[80, 'y@axisba']]),
      line(1, 142, [[80, 'nk-43100']]),
      line(1, 154, [[80, '0000031']]),
      line(1, 170, [[30, '02/11/26'], [80, 'ATM WDL'], [260, '1,000.00', 'right'], [410, '8,750.00', 'right']]),
      // Fixed-width wrapping at eight characters: a line one character short lost a space there.
      line(1, 186, [[30, '03/11/26'], [80, 'NEFT CR'], [330, '5,000.00', 'right'], [410, '13,750.00', 'right']]),
      line(1, 198, [[80, 'ACME COR']]),
      line(1, 210, [[80, 'P']]),
    );
    const read = readStatement(items);
    expect(read.rows[2].description).toBe('NEFT CR ACME CORP');
    expect(read.rows[0].description).toBe('UPI-SWIGGY-swiggy@axisbank-431000000031');
    expect(read.rows[0].payee).toBe('Swiggy');
    expect(read.rows[0].ref).toBe('431000000031');
    expect(read.rows.map(row)).toEqual([
      ['2026-11-01', 'debit', 25000, 975000],
      ['2026-11-02', 'debit', 100000, 875000],
      ['2026-11-03', 'credit', 500000, 1375000],
    ]);
  });

  it('reads one amount column with Dr and Cr marks, newest first', () => {
    const items = pages(
      line(1, 90, [[30, 'Date'], [100, 'Description'], [380, 'Amount', 'right'], [480, 'Balance', 'right']]),
      line(1, 106, [[30, '03-11-2026'], [100, 'UPI/ZOMATO/431000000041'], [380, '450.00 Dr', 'right'], [480, '59,300.00 Cr', 'right']]),
      line(1, 118, [[30, '02-11-2026'], [100, 'NEFT ACME SALARY'], [380, '50,000.00 Cr', 'right'], [480, '59,750.00 Cr', 'right']]),
      line(1, 130, [[30, '01-11-2026'], [100, 'UPI/SWIGGY/431000000042'], [380, '250.00 Dr', 'right'], [480, '9,750.00 Cr', 'right']]),
    );
    const read = readStatement(items);
    expect(read.rows.map(row)).toEqual([
      ['2026-11-03', 'debit', 45000, 5930000],
      ['2026-11-02', 'credit', 5000000, 5975000],
      ['2026-11-01', 'debit', 25000, 975000],
    ]);
    expect(read.check).toEqual({ status: 'ok', checked: 2 });
  });

  it('drops a reference printed on every row (a pool account, not a reference)', () => {
    const items = pages(
      line(1, 90, [[30, 'Date'], [90, 'Description'], [270, 'Ref No.'], [450, 'Debit', 'right'], [520, 'Credit', 'right']]),
      line(1, 106, [[30, '01/11/2026'], [90, 'UPI/DR/431000000021/SWIGGY'], [270, 'TRANSFER TO 4897694162092'], [450, '250.00', 'right']]),
      line(1, 118, [[30, '02/11/2026'], [90, 'BY CASH DEPOSIT'], [270, 'TRANSFER TO 4897694162092'], [520, '900.00', 'right']]),
    );
    const read = readStatement(items);
    expect(read.rows.map((r) => r.ref)).toEqual(['431000000021', null]);
    expect(read.rows.map((r) => r.direction)).toEqual(['debit', 'credit']);
  });

  it('reads date-led lines when there is no header row', () => {
    const items = pages(
      line(1, 100, [[30, '01/11/2026 UPI SWIGGY'], [400, '250.00', 'right'], [480, '9,750.00', 'right']]),
      line(1, 112, [[30, '02/11/2026 UPI JIO PREPAID'], [400, '299.00', 'right'], [480, '9,451.00', 'right']]),
      line(1, 124, [[30, '03/11/2026 NEFT ACME SALARY'], [400, '50,000.00', 'right'], [480, '59,451.00', 'right']]),
    );
    const read = readStatement(items);
    expect(read.layout).toBe('lines');
    expect(read.rows.map(row)).toEqual([
      ['2026-11-01', 'debit', 25000, 975000],
      ['2026-11-02', 'debit', 29900, 945100],
      ['2026-11-03', 'credit', 5000000, 5945100],
    ]);
    expect(read.check).toEqual({ status: 'ok', checked: 2 });
  });

  it('takes the year for dates printed without one from the statement', () => {
    const items = pages(
      line(1, 50, [[30, 'Statement period 01/12/2026 to 05/01/2027']]),
      line(1, 90, [[30, 'Date'], [100, 'Transaction Details'], [400, 'Amount', 'right']]),
      line(1, 106, [[30, '28 Dec'], [100, 'AMAZON PAY'], [400, '1,299.00', 'right']]),
      line(1, 118, [[30, '03 Jan'], [100, 'PAYMENT RECEIVED - THANK YOU'], [400, '5,000.00 Cr', 'right']]),
    );
    const read = readStatement(items);
    expect(read.rows.map((r) => [r.date, r.direction, r.amount])).toEqual([
      ['2026-12-28', 'debit', 129900],
      ['2027-01-03', 'credit', 500000],
    ]);
  });

  it('says when there is no text to read', () => {
    expect(readStatement([])).toMatchObject({ rows: [], layout: 'none', hasText: false });
    const prose = line(1, 100, [[30, 'Thank you for banking with us. Your statement is attached.']]);
    expect(readStatement(prose)).toMatchObject({ rows: [], layout: 'none', hasText: true });
  });
});

describe('core/pdfstatement — pdf.js positions', () => {
  const OPS: PdfOpCodes = {
    save: 10,
    restore: 11,
    transform: 12,
    beginText: 31,
    setFont: 37,
    setTextMatrix: 42,
    moveText: 40,
    setLeadingMoveText: 41,
    nextLine: 43,
    setLeading: 36,
    setCharSpacing: 33,
    setWordSpacing: 34,
    setHScale: 35,
    setTextRise: 39,
    showText: 44,
    paintFormXObjectBegin: 74,
    paintFormXObjectEnd: 75,
  };
  const glyphs = (text: string) => [...text].map((ch) => ({ unicode: ch, width: 500, isSpace: ch === ' ' }));
  const viewport = [1, 0, 0, -1, 0, 842];

  it('places each word where the renderer would draw it', () => {
    const fn = [OPS.beginText, OPS.setFont, OPS.setTextMatrix, OPS.showText, OPS.moveText, OPS.showText];
    const args = [[], ['F1', 10], [[1, 0, 0, 1, 50, 700]], [[...glyphs('Paid to'), -3000, ...glyphs('Swiggy')]], [0, -12], [glyphs('250.00')]];
    const items = pdfGlyphItems(1, viewport, [595, 842], OPS, fn, args, () => [0.001, 0, 0, 0.001, 0, 0]);
    expect(items.map((i) => [i.str, i.x, i.y, i.w, i.h])).toEqual([
      ['Paid', 50, 142, 20, 10],
      ['to', 75, 142, 10, 10],
      ['Swiggy', 115, 142, 30, 10],
      ['250.00', 50, 154, 30, 10],
    ]);
  });

  it('follows the text matrix scale and drops rotated or off-page text', () => {
    const fn = [OPS.beginText, OPS.setFont, OPS.setTextMatrix, OPS.showText, OPS.setTextMatrix, OPS.showText, OPS.setTextMatrix, OPS.showText];
    const args = [
      [],
      ['F1', 5],
      [[2, 0, 0, 2, 100, 500]],
      [glyphs('Balance')],
      [[0, 1, -1, 0, 20, 400]],
      [glyphs('CONFIDENTIAL')],
      [[1, 0, 0, 1, 900, 500]],
      [glyphs('Hidden')],
    ];
    const items = pdfGlyphItems(1, viewport, [595, 842], OPS, fn, args, () => undefined);
    expect(items).toEqual([{ page: 1, str: 'Balance', x: 100, y: 342, w: 35, h: 10 }]);
  });

  it('converts getTextContent items as a fallback', () => {
    const items = pdfTextItems(1, viewport, [
      { str: '01/11/2026', transform: [9, 0, 0, 9, 30, 742], width: 45 },
      { str: 'WATERMARK', transform: [6, 6, -6, 6, 200, 400], width: 80 },
    ]);
    expect(items).toEqual([{ page: 1, str: '01/11/2026', x: 30, y: 100, w: 45, h: 9 }]);
  });
});

describe('core/pdfstatement — into the CSV import', () => {
  it('writes rows the CSV import reads back unchanged', () => {
    const rows: StatementRow[] = [
      { page: 1, date: '2026-11-01', description: 'UPI-SWIGGY-swiggy@axisbank', payee: 'Swiggy', ref: '431000000001', amount: 25000, direction: 'debit', balance: 975000 },
      { page: 1, date: '2026-11-02', description: 'NEFT CR-ACME CORP, "SALARY"', payee: 'Acme Corp', ref: null, amount: 5000000, direction: 'credit', balance: 5975000 },
    ];
    const csv = statementCsv(rows);
    expect(csv.split(/\r?\n/)[0]).toBe('Date,Payee,Narration,Ref No.,Debit,Credit');
    const parsed = parseCsv(csv, { preset: 'bank_generic', mapping: { payee: 'Payee' } });
    expect(parsed.skipped).toEqual([]);
    expect(parsed.rows.map((r) => [r.date, r.kind, r.amount, r.payee, r.ref])).toEqual([
      ['2026-11-01', 'expense', 25000, 'Swiggy', '431000000001'],
      ['2026-11-02', 'income', 5000000, 'Acme Corp', null],
    ]);
  });
});
