// Shared groups: groups whose members are accounts on this Money Follows. The shared rows (in
// public.shared_*) are the truth for the group: who paid, how it was split, who settled with whom.
// This module turns them into balances and the fewest payments to settle up, and works out each
// member's own side for their private ledger:
//
// - An expense you paid: the full amount left your account; your split is what you spent.
// - An expense someone else paid: your split is what you spent, from no account.
// - A settle-up you paid or received: your account moves; it is never spending or income
//   (it lands as an adjustment).
//
// Each member's app writes only its own ledger. The rows it writes are "managed": their ids come
// from the shared row and the member's id, so two devices writing the same row agree, and their
// shared fields follow the group. The category and the account are the member's own: the group
// only suggests them when the row is first written (or when the member's part in it changes).

import type { ColorName, GroupKind, Minor, Transaction } from './types.ts';
import { simplifyDebts, type Transfer } from './simplify.ts';
import { splitAmount } from './splits.ts';

export interface SharedGroup {
  id: string;
  created_by: string;
  name: string;
  kind: GroupKind;
  emoji: string | null;
  color: ColorName;
  created_at: string;
  updated_at: string;
}

export interface SharedMember {
  group_id: string;
  user_id: string;
  created_at: string;
  left_at: string | null;
}

export interface SharedSplit {
  user_id: string;
  amount: Minor;
}

export interface SharedExpense {
  id: string;
  group_id: string;
  created_by: string;
  paid_by: string;
  amount: Minor;
  description: string;
  category_hint: string | null;
  /** The payer's own account; the server only sends it back to the payer. */
  payer_account_id: string | null;
  occurred_at: string;
  note: string | null;
  created_at: string;
  updated_at: string;
  splits: SharedSplit[];
}

export interface SharedSettlement {
  id: string;
  group_id: string;
  created_by: string;
  from_user: string;
  to_user: string;
  amount: Minor;
  /** Each side's own account; the server only sends a side its own. */
  from_account_id: string | null;
  to_account_id: string | null;
  occurred_at: string;
  note: string | null;
  created_at: string;
  updated_at: string;
}

/** Someone with an account on this Money Follows. */
export interface SharedPerson {
  user_id: string;
  name: string;
  email: string;
}

export interface SharedSnapshot {
  me: string;
  groups: SharedGroup[];
  members: SharedMember[];
  expenses: SharedExpense[];
  settlements: SharedSettlement[];
  people: SharedPerson[];
}

export const SHARED_MAX_AMOUNT: Minor = 100_000_000_000;
export const SHARED_DESCRIPTION_MAX = 80;

// ─── balances ───────────────────────────────────────────────────────────────

/** Everyone's balance in one group's rows. Positive = the group owes them. */
export function sharedNets(expenses: Iterable<SharedExpense>, settlements: Iterable<SharedSettlement>): Map<string, Minor> {
  const nets = new Map<string, Minor>();
  const add = (who: string, v: Minor) => nets.set(who, (nets.get(who) ?? 0) + v);
  for (const e of expenses) {
    add(e.paid_by, e.amount);
    for (const s of e.splits) add(s.user_id, -s.amount);
  }
  for (const t of settlements) {
    add(t.from_user, t.amount);
    add(t.to_user, -t.amount);
  }
  return nets;
}

export interface SharedStanding {
  /** Everyone's balance, positive = gets back. */
  nets: Map<string, Minor>;
  /** The fewest payments that settle the group. */
  plan: Transfer[];
  /** All spent together. */
  spent: Minor;
  /** The given member's splits added up. */
  mine: Minor;
  /** The given member's balance. */
  net: Minor;
  settled: boolean;
}

/** Where a group stands, for one member. Pass only that group's rows. */
export function sharedStanding(me: string, expenses: SharedExpense[], settlements: SharedSettlement[]): SharedStanding {
  const nets = sharedNets(expenses, settlements);
  const plan = simplifyDebts(nets);
  let spent = 0;
  let mine = 0;
  for (const e of expenses) {
    spent += e.amount;
    for (const s of e.splits) if (s.user_id === me) mine += s.amount;
  }
  return { nets, plan, spent, mine, net: nets.get(me) ?? 0, settled: plan.length === 0 };
}

/** What one member is owed and owes across groups (positive and negative balances, kept apart). */
export function sharedTotals(me: string, snapshot: Pick<SharedSnapshot, 'groups' | 'expenses' | 'settlements'>): { owedToMe: Minor; iOwe: Minor } {
  let owedToMe = 0;
  let iOwe = 0;
  for (const g of snapshot.groups) {
    const net = sharedNets(
      snapshot.expenses.filter((e) => e.group_id === g.id),
      snapshot.settlements.filter((t) => t.group_id === g.id),
    ).get(me) ?? 0;
    if (net > 0) owedToMe += net;
    else iOwe -= net;
  }
  return { owedToMe, iOwe };
}

// ─── splitting ──────────────────────────────────────────────────────────────

/** An amount split equally (odd paise spread one each), leaving out zero shares. */
export function equalSplit(total: Minor, userIds: string[]): SharedSplit[] {
  const result = splitAmount({ method: 'equal', total, people: userIds });
  if (result.problem) return [];
  return userIds.map((user_id, i) => ({ user_id, amount: result.shares[i] ?? 0 })).filter((s) => s.amount > 0);
}

export type SharedExpenseProblem = 'no-amount' | 'too-large' | 'no-description' | 'no-people' | 'mismatch' | 'negative';

/** Why an expense can't be saved yet, or null. The server checks the same rules. */
export function sharedExpenseProblem(input: { amount: Minor; description: string; splits: SharedSplit[] }): SharedExpenseProblem | null {
  if (!Number.isInteger(input.amount) || input.amount <= 0) return 'no-amount';
  if (input.amount > SHARED_MAX_AMOUNT) return 'too-large';
  const d = input.description.trim();
  if (!d || d.length > SHARED_DESCRIPTION_MAX) return 'no-description';
  if (input.splits.some((s) => !Number.isInteger(s.amount) || s.amount < 0)) return 'negative';
  const real = input.splits.filter((s) => s.amount > 0);
  if (!real.length || new Set(real.map((s) => s.user_id)).size !== real.length) return 'no-people';
  if (real.reduce((n, s) => n + s.amount, 0) !== input.amount) return 'mismatch';
  return null;
}

// ─── ids for managed rows ───────────────────────────────────────────────────

const EXPENSE_SALT = '5d1c9a37e2b04f68a1c3e7d92b6f0a44';
const SETTLE_SALT = 'b8e4f21a6c9d4e07b3a5d18c7f2e9b61';

function hexOf(uuid: string): string {
  const h = uuid.replace(/-/g, '').toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(h)) throw new Error(`Not a uuid: ${uuid}`);
  return h;
}

/**
 * A stable uuid for a member's copy of a shared row: the shared id, the member id and a salt per
 * kind, combined byte by byte. The same inputs always give the same id; for one member and kind,
 * different shared rows always give different ids.
 */
export function managedId(sharedId: string, me: string, kind: 'expense' | 'settlement'): string {
  const a = hexOf(sharedId);
  const b = hexOf(me);
  const c = kind === 'expense' ? EXPENSE_SALT : SETTLE_SALT;
  const bytes: number[] = [];
  for (let i = 0; i < 32; i += 2) bytes.push(parseInt(a.slice(i, i + 2), 16) ^ parseInt(b.slice(i, i + 2), 16) ^ parseInt(c.slice(i, i + 2), 16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40; // version 4
  bytes[8] = (bytes[8]! & 0x3f) | 0x80; // RFC 4122 variant
  const h = bytes.map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

// ─── a member's side, for their ledger ──────────────────────────────────────

/** What a managed transaction keeps in `meta.shared`. */
export interface SharedRef {
  group: string;
  /** The shared expense or settle-up. */
  ref: string;
  kind: 'expense' | 'settlement';
  /** This member's part in it. */
  side: 'paid' | 'share' | 'from' | 'to';
}

export function sharedRefOf(t: Pick<Transaction, 'meta'>): SharedRef | null {
  const s = (t.meta as { shared?: unknown } | null | undefined)?.shared;
  if (!s || typeof s !== 'object') return null;
  const r = s as Partial<SharedRef>;
  return typeof r.group === 'string' && typeof r.ref === 'string' && (r.kind === 'expense' || r.kind === 'settlement') ? (r as SharedRef) : null;
}

/** Fields of a managed row that always follow the group. */
type Followed = Pick<Transaction, 'kind' | 'amount' | 'currency' | 'fx_rate' | 'amount_base' | 'my_share' | 'payee' | 'note' | 'occurred_at' | 'meta'>;

export interface DesiredRow {
  id: string;
  followed: Followed;
  /** Someone else paid: no account of yours moved, so there must be none. */
  noAccount: boolean;
  /** Your own account as the group knows it (you recorded it), or null. Used when first written. */
  account: string | null;
  /** Only used when the row is first written. */
  initial: { category_id: string | null; needs_review: boolean };
}

export interface SideContext {
  me: string;
  groupName: (groupId: string) => string;
  personName: (userId: string) => string;
  /** The member's own expense category with this name, if they have one. */
  categoryFor: (hint: string | null) => string | null;
}

/** Every managed row the member should have for these shared rows. */
export function desiredRows(snapshot: Pick<SharedSnapshot, 'expenses' | 'settlements'>, ctx: SideContext): DesiredRow[] {
  const out: DesiredRow[] = [];
  const { me } = ctx;
  for (const e of snapshot.expenses) {
    const mine = e.splits.find((s) => s.user_id === me)?.amount ?? 0;
    const paid = e.paid_by === me;
    if (!paid && mine <= 0) continue;
    const amount = paid ? e.amount : mine;
    const side: SharedRef['side'] = paid ? 'paid' : 'share';
    const category = ctx.categoryFor(e.category_hint);
    out.push({
      id: managedId(e.id, me, 'expense'),
      followed: {
        kind: 'expense',
        amount,
        currency: 'INR',
        fx_rate: 1,
        amount_base: amount,
        my_share: mine,
        payee: e.description,
        note: `${ctx.groupName(e.group_id)} · ${paid ? 'You paid' : `${ctx.personName(e.paid_by)} paid`}`,
        occurred_at: e.occurred_at,
        meta: { shared: { group: e.group_id, ref: e.id, kind: 'expense', side } satisfies SharedRef },
      },
      noAccount: !paid,
      account: paid ? e.payer_account_id : null,
      // Ask, through the review inbox, when you paid but the group doesn't know from which account,
      // or when someone else added it and it matches none of your categories.
      initial: { category_id: category, needs_review: (paid && !e.payer_account_id) || (e.created_by !== me && !category) },
    });
  }
  for (const t of snapshot.settlements) {
    const from = t.from_user === me;
    const to = t.to_user === me;
    if (!from && !to) continue;
    const accountId = from ? t.from_account_id : t.to_account_id;
    out.push({
      id: managedId(t.id, me, 'settlement'),
      followed: {
        kind: 'adjustment',
        amount: from ? -t.amount : t.amount,
        currency: 'INR',
        fx_rate: 1,
        amount_base: from ? -t.amount : t.amount,
        my_share: null,
        payee: from ? `Paid ${ctx.personName(t.to_user)}` : `${ctx.personName(t.from_user)} paid you`,
        note: `${ctx.groupName(t.group_id)} · settle-up`,
        occurred_at: t.occurred_at,
        meta: { shared: { group: t.group_id, ref: t.id, kind: 'settlement', side: from ? 'from' : 'to' } satisfies SharedRef },
      },
      noAccount: false,
      account: accountId,
      initial: { category_id: null, needs_review: !accountId },
    });
  }
  return out;
}

export interface SharedOps {
  create: DesiredRow[];
  update: Array<{ id: string; changes: Partial<Transaction>; restore: boolean }>;
  remove: string[];
}

const sameMeta = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/**
 * What to write so the member's ledger matches the group. `existing` is every managed row the
 * member has (deleted ones too); `visibleGroups` are the groups the snapshot covers. Rows of other
 * groups (one you left, or while offline) are left as they are, so your history stays.
 */
export function reconcileShared(desired: DesiredRow[], existing: Transaction[], visibleGroups: Set<string>): SharedOps {
  const byId = new Map(existing.map((t) => [t.id, t]));
  const want = new Set(desired.map((d) => d.id));
  const ops: SharedOps = { create: [], update: [], remove: [] };

  for (const d of desired) {
    const cur = byId.get(d.id);
    if (!cur) {
      ops.create.push(d);
      continue;
    }
    const changes: Partial<Transaction> = {};
    const f = d.followed;
    (['kind', 'amount', 'currency', 'fx_rate', 'amount_base', 'my_share', 'payee', 'note', 'occurred_at'] as const).forEach((k) => {
      if (cur[k] !== f[k]) (changes as Record<string, unknown>)[k] = f[k];
    });
    if (!sameMeta(cur.meta, f.meta)) changes.meta = f.meta;
    const before = sharedRefOf(cur)?.side;
    const after = (f.meta as { shared: SharedRef }).shared.side;
    if (d.noAccount) {
      if (cur.account_id !== null) changes.account_id = null;
    } else if (before !== after) {
      // Your part changed (say, from sharing it to having paid): take the group's account, or ask.
      if (cur.account_id !== d.account) changes.account_id = d.account;
      if (!d.account && !cur.needs_review) changes.needs_review = true;
    }
    const restore = !!cur.deleted_at;
    if (restore || Object.keys(changes).length) ops.update.push({ id: d.id, changes, restore });
  }

  for (const t of existing) {
    if (t.deleted_at || want.has(t.id)) continue;
    const ref = sharedRefOf(t);
    if (ref && visibleGroups.has(ref.group)) ops.remove.push(t.id);
  }
  return ops;
}
