// Add or change an expense in a shared group: how much, what for, who paid, and how it is split
// (equally between some of the group, or exact amounts). Your category and, when you paid, your
// account stay in your own ledger; the group only gets the category's name as a hint for the
// others. Whoever added an expense is the one who changes it; everyone else sees it read-only.

import { useMemo, useState } from 'react';
import { Check, Trash } from '@phosphor-icons/react';
import { fmtDateLong } from '@core/format.ts';
import { localDateOf } from '@core/dates.ts';
import { parseAmount } from '@core/money.ts';
import { equalSplit, managedId, sharedExpenseProblem, type SharedExpense, type SharedGroup, type SharedSplit } from '@core/shared.ts';
import type { LocalDate, Minor } from '@core/types.ts';
import { useAccounts, useCategoryMap, useTable, useTimeZone, useToday } from '@/data/hooks';
import { useDB } from '@/data/store';
import { haptic } from '@/lib/haptics';
import { useGo } from '@/lib/nav';
import { Amount, useMoneyText } from '@/ui/Amount';
import { Button } from '@/ui/Button';
import { InlineInput, PickerInput, Segmented } from '@/ui/Controls';
import { FieldRow, Row, Section } from '@/ui/List';
import { ActionSheet, Sheet, SheetButton } from '@/ui/Sheet';
import { toast } from '@/ui/Toast';
import { AccountPicker } from '../accounts/AccountPicker';
import { NativeSelect, minorToText } from '../accounts/Form';
import { settlementDefaults } from '../people/data';
import { CategorySheet } from '../quickadd/CategoryPicker';
import { deleteSharedExpense, nameIn, saveSharedExpense, useSharedPeople, useSharedSnapshot } from './data';
import { SharedAvatar, instantOn } from './parts';

type Mode = 'equal' | 'exact';

interface Draft {
  amountText: string;
  description: string;
  paidBy: string;
  accountId: string | null;
  categoryId: string | null;
  date: LocalDate;
  note: string;
  mode: Mode;
  /** Equal split: who shares it. */
  included: string[];
  /** Exact split: each person's part as typed. */
  exact: Record<string, string>;
}

const PROBLEM: Record<string, string> = {
  'no-amount': 'Enter the amount.',
  'too-large': 'That amount is too large.',
  'no-description': 'Say what it was for.',
  'no-people': 'Pick who shares it.',
  negative: 'Each part has to be zero or more.',
};

export function SharedExpenseSheet({
  open,
  onClose,
  group,
  members,
  expense,
}: {
  open: boolean;
  onClose: () => void;
  group: SharedGroup;
  /** Current members (account ids). */
  members: string[];
  /** The expense to change or look at; none to add one. Keep it set while the sheet closes. */
  expense?: SharedExpense | null;
}) {
  const me = useSharedSnapshot().me;
  const canEdit = !expense || expense.created_by === me;
  if (!canEdit && expense) {
    return (
      <Sheet open={open} onClose={onClose} size="large" title="Expense" leading={<SheetButton onClick={onClose}>Close</SheetButton>}>
        <ExpenseView expense={expense} onClose={onClose} />
      </Sheet>
    );
  }
  return <ExpenseForm open={open} onClose={onClose} group={group} members={members} expense={expense ?? null} />;
}

function ExpenseForm({ open, onClose, group, members, expense }: { open: boolean; onClose: () => void; group: SharedGroup; members: string[]; expense: SharedExpense | null }) {
  const snap = useSharedSnapshot();
  const people = useSharedPeople();
  const me = snap.me;
  const tz = useTimeZone();
  const today = useToday();
  const money = useMoneyText();
  const cats = useCategoryMap();
  const accounts = useAccounts({ archived: true });

  // Everyone who can be in it: the group now, plus anyone already in this expense.
  const everyone = useMemo(() => {
    const ids = [...members];
    for (const id of [...(expense?.splits.map((s) => s.user_id) ?? []), ...(expense ? [expense.paid_by] : [])]) if (!ids.includes(id)) ids.push(id);
    return ids.sort((a, b) => Number(b === me) - Number(a === me));
  }, [members, expense, me]);

  const load = (): Draft => {
    if (!expense) {
      return { amountText: '', description: '', paidBy: me, accountId: settlementDefaults('upi').account_id, categoryId: null, date: today, note: '', mode: 'equal', included: [...everyone], exact: {} };
    }
    const mine = useDB.getState().rows.transactions[managedId(expense.id, me, 'expense')];
    const amounts = expense.splits.map((s) => s.amount);
    const equal = amounts.length > 0 && Math.max(...amounts) - Math.min(...amounts) <= 1;
    return {
      amountText: minorToText(expense.amount, 'INR'),
      description: expense.description,
      paidBy: expense.paid_by,
      accountId: expense.paid_by === me ? (mine?.account_id ?? expense.payer_account_id ?? null) : settlementDefaults('upi').account_id,
      categoryId: mine?.category_id ?? null,
      date: localDateOf(expense.occurred_at, tz),
      note: expense.note ?? '',
      mode: equal ? 'equal' : 'exact',
      included: expense.splits.map((s) => s.user_id),
      exact: Object.fromEntries(expense.splits.map((s) => [s.user_id, minorToText(s.amount, 'INR')])),
    };
  };
  const [draft, setDraft] = useState<Draft>(load);
  const [seen, setSeen] = useState(open);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [picking, setPicking] = useState<'category' | 'account' | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  // A fresh form each time it opens.
  if (open !== seen) {
    setSeen(open);
    if (open) {
      setDraft(load());
      setError(null);
      setBusy(false);
    }
  }
  const set = (patch: Partial<Draft>) => {
    setDraft((d) => ({ ...d, ...patch }));
    setError(null);
  };

  const amount = parseAmount(draft.amountText, 'INR') ?? 0;
  const splits: SharedSplit[] = useMemo(() => {
    if (draft.mode === 'equal') return equalSplit(Math.max(0, amount), everyone.filter((id) => draft.included.includes(id)));
    return everyone.map((id) => {
      const text = draft.exact[id]?.trim() ?? '';
      return { user_id: id, amount: text ? (parseAmount(text, 'INR') ?? -1) : 0 };
    });
  }, [draft.mode, draft.included, draft.exact, amount, everyone]);
  const assigned = splits.reduce((n, s) => n + Math.max(0, s.amount), 0);
  const left = amount - assigned;
  const category = draft.categoryId ? cats.get(draft.categoryId) : undefined;
  const accountName = accounts.find((a) => a.id === draft.accountId)?.name ?? 'No account';
  const shareOf = (id: string) => splits.find((s) => s.user_id === id)?.amount ?? 0;

  const save = async () => {
    const problem = sharedExpenseProblem({ amount, description: draft.description, splits });
    if (problem) {
      haptic('warning');
      return setError(problem === 'mismatch' ? (left > 0 ? `${money(left)} is still to split.` : `The parts are ${money(-left)} more than the amount.`) : PROBLEM[problem]);
    }
    setBusy(true);
    const keepTime = expense && localDateOf(expense.occurred_at, tz) === draft.date;
    const r = await saveSharedExpense({
      id: expense?.id,
      group_id: group.id,
      paid_by: draft.paidBy,
      amount,
      description: draft.description,
      splits,
      occurred_at: keepTime ? expense.occurred_at : instantOn(draft.date, today, tz),
      note: draft.note,
      category: category ? { id: category.id, name: category.name } : null,
      account_id: draft.paidBy === me ? draft.accountId : null,
    });
    setBusy(false);
    if (!r.ok) {
      haptic('warning');
      return setError(r.message);
    }
    haptic('success');
    const name = draft.description.trim();
    if (expense) toast(`Saved ${name}`);
    else {
      const id = r.value;
      toast(`Added ${name} to ${group.name}`, {
        action: {
          label: 'Undo',
          run: () => {
            deleteSharedExpense(id).then((u) => !u.ok && toast(u.message, { tone: 'error' }));
          },
        },
      });
    }
    onClose();
  };

  const doDelete = async () => {
    if (!expense) return;
    setBusy(true);
    const r = await deleteSharedExpense(expense.id);
    setBusy(false);
    if (!r.ok) return setError(r.message);
    haptic('warning');
    onClose();
    toast(`Deleted ${expense.description}`, {
      action: {
        label: 'Undo',
        run: () => {
          deleteSharedExpense(expense.id, true).then((u) => !u.ok && toast(u.message, { tone: 'error' }));
        },
      },
    });
  };

  return (
    <Sheet
      open={open}
      onClose={onClose}
      size="large"
      title={expense ? 'Edit expense' : 'Add expense'}
      leading={<SheetButton onClick={onClose}>Cancel</SheetButton>}
      trailing={
        <SheetButton strong disabled={busy} onClick={save}>
          {busy ? 'Saving' : expense ? 'Save' : 'Add'}
        </SheetButton>
      }
    >
    <form
      className="space-y-5 px-4 pt-2 pb-6"
      onSubmit={(e) => {
        e.preventDefault();
        save();
      }}
    >

      <div className="card px-4 py-5 text-center">
        <label className="block text-subhead text-ink-2" htmlFor="shared-amount">
          Amount
        </label>
        <div className="mt-1 flex items-center justify-center gap-1">
          <span className="num-display text-title1 text-ink-2" aria-hidden>
            ₹
          </span>
          <input
            id="shared-amount"
            value={draft.amountText}
            onChange={(e) => set({ amountText: e.target.value })}
            inputMode="decimal"
            autoComplete="off"
            enterKeyHint="next"
            placeholder="0"
            className="num-display w-[7ch] min-w-0 bg-transparent text-center text-[2.4rem] outline-none placeholder:text-ink-3"
          />
        </div>
      </div>

      <Section>
        <FieldRow label="For">
          <InlineInput value={draft.description} maxLength={80} onChange={(e) => set({ description: e.target.value })} placeholder="Dinner, cab, groceries" autoComplete="off" autoCapitalize="sentences" enterKeyHint="done" aria-label="What it was for" />
        </FieldRow>
        <FieldRow label="Paid by">
          <NativeSelect value={draft.paidBy} onChange={(e) => set({ paidBy: e.target.value })} aria-label="Paid by">
            {everyone.map((id) => (
              <option key={id} value={id}>
                {nameIn(people, me, id)}
              </option>
            ))}
          </NativeSelect>
        </FieldRow>
        {draft.paidBy === me ? <Row title="Paid from" detail={accountName} onClick={() => setPicking('account')} chevron /> : null}
        <Row title="Your category" detail={category?.name ?? 'Choose'} onClick={() => setPicking('category')} chevron />
        <FieldRow label="Date">
          <PickerInput type="date" value={draft.date} max={today} onChange={(e) => e.target.value && set({ date: e.target.value })} aria-label="Date" />
        </FieldRow>
      </Section>

      <div>
        <div className="mb-2 flex items-center justify-between gap-3 px-4">
          <p className="eyebrow">Split</p>
        </div>
        <Segmented<Mode>
          label="How to split"
          value={draft.mode}
          onChange={(mode) => {
            // Switching to exact starts from the equal parts, so only the differences need typing.
            if (mode === 'exact' && !Object.keys(draft.exact).length) set({ mode, exact: Object.fromEntries(splits.map((s) => [s.user_id, minorToText(s.amount, 'INR')])) });
            else set({ mode });
          }}
          options={[
            { value: 'equal', label: 'Equally' },
            { value: 'exact', label: 'Exact amounts' },
          ]}
        />
        <div className="card-flat mt-3 overflow-hidden">
          {everyone.map((id) => {
            const name = nameIn(people, me, id);
            if (draft.mode === 'equal') {
              const on = draft.included.includes(id);
              return (
                <button
                  key={id}
                  type="button"
                  role="checkbox"
                  aria-checked={on}
                  onClick={() => {
                    haptic();
                    set({ included: on ? draft.included.filter((x) => x !== id) : [...draft.included, id] });
                  }}
                  className="row flex min-h-14 w-full items-center gap-3 pr-4 pl-4 text-left hover:bg-press/60 active:bg-press"
                >
                  <SharedAvatar userId={id} me={me} people={people} size={32} />
                  <span className="flex min-w-0 flex-1 items-center gap-3 self-stretch py-2 [.row:not(:last-child)_&]:shadow-[inset_0_-0.5px_0_0_var(--color-hairline)]">
                    <span className={`min-w-0 flex-1 truncate text-body ${on ? '' : 'text-ink-2'}`}>{name}</span>
                    {on && amount > 0 ? <Amount value={shareOf(id)} kind="neutral" size="body" className="text-ink-2" /> : null}
                    <span className={`grid size-6 shrink-0 place-items-center rounded-full ${on ? 'bg-tint-fill text-on-tint' : 'shadow-[inset_0_0_0_1.5px_var(--color-line-strong)]'}`} aria-hidden>
                      {on ? <Check size={14} weight="bold" /> : null}
                    </span>
                  </span>
                </button>
              );
            }
            return (
              <label key={id} className="row flex min-h-14 items-center gap-3 pr-4 pl-4">
                <SharedAvatar userId={id} me={me} people={people} size={32} />
                <span className="flex min-w-0 flex-1 items-center gap-3 self-stretch py-2 [.row:not(:last-child)_&]:shadow-[inset_0_-0.5px_0_0_var(--color-hairline)]">
                  <span className="min-w-0 flex-1 truncate text-body">{name}</span>
                  <span className="flex items-center gap-1 text-body text-ink-2">
                    <span aria-hidden>₹</span>
                    <input
                      value={draft.exact[id] ?? ''}
                      onChange={(e) => set({ exact: { ...draft.exact, [id]: e.target.value } })}
                      inputMode="decimal"
                      autoComplete="off"
                      placeholder="0"
                      aria-label={`${name}'s part`}
                      className="num-money h-9 w-[8ch] rounded-[10px] bg-surface-2 px-2.5 text-right text-body text-ink outline-none placeholder:text-ink-3 focus:shadow-[inset_0_0_0_1.5px_var(--color-tint)]"
                    />
                  </span>
                </span>
              </label>
            );
          })}
        </div>
        <p className="mt-2 px-4 text-footnote text-ink-2" aria-live="polite">
          {amount <= 0 ? (
            'Enter the amount to see each part.'
          ) : draft.mode === 'equal' ? (
            draft.included.length ? `Split between ${draft.included.length === 1 ? 'one person' : `${draft.included.length} people`}.` : 'Pick who shares it.'
          ) : left === 0 ? (
            <span className="inline-flex items-center gap-1 font-medium text-good">
              <Check size={13} weight="bold" aria-hidden /> Adds up to the amount
            </span>
          ) : left > 0 ? (
            <>
              <Amount value={left} size="inherit" kind="neutral" tone={false} className="font-medium text-ink" /> still to split
            </>
          ) : (
            <>
              <Amount value={-left} size="inherit" kind="neutral" tone={false} className="font-medium text-warn" /> more than the amount
            </>
          )}
        </p>
      </div>

      <Section>
        <FieldRow label="Note">
          <InlineInput value={draft.note} maxLength={500} onChange={(e) => set({ note: e.target.value })} placeholder="Optional" enterKeyHint="done" aria-label="Note" />
        </FieldRow>
      </Section>

      {error ? (
        <p role="alert" className="px-1 text-subhead font-medium text-bad">
          {error}
        </p>
      ) : null}
      <button type="submit" hidden />

      {expense ? (
        <Button variant="destructive" block icon={<Trash size={18} aria-hidden />} disabled={busy} onClick={() => setConfirmDelete(true)}>
          Delete expense
        </Button>
      ) : (
        <p className="px-2 text-center text-footnote text-ink-2">Everyone in {group.name} sees it, and their share lands in their own spending.</p>
      )}

      <CategorySheet
        open={picking === 'category'}
        onClose={() => setPicking(null)}
        kind="expense"
        value={draft.categoryId}
        title="Your category"
        onPick={(id) => {
          set({ categoryId: id });
          setPicking(null);
        }}
      />
      <AccountPicker open={picking === 'account'} onClose={() => setPicking(null)} value={draft.accountId} onChange={(id) => set({ accountId: id })} title="Paid from" noneLabel="No account" />
      <ActionSheet
        open={confirmDelete}
        onClose={() => setConfirmDelete(false)}
        title={expense ? `Delete ${expense.description}?` : undefined}
        message="It goes for everyone in the group. You can undo this right after."
        actions={[{ label: 'Delete expense', tone: 'destructive', onSelect: doDelete }]}
      />
    </form>
    </Sheet>
  );
}

function ExpenseView({ expense, onClose }: { expense: SharedExpense; onClose: () => void }) {
  const snap = useSharedSnapshot();
  const people = useSharedPeople();
  const me = snap.me;
  const tz = useTimeZone();
  const go = useGo();
  const rows = useTable('transactions');
  const rowId = managedId(expense.id, me, 'expense');
  const mine = rows[rowId];
  const myPart = expense.splits.find((s) => s.user_id === me)?.amount ?? 0;
  return (
    <div className="space-y-5 px-4 pt-2 pb-6">
      <div className="card px-5 py-5">
        <p className="text-headline font-semibold">{expense.description}</p>
        <p className="text-footnote text-ink-2">
          {nameIn(people, me, expense.paid_by)} paid · {fmtDateLong(localDateOf(expense.occurred_at, tz))}
        </p>
        <Amount value={expense.amount} size="large" kind="neutral" className="mt-3 block" />
        {myPart > 0 ? (
          <p className="mt-1 text-subhead text-ink-2">
            Your share <Amount value={myPart} size="inherit" kind="neutral" tone={false} className="font-medium text-ink" />
          </p>
        ) : (
          <p className="mt-1 text-subhead text-ink-2">You are not in this one.</p>
        )}
      </div>
      <Section title="Split">
        {expense.splits.map((s) => (
          <div key={s.user_id} className="row flex min-h-14 items-center gap-3 px-4">
            <SharedAvatar userId={s.user_id} me={me} people={people} size={32} />
            <span className="flex min-w-0 flex-1 items-center gap-3 self-stretch py-2 [.row:not(:last-child)_&]:shadow-[inset_0_-0.5px_0_0_var(--color-hairline)]">
              <span className="min-w-0 flex-1 truncate text-body">{nameIn(people, me, s.user_id)}</span>
              <Amount value={s.amount as Minor} kind="neutral" size="body" />
            </span>
          </div>
        ))}
      </Section>
      {expense.note ? <p className="px-4 text-subhead text-ink-2">{expense.note}</p> : null}
      {mine && !mine.deleted_at ? (
        <Section footer="Your category and account for it are yours to change there.">
          <Row
            title="In your ledger"
            onClick={() => {
              onClose();
              go(`/txn/${rowId}`);
            }}
            chevron
          />
        </Section>
      ) : null}
      <p className="px-2 text-center text-footnote text-ink-2">Added by {nameIn(people, me, expense.created_by)}. Only {expense.created_by === me ? 'you' : 'they'} can change or delete it.</p>
    </div>
  );
}
