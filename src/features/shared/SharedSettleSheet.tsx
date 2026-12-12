// Record a payment between you and someone in a shared group. Your account moves in your own
// ledger (as an adjustment: a settle-up is never spending or income); the other person's app writes
// their side. A part payment leaves the rest open.

import { useState } from 'react';
import { ArrowRight } from '@phosphor-icons/react';
import { parseAmount } from '@core/money.ts';
import type { SharedGroup } from '@core/shared.ts';
import type { LocalDate, Minor } from '@core/types.ts';
import { useAccounts, useTimeZone, useToday } from '@/data/hooks';
import { haptic } from '@/lib/haptics';
import { useMoneyText } from '@/ui/Amount';
import { Button } from '@/ui/Button';
import { InlineInput, PickerInput } from '@/ui/Controls';
import { FieldRow, Row, Section } from '@/ui/List';
import { Sheet, SheetButton } from '@/ui/Sheet';
import { toast } from '@/ui/Toast';
import { AccountPicker } from '../accounts/AccountPicker';
import { minorToText } from '../accounts/Form';
import { settlementDefaults } from '../people/data';
import { deleteSharedSettlement, nameIn, saveSharedSettlement, useSharedPeople, useSharedSnapshot } from './data';
import { SharedAvatar, instantOn } from './parts';

export interface SettleTarget {
  from: string;
  to: string;
  amount: Minor;
}

export function SharedSettleSheet({ open, onClose, group, target, onSettled }: { open: boolean; onClose: () => void; group: SharedGroup; target: SettleTarget | null; onSettled?: () => void }) {
  const snap = useSharedSnapshot();
  const people = useSharedPeople();
  const me = snap.me;
  const tz = useTimeZone();
  const today = useToday();
  const money = useMoneyText();
  const accounts = useAccounts({ archived: true });
  const [amountText, setAmountText] = useState('');
  const [account, setAccount] = useState<string | null>(null);
  const [date, setDate] = useState<LocalDate>(today);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);
  const [seen, setSeen] = useState(open);
  if (open !== seen) {
    setSeen(open);
    if (open && target) {
      setAmountText(minorToText(target.amount, 'INR'));
      setAccount(settlementDefaults('upi').account_id);
      setDate(today);
      setNote('');
      setBusy(false);
      setError(null);
    }
  }

  const paying = target?.from === me;
  const amount = parseAmount(amountText, 'INR');
  const valid = amount !== null && amount > 0;
  const other = target ? (paying ? target.to : target.from) : '';
  const accountName = accounts.find((a) => a.id === account)?.name ?? 'No account';

  const save = async () => {
    if (!target) return;
    if (!valid || amount === null) {
      haptic('warning');
      return setError('Enter the amount.');
    }
    setBusy(true);
    const r = await saveSharedSettlement({ group_id: group.id, from_user: target.from, to_user: target.to, amount, occurred_at: instantOn(date, today, tz), note, account_id: account });
    setBusy(false);
    if (!r.ok) {
      haptic('warning');
      return setError(r.message);
    }
    haptic('success');
    const id = r.value;
    toast(paying ? `You paid ${nameIn(people, me, other)} ${money(amount)}` : `${nameIn(people, me, other)} paid you ${money(amount)}`, {
      action: {
        label: 'Undo',
        run: () => {
          deleteSharedSettlement(id).then((u) => !u.ok && toast(u.message, { tone: 'error' }));
        },
      },
    });
    onClose();
    onSettled?.();
  };

  return (
    <Sheet
      open={open}
      onClose={onClose}
      size="large"
      title="Settle up"
      leading={<SheetButton onClick={onClose}>Cancel</SheetButton>}
    >
      {target ? (
        <form
          className="space-y-5 px-4 pt-2 pb-6"
          onSubmit={(e) => {
            e.preventDefault();
            save();
          }}
        >
          <div className="flex items-center justify-center gap-3 pt-1" aria-label={`${nameIn(people, me, target.from)} pays ${target.to === me ? 'you' : nameIn(people, me, target.to)}`}>
            <span className="flex flex-col items-center gap-1">
              <SharedAvatar userId={target.from} me={me} people={people} size={44} />
              <span className="text-footnote text-ink-2">{nameIn(people, me, target.from)}</span>
            </span>
            <ArrowRight size={18} weight="bold" className="mb-5 text-ink-3" aria-hidden />
            <span className="flex flex-col items-center gap-1">
              <SharedAvatar userId={target.to} me={me} people={people} size={44} />
              <span className="text-footnote text-ink-2">{nameIn(people, me, target.to)}</span>
            </span>
          </div>

          <div className="card px-4 py-5 text-center">
            <label className="block text-subhead text-ink-2" htmlFor="shared-settle-amount">
              Amount
            </label>
            <div className="mt-1 flex items-center justify-center gap-1">
              <span className="num-display text-title1 text-ink-2" aria-hidden>
                ₹
              </span>
              <input
                id="shared-settle-amount"
                value={amountText}
                onChange={(e) => {
                  setAmountText(e.target.value);
                  setError(null);
                }}
                inputMode="decimal"
                autoComplete="off"
                enterKeyHint="done"
                placeholder="0"
                aria-invalid={!!error}
                className="num-display w-[7ch] min-w-0 bg-transparent text-center text-[2.4rem] outline-none placeholder:text-ink-3"
              />
            </div>
            {amount !== null && amount > 0 && amount < target.amount ? <p className="mt-1 text-footnote text-ink-2">Part payment. {money(target.amount - amount)} stays open.</p> : null}
          </div>

          <Section footer={`Only you see which account. ${group.name} only sees the payment.`}>
            <Row title={paying ? 'Paid from' : 'Received in'} detail={accountName} onClick={() => setPicking(true)} chevron />
            <FieldRow label="Date">
              <PickerInput type="date" value={date} max={today} onChange={(e) => e.target.value && setDate(e.target.value)} aria-label="Date" />
            </FieldRow>
            <FieldRow label="Note">
              <InlineInput value={note} onChange={(e) => setNote(e.target.value)} placeholder="Optional" maxLength={200} enterKeyHint="done" aria-label="Note" />
            </FieldRow>
          </Section>

          {error ? (
            <p role="alert" className="px-1 text-subhead font-medium text-bad">
              {error}
            </p>
          ) : null}
          <button type="submit" hidden />
          <Button size="lg" block disabled={busy} onClick={save}>
            {busy ? 'Saving' : 'Record payment'}
          </Button>
        </form>
      ) : null}
      <AccountPicker open={picking} onClose={() => setPicking(false)} value={account} onChange={setAccount} title={paying ? 'Paid from' : 'Received in'} noneLabel="No account" />
    </Sheet>
  );
}
