// Invite codes and invite state, shared by the app (Settings → Invite people, the login page)
// and the `api` function (POST /account). Only a SHA-256 hash of a code is ever stored.

export const INVITE_PREFIX = 'mfi_';
export const INVITE_BYTES = 24;
export const INVITE_TTL_DAYS = 7;
/** Codes the app makes: `mfi_` and URL-safe base64 of random bytes. */
export const INVITE_RE = /^mfi_[A-Za-z0-9_-]{16,64}$/;

/** A code from random bytes (pass `crypto.getRandomValues(new Uint8Array(INVITE_BYTES))`). */
export function inviteCodeFromBytes(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return INVITE_PREFIX + btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** The code inside whatever was pasted: a whole invite link, `?invite=…`, or the code alone. */
export function parseInviteCode(input: string): string | null {
  const match = input.trim().match(/mfi_[A-Za-z0-9_-]{16,64}/);
  return match && INVITE_RE.test(match[0]) ? match[0] : null;
}

export type InviteState = 'joined' | 'revoked' | 'expired' | 'open';

export interface InviteLike {
  used_at: string | null;
  deleted_at: string | null;
  expires_at: string;
}

/** Joined beats everything: an invite that was used stays "joined" even if revoked later. */
export function inviteState(invite: InviteLike, now: Date): InviteState {
  if (invite.used_at) return 'joined';
  if (invite.deleted_at) return 'revoked';
  if (Date.parse(invite.expires_at) <= now.getTime()) return 'expired';
  return 'open';
}
