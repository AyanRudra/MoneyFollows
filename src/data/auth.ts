// Session state, sign-in, and invite-only account creation. The first account is the admin,
// who invites everyone else; row-level security keeps each person's ledger to themselves.

import { create } from 'zustand';
import type { Session } from '@supabase/supabase-js';
import { API_URL } from '@/config';
import { supabase } from './supabase';
import { clearShortcutKey } from '@/features/capture/keys';
import { clearShared, startShared } from '@/features/shared/data';
import { clearLocal, startSync } from './sync';

export type Role = 'admin' | 'member';

interface AuthState {
  status: 'loading' | 'signedOut' | 'signedIn';
  userId: string | null;
  email: string | null;
  role: Role | null;
}

export const useAuth = create<AuthState>(() => ({ status: 'loading', userId: null, email: null, role: null }));

/** The role the server stored in app_metadata. 'owner' is the single-owner version's admin. */
export function roleOf(session: Session): Role {
  const role = (session.user.app_metadata as { mf_role?: unknown } | undefined)?.mf_role;
  return role === 'admin' || role === 'owner' ? 'admin' : 'member';
}

let started = false;

function apply(session: Session | null) {
  const prev = useAuth.getState();
  if (!session) {
    if (prev.userId) {
      clearLocal(prev.userId);
      clearShared(prev.userId);
    }
    // The Shortcuts key is a credential: the next person on this browser must not inherit it.
    clearShortcutKey();
    useAuth.setState({ status: 'signedOut', userId: null, email: null, role: null });
    return;
  }
  const userId = session.user.id;
  useAuth.setState({ status: 'signedIn', userId, email: session.user.email ?? null, role: roleOf(session) });
  if (prev.userId !== userId) {
    startSync(userId);
    startShared(userId).catch(() => {});
  }
}

export function initAuth() {
  if (started) return;
  started = true;
  supabase.auth.getSession().then(({ data }) => apply(data.session));
  supabase.auth.onAuthStateChange((event, session) => {
    if (event === 'INITIAL_SESSION') return;
    if (event === 'TOKEN_REFRESHED' && session) {
      supabase.realtime.setAuth(session.access_token);
      return;
    }
    apply(session);
  });
}

const OFFLINE = "Can't reach Money Follows. Check your connection.";

/** True until the first (admin) account exists; null when the server can't be reached. */
export async function isFirstRun(): Promise<boolean | null> {
  try {
    const res = await fetch(`${API_URL}/account`, { cache: 'no-store' });
    if (!res.ok) return null;
    return Boolean((await res.json()).firstRun);
  } catch {
    return null;
  }
}

/** Sign-in errors in the app's words. */
export function friendlySignInError(error: { message: string; code?: string }): string {
  const { message, code } = error;
  if (code === 'invalid_credentials' || /invalid login credentials/i.test(message)) return "That email and password don't match.";
  if (code === 'email_not_confirmed' || /email not confirmed/i.test(message)) return 'This email has not been confirmed yet.';
  if (code === 'over_request_rate_limit' || /rate limit|too many/i.test(message)) return 'Too many tries. Wait a minute, then try again.';
  if (/fetch|network|load failed/i.test(message)) return OFFLINE;
  return message;
}

export async function signIn(email: string, password: string): Promise<string | null> {
  try {
    const { error } = await supabase.auth.signInWithPassword({ email: email.trim().toLowerCase(), password });
    return error ? friendlySignInError(error) : null;
  } catch (e) {
    return friendlySignInError({ message: e instanceof Error ? e.message : String(e) });
  }
}

export type CreateAccountResult =
  | { ok: true }
  | { ok: false; message: string; code: 'exists' | 'invite_required' | 'invite_invalid' | 'other' };

/**
 * Create an account through the server (the only way in), then sign in. The first account
 * needs no invite and becomes the admin; every other one needs a code from the admin.
 */
export async function createAccount(input: { email: string; password: string; name: string; invite: string | null }): Promise<CreateAccountResult> {
  const email = input.email.trim().toLowerCase();
  try {
    const res = await fetch(`${API_URL}/account`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email,
        password: input.password,
        name: input.name.trim(),
        invite: input.invite ?? undefined,
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      }),
    });
    const body = (await res.json().catch(() => ({}))) as { error?: string; code?: string };
    if (!res.ok) {
      const code = body.code === 'exists' || body.code === 'invite_required' || body.code === 'invite_invalid' ? body.code : 'other';
      return { ok: false, message: body.error ?? "Couldn't create the account. Try again.", code };
    }
  } catch {
    return { ok: false, message: OFFLINE, code: 'other' };
  }
  const message = await signIn(email, input.password);
  return message ? { ok: false, message, code: 'other' } : { ok: true };
}

export async function signOut() {
  await supabase.auth.signOut();
}
