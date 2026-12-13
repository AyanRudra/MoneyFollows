// Reads a bank statement PDF on this device. pdf.js loads only when a PDF is picked, and the file
// never leaves the phone: the text and its positions go to the shared core parser, which returns rows
// the CSV import already understands.
//
// The legacy build of pdf.js is used on purpose: the modern one needs `Map.getOrInsertComputed` and
// `Math.sumPrecise`, which older iPhones don't have.

import type { PDFDocumentProxy } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { pdfGlyphItems, pdfTextItems, readStatement, type PdfJsTextItem, type PdfTextItem, type StatementRead } from '@core/pdfstatement';

type PdfJs = typeof import('pdfjs-dist/legacy/build/pdf.mjs');

export type PdfProblem = 'password' | 'wrong-password' | 'too-big' | 'unreadable';

export class PdfStatementError extends Error {
  constructor(readonly problem: PdfProblem) {
    super(problem);
    this.name = 'PdfStatementError';
  }
}

export interface PdfStatement extends StatementRead {
  /** Pages in the file; only the first MAX_PAGES are read. */
  totalPages: number;
}

const MAX_BYTES = 20 * 1024 * 1024;
export const MAX_PAGES = 100;

export function isPdfFile(file: File): boolean {
  return file.type === 'application/pdf' || /\.pdf$/i.test(file.name);
}

/** How every statement is opened: no fonts loaded (only the text is needed), and keep going past broken objects. */
export const PDF_OPEN_OPTIONS = { verbosity: 0, disableFontFace: true, isOffscreenCanvasSupported: false, stopAtErrors: false } as const;

const textChars = (items: PdfTextItem[]) => items.reduce((n, i) => n + i.str.replace(/\s/g, '').length, 0);

/** Reads an open document's pages (up to MAX_PAGES) into a statement. */
export async function readPdfDocument(
  pdfjs: PdfJs,
  doc: PDFDocumentProxy,
  opts: { onPage?: (page: number, total: number) => void; signal?: AbortSignal } = {},
): Promise<PdfStatement> {
  const total = Math.min(doc.numPages, MAX_PAGES);
  const items: PdfTextItem[] = [];
  for (let n = 1; n <= total; n++) {
    if (opts.signal?.aborted) throw new DOMException('Stopped', 'AbortError');
    opts.onPage?.(n, total);
    const page = await doc.getPage(n);
    const viewport = page.getViewport({ scale: 1 });
    const content = await page.getTextContent();
    const textItems = content.items.filter((it): it is PdfJsTextItem & (typeof content.items)[number] => 'str' in it);
    // A scanned page has no text: skip the drawing operators (they would decode the page image).
    if (textItems.length) {
      const fromText = pdfTextItems(n, viewport.transform, textItems);
      const ops = await page.getOperatorList({ annotationMode: pdfjs.AnnotationMode.DISABLE });
      const fromGlyphs = pdfGlyphItems(n, viewport.transform, [viewport.width, viewport.height], pdfjs.OPS, ops.fnArray, ops.argsArray, (name) => {
        if (!page.commonObjs.has(name)) return undefined;
        const font = page.commonObjs.get(name) as { fontMatrix?: number[] } | null;
        return font?.fontMatrix;
      });
      // Word positions come from the glyphs; if a font hides its text from them, use pdf.js's own text.
      items.push(...(textChars(fromGlyphs) >= 0.85 * textChars(fromText) ? fromGlyphs : fromText));
    }
    page.cleanup();
  }
  return { ...readStatement(items), pages: total, totalPages: doc.numPages };
}

/** What went wrong opening a PDF, in the wizard's terms. */
export function pdfProblem(pdfjs: PdfJs, err: unknown): PdfProblem {
  if (err instanceof PdfStatementError) return err.problem;
  if (err && typeof err === 'object' && (err as { name?: string }).name === 'PasswordException') {
    return (err as { code?: number }).code === pdfjs.PasswordResponses.INCORRECT_PASSWORD ? 'wrong-password' : 'password';
  }
  return 'unreadable';
}

/**
 * Reads every page's words with their positions and parses the statement. A locked PDF throws
 * `password` (or `wrong-password`); call again with the password. `signal` stops between pages.
 */
export async function readStatementPdf(
  file: File,
  opts: { password?: string; onPage?: (page: number, total: number) => void; signal?: AbortSignal } = {},
): Promise<PdfStatement> {
  if (file.size > MAX_BYTES) throw new PdfStatementError('too-big');
  const [pdfjs, worker] = await Promise.all([import('pdfjs-dist/legacy/build/pdf.mjs'), import('pdfjs-dist/legacy/build/pdf.worker.min.mjs?url')]);
  pdfjs.GlobalWorkerOptions.workerSrc = worker.default;

  // pdf.js takes ownership of the buffer, so each attempt (a password retry) reads the file again.
  const data = new Uint8Array(await file.arrayBuffer());
  const task = pdfjs.getDocument({ ...PDF_OPEN_OPTIONS, data, password: opts.password });
  try {
    return await readPdfDocument(pdfjs, await task.promise, opts);
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
    throw new PdfStatementError(pdfProblem(pdfjs, err));
  } finally {
    void task.destroy();
  }
}
