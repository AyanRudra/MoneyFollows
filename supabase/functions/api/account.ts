// Accounts. Money Follows is invite-only: the first account is the admin, and everyone after
// that needs a single-use invite from the admin (public.invites). Supabase Auth's own sign-up
// stays off; this route is the only way in, and a database guard backs it up.
// GET    → { firstRun }  true until the first (admin) account exists
// POST   → { email, password, name?, timezone?, invite? } creates an account
// DELETE → (signed in) { confirm: "DELETE", scope: "data" | "account" }
//          "data" wipes every finance row and receipt but keeps the sign-in, so the app
//          returns to first-run setup; "account" also deletes the login itself.

import { adminClient, json, preflight, requestUser, serverError, sha256Hex, type Admin } from '../_shared/server.ts';
import { isValidTimeZone } from '../_shared/core/dates.ts';
import { INVITE_RE } from '../_shared/core/invites.ts';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

/** Private bucket; every object lives under `<user_id>/`. */
const RECEIPTS_BUCKET = 'receipts';

/**
 * Every table keyed by user_id, children before parents. All foreign keys cascade or set
 * null, so the order only saves Postgres from pointless set-null rewrites on the big
 * tables (transactions) when their accounts and categories go first.
 */
const OWNER_TABLES = [
  'shares',
  'transaction_lines',
  'attachments',
  'goal_moves',
  'budget_overrides',
  'group_members',
  'settlements',
  'transactions',
  'templates',
  'rules',
  'insights',
  'share_links',
  'budgets',
  'recurrings',
  'loans',
  'goals',
  'payees',
  'groups',
  'people',
  'categories',
  'accounts',
  'payment_modes',
  'net_worth_snapshots',
  'push_subscriptions',
  'access_tokens',
  'notification_log',
] as const;

/** Every object path under `<prefix>/`, descending into sub-folders (entries without an id). */
async function listReceiptPaths(admin: Admin, prefix: string, depth = 0): Promise<string[]> {
  const paths: string[] = [];
  for (let offset = 0; ; offset += 1000) {
    const { data, error } = await admin.storage.from(RECEIPTS_BUCKET).list(prefix, { limit: 1000, offset });
    if (error) throw new Error(`list receipts: ${error.message}`);
    if (!data?.length) break;
    for (const entry of data) {
      if (entry.id) paths.push(`${prefix}/${entry.name}`);
      else if (depth < 3) paths.push(...(await listReceiptPaths(admin, `${prefix}/${entry.name}`, depth + 1)));
    }
    if (data.length < 1000) break;
  }
  return paths;
}

async function eraseReceipts(admin: Admin, userId: string): Promise<number> {
  const paths = await listReceiptPaths(admin, userId);
  for (let i = 0; i < paths.length; i += 100) {
    const { error } = await admin.storage.from(RECEIPTS_BUCKET).remove(paths.slice(i, i + 100));
    if (error) throw new Error(`remove receipts: ${error.message}`);
  }
  return paths.length;
}

/**
 * Hard-delete everything the user owns. Receipts go first: a database row that outlives
 * its file is harmless, but a file left behind after the account is gone could never be
 * found again. Safe to repeat if a step fails halfway.
 */
async function eraseData(admin: Admin, userId: string): Promise<{ receipts: number }> {
  const receipts = await eraseReceipts(admin, userId);
  for (const table of OWNER_TABLES) {
    const { error } = await admin.from(table).delete().eq('user_id', userId);
    if (error) throw new Error(`erase ${table}: ${error.message}`);
  }
  // The profile row is the sign-in's settings; reset it so setup runs again.
  const { error } = await admin
    .from('profiles')
    .update({
      base_currency: 'INR',
      number_format: 'indian',
      month_start_day: 1,
      week_start: 1,
      upi_id: null,
      upi_name: null,
      settings: {},
      onboarded_at: null,
    })
    .eq('id', userId);
  if (error) throw new Error(`reset profile: ${error.message}`);
  return { receipts };
}

async function anyAccount(admin: Admin): Promise<boolean> {
  const { data, error } = await admin.auth.admin.listUsers({ page: 1, perPage: 1 });
  if (error) throw error;
  return data.users.length > 0;
}

async function createAccount(req: Request, admin: Admin): Promise<Response> {
  const body = await req.json().catch(() => null);
  const email = String(body?.email ?? '').trim().toLowerCase();
  const password = String(body?.password ?? '');
  const name = String(body?.name ?? '').trim().slice(0, 80);
  const timezone = String(body?.timezone ?? '');
  const invite = String(body?.invite ?? '').trim();

  if (!EMAIL_RE.test(email) || email.length > 320) return json({ error: 'Enter a valid email address.' }, { status: 400 });
  if (password.length < 8) return json({ error: 'Use at least 8 characters for your password.' }, { status: 400 });
  if (new TextEncoder().encode(password).length > 72) return json({ error: 'That password is too long.' }, { status: 400 });

  // The first account sets this Money Follows up and becomes the admin; the rest need an invite.
  const first = !(await anyAccount(admin));
  let inviteId: string | null = null;
  if (!first) {
    if (!INVITE_RE.test(invite)) {
      return json({ error: 'You need an invite to join. Ask the admin for a link.', code: 'invite_required' }, { status: 403 });
    }
    const { data, error } = await admin.rpc('mf_claim_invite', { p_code_hash: await sha256Hex(invite), p_email: email });
    if (error) throw new Error(`claim invite: ${error.message}`);
    if (!data) {
      return json(
        { error: 'This invite has expired, was revoked or was already used. Ask the admin for a new one.', code: 'invite_invalid' },
        { status: 403 },
      );
    }
    inviteId = data as string;
  }

  const { error } = await admin.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
    user_metadata: { display_name: name || null, timezone: isValidTimeZone(timezone) ? timezone : 'Asia/Kolkata' },
    app_metadata: { mf_role: first ? 'admin' : 'member' },
  });
  if (error) {
    if (inviteId) await admin.rpc('mf_release_invite', { p_invite: inviteId });
    if (/already/i.test(error.message)) {
      return json({ error: 'There is already an account with this email. Sign in instead.', code: 'exists' }, { status: 409 });
    }
    // Two first-run sign-ups at once: the database guard lets only one through.
    if (first) return json({ error: 'Someone just set up this Money Follows. Ask them for an invite.', code: 'invite_required' }, { status: 403 });
    console.error('account create', error);
    return json({ error: "Couldn't create the account. Try again." }, { status: 400 });
  }
  return json({ ok: true, role: first ? 'admin' : 'member' });
}

async function erase(req: Request, admin: Admin): Promise<Response> {
  const user = await requestUser(req, admin);
  if (!user) return json({ error: 'Sign in first.' }, { status: 401 });

  const body = await req.json().catch(() => null);
  const scope = body?.scope;
  if (scope !== 'data' && scope !== 'account') return json({ error: 'Choose what to delete: "data" or "account".' }, { status: 400 });
  // An explicit typed word so a stray request can never wipe a ledger.
  if (body?.confirm !== 'DELETE') return json({ error: 'Send confirm: "DELETE" to go ahead.' }, { status: 400 });

  const { receipts } = await eraseData(admin, user.id);
  if (scope === 'account') {
    const { error } = await admin.auth.admin.deleteUser(user.id);
    if (error) throw new Error(`delete user: ${error.message}`);
  }
  return json({ ok: true, scope, receipts });
}

export async function handleAccount(req: Request): Promise<Response> {
  const pre = preflight(req);
  if (pre) return pre;
  const admin = adminClient();

  try {
    if (req.method === 'GET') return json({ firstRun: !(await anyAccount(admin)) });
    if (req.method === 'POST') return await createAccount(req, admin);
    if (req.method === 'DELETE') return await erase(req, admin);
    return json({ error: 'Method not allowed' }, { status: 405 });
  } catch (err) {
    return serverError('account', err);
  }
}
