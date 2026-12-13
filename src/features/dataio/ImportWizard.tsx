import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { Check, CheckCircle, Circle, FileText, LockSimple, Warning } from '@phosphor-icons/react';
import { useAccounts, useCategories, useProfile } from '@/data/hooks';
import {
  CSV_PRESETS,
  detectCsvPreset,
  parseCsvTable,
  resolveColumnMapping,
  type CsvColumnMapping,
  type CsvPresetId,
} from '@core/csv';
import { fmtDateShort, plural } from '@core/format';
import { statementCsv, type StatementHints } from '@core/pdfstatement';
import type { Account, UUID } from '@core/types';
import { haptic } from '@/lib/haptics';
import { Amount } from '@/ui/Amount';
import { Button } from '@/ui/Button';
import { TextArea, TextField } from '@/ui/Controls';
import { Section } from '@/ui/List';
import { Screen } from '@/ui/Screen';
import { Spinner } from '@/ui/Spinner';
import { toast } from '@/ui/Toast';
import { Block, Empty, FilePicker, Pill, SelectField } from '../capture/feature-ui';
import { commitCsvImport, prepareCsvImportPreview, type ImportPreviewItem } from './data';
import { MAX_PAGES, PdfStatementError, isPdfFile, readStatementPdf, type PdfStatement } from './pdf';

const SAMPLE_CSV = `Date,Narration,Debit,Credit,Ref No.
05/11/2026,UPI-SWIGGY-swiggy@axisbank,320.00,,431011223344
06/11/2026,UPI-BENGALURU METRO-bmrc@sbi,60.00,,431122334455
06/11/2026,NEFT-FREELANCE DESIGN INVOICE,,18500.00,NEFT99887766
07/11/2026,POS BLUE TOKAI COFFEE,290.00,,431233445566`;

const STEP_LABELS = ['Choose a file', 'Match columns', 'Check the rows', 'Add to inbox'];
const PDF_STEP_LABELS = ['Choose a file', 'Choose the account', 'Check the rows', 'Add to inbox'];

/** Where reading a PDF statement has got to. */
type PdfState =
  | { status: 'reading'; page: number; total: number }
  | { status: 'locked'; wrong: boolean }
  | { status: 'failed'; problem: 'scan' | 'none' | 'too-big' | 'unreadable' }
  | { status: 'ready'; read: PdfStatement };

const PDF_FAILURES: Record<Extract<PdfState, { status: 'failed' }>['problem'], { title: string; body: string }> = {
  scan: {
    title: 'No text in this PDF',
    body: 'It looks like a scan or a photo. Download the statement from net banking instead, or send the PDF to Claude through the Money Follows connector: the entries land in your review inbox.',
  },
  none: {
    title: 'No entries found',
    body: 'Couldn’t find a table of dated entries in this PDF. If your bank offers a CSV download, that works too, or send the PDF to Claude through the Money Follows connector.',
  },
  'too-big': { title: 'This file is over 20 MB', body: 'Try a statement for a shorter period.' },
  unreadable: { title: 'Couldn’t open this PDF', body: 'It may be damaged or not a PDF. Try downloading it again.' },
};

/** The account a statement belongs to: the last four digits first, then a single account at that bank. */
function matchAccount(accounts: Account[], hints: StatementHints): Account | null {
  if (hints.last4) {
    const byNumber = accounts.filter((a) => a.last4 === hints.last4);
    if (byNumber.length === 1) return byNumber[0];
  }
  if (!hints.bank) return null;
  const bank = hints.bank.toLowerCase().replace(/\s+bank$/, '');
  // An account at that bank whose saved last four digits differ is a different account.
  const atBank = accounts.filter(
    (a) => `${a.institution ?? ''} ${a.name}`.toLowerCase().includes(bank) && !(a.last4 && hints.last4 && a.last4 !== hints.last4),
  );
  const ofKind = atBank.filter((a) => (hints.card ? a.type === 'credit_card' : a.type !== 'credit_card'));
  if (ofKind.length === 1) return ofKind[0];
  return atBank.length === 1 ? atBank[0] : null;
}

function describeHints(hints: StatementHints): string | null {
  if (!hints.bank && !hints.last4) return null;
  const what = hints.card ? 'card' : 'account';
  if (hints.bank && hints.last4) return `${hints.bank} ${what} ending ${hints.last4}`;
  return hints.bank ? `${hints.bank} ${what}` : `${what} ending ${hints.last4}`;
}

type Step = 1 | 2 | 3 | 4;

/** What the last import did. `undone` flips if the toast's Undo is used. */
interface ImportResult {
  count: number;
  undone: boolean;
}

const COLUMN_FIELDS: Array<{ key: keyof CsvColumnMapping; label: string }> = [
  { key: 'date', label: 'Date' },
  { key: 'amount', label: 'Amount (one column)' },
  { key: 'debit', label: 'Debit or withdrawal' },
  { key: 'credit', label: 'Credit or deposit' },
  { key: 'payee', label: 'Payee or merchant' },
  { key: 'note', label: 'Note or narration' },
  { key: 'category', label: 'Category' },
  { key: 'account', label: 'Account or wallet' },
];

/** One CSV format. A radio, so the choice is announced and shown with a check, not just a tint. */
function PresetOption({ name, description, selected, onSelect }: { name: string; description: string; selected: boolean; onSelect: () => void }) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      onClick={onSelect}
      className="row flex min-h-14 w-full items-center gap-3 py-3 pr-4 pl-4 text-left transition-colors duration-150 hover:bg-press/60 active:bg-press [&:not(:last-child)]:shadow-[inset_0_-0.5px_0_0_var(--color-hairline)]"
    >
      <span className="min-w-0 flex-1">
        <span className={`block text-body ${selected ? 'font-semibold' : ''}`}>{name}</span>
        <span className="mt-0.5 block text-footnote text-ink-2">{description}</span>
      </span>
      <span className="grid size-6 shrink-0 place-items-center" aria-hidden>
        {selected ? <Check size={18} weight="bold" className="text-tint" /> : null}
      </span>
    </button>
  );
}

/** A previewed row: tap to include or leave it out. */
function PreviewRow({ item, category, onToggle }: { item: ImportPreviewItem; category: string; onToggle: () => void }) {
  const Mark = item.selected ? CheckCircle : Circle;
  return (
    <li>
      <button
        type="button"
        role="checkbox"
        aria-checked={item.selected}
        onClick={onToggle}
        className="row flex min-h-14 w-full items-center gap-3 py-2.5 pr-4 pl-4 text-left transition-colors duration-150 hover:bg-press/60 active:bg-press"
      >
        <Mark size={24} weight={item.selected ? 'fill' : 'regular'} className={`shrink-0 ${item.selected ? 'text-tint' : 'text-ink-3'}`} aria-hidden />
        <span className="min-w-0 flex-1">
          <span className={`block break-words text-body ${item.selected ? 'font-medium' : 'text-ink-2'}`}>{item.payee}</span>
          <span className="mt-0.5 block text-footnote text-ink-2">
            {fmtDateShort(item.row.date)} · {category}
          </span>
          {item.duplicate ? (
            <span className="mt-1.5 block">
              <Pill tone="warning" icon={<Warning size={12} weight="fill" />}>
                Looks like a duplicate
              </Pill>
            </span>
          ) : null}
        </span>
        <Amount value={item.row.amount} currency={item.row.currency} kind={item.row.kind === 'transfer' ? 'transfer' : item.row.kind === 'income' ? 'income' : item.row.kind === 'expense' ? 'expense' : 'neutral'} size="body" />
      </button>
    </li>
  );
}

/** Reading, locked, failed or read: what happened to the PDF, with the totals once it is read. */
function PdfStatus({ state, password, onPassword, onOpen }: { state: PdfState; password: string; onPassword: (v: string) => void; onOpen: () => void }) {
  if (state.status === 'reading') {
    return (
      <Section title="Statement">
        <Block>
          <p className="flex items-center gap-2.5 text-subhead text-ink-2" role="status" aria-live="polite">
            <Spinner className="size-5 text-tint" />
            {state.total > 0 ? (
              <span>
                Reading page <span className="num">{state.page}</span> of <span className="num">{state.total}</span>
              </span>
            ) : (
              'Opening the statement'
            )}
          </p>
        </Block>
      </Section>
    );
  }
  if (state.status === 'locked') {
    return (
      <Section title="Statement">
        <Block>
          <form
            className="flex flex-col gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              onOpen();
            }}
          >
            <p className="flex items-center gap-2 text-headline font-semibold">
              <LockSimple size={20} weight="fill" className="shrink-0 text-ink-2" aria-hidden />
              This PDF has a password
            </p>
            <TextField
              label="Password"
              type="password"
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              value={password}
              onChange={(e) => onPassword(e.target.value)}
              error={state.wrong ? 'That password didn’t open it. Check the rule in the email the statement came with.' : null}
              hint="Banks lock e-statements; the email they came with explains the password. It stays on this device and isn’t saved."
            />
            <div>
              <Button type="submit" variant="tinted" disabled={!password}>
                Open
              </Button>
            </div>
          </form>
        </Block>
      </Section>
    );
  }
  if (state.status === 'failed') {
    const { title, body } = PDF_FAILURES[state.problem];
    return (
      <Section title="Statement">
        <Block>
          <p role="alert" className="flex items-start gap-2 text-headline font-semibold">
            <Warning size={20} weight="fill" className="mt-px shrink-0 text-warn" aria-hidden />
            {title}
          </p>
          <p className="text-subhead text-ink-2">{body}</p>
        </Block>
      </Section>
    );
  }

  const { read } = state;
  const dates = read.rows.map((r) => r.date).sort();
  const moneyIn = read.rows.reduce((s, r) => (r.direction === 'credit' ? s + r.amount : s), 0);
  const moneyOut = read.rows.reduce((s, r) => (r.direction === 'debit' ? s + r.amount : s), 0);
  const notes: string[] = [];
  if (read.unread > 0) notes.push(`${plural(read.unread, 'line')} with a date had no amount that could be read, so ${read.unread === 1 ? 'it is' : 'they are'} left out.`);
  if (read.totalPages > read.pages) notes.push(`Only the first ${MAX_PAGES} of ${read.totalPages} pages were read.`);
  return (
    <Section title="Statement" footer="Next you pick the account, then check every row before anything is added.">
      <Block>
        <p className="flex items-center gap-2 text-headline font-semibold">
          <FileText size={20} weight="fill" className="shrink-0 text-tint" aria-hidden />
          <span>
            {plural(read.rows.length, 'entry', 'entries')} from {plural(read.pages, 'page')}
          </span>
        </p>
        <p className="-mt-1.5 text-subhead text-ink-2">
          {fmtDateShort(dates[0])} to {fmtDateShort(dates[dates.length - 1])}
          {describeHints(read.hints) ? ` · ${describeHints(read.hints)}` : ''}
        </p>
        <dl className="grid grid-cols-2 gap-3">
          <div>
            <dt className="text-footnote text-ink-2">Money in</dt>
            <dd>
              <Amount value={moneyIn} kind="income" size="body" />
            </dd>
          </div>
          <div>
            <dt className="text-footnote text-ink-2">Money out</dt>
            <dd>
              <Amount value={moneyOut} kind="expense" size="body" />
            </dd>
          </div>
        </dl>
        {read.check.status === 'ok' ? (
          <div className="flex flex-col items-start gap-1">
            <Pill tone="positive" icon={<CheckCircle size={12} weight="fill" />}>
              Balance checks out
            </Pill>
            <p className="text-footnote text-ink-2">Every entry moves the running balance by its amount, so none were missed.</p>
          </div>
        ) : read.check.status === 'mismatch' ? (
          <div className="flex flex-col items-start gap-1">
            <Pill tone="warning" icon={<Warning size={12} weight="fill" />}>
              Balance doesn’t match
            </Pill>
            <p className="text-footnote text-ink-2">
              The running balance doesn’t follow the entries in {plural(read.check.breaks, 'place')}, so a row may be missing or misread. Compare with the statement as you check the rows.
            </p>
          </div>
        ) : null}
        {notes.map((n) => (
          <p key={n} className="text-footnote text-ink-2">
            {n}
          </p>
        ))}
      </Block>
    </Section>
  );
}

export function ImportWizard() {
  const nav = useNavigate();
  const accounts = useAccounts().filter((a) => !a.archived);
  const categories = useCategories();
  const profile = useProfile();

  const [step, setStep] = useState<Step>(1);
  const [preset, setPreset] = useState<CsvPresetId>('bank_generic');
  const [rawCsv, setRawCsv] = useState<string>('');
  const [fileName, setFileName] = useState<string | null>(null);
  const [defaultAccountId, setDefaultAccountId] = useState<string>(() => profile?.settings.default_account_id ?? accounts[0]?.id ?? '');
  const [mappingOverrides, setMappingOverrides] = useState<Partial<CsvColumnMapping>>({});
  const [items, setItems] = useState<ImportPreviewItem[]>([]);
  const [result, setResult] = useState<ImportResult | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [pdfFile, setPdfFile] = useState<File | null>(null);
  const [pdf, setPdf] = useState<PdfState | null>(null);
  const [password, setPassword] = useState('');
  const [accountNote, setAccountNote] = useState<string | null>(null);
  const pdfRun = useRef<AbortController | null>(null);

  // Leaving the screen stops a PDF that is still being read.
  useEffect(() => () => pdfRun.current?.abort(), []);

  const headers = useMemo(() => {
    const table = parseCsvTable(rawCsv);
    if (table.length === 0) return [];
    for (let i = 0; i < Math.min(table.length, 10); i++) {
      const r = table[i];
      if (
        r.length >= 3 &&
        r.some((c) => /\b(?:date|time)\b/i.test(c)) &&
        r.some((c) => /\b(?:amount|inr|cost|debit|credit|withdrawal|deposit)\b/i.test(c))
      ) {
        return r.map((h) => h.trim());
      }
    }
    return table[0].map((h) => h.trim());
  }, [rawCsv]);

  const resolvedMapping = useMemo(() => resolveColumnMapping(headers, preset, mappingOverrides), [headers, preset, mappingOverrides]);
  const catMap = useMemo(() => new Map(categories.map((c) => [c.id, c.name])), [categories]);
  const colOptions = useMemo(() => [{ value: '', label: 'Not used' }, ...headers.map((h) => ({ value: h, label: h }))], [headers]);

  const selectedCount = useMemo(() => items.filter((i) => i.selected).length, [items]);
  const duplicateCount = useMemo(() => items.filter((i) => i.duplicate).length, [items]);
  const ruleMatchCount = useMemo(() => items.filter((i) => i.matchedRuleIds.length > 0).length, [items]);

  const goTo = (next: Step) => {
    setStep(next);
    window.scrollTo({ top: 0 });
  };

  const clearPdf = () => {
    pdfRun.current?.abort();
    pdfRun.current = null;
    setPdfFile(null);
    setPdf(null);
    setPassword('');
    setAccountNote(null);
  };

  const readPdf = async (file: File, pass?: string) => {
    pdfRun.current?.abort();
    const run = new AbortController();
    pdfRun.current = run;
    setPdf({ status: 'reading', page: 0, total: 0 });
    try {
      const read = await readStatementPdf(file, {
        password: pass,
        signal: run.signal,
        onPage: (page, total) => {
          if (pdfRun.current === run) setPdf({ status: 'reading', page, total });
        },
      });
      if (pdfRun.current !== run) return;
      setPassword('');
      if (!read.rows.length) {
        haptic('warning');
        setPdf({ status: 'failed', problem: read.hasText ? 'none' : 'scan' });
        return;
      }
      setPdf({ status: 'ready', read });
      setRawCsv(statementCsv(read.rows));
      setPreset('bank_generic');
      setMappingOverrides({ payee: 'Payee' });
      const match = matchAccount(accounts, read.hints);
      const seen = describeHints(read.hints);
      if (match) setDefaultAccountId(match.id);
      setAccountNote(
        match ? `Picked from the statement${seen ? `: ${seen}` : ''}.` : seen ? `From the statement: ${seen}. Pick the account it belongs to.` : null,
      );
    } catch (err) {
      if (pdfRun.current !== run || (err instanceof DOMException && err.name === 'AbortError')) return;
      const problem = err instanceof PdfStatementError ? err.problem : 'unreadable';
      if (problem === 'password' || problem === 'wrong-password') {
        if (problem === 'wrong-password') haptic('warning');
        setPdf({ status: 'locked', wrong: problem === 'wrong-password' });
      } else {
        haptic('warning');
        setPdf({ status: 'failed', problem });
      }
    }
  };

  const handleFileUpload = (file: File | undefined) => {
    if (!file) return;
    setFileName(file.name);
    if (isPdfFile(file)) {
      clearPdf();
      setPdfFile(file);
      setRawCsv('');
      void readPdf(file);
      return;
    }
    clearPdf();
    const reader = new FileReader();
    reader.onload = () => {
      const content = typeof reader.result === 'string' ? reader.result : '';
      setRawCsv(content);
      const table = parseCsvTable(content);
      if (table.length > 0) {
        setPreset(detectCsvPreset(table[0]));
        setMappingOverrides({});
      }
    };
    reader.onerror = () => toast('Could not read that file. Try another one or paste the rows.', { tone: 'error' });
    reader.readAsText(file);
  };

  const handleLoadSample = () => {
    clearPdf();
    setFileName('sample-bank-statement.csv');
    setRawCsv(SAMPLE_CSV);
    setPreset('bank_generic');
    setMappingOverrides({});
  };

  const goToPreview = () => {
    const preview = prepareCsvImportPreview(rawCsv, {
      preset,
      mapping: resolvedMapping,
      defaultAccountId: (defaultAccountId || null) as UUID | null,
    });
    setItems(preview.items);
    setResult(null);
    goTo(3);
  };

  const toggleItem = (idx: number) => {
    haptic();
    setItems((prev) => prev.map((it, i) => (i === idx ? { ...it, selected: !it.selected } : it)));
  };

  const handleConfirmImport = () => {
    setErrorMsg(null);
    try {
      const { created, undo } = commitCsvImport(items, preset, pdfFile ? 'pdf' : 'csv');
      haptic('success');
      setResult({ count: created.length, undone: false });
      toast(`Added ${plural(created.length, 'entry', 'entries')} to your review inbox`, {
        action: {
          label: 'Undo',
          run: () => {
            undo();
            setResult((r) => (r ? { ...r, undone: true } : r));
          },
        },
      });
    } catch (err) {
      haptic('warning');
      setErrorMsg(err instanceof Error ? err.message : 'Could not add the entries. Try again.');
    }
  };

  const presetKeys = Object.keys(CSV_PRESETS) as Array<Exclude<CsvPresetId, 'custom'>>;
  const isPdf = pdfFile !== null;
  const pdfReady = pdf?.status === 'ready' ? pdf.read : null;
  const canContinue = isPdf ? pdfReady !== null : rawCsv.trim().length > 0;

  return (
    <Screen title="Import" subtitle="Bring in a bank statement, PDF or CSV, or another app's export" back="Settings" backTo="/settings">
      <p className="mb-4 px-1 text-footnote text-ink-2" aria-live="polite">
        <span className="num">Step {step} of 4</span> · {(isPdf ? PDF_STEP_LABELS : STEP_LABELS)[step - 1]}
      </p>

      {step === 1 && (
        <>
          <Section title="File" footer="The file is read on this device and never uploaded. Nothing is added until the last step.">
            <Block>
              <div className="flex flex-wrap items-center gap-2">
                <FilePicker label={fileName ?? 'Choose a PDF or CSV'} accept=".pdf,.csv,application/pdf,text/csv,text/plain" onFile={handleFileUpload} />
                {isPdf ? null : (
                  <Button size="sm" variant="plain" onClick={handleLoadSample}>
                    Try a sample
                  </Button>
                )}
              </div>
              {isPdf ? null : (
                <TextArea label="Or paste the rows" rows={5} value={rawCsv} onChange={(e) => setRawCsv(e.target.value)} placeholder="Date,Narration,Debit,Credit" spellCheck={false} autoCapitalize="none" />
              )}
            </Block>
          </Section>

          {isPdf && pdf ? (
            <PdfStatus
              state={pdf}
              password={password}
              onPassword={setPassword}
              onOpen={() => {
                if (pdfFile && password) void readPdf(pdfFile, password);
              }}
            />
          ) : null}

          {isPdf ? null : (
            <Section title="Format" footer="Pick the app the file came from. A plain bank statement works with the first option.">
              <div role="radiogroup" aria-label="CSV format">
                {presetKeys.map((key) => {
                  const p = CSV_PRESETS[key];
                  return (
                    <PresetOption
                      key={p.id}
                      name={p.name}
                      description={p.description}
                      selected={preset === p.id}
                      onSelect={() => {
                        setPreset(p.id);
                        setMappingOverrides({});
                      }}
                    />
                  );
                })}
              </div>
            </Section>
          )}

          <div className="section-gap">
            <Button variant="primary" size="lg" block disabled={!canContinue} onClick={() => goTo(2)}>
              {isPdf ? 'Next: choose the account' : 'Next: match columns'}
            </Button>
          </div>
        </>
      )}

      {step === 2 && (
        <>
          <Section title="Account" footer={isPdf ? (accountNote ?? 'Every entry from the statement goes to this account.') : 'Rows without an account of their own go here.'}>
            <Block>
              {accounts.length === 0 ? (
                <p className="text-subhead text-ink-2">Add an account first, then come back to import.</p>
              ) : (
                <SelectField label="Add rows to" value={defaultAccountId} onChange={(e) => setDefaultAccountId(e.target.value)} options={accounts.map((a) => ({ value: a.id, label: a.name }))} />
              )}
            </Block>
          </Section>

          {isPdf ? null : (
            <Section title="Columns" footer="Check how your file's headings map to Money Follows. Most files need no changes.">
              <Block>
                <div className="grid grid-cols-[repeat(auto-fit,minmax(11rem,1fr))] gap-3">
                  {COLUMN_FIELDS.map(({ key, label }) => (
                    <SelectField
                      key={key}
                      label={label}
                      value={resolvedMapping[key] ?? ''}
                      onChange={(e) => setMappingOverrides((m) => ({ ...m, [key]: e.target.value || undefined }))}
                      options={colOptions}
                    />
                  ))}
                </div>
              </Block>
            </Section>
          )}

          <div className="section-gap flex gap-2">
            <Button variant="gray" size="lg" onClick={() => goTo(1)}>
              Back
            </Button>
            <Button variant="primary" size="lg" className="flex-1" onClick={goToPreview}>
              Next: check the rows
            </Button>
          </div>
        </>
      )}

      {step === 3 && (
        <>
          {items.length === 0 ? (
            <Empty
              title="No rows found"
              body={isPdf ? 'Every entry from the statement was left out. Go back and choose the file again.' : 'Check that Date and an amount, debit or credit column are matched in the last step.'}
              action={
                <Button variant="tinted" onClick={() => goTo(isPdf ? 1 : 2)}>
                  {isPdf ? 'Back to the file' : 'Back to columns'}
                </Button>
              }
            />
          ) : (
            <>
              <p className="mb-3 px-1 text-subhead text-ink-2" aria-live="polite">
                <span className="font-semibold text-ink num">{selectedCount}</span> of {items.length} will be added.
                {duplicateCount > 0 ? ` ${plural(duplicateCount, 'row')} look like entries you already have and start unchecked.` : ''}
                {ruleMatchCount > 0 ? ` Your rules sorted ${ruleMatchCount}.` : ''}
              </p>
              <Section footer="Tap a row to include or leave it out.">
                <ul>
                  {items.map((item, idx) => (
                    <PreviewRow
                      key={`${item.row.dedupeKey}-${item.row.rowIndex}`}
                      item={item}
                      category={item.categoryId ? (catMap.get(item.categoryId) ?? 'Categorised') : 'Uncategorised'}
                      onToggle={() => toggleItem(idx)}
                    />
                  ))}
                </ul>
              </Section>
              <div className="section-gap flex gap-2">
                <Button variant="gray" size="lg" onClick={() => goTo(2)}>
                  Back
                </Button>
                <Button variant="primary" size="lg" className="flex-1" disabled={selectedCount === 0} onClick={() => goTo(4)}>
                  Continue with {selectedCount}
                </Button>
              </div>
            </>
          )}
        </>
      )}

      {step === 4 &&
        (result === null ? (
          <>
            <Section
              title="Ready"
              footer="They land in your review inbox marked for review, so you can check each one. You can undo right after."
            >
              <Block>
                <p className="text-headline font-semibold">Add {plural(selectedCount, 'entry', 'entries')} to your review inbox</p>
                {errorMsg ? (
                  <p role="alert" className="flex items-start gap-2 text-subhead font-medium text-bad">
                    <Warning size={18} weight="fill" className="mt-px shrink-0" aria-hidden />
                    {errorMsg}
                  </p>
                ) : null}
              </Block>
            </Section>
            <div className="section-gap flex gap-2">
              <Button variant="gray" size="lg" onClick={() => goTo(3)}>
                Back
              </Button>
              <Button variant="primary" size="lg" className="flex-1" disabled={selectedCount === 0} onClick={handleConfirmImport}>
                Add {selectedCount}
              </Button>
            </div>
          </>
        ) : (
          <Empty
            title={result.undone ? 'Import undone' : `Added ${plural(result.count, 'entry', 'entries')}`}
            body={result.undone ? 'Nothing from this file is in your ledger.' : 'They are in your review inbox, waiting for a look.'}
            action={
              <div className="flex flex-wrap justify-center gap-2">
                {result.undone ? null : (
                  <Button variant="primary" onClick={() => nav('/inbox')}>
                    Review in inbox
                  </Button>
                )}
                <Button
                  variant="tinted"
                  onClick={() => {
                    setResult(null);
                    setItems([]);
                    clearPdf();
                    setFileName(null);
                    setRawCsv('');
                    goTo(1);
                  }}
                >
                  Import another file
                </Button>
              </div>
            }
          />
        ))}
    </Screen>
  );
}

export default ImportWizard;
