// Invites (admin only): make a single-use link, list them, revoke one. Like the Claude
// connector key, only a SHA-256 hash of each code is stored, so a link is shown once.
// Row-level security lets only the admin read or write this table; claiming an invite and
// creating the account happen in the `api` function (POST /account).

import { supabase } from '@/data/supabase';
import { useAuth } from '@/data/auth';
import { INVITE_BYTES, INVITE_TTL_DAYS, inviteCodeFromBytes, type InviteLike } from '@core/invites.ts';

export { INVITE_TTL_DAYS };

export interface InviteRow extends InviteLike {
  id: string;
  label: string | null;
  created_at: string;
  /** The email that joined with it (or is joining right now). */
  claimed_email: string | null;
}

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** The link a friend opens: the login page reads `?invite=` and opens Create account. */
export const inviteUrl = (code: string): string => `${window.location.origin}/?invite=${code}`;

/** Make a new invite that works for 7 days, and return its link. */
export async function createInvite(label: string): Promise<string> {
  const code = inviteCodeFromBytes(crypto.getRandomValues(new Uint8Array(INVITE_BYTES)));
  const { error } = await supabase.from('invites').insert({
    user_id: useAuth.getState().userId,
    code_hash: await sha256Hex(code),
    label: label.trim().slice(0, 80) || null,
    expires_at: new Date(Date.now() + INVITE_TTL_DAYS * 86_400_000).toISOString(),
  });
  if (error) throw error;
  // The raw code goes to the screen once and is never stored.
  return inviteUrl(code);
}

export async function listInvites(): Promise<InviteRow[]> {
  const { data, error } = await supabase
    .from('invites')
    .select('id, label, created_at, expires_at, used_at, deleted_at, claimed_email')
    .order('created_at', { ascending: false })
    .limit(100);
  if (error) throw error;
  return (data ?? []) as InviteRow[];
}

/** Stop an unused invite from working. A friend who already joined keeps their account. */
export async function revokeInvite(id: string): Promise<void> {
  const { error } = await supabase.from('invites').update({ deleted_at: new Date().toISOString() }).eq('id', id);
  if (error) throw error;
}

/** Undo a revoke. */
export async function restoreInvite(id: string): Promise<void> {
  const { error } = await supabase.from('invites').update({ deleted_at: null }).eq('id', id);
  if (error) throw error;
}
