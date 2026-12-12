// Shared groups: groups whose members are accounts on this Money Follows (core/shared.ts has the
// model). The group lives in the shared tables on the server; this module keeps a snapshot of it,
// keeps it live (Realtime, plus a refetch when the app comes back), sends changes through the
// mf_shared_* functions, and writes the signed-in person's own side into their ledger.
//
// The ledger rows it writes are "managed" (`meta.shared`): their ids come from the shared row, so
// every device of yours writes the same row, and their amounts follow the group. The category and
// the account stay yours. It only writes after the ledger has synced this session, and only from a
// snapshot fetched this session, so an old copy never brings back something deleted elsewhere.

import { useMemo } from 'react';
import { create } from 'zustand';
import { del, get, set } from 'idb-keyval';
import type { RealtimeChannel } from '@supabase/supabase-js';
import {
  desiredRows,
  managedId,
  reconcileShared,
  sharedRefOf,
  sharedStanding,
  sharedTotals,
  type SharedExpense,
  type SharedGroup,
  type SharedPerson,
  type SharedSettlement,
  type SharedSnapshot,
  type SharedSplit,
  type SharedStanding,
} from '@core/shared.ts';
import type { ColorName, GroupKind, Minor, Transaction } from '@core/types.ts';
import { supabase } from '@/data/supabase';
import { patch, putAll, remove, restore, useDB } from '@/data/store';
import { pull } from '@/data/sync';
import { pulse } from '@/lib/pulse';

// ─── state ──────────────────────────────────────────────────────────────────

export type SharedStatus = 'idle' | 'loading' | 'ready' | 'offline' | 'unavailable';

interface SharedState {
  snapshot: SharedSnapshot | null;
  /** The snapshot came from the server this session (not only from this device's copy). */
  fresh: boolean;
  status: SharedStatus;
}

export const useShared = create<SharedState>(() => ({ snapshot: null, fresh: false, status: 'idle' }));

const cacheKey = (userId: string) => `mf:v1:${userId}:shared`;

// ─── reading ────────────────────────────────────────────────────────────────

const EMPTY: SharedSnapshot = { me: '', groups: [], members: [], expenses: [], settlements: [], people: [] };

/** The snapshot, or an empty one while it loads. */
export function useSharedSnapshot(): SharedSnapshot {
  return useShared((s) => s.snapshot) ?? EMPTY;
}

export function useSharedGroups(): SharedGroup[] {
  return useSharedSnapshot().groups;
}

export function useSharedGroup(id: string): SharedGroup | undefined {
  const groups = useSharedGroups();
  return useMemo(() => groups.find((g) => g.id === id), [groups, id]);
}

/** Everyone on this Money Follows, by account id. */
export function useSharedPeople(): Map<string, SharedPerson> {
  const people = useSharedSnapshot().people;
  return useMemo(() => new Map(people.map((p) => [p.user_id, p])), [people]);
}

/** Current members of each group (account ids, the signed-in person included, oldest first). */
export function useSharedMemberMap(): Map<string, string[]> {
  const members = useSharedSnapshot().members;
  return useMemo(() => {
    const out = new Map<string, string[]>();
    for (const m of [...members].sort((a, b) => a.created_at.localeCompare(b.created_at))) {
      if (m.left_at) continue;
      const list = out.get(m.group_id);
      if (list) list.push(m.user_id);
      else out.set(m.group_id, [m.user_id]);
    }
    return out;
  }, [members]);
}

export interface SharedGroupView extends SharedStanding {
  expenses: SharedExpense[];
  settlements: SharedSettlement[];
}

/** One group's rows and where it stands for the signed-in person. */
export function useSharedGroupView(groupId: string): SharedGroupView {
  const snap = useSharedSnapshot();
  return useMemo(() => {
    const expenses = snap.expenses.filter((e) => e.group_id === groupId);
    const settlements = snap.settlements.filter((t) => t.group_id === groupId);
    return { ...sharedStanding(snap.me, expenses, settlements), expenses, settlements };
  }, [snap, groupId]);
}

/** Where every group stands for the signed-in person, by group id. */
export function useSharedNets(): Map<string, Minor> {
  const snap = useSharedSnapshot();
  return useMemo(() => {
    const out = new Map<string, Minor>();
    for (const g of snap.groups) {
      const s = sharedStanding(
        snap.me,
        snap.expenses.filter((e) => e.group_id === g.id),
        snap.settlements.filter((t) => t.group_id === g.id),
      );
      out.set(g.id, s.net);
    }
    return out;
  }, [snap]);
}

/** Groups with at least one expense or payment. */
export function useSharedGroupActivity(): Set<string> {
  const snap = useSharedSnapshot();
  return useMemo(() => new Set([...snap.expenses.map((e) => e.group_id), ...snap.settlements.map((t) => t.group_id)]), [snap]);
}

/** What the signed-in person is owed and owes across shared groups. */
export function useSharedTotals(): { owedToMe: Minor; iOwe: Minor } {
  const snap = useSharedSnapshot();
  return useMemo(() => (snap.me ? sharedTotals(snap.me, snap) : { owedToMe: 0, iOwe: 0 }), [snap]);
}

/** A person's name as the group shows it: "You" for the signed-in person. */
export function nameIn(people: Map<string, SharedPerson>, me: string, userId: string): string {
  if (userId === me) return 'You';
  return people.get(userId)?.name ?? 'Someone';
}

/** The managed ledger row for a shared row, if this person has one. */
export function myRowId(sharedId: string, kind: 'expense' | 'settlement'): string | null {
  const me = useShared.getState().snapshot?.me;
  if (!me) return null;
  try {
    return managedId(sharedId, me, kind);
  } catch {
    return null;
  }
}

/** The group a managed ledger row comes from, by name, for labels ("From Goa trip"). */
export function sharedGroupName(groupId: string): string | null {
  return useShared.getState().snapshot?.groups.find((g) => g.id === groupId)?.name ?? null;
}

export const isManaged = (t: Pick<Transaction, 'meta'>): boolean => sharedRefOf(t) !== null;

// ─── loading and staying live ───────────────────────────────────────────────

let userId: string | null = null;
let channel: RealtimeChannel | null = null;
let stops: Array<() => void> = [];
let refreshTimer: ReturnType<typeof setTimeout> | null = null;
let inflight: Promise<void> | null = null;
let again = false;

function num(v: unknown): number {
  return typeof v === 'string' ? Number(v) : (v as number);
}

/** Server JSON into app shapes (amounts as numbers, lists never null). */
export function normSnapshot(raw: unknown): SharedSnapshot | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Partial<Record<keyof SharedSnapshot, unknown>>;
  if (typeof r.me !== 'string') return null;
  const list = <T>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : []);
  return {
    me: r.me,
    groups: list<SharedGroup>(r.groups),
    members: list(r.members),
    expenses: list<SharedExpense>(r.expenses).map((e) => ({ ...e, amount: num(e.amount), splits: list<SharedSplit>(e.splits).map((s) => ({ ...s, amount: num(s.amount) })) })),
    settlements: list<SharedSettlement>(r.settlements).map((t) => ({ ...t, amount: num(t.amount) })),
    people: list(r.people),
  };
}

const offline = (e: { message?: string; status?: number } | null | undefined) =>
  !navigator.onLine || e?.status === 0 || /fetch|network|load failed/i.test(e?.message ?? '');

async function fetchSnapshot(): Promise<void> {
  const me = userId;
  if (!me) return;
  if (!useShared.getState().snapshot) useShared.setState({ status: 'loading' });
  const { data, error, status } = await supabase.rpc('mf_shared_snapshot');
  if (userId !== me) return;
  if (error) {
    // PGRST202: the function isn't there (the migration isn't applied yet). Stay quiet about it.
    const missing = error.code === 'PGRST202' || status === 404;
    useShared.setState({ status: missing ? 'unavailable' : offline({ message: error.message, status }) ? 'offline' : useShared.getState().snapshot ? 'ready' : 'offline' });
    return;
  }
  const snapshot = normSnapshot(data);
  if (!snapshot || snapshot.me !== me) return;
  useShared.setState({ snapshot, fresh: true, status: 'ready' });
  set(cacheKey(me), snapshot).catch(() => {});
}

/**
 * Fetch the group state again and bring the ledger in step. `withLedger` first catches the
 * ledger up with the server (on start and when the app comes back), so a row another device of
 * yours already wrote is here before this one decides what is missing.
 */
export function refreshShared(withLedger = false): Promise<void> {
  if (inflight) {
    again = true;
    return inflight;
  }
  inflight = (async () => {
    try {
      await Promise.all([fetchSnapshot(), withLedger && useDB.getState().userId ? pull().catch(() => {}) : null]);
      reconcileNow();
    } catch (err) {
      console.warn('shared refresh failed', err);
    } finally {
      inflight = null;
      if (again) {
        again = false;
        refreshSoon();
      }
    }
  })();
  return inflight;
}

function refreshSoon(ms = 250) {
  if (refreshTimer) clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    const seen = sharedRowIds();
    refreshShared()
      .then(() => {
        // Someone else's expense or payment just came in: the living field glows.
        const snap = useShared.getState().snapshot;
        if (!snap || !seen) return;
        const fresh = [...snap.expenses, ...snap.settlements].some((r) => !seen.has(r.id) && r.created_by !== snap.me);
        if (fresh) pulse({ kind: 'arrive' });
      })
      .catch(() => {});
  }, ms);
}

/** Ids of the expenses and payments on screen now (null before the first snapshot). */
function sharedRowIds(): Set<string> | null {
  const snap = useShared.getState().snapshot;
  return snap ? new Set([...snap.expenses, ...snap.settlements].map((r) => r.id)) : null;
}

const LIVE_TABLES = ['shared_groups', 'shared_members', 'shared_expenses', 'shared_settlements'] as const;

export async function startShared(id: string): Promise<void> {
  stopShared();
  userId = id;
  useShared.setState({ snapshot: null, fresh: false, status: 'loading' });
  // This device's last copy shows the groups at once; it is never used to write the ledger.
  get(cacheKey(id))
    .then((cached) => {
      const snapshot = normSnapshot(cached);
      if (userId === id && snapshot && snapshot.me === id && !useShared.getState().fresh) useShared.setState({ snapshot, status: 'ready' });
    })
    .catch(() => {});

  // Row-level security sends a change only to the group's members.
  const ch = supabase.channel(`mf-shared-${id}`);
  for (const table of LIVE_TABLES) ch.on('postgres_changes', { event: '*', schema: 'public', table }, () => refreshSoon());
  ch.subscribe();
  channel = ch;

  const onVisible = () => {
    if (document.visibilityState === 'visible') refreshShared(true).catch(() => {});
  };
  const onOnline = () => refreshShared(true).catch(() => {});
  document.addEventListener('visibilitychange', onVisible);
  window.addEventListener('online', onOnline);
  // The ledger finished syncing: now it is safe to write this person's side into it.
  const unsub = useDB.subscribe((s, prev) => {
    if (s.synced && !prev.synced) reconcileNow();
  });
  stops = [unsub, () => document.removeEventListener('visibilitychange', onVisible), () => window.removeEventListener('online', onOnline)];
  await refreshShared(true);
}

export function stopShared(): void {
  for (const fn of stops) fn();
  stops = [];
  channel?.unsubscribe();
  channel = null;
  if (refreshTimer) clearTimeout(refreshTimer);
  refreshTimer = null;
  userId = null;
  pendingChoices.clear();
  useShared.setState({ snapshot: null, fresh: false, status: 'idle' });
}

/** Signing out: forget this device's copy too. */
export async function clearShared(id: string | null): Promise<void> {
  stopShared();
  if (id) await del(cacheKey(id)).catch(() => {});
}

// ─── writing the ledger ─────────────────────────────────────────────────────

/** Your own picks for a row you just added in the group (category, account), applied when the row is written. */
const pendingChoices = new Map<string, { category_id?: string | null; account_id?: string | null }>();

function categoryMatcher(): (hint: string | null) => string | null {
  const cats = Object.values(useDB.getState().rows.categories).filter((c) => !c.deleted_at && !c.archived && c.kind === 'expense');
  const byName = new Map<string, string>();
  // Top-level categories win over a sub-category of the same name.
  for (const c of [...cats].sort((a, b) => Number(!!a.parent_id) - Number(!!b.parent_id) || a.position - b.position)) {
    const key = c.name.trim().toLowerCase();
    if (!byName.has(key)) byName.set(key, c.id);
  }
  return (hint) => (hint ? (byName.get(hint.trim().toLowerCase()) ?? null) : null);
}

/** Write this person's side of every shared row into their ledger. Safe to call any time. */
export function reconcileNow(): void {
  const { snapshot, fresh } = useShared.getState();
  const db = useDB.getState();
  if (!snapshot || !fresh || !db.synced || !db.userId || db.userId !== snapshot.me) return;

  const groupName = new Map(snapshot.groups.map((g) => [g.id, g.name]));
  const people = new Map(snapshot.people.map((p) => [p.user_id, p.name]));
  const desired = desiredRows(snapshot, {
    me: snapshot.me,
    groupName: (id) => groupName.get(id) ?? 'Shared group',
    personName: (id) => people.get(id) ?? 'Someone',
    categoryFor: categoryMatcher(),
  });
  const existing = Object.values(db.rows.transactions).filter((t) => sharedRefOf(t));
  const ops = reconcileShared(desired, existing, new Set(snapshot.groups.map((g) => g.id)));
  if (!ops.create.length && !ops.update.length && !ops.remove.length && !pendingChoices.size) return;

  const accounts = db.rows.accounts;
  const usable = (id: string | null | undefined): string | null => (id && accounts[id] && !accounts[id].deleted_at ? id : null);
  const categories = db.rows.categories;
  const usableCategory = (id: string | null | undefined): string | null => (id && categories[id] && !categories[id].deleted_at ? id : null);

  const created: Array<['transactions', Transaction]> = ops.create.map((d) => {
    const choice = pendingChoices.get(d.id);
    pendingChoices.delete(d.id);
    const account = d.noAccount ? null : usable(choice?.account_id !== undefined ? choice.account_id : d.account);
    const category = choice?.category_id !== undefined ? usableCategory(choice.category_id) : d.initial.category_id;
    const row: Transaction = {
      id: d.id,
      user_id: snapshot.me,
      deleted_at: null,
      ...d.followed,
      account_id: account,
      to_account_id: null,
      to_amount: null,
      category_id: d.followed.kind === 'expense' ? category : null,
      payee_id: null,
      mode_id: null,
      tags: [],
      status: 'cleared',
      // Your own pick answers the question the group would have asked.
      needs_review: choice ? !d.noAccount && !account : d.initial.needs_review || (!d.noAccount && !account),
      source: 'manual',
      recurring_id: null,
      goal_id: null,
      group_id: null,
      paid_by_person_id: null,
      exclude_from_budget: false,
      dedupe_key: null,
    };
    return ['transactions', row];
  });
  if (created.length) putAll(created);

  for (const u of ops.update) {
    if (u.restore) restore('transactions', u.id);
    const changes = { ...u.changes };
    if ('account_id' in changes) changes.account_id = usable(changes.account_id);
    const choice = pendingChoices.get(u.id);
    if (choice) {
      pendingChoices.delete(u.id);
      const cur = db.rows.transactions[u.id];
      if (choice.category_id !== undefined && cur?.kind === 'expense' && cur.category_id !== choice.category_id) changes.category_id = usableCategory(choice.category_id);
      if (choice.account_id !== undefined && sharedRefOf(cur ?? { meta: {} })?.side !== 'share') {
        const acc = usable(choice.account_id);
        if (cur?.account_id !== acc) changes.account_id = acc;
        if (acc && cur?.needs_review) changes.needs_review = false;
      }
    }
    if (Object.keys(changes).length) patch('transactions', u.id, changes);
  }
  // Choices for rows that already match (an edit that changed only your category) still apply.
  for (const [id, choice] of pendingChoices) {
    const cur = useDB.getState().rows.transactions[id];
    if (!cur || cur.deleted_at) continue;
    pendingChoices.delete(id);
    const changes: Partial<Transaction> = {};
    if (choice.category_id !== undefined && cur.kind === 'expense' && cur.category_id !== choice.category_id) changes.category_id = usableCategory(choice.category_id);
    if (choice.account_id !== undefined && sharedRefOf(cur)?.side !== 'share') {
      const acc = usable(choice.account_id);
      if (cur.account_id !== acc) changes.account_id = acc;
      if (acc && cur.needs_review) changes.needs_review = false;
    }
    if (Object.keys(changes).length) patch('transactions', id, changes);
  }

  for (const id of ops.remove) remove('transactions', id);
}

// ─── changing the group (through the server) ────────────────────────────────

export type Result<T = void> = { ok: true; value: T } | { ok: false; message: string };

const OFFLINE = 'Shared groups need a connection. Try again when you are online.';

async function call<T>(fn: string, args: Record<string, unknown>): Promise<Result<T>> {
  if (!navigator.onLine) return { ok: false, message: OFFLINE };
  try {
    const { data, error, status } = await supabase.rpc(fn, args);
    if (error) {
      if (offline({ message: error.message, status })) return { ok: false, message: OFFLINE };
      if (error.code === 'PGRST202' || status === 404) return { ok: false, message: 'Shared groups are not set up on the server yet.' };
      // The database functions raise their errors in plain words.
      return { ok: false, message: error.message || "That didn't work. Try again." };
    }
    return { ok: true, value: data as T };
  } catch (e) {
    return { ok: false, message: offline({ message: String(e) }) ? OFFLINE : "That didn't work. Try again." };
  }
}

/** After a change: fetch the group again and write your side, before the sheet closes. */
async function settle<T>(r: Result<T>): Promise<Result<T>> {
  if (r.ok) await refreshShared();
  return r;
}

export interface SharedGroupInput {
  name: string;
  kind: GroupKind;
  emoji: string | null;
  color: ColorName;
}

export async function createSharedGroup(input: SharedGroupInput, members: string[]): Promise<Result<string>> {
  return settle(await call<string>('mf_shared_create_group', { p_name: input.name.trim().slice(0, 60), p_kind: input.kind, p_emoji: input.emoji?.trim() || null, p_color: input.color, p_members: [...new Set(members)] }));
}

export async function updateSharedGroup(id: string, input: SharedGroupInput): Promise<Result> {
  return settle(await call<void>('mf_shared_update_group', { p_group: id, p_name: input.name.trim().slice(0, 60), p_kind: input.kind, p_emoji: input.emoji?.trim() || null, p_color: input.color }));
}

export async function addSharedMembers(groupId: string, members: string[]): Promise<Result> {
  if (!members.length) return { ok: true, value: undefined };
  return settle(await call<void>('mf_shared_add_members', { p_group: groupId, p_members: [...new Set(members)] }));
}

/** Take someone out, or leave (pass your own id). Only at a zero balance; the server checks. */
export async function removeSharedMember(groupId: string, userIdToRemove: string): Promise<Result> {
  return settle(await call<void>('mf_shared_remove_member', { p_group: groupId, p_user: userIdToRemove }));
}

export interface SharedExpenseInput {
  id?: string;
  group_id: string;
  paid_by: string;
  amount: Minor;
  description: string;
  splits: SharedSplit[];
  occurred_at: string;
  note: string | null;
  /** Your category for it: its name goes to the group as a hint, the id stays in your ledger. */
  category: { id: string; name: string } | null;
  /** When you paid: the account it came from (only you ever see it). */
  account_id: string | null;
}

export async function saveSharedExpense(input: SharedExpenseInput): Promise<Result<string>> {
  const me = useShared.getState().snapshot?.me;
  const r = await call<string>('mf_shared_save_expense', {
    p_expense: {
      id: input.id ?? null,
      group_id: input.group_id,
      paid_by: input.paid_by,
      amount: input.amount,
      description: input.description.trim().slice(0, 80),
      category_hint: input.category?.name ?? null,
      payer_account_id: input.paid_by === me ? input.account_id : null,
      occurred_at: input.occurred_at,
      note: input.note?.trim() || null,
      splits: input.splits.filter((s) => s.amount > 0),
    },
  });
  if (r.ok && me) {
    const rowId = managedId(r.value, me, 'expense');
    pendingChoices.set(rowId, { category_id: input.category?.id ?? null, ...(input.paid_by === me ? { account_id: input.account_id } : {}) });
  }
  return settle(r);
}

/** Delete an expense you added, or bring it back (Undo). */
export async function deleteSharedExpense(id: string, restoreIt = false): Promise<Result> {
  return settle(await call<void>('mf_shared_delete_expense', { p_id: id, p_restore: restoreIt }));
}

export interface SharedSettlementInput {
  group_id: string;
  from_user: string;
  to_user: string;
  amount: Minor;
  occurred_at: string;
  note: string | null;
  /** Your own account, when you are one side. */
  account_id: string | null;
}

export async function saveSharedSettlement(input: SharedSettlementInput): Promise<Result<string>> {
  return settle(await call<string>('mf_shared_save_settlement', { p_settlement: { ...input, note: input.note?.trim() || null } }));
}

export async function deleteSharedSettlement(id: string, restoreIt = false): Promise<Result> {
  return settle(await call<void>('mf_shared_delete_settlement', { p_id: id, p_restore: restoreIt }));
}
