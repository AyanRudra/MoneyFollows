// Types for fixture.mjs, so tests/fixture.test.ts type-checks under `npm run typecheck`.
import type {
  Account, Attachment, Budget, BudgetOverride, Category, Goal, GoalMove, Group, GroupMember, Insight, Loan,
  NetWorthSnapshot, Payee, PaymentMode, Person, Profile, Recurring, Rule, Settlement, Share, ShareLink, Template,
  Transaction, TransactionLine,
} from '../../supabase/functions/_shared/core/types.ts';
import type { SharedExpense, SharedGroup, SharedMember, SharedPerson, SharedSettlement } from '../../supabase/functions/_shared/core/shared.ts';

export interface FixtureRows {
  payment_modes: PaymentMode[];
  accounts: Account[];
  categories: Category[];
  people: Person[];
  groups: Group[];
  group_members: GroupMember[];
  payees: Payee[];
  goals: Goal[];
  loans: Loan[];
  recurrings: Recurring[];
  transactions: Transaction[];
  transaction_lines: TransactionLine[];
  shares: Share[];
  settlements: Settlement[];
  budgets: Budget[];
  budget_overrides: BudgetOverride[];
  goal_moves: GoalMove[];
  rules: Rule[];
  templates: Template[];
  attachments: Attachment[];
  insights: Insight[];
  share_links: ShareLink[];
  net_worth_snapshots: NetWorthSnapshot[];
}
export type FixtureVariant = 'student' | 'stress' | 'empty';
export interface FixtureShared {
  people: SharedPerson[];
  groups: Array<SharedGroup & { deleted_at: string | null }>;
  members: Array<SharedMember & { added_by: string | null; updated_at: string }>;
  expenses: Array<SharedExpense & { deleted_at: string | null }>;
  settlements: Array<SharedSettlement & { deleted_at: string | null }>;
}
export interface Fixture {
  user: { id: string; email: string; display_name: string };
  profile: Profile;
  rows: FixtureRows;
  now: { date: string; min: number; ms: number };
  variant: FixtureVariant;
  /** The server's shared-group tables, for mf_shared_* in the mock. */
  shared: FixtureShared;
}
export const SHARED_PEOPLE: { rahul: string; dev: string; sneha: string };
export const TZ: string;
export const USER_ID: string;
export const EMAIL: string;
export const TABLES: Array<keyof FixtureRows>;
export function uuidFor(name: string): string;
export function resolveNow(today?: string): { date: string; min: number; ms: number };
export function buildFixture(opts?: { today?: string; variant?: FixtureVariant }): Fixture;
export interface FixtureSummary {
  today: string;
  spent: number;
  budget: number;
  spentPct: number;
  planByToday: number;
  underPlanBy: number;
  food: { spent: number; limit: number; pct: number | null };
  shopping: { spent: number; limit: number; pct: number | null };
  transport: { spent: number; limit: number; pct: number | null };
  subscriptions: { spent: number; limit: number; pct: number | null };
  billsNext7Days: string[];
  owed: number;
  owing: number;
  perPerson: Record<string, number>;
  goals: string[];
  inbox: number;
  counts: Record<string, number>;
}
export function summarize(fixture: Fixture): FixtureSummary;
