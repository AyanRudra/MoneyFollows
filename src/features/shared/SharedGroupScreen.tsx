// A shared group: what was spent together, where you stand, the fewest payments that settle it,
// everyone's balance, and every expense and settle-up. Everyone in the group sees the same screen
// from their own account; whoever added an expense or a payment is the one who changes it.

import { useMemo, useState } from 'react';
import { useParams } from 'react-router';
import { Check, HandCoins, PencilSimple, Plus, Receipt } from '@phosphor-icons/react';
import { fmtRelativeDay, plural } from '@core/format.ts';
import { localDateOf } from '@core/dates.ts';
import type { Transfer } from '@core/simplify.ts';
import type { SharedExpense, SharedGroup, SharedSettlement } from '@core/shared.ts';
import { useBaseCurrency, useCategoryMap, useTable, useTimeZone, useToday } from '@/data/hooks';
import { spokenAmountText } from '@/features/settings/privacy';
import { haptic } from '@/lib/haptics';
import { usePrefs } from '@/lib/prefs';
import { Amount, useMoneyText } from '@/ui/Amount';
import { Button, IconButton } from '@/ui/Button';
import { CategoryIcon } from '@/ui/CategoryIcon';
import { Section } from '@/ui/List';
import { CollapseBox, DrawCheck } from '@/ui/Motion';
import { Screen } from '@/ui/Screen';
import { ActionSheet } from '@/ui/Sheet';
import { toast } from '@/ui/Toast';
import { GroupPlate } from '../groups/GroupRow';
import { BalanceAmount, EmptyCard, firstName } from '../people/parts';
import { deleteSharedSettlement, myRowId, nameIn, saveSharedSettlement, useShared, useSharedGroup, useSharedGroupView, useSharedMemberMap, useSharedPeople, useSharedSnapshot } from './data';
import { SharedExpenseSheet } from './SharedExpenseSheet';
import { SharedGroupSheet } from './SharedGroupSheet';
import { SharedSettleSheet, type SettleTarget } from './SharedSettleSheet';
import { SharedAvatar, memberNames } from './parts';

export function SharedGroupScreen() {
  const { id = '' } = useParams();
  const group = useSharedGroup(id);
  const status = useShared((s) => s.status);
  const hasSnapshot = useShared((s) => !!s.snapshot);
  if (!group) {
    const loading = status === 'loading' || (status === 'idle' && !hasSnapshot);
    return (
      <Screen title="Group" large={false} back="People" backTo="/people">
        {loading ? (
          <div className="hero p-5" aria-busy="true" aria-label="Loading the group">
            <div className="skeleton h-14 w-14 rounded-full" />
            <div className="skeleton mt-5 h-4 w-28 rounded-full" />
            <div className="skeleton mt-3 h-12 w-44 rounded-[14px]" />
          </div>
        ) : status === 'offline' && !hasSnapshot ? (
          <EmptyCard title="You're offline">Shared groups load from the server. Try again when you're back online.</EmptyCard>
        ) : status === 'unavailable' ? (
          <EmptyCard title="Not set up yet">Shared groups aren't set up on the server yet.</EmptyCard>
        ) : (
          <EmptyCard title="Not found">This group isn't here any more. You may have left it, or someone took you out.</EmptyCard>
        )}
      </Screen>
    );
  }
  return <SharedGroupDetail key={group.id} group={group} />;
}

type Item = { kind: 'expense'; row: SharedExpense } | { kind: 'settlement'; row: SharedSettlement };

function SharedGroupDetail({ group }: { group: SharedGroup }) {
  const snap = useSharedSnapshot();
  const me = snap.me;
  const people = useSharedPeople();
  const members = useSharedMemberMap().get(group.id) ?? [];
  const view = useSharedGroupView(group.id);
  const tz = useTimeZone();
  const today = useToday();
  const [editing, setEditing] = useState(false);
  const [expenseOpen, setExpenseOpen] = useState(false);
  const [expense, setExpense] = useState<SharedExpense | null>(null);
  const [settleTarget, setSettleTarget] = useState<SettleTarget | null>(null);
  const [settleOpen, setSettleOpen] = useState(false);
  const [confirmOthers, setConfirmOthers] = useState<Transfer | null>(null);
  const [payment, setPayment] = useState<SharedSettlement | null>(null);
  const money = useMoneyText();

  const names = (id: string) => nameIn(people, me, id);
  const net = view.net;
  const active = view.expenses.length > 0 || view.settlements.length > 0;
  const state = net === 0 ? (view.settled ? 'Everyone is settled' : 'You are square') : net > 0 ? 'You are owed' : 'You owe';
  // Everyone in it now, plus anyone who still has a balance (an account that was deleted).
  const everyone = useMemo(() => {
    const ids = [...members];
    for (const [id, v] of view.nets) if (v !== 0 && !ids.includes(id)) ids.push(id);
    return ids.sort((a, b) => Number(b === me) - Number(a === me));
  }, [members, view.nets, me]);
  const items: Item[] = useMemo(
    () =>
      [...view.expenses.map((row): Item => ({ kind: 'expense', row })), ...view.settlements.map((row): Item => ({ kind: 'settlement', row }))].sort((a, b) =>
        b.row.occurred_at.localeCompare(a.row.occurred_at),
      ),
    [view.expenses, view.settlements],
  );

  const openExpense = (e: SharedExpense | null) => {
    setExpense(e);
    setExpenseOpen(true);
  };

  const markPaid = (t: Transfer) => {
    haptic();
    if (t.from === me || t.to === me) {
      setSettleTarget({ from: t.from, to: t.to, amount: t.amount });
      setSettleOpen(true);
    } else setConfirmOthers(t);
  };

  const recordOthers = async (t: Transfer) => {
    const r = await saveSharedSettlement({ group_id: group.id, from_user: t.from, to_user: t.to, amount: t.amount, occurred_at: new Date().toISOString(), note: null, account_id: null });
    if (!r.ok) return toast(r.message, { tone: 'error' });
    haptic('success');
    const id = r.value;
    toast(`${names(t.from)} paid ${names(t.to)} ${money(t.amount)}`, {
      action: { label: 'Undo', run: () => deleteSharedSettlement(id).then((u) => !u.ok && toast(u.message, { tone: 'error' })) },
    });
  };

  const removePayment = async (t: SharedSettlement) => {
    const r = await deleteSharedSettlement(t.id);
    if (!r.ok) return toast(r.message, { tone: 'error' });
    haptic('warning');
    toast('Payment deleted', { action: { label: 'Undo', run: () => deleteSharedSettlement(t.id, true).then((u) => !u.ok && toast(u.message, { tone: 'error' })) } });
  };

  return (
    <Screen
      title={group.name}
      large={false}
      width="wide"
      back="People"
      backTo="/people"
      trailing={
        <IconButton label={`Edit ${group.name}`} onClick={() => setEditing(true)}>
          <PencilSimple size={21} />
        </IconButton>
      }
    >
      <div className="flex flex-col gap-5 lg:grid lg:grid-cols-[minmax(0,380px)_minmax(0,1fr)] lg:items-start lg:gap-x-8">
        <div className="flex flex-col gap-4 lg:sticky lg:top-[calc(var(--nav-h)+16px)]">
          <section className="hero p-5" aria-label={group.name}>
            <div className="flex items-center gap-3">
              <GroupPlate group={group} size={56} />
              <div className="min-w-0">
                <h1 className="type-display truncate text-title2">{group.name}</h1>
                <p className="truncate text-footnote text-ink-2">Shared with {memberNames(members.filter((m) => m !== me), me, people) || 'nobody yet'}</p>
              </div>
            </div>
            <div className="mt-5">
              <p className="text-subhead font-medium text-ink-2">Spent together</p>
              <Amount value={view.spent} size="hero" kind="neutral" roll context="spent together" />
              {view.expenses.length ? (
                <p className="mt-1 text-subhead text-ink-2">
                  Your share <Amount value={view.mine} size="inherit" kind="neutral" tone={false} className="font-medium text-ink" />
                </p>
              ) : null}
            </div>
            {active ? (
              <div className="mt-4 flex items-center justify-between gap-3 border-t-[0.5px] border-hairline pt-4">
                <span className="flex items-center gap-2 text-subhead font-medium">
                  {view.settled ? <DrawCheck className="size-4 text-good" /> : null}
                  {state}
                </span>
                {net !== 0 ? <BalanceAmount balance={net} size="title" roll /> : null}
              </div>
            ) : null}
            <Button size="lg" block className="mt-5" icon={<Plus size={19} weight="bold" aria-hidden />} onClick={() => openExpense(null)}>
              Add expense
            </Button>
          </section>
        </div>

        <div>
          {!active ? (
            <EmptyCard title="No expenses yet">Add what you spend together. Everyone in the group sees it, and each person's share lands in their own spending.</EmptyCard>
          ) : (
            <>
              <section className="section-gap first:mt-0" aria-label="Settle up">
                <h3 className="eyebrow mb-2 px-4">Settle up</h3>
                {view.settled ? (
                  <div className="card-flat flex items-center gap-3 px-4 py-4">
                    <span className="grid size-9 place-items-center rounded-full bg-good-soft text-good" aria-hidden>
                      <DrawCheck className="size-5" />
                    </span>
                    <p className="text-body">Everyone is square. Nothing to pay.</p>
                  </div>
                ) : (
                  <SettlePlanList plan={view.plan} me={me} people={people} onPay={markPaid} />
                )}
              </section>

              <Section title="Everyone">
                {everyone.map((id) => {
                  const v = view.nets.get(id) ?? 0;
                  return (
                    <div key={id} className="row flex min-h-[56px] items-center gap-3 px-4">
                      <SharedAvatar userId={id} me={me} people={people} size={34} />
                      <span className="flex min-w-0 flex-1 items-center gap-3 self-stretch py-2 [.row:not(:last-child)_&]:shadow-[inset_0_-0.5px_0_0_var(--color-hairline)]">
                        <span className="min-w-0 flex-1 truncate text-body">
                          {names(id)}
                          {members.includes(id) ? null : <span className="text-footnote text-ink-2"> · left</span>}
                        </span>
                        <span className="shrink-0 text-right">
                          {v === 0 ? (
                            <span className="text-subhead text-ink-2">Settled</span>
                          ) : (
                            <>
                              <BalanceAmount balance={v} size="body" />
                              <span className="block text-footnote text-ink-2">{v > 0 ? 'gets back' : 'owes'}</span>
                            </>
                          )}
                        </span>
                      </span>
                    </div>
                  );
                })}
                <button type="button" onClick={() => setEditing(true)} className="row flex min-h-12 w-full items-center gap-2 px-4 text-left text-body font-medium text-tint hover:bg-press/60 active:bg-press">
                  <Plus size={16} weight="bold" aria-hidden />
                  Add people
                </button>
              </Section>

              <Section title="Activity" footer={`${plural(view.expenses.length, 'expense')}${view.settlements.length ? `, ${plural(view.settlements.length, 'payment')}` : ''}.`}>
                <ul>
                  {items.map((it) =>
                    it.kind === 'expense' ? (
                      <li key={it.row.id}>
                        <ExpenseRow e={it.row} me={me} label={`${fmtRelativeDay(localDateOf(it.row.occurred_at, tz), today)} · ${firstName(names(it.row.paid_by))} paid`} onOpen={() => openExpense(it.row)} />
                      </li>
                    ) : (
                      <li key={it.row.id}>
                        <PaymentRow
                          t={it.row}
                          title={`${firstName(names(it.row.from_user))} paid ${it.row.to_user === me ? 'you' : firstName(names(it.row.to_user))}`}
                          label={`${fmtRelativeDay(localDateOf(it.row.occurred_at, tz), today)}${it.row.created_by === me ? '' : ` · recorded by ${firstName(names(it.row.created_by))}`}`}
                          onOpen={it.row.created_by === me ? () => setPayment(it.row) : undefined}
                        />
                      </li>
                    ),
                  )}
                </ul>
              </Section>
            </>
          )}
        </div>
      </div>

      <SharedGroupSheet open={editing} onClose={() => setEditing(false)} group={group} />
      <SharedExpenseSheet open={expenseOpen} onClose={() => setExpenseOpen(false)} group={group} members={members} expense={expense} />
      <SharedSettleSheet open={settleOpen} onClose={() => setSettleOpen(false)} group={group} target={settleTarget} />
      <ActionSheet
        open={!!confirmOthers}
        onClose={() => setConfirmOthers(null)}
        title={confirmOthers ? `Did ${firstName(names(confirmOthers.from))} pay ${firstName(names(confirmOthers.to))} ${money(confirmOthers.amount)}?` : undefined}
        message="This only changes the group's balances. Your accounts do not move."
        actions={[{ label: 'Yes, record it', onSelect: () => confirmOthers && recordOthers(confirmOthers) }]}
      />
      <ActionSheet
        open={!!payment}
        onClose={() => setPayment(null)}
        title={payment ? `${names(payment.from_user)} paid ${payment.to_user === me ? 'you' : names(payment.to_user)} ${money(payment.amount)}` : undefined}
        message="Deleting it puts the balance back for everyone. You can undo this right after."
        actions={[{ label: 'Delete payment', tone: 'destructive', onSelect: () => payment && removePayment(payment) }]}
      />
    </Screen>
  );
}

const keyOf = (t: Transfer) => `${t.from}>${t.to}:${t.amount}`;

/** The fewest payments that settle the group; a paid row leaves with a check. */
function SettlePlanList({ plan, me, people, onPay }: { plan: Transfer[]; me: string; people: ReturnType<typeof useSharedPeople>; onPay: (t: Transfer) => void }) {
  const currency = useBaseCurrency();
  const hideAmounts = usePrefs((s) => s.hideAmounts);
  // Rows that were just paid stay for the length of their exit; the plan has already dropped them.
  const [leaving, setLeaving] = useState<Transfer[]>([]);
  const [prev, setPrev] = useState(plan);
  if (prev !== plan) {
    const now = new Set(plan.map(keyOf));
    const gone = prev.filter((t) => !now.has(keyOf(t)));
    setPrev(plan);
    if (gone.length) {
      setLeaving((l) => [...l, ...gone]);
      window.setTimeout(() => setLeaving((l) => l.filter((x) => !gone.some((g) => keyOf(g) === keyOf(x)))), 900);
    }
  }
  const current = new Set(plan.map(keyOf));
  const rows = [...plan.map((t) => ({ t, out: false })), ...leaving.filter((t) => !current.has(keyOf(t))).map((t) => ({ t, out: true }))];
  const name = (id: string) => nameIn(people, me, id);
  return (
    <ul className="card-flat divide-y-[0.5px] divide-hairline overflow-hidden" aria-label="Payments to settle up">
      {rows.map(({ t, out }) => (
        <li key={keyOf(t)}>
          <CollapseBox phase={out ? 'out' : 'open'}>
            <div className="flex min-h-[64px] items-center gap-3 px-4 py-2.5" aria-label={`${name(t.from)} ${t.from === me ? 'pay' : 'pays'} ${t.to === me ? 'you' : name(t.to)} ${spokenAmountText(t.amount, currency, hideAmounts)}`}>
              <span className="relative flex shrink-0 items-center" aria-hidden>
                <SharedAvatar userId={t.from} me={me} people={people} size={34} done={out} />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-body">
                  <span className="font-medium">{name(t.from)}</span> {t.from === me ? 'pay' : 'pays'} <span className="font-medium">{t.to === me ? 'you' : name(t.to)}</span>
                </span>
                <Amount value={t.amount} kind="neutral" size="body" className="text-ink-2" />
              </span>
              {out ? (
                <span className="flex items-center gap-1 text-subhead font-medium text-good">
                  <Check size={15} weight="bold" aria-hidden /> Paid
                </span>
              ) : (
                <Button variant="tinted" size="sm" onClick={() => onPay(t)}>
                  Mark paid
                </Button>
              )}
            </div>
          </CollapseBox>
        </li>
      ))}
    </ul>
  );
}

function ExpenseRow({ e, me, label, onOpen }: { e: SharedExpense; me: string; label: string; onOpen: () => void }) {
  const rows = useTable('transactions');
  const cats = useCategoryMap();
  const currency = useBaseCurrency();
  const hideAmounts = usePrefs((s) => s.hideAmounts);
  const rowId = myRowId(e.id, 'expense');
  const mine = rowId ? rows[rowId] : undefined;
  const category = mine?.category_id ? cats.get(mine.category_id) : undefined;
  const myPart = e.splits.find((s) => s.user_id === me)?.amount ?? 0;
  const paid = e.paid_by === me;
  const lent = paid ? e.amount - myPart : 0;
  const note = paid ? (lent > 0 ? 'you lent' : 'all yours') : myPart > 0 ? 'your share' : 'not in it';
  const noteAmount = paid ? lent : myPart;
  return (
    <button
      type="button"
      onClick={onOpen}
      aria-label={`${e.description}, ${spokenAmountText(e.amount, currency, hideAmounts)}, ${label}, ${note}${noteAmount > 0 ? ` ${spokenAmountText(noteAmount, currency, hideAmounts)}` : ''}`}
      data-c={category?.color ?? 'gray'}
      className="row flex min-h-[60px] w-full items-center gap-3 pr-4 pl-4 text-left transition-colors duration-150 hover:bg-press/60 active:bg-press"
    >
      {category ? (
        <CategoryIcon icon={category.icon} color={category.color} size="sm" />
      ) : (
        <span className="grid size-[30px] shrink-0 place-items-center rounded-[9px] bg-surface-2 text-ink-2" aria-hidden>
          <Receipt size={17} weight="bold" />
        </span>
      )}
      <span className="flex min-w-0 flex-1 items-center gap-3 self-stretch py-2.5 [.row:not(:last-child)_&]:shadow-[inset_0_-0.5px_0_0_var(--color-hairline)]" aria-hidden>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-body">{e.description}</span>
          <span className="block truncate text-footnote text-ink-2">{label}</span>
        </span>
        <span className="shrink-0 text-right">
          <Amount value={e.amount} kind="neutral" size="body" />
          <span className="block text-footnote text-ink-2">
            {note}
            {noteAmount > 0 ? (
              <>
                {' '}
                <Amount value={noteAmount} kind="neutral" size="inherit" tone={false} className={paid ? 'text-income' : ''} />
              </>
            ) : null}
          </span>
        </span>
      </span>
    </button>
  );
}

function PaymentRow({ t, title, label, onOpen }: { t: SharedSettlement; title: string; label: string; onOpen?: () => void }) {
  const currency = useBaseCurrency();
  const hideAmounts = usePrefs((s) => s.hideAmounts);
  const content = (
    <>
      <span className="grid size-[30px] shrink-0 place-items-center rounded-full bg-surface-2 text-ink-2" aria-hidden>
        <HandCoins size={17} weight="bold" />
      </span>
      <span className="flex min-w-0 flex-1 items-center gap-3 self-stretch py-2.5 [.row:not(:last-child)_&]:shadow-[inset_0_-0.5px_0_0_var(--color-hairline)]" aria-hidden>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-body">{title}</span>
          <span className="block truncate text-footnote text-ink-2">{label}</span>
        </span>
        <Amount value={t.amount} kind="transfer" size="body" />
      </span>
    </>
  );
  const aria = `${title}, ${spokenAmountText(t.amount, currency, hideAmounts)}, ${label}`;
  const cls = 'row flex min-h-[60px] w-full items-center gap-3 pr-4 pl-4 text-left transition-colors duration-150';
  return onOpen ? (
    <button type="button" onClick={onOpen} aria-label={aria} className={`${cls} hover:bg-press/60 active:bg-press`}>
      {content}
    </button>
  ) : (
    <div className={cls} aria-label={aria} role="group">
      {content}
    </div>
  );
}
