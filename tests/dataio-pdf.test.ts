// Reads real statement PDFs through pdf.js the way the import wizard does. The fixtures are made-up
// statements: four bank layouts printed by Chromium, one by macOS's text-to-PDF filter (another
// producer, fixed-width font), one locked with the password ASHA1234, and a scan with no text.
// The glyph reader leans on pdf.js's operator list, so a pdf.js upgrade that changes it fails here.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { PDF_OPEN_OPTIONS, pdfProblem, readPdfDocument, type PdfStatement } from '@/features/dataio/pdf';

pdfjs.GlobalWorkerOptions.workerSrc = fileURLToPath(new URL('../node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs', import.meta.url));

const fixture = (name: string) => new Uint8Array(readFileSync(new URL(`./fixtures/statements/${name}`, import.meta.url)));

async function read(name: string, password?: string): Promise<PdfStatement> {
  const task = pdfjs.getDocument({ ...PDF_OPEN_OPTIONS, data: fixture(name), password });
  try {
    return await readPdfDocument(pdfjs, await task.promise);
  } finally {
    await task.destroy();
  }
}

async function problem(name: string, password?: string) {
  try {
    await read(name, password);
    return null;
  } catch (err) {
    return pdfProblem(pdfjs, err);
  }
}

function summary(s: PdfStatement) {
  const total = (direction: 'debit' | 'credit') => s.rows.filter((r) => r.direction === direction).reduce((sum, r) => sum + r.amount, 0);
  return {
    rows: s.rows.length,
    out: total('debit'),
    in: total('credit'),
    opening: s.opening,
    closing: s.closing,
    check: s.check.status,
    hints: s.hints,
    from: s.rows[0]?.date,
    to: s.rows.at(-1)?.date,
    unread: s.unread,
  };
}

const payees = (s: PdfStatement) => [...new Set(s.rows.map((r) => r.payee))];

describe('statement PDFs through pdf.js', { timeout: 60_000 }, () => {
  it('opens a locked statement only with its password', async () => {
    expect(await problem('hdfc-locked.pdf')).toBe('password');
    expect(await problem('hdfc-locked.pdf', 'asha1234')).toBe('wrong-password');
    const s = await read('hdfc-locked.pdf', 'ASHA1234');
    // Ten pages, entries cut across page breaks, narrations wrapped mid-word in a narrow column.
    expect(s.pages).toBe(10);
    expect(summary(s)).toEqual({
      rows: 46,
      out: 44484938,
      in: 7347119,
      opening: 1250000,
      closing: -35887819,
      check: 'ok',
      hints: { bank: 'HDFC Bank', last4: '1234', card: false },
      from: '2026-11-02',
      to: '2026-11-23',
      unread: 0,
    });
    expect(payees(s)).toEqual(expect.arrayContaining(['Acme Corp Pvt Ltd', 'Rahul Sharma', 'Amazon Pay', 'Swiggy', 'Zomato Ltd']));
    const salary = s.rows.find((r) => r.direction === 'credit' && r.payee === 'Acme Corp Pvt Ltd');
    expect(salary?.description).toMatch(/^NEFT CR-HDFC0000001-ACME CORP PVT LTD-SALARY NOV-HDFCN\d+$/);
    expect(salary?.ref).toMatch(/^\d{16}$/);
  });

  it('reads dates wrapped over lines and narrations wrapped at words', async () => {
    const s = await read('sbi.pdf');
    expect(summary(s)).toEqual({
      rows: 30,
      out: 29398958,
      in: 5991548,
      opening: 1250000,
      closing: null,
      check: 'ok',
      hints: { bank: 'SBI', last4: '7890', card: false },
      from: '2026-11-02',
      to: '2026-11-18',
      unread: 0,
    });
    for (const row of s.rows) {
      expect(row.description).toMatch(
        /^TO TRANSFER-UPI\/DR\/\d{12}\/(SWIGGY|ZOMATO LTD|BMRC METRO|BLUE TOKAI COFFEE|RAHUL SHARMA|AMAZON PAY)\/[A-Z]{4}\/[a-z.0-9]+@[a-z]+\/Payment--$|^BY TRANSFER-NEFT\*HDFC0000001\*N\d+\*ACME CORP PVT LTD\*SALARY$/,
      );
    }
  });

  it('reads a header printed over several lines', async () => {
    expect(summary(await read('icici.pdf'))).toEqual({
      rows: 28,
      out: 29993541,
      in: 5539864,
      opening: 1250000,
      closing: null,
      check: 'ok',
      hints: { bank: 'ICICI Bank', last4: '1234', card: false },
      from: '2026-11-02',
      to: '2026-11-17',
      unread: 0,
    });
  });

  it('reads a fixed-width statement from another PDF maker', async () => {
    const s = await read('coop.pdf');
    expect(summary(s)).toEqual({
      rows: 40,
      out: 5609649,
      in: 5320794,
      opening: 1250000,
      closing: 961145,
      check: 'ok',
      hints: { bank: null, last4: '8901', card: false },
      from: '2026-11-01',
      to: '2026-11-28',
      unread: 0,
    });
    expect(payees(s).sort()).toEqual(['Acme Corp Pvt Ltd', 'Bmrc Metro', 'Jio Prepaid', 'Rahul Sharma', 'Swiggy', 'Zomato Ltd']);
  });

  it('finds no text in a scan', async () => {
    const s = await read('scan.pdf');
    expect(s.rows).toEqual([]);
    expect(s.hasText).toBe(false);
  });
});
