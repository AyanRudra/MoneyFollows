import { describe, expect, it } from 'vitest';
import {
  desiredRows,
  equalSplit,
  managedId,
  reconcileShared,
  sharedExpenseProblem,
  sharedNets,
  sharedRefOf,
  sharedStanding,
  sharedTotals,
  type SharedExpense,
  type SharedSettlement,
  type SideContext,
} from '../supabase/functions/_shared/core/shared.ts';
import type { Transaction } from '../supabase/functions/_shared/core/types.ts';

const ME = '11111111-1111-4111-8111-111111111111';
const RAHUL = '22222222-2222-4222-8222-222222222222';
const DEV = '33333333-3333-4333-8333-333333333333';
const G = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const HDFC = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const FOOD = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

let seq = 0;
const uuid = () => `${(++seq).toString(16).padStart(8, '0')}-0000-4000-8000-000000000000`;

function expense(paid_by: string, amount: number, splits: Array<[string, number]>, extra: Partial<SharedExpense> = {}): SharedExpense {
  return {
    id: uuid(),
    group_id: G,
    created_by: paid_by,
    paid_by,
    amount,
    description: 'Dinner',
    category_hint: 'Food & dining',
    payer_account_id: null,
    occurred_at: '2026-12-10T14:00:00.000Z',
    note: null,
    created_at: '2026-12-10T14:00:00.000Z',
    updated_at: '2026-12-10T14:00:00.000Z',
    splits: splits.map(([user_id, a]) => ({ user_id, amount: a })),
    ...extra,
  };
}

function settle(from_user: string, to_user: string, amount: number, extra: Partial<SharedSettlement> = {}): SharedSettlement {
  return {
    id: uuid(),
    group_id: G,
    created_by: from_user,
    from_user,
    to_user,
    amount,
    from_account_id: null,
    to_account_id: null,
    occurred_at: '2026-12-11T10:00:00.000Z',
    note: null,
    created_at: '2026-12-11T10:00:00.000Z',
    updated_at: '2026-12-11T10:00:00.000Z',
    ...extra,
  };
}

const ctx: SideContext = {
  me: ME,
  groupName: () => 'Goa trip',
  personName: (id) => (id === RAHUL ? 'Rahul' : id === DEV ? 'Dev' : 'Someone'),
  categoryFor: (hint) => (hint === 'Food & dining' ? FOOD : null),
};

/** A managed row as the store would hold it after writing `d`. */
function stored(d: ReturnType<typeof desiredRows>[number], over: Partial<Transaction> = {}): Transaction {
  return {
    id: d.id,
    user_id: ME,
    deleted_at: null,
    ...d.followed,
    account_id: d.account,
    to_account_id: null,
    to_amount: null,
    category_id: d.initial.category_id,
    payee_id: null,
    mode_id: null,
    tags: [],
    status: 'cleared',
    needs_review: d.initial.needs_review,
    source: 'manual',
    recurring_id: null,
    goal_id: null,
    group_id: null,
    paid_by_person_id: null,
    exclude_from_budget: false,
    dedupe_key: null,
    ...over,
  };
}

describe('shared balances', () => {
  it('nets each person: paid minus share, settle-ups move it back', () => {
    const e = [expense(ME, 90000, [[ME, 30000], [RAHUL, 30000], [DEV, 30000]])];
    const nets = sharedNets(e, []);
    expect(nets.get(ME)).toBe(60000);
    expect(nets.get(RAHUL)).toBe(-30000);
    expect(nets.get(DEV)).toBe(-30000);
    const after = sharedNets(e, [settle(RAHUL, ME, 30000)]);
    expect(after.get(ME)).toBe(30000);
    expect(after.get(RAHUL)).toBe(0);
    expect([...after.values()].reduce((a, b) => a + b, 0)).toBe(0);
  });

  it('plans the fewest payments and reports my share and balance', () => {
    const e = [expense(ME, 90000, [[ME, 30000], [RAHUL, 30000], [DEV, 30000]]), expense(RAHUL, 30000, [[ME, 15000], [RAHUL, 15000]])];
    const s = sharedStanding(ME, e, []);
    expect(s.spent).toBe(120000);
    expect(s.mine).toBe(45000);
    expect(s.net).toBe(45000);
    expect(s.plan).toEqual(expect.arrayContaining([{ from: DEV, to: ME, amount: 30000 }, { from: RAHUL, to: ME, amount: 15000 }]));
    expect(s.plan).toHaveLength(2);
    expect(s.settled).toBe(false);
    expect(sharedStanding(ME, [], []).settled).toBe(true);
  });

  it('totals what I am owed and owe across groups', () => {
    const other = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const snap = {
      groups: [{ id: G }, { id: other }] as never,
      expenses: [expense(ME, 60000, [[ME, 30000], [RAHUL, 30000]]), expense(RAHUL, 10000, [[ME, 10000]], { group_id: other })],
      settlements: [],
    };
    expect(sharedTotals(ME, snap)).toEqual({ owedToMe: 30000, iOwe: 10000 });
  });
});

describe('splitting and checks', () => {
  it('splits equally to the paisa and drops zero shares', () => {
    const s = equalSplit(1000, [ME, RAHUL, DEV]);
    expect(s.reduce((a, b) => a + b.amount, 0)).toBe(1000);
    expect(s.map((x) => x.amount).sort()).toEqual([333, 333, 334]);
    expect(equalSplit(2, [ME, RAHUL, DEV])).toHaveLength(2);
    expect(equalSplit(500, [])).toEqual([]);
  });

  it('finds what is wrong before the server does', () => {
    const ok = { amount: 900, description: 'Dinner', splits: [{ user_id: ME, amount: 450 }, { user_id: RAHUL, amount: 450 }] };
    expect(sharedExpenseProblem(ok)).toBeNull();
    expect(sharedExpenseProblem({ ...ok, amount: 0 })).toBe('no-amount');
    expect(sharedExpenseProblem({ ...ok, amount: 1.5 })).toBe('no-amount');
    expect(sharedExpenseProblem({ ...ok, description: '  ' })).toBe('no-description');
    expect(sharedExpenseProblem({ ...ok, splits: [] })).toBe('no-people');
    expect(sharedExpenseProblem({ ...ok, splits: [{ user_id: ME, amount: 450 }, { user_id: ME, amount: 450 }] })).toBe('no-people');
    expect(sharedExpenseProblem({ ...ok, splits: [{ user_id: ME, amount: 500 }, { user_id: RAHUL, amount: 450 }] })).toBe('mismatch');
    expect(sharedExpenseProblem({ ...ok, splits: [{ user_id: ME, amount: -1 }, { user_id: RAHUL, amount: 901 }] })).toBe('negative');
  });
});

describe('managed ids', () => {
  it('are stable, valid v4 uuids, distinct per row, member and kind', () => {
    const a = managedId(G, ME, 'expense');
    expect(a).toBe(managedId(G, ME, 'expense'));
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(managedId(G, RAHUL, 'expense')).not.toBe(a);
    expect(managedId(G, ME, 'settlement')).not.toBe(a);
    expect(managedId(HDFC, ME, 'expense')).not.toBe(a);
    expect(() => managedId('nope', ME, 'expense')).toThrow();
  });
});

describe('my side of the group', () => {
  it('when I paid: the full amount from my account, my split as spending', () => {
    const e = expense(ME, 90000, [[ME, 30000], [RAHUL, 60000]], { payer_account_id: HDFC });
    const [d] = desiredRows({ expenses: [e], settlements: [] }, ctx);
    expect(d!.followed).toMatchObject({ kind: 'expense', amount: 90000, amount_base: 90000, my_share: 30000, payee: 'Dinner', note: 'Goa trip · You paid' });
    expect(d!.account).toBe(HDFC);
    expect(d!.noAccount).toBe(false);
    expect(d!.initial).toEqual({ category_id: FOOD, needs_review: false });
    expect(sharedRefOf(d!.followed)).toEqual({ group: G, ref: e.id, kind: 'expense', side: 'paid' });
  });

  it('when someone else paid: only my split, from no account', () => {
    const e = expense(RAHUL, 90000, [[ME, 30000], [RAHUL, 60000]], { category_hint: 'Trips' });
    const [d] = desiredRows({ expenses: [e], settlements: [] }, ctx);
    expect(d!.followed).toMatchObject({ amount: 30000, my_share: 30000, note: 'Goa trip · Rahul paid' });
    expect(d!.noAccount).toBe(true);
    // Rahul added it and none of my categories is called "Trips": it waits in my review inbox.
    expect(d!.initial).toEqual({ category_id: null, needs_review: true });
    const matched = desiredRows({ expenses: [{ ...e, category_hint: 'Food & dining' }], settlements: [] }, ctx);
    expect(matched[0]!.initial).toEqual({ category_id: FOOD, needs_review: false });
    const mine = desiredRows({ expenses: [{ ...e, created_by: ME }], settlements: [] }, ctx);
    expect(mine[0]!.initial.needs_review).toBe(false);
  });

  it('skips expenses I am not part of; asks for the account when someone else recorded that I paid', () => {
    expect(desiredRows({ expenses: [expense(RAHUL, 500, [[RAHUL, 250], [DEV, 250]])], settlements: [] }, ctx)).toEqual([]);
    const forOthers = desiredRows({ expenses: [expense(ME, 500, [[RAHUL, 500]], { created_by: RAHUL })], settlements: [] }, ctx);
    expect(forOthers[0]!.followed).toMatchObject({ amount: 500, my_share: 0 });
    expect(forOthers[0]!.initial.needs_review).toBe(true);
  });

  it('settle-ups are adjustments that move my account, never spending', () => {
    const out = desiredRows({ expenses: [], settlements: [settle(ME, RAHUL, 30000, { from_account_id: HDFC }), settle(DEV, ME, 20000), settle(RAHUL, DEV, 100)] }, ctx);
    expect(out).toHaveLength(2);
    expect(out[0]!.followed).toMatchObject({ kind: 'adjustment', amount: -30000, payee: 'Paid Rahul', my_share: null });
    expect(out[0]!.account).toBe(HDFC);
    expect(out[0]!.initial.needs_review).toBe(false);
    expect(out[1]!.followed).toMatchObject({ kind: 'adjustment', amount: 20000, payee: 'Dev paid you' });
    expect(out[1]!.initial.needs_review).toBe(true);
  });
});

describe('reconcileShared', () => {
  const visible = new Set([G]);

  it('creates what is missing, then nothing more once it is there', () => {
    const desired = desiredRows({ expenses: [expense(ME, 900, [[ME, 450], [RAHUL, 450]])], settlements: [] }, ctx);
    const first = reconcileShared(desired, [], visible);
    expect(first.create).toHaveLength(1);
    const again = reconcileShared(desired, [stored(desired[0]!)], visible);
    expect(again).toEqual({ create: [], update: [], remove: [] });
  });

  it('follows edits to the group but keeps my own category and account', () => {
    const e = expense(ME, 900, [[ME, 450], [RAHUL, 450]], { payer_account_id: HDFC });
    const [d] = desiredRows({ expenses: [e], settlements: [] }, ctx);
    const mine = stored(d!, { category_id: 'my-own-category', account_id: 'my-other-account' });
    const edited = desiredRows({ expenses: [{ ...e, amount: 1200, description: 'Dinner and dessert', splits: [{ user_id: ME, amount: 600 }, { user_id: RAHUL, amount: 600 }] }], settlements: [] }, ctx);
    const ops = reconcileShared(edited, [mine], visible);
    expect(ops.update).toEqual([{ id: d!.id, changes: { amount: 1200, amount_base: 1200, my_share: 600, payee: 'Dinner and dessert' }, restore: false }]);
  });

  it('clears the account when it turns out someone else paid, and asks when it becomes mine', () => {
    const e = expense(ME, 900, [[ME, 450], [RAHUL, 450]], { payer_account_id: HDFC, created_by: RAHUL });
    const [d] = desiredRows({ expenses: [e], settlements: [] }, ctx);
    const rahulPaid = desiredRows({ expenses: [{ ...e, paid_by: RAHUL, payer_account_id: null }], settlements: [] }, ctx);
    const ops = reconcileShared(rahulPaid, [stored(d!)], visible);
    expect(ops.update[0]!.changes).toMatchObject({ amount: 450, account_id: null });
    const [r] = rahulPaid;
    const back = reconcileShared([d!].map((x) => ({ ...x, account: null })), [stored(r!)], visible);
    expect(back.update[0]!.changes).toMatchObject({ amount: 900, needs_review: true });
    expect(back.update[0]!.changes).not.toHaveProperty('account_id');
  });

  it('removes rows of deleted expenses in groups it can see, and leaves other groups alone', () => {
    const [d] = desiredRows({ expenses: [expense(ME, 900, [[ME, 900]])], settlements: [] }, ctx);
    const gone = reconcileShared([], [stored(d!)], visible);
    expect(gone.remove).toEqual([d!.id]);
    const left = reconcileShared([], [stored(d!)], new Set());
    expect(left.remove).toEqual([]);
    const plain = stored(d!, { id: uuid(), meta: {} });
    expect(reconcileShared([], [plain], visible).remove).toEqual([]);
  });

  it('brings back a row whose expense came back (Undo)', () => {
    const [d] = desiredRows({ expenses: [expense(ME, 900, [[ME, 900]])], settlements: [] }, ctx);
    const ops = reconcileShared([d!], [stored(d!, { deleted_at: '2026-12-12T00:00:00Z' })], visible);
    expect(ops.update).toEqual([{ id: d!.id, changes: {}, restore: true }]);
  });
});
