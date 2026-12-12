import { describe, expect, it } from 'vitest';
import {
  INVITE_BYTES,
  INVITE_RE,
  inviteCodeFromBytes,
  inviteState,
  parseInviteCode,
} from '../supabase/functions/_shared/core/invites.ts';

describe('invite codes', () => {
  it('makes URL-safe codes the server accepts', () => {
    const all255 = new Uint8Array(INVITE_BYTES).fill(255);
    const code = inviteCodeFromBytes(all255);
    expect(code.startsWith('mfi_')).toBe(true);
    expect(code).not.toMatch(/[+/=]/);
    expect(code).toHaveLength(4 + 32);
    expect(INVITE_RE.test(code)).toBe(true);
    expect(INVITE_RE.test(inviteCodeFromBytes(crypto.getRandomValues(new Uint8Array(INVITE_BYTES))))).toBe(true);
  });

  it('rejects anything that is not an invite code', () => {
    for (const bad of ['', 'mfi_', 'mfi_short', 'mfc_' + 'a'.repeat(32), 'mfi_' + 'a'.repeat(65), 'mfi_' + 'a'.repeat(31) + '!']) {
      expect(INVITE_RE.test(bad)).toBe(false);
    }
  });

  it('finds the code in a pasted link, a query string or on its own', () => {
    const code = 'mfi_' + 'Ab9_-'.repeat(6) + 'xy';
    expect(parseInviteCode(code)).toBe(code);
    expect(parseInviteCode(`  ${code}\n`)).toBe(code);
    expect(parseInviteCode(`https://money-follows-omega.vercel.app/?invite=${code}`)).toBe(code);
    expect(parseInviteCode(`?invite=${code}&utm=x`)).toBe(code);
    expect(parseInviteCode('https://example.com/?invite=nope')).toBeNull();
    expect(parseInviteCode('')).toBeNull();
  });
});

describe('inviteState', () => {
  const now = new Date('2026-12-12T12:00:00Z');
  const base = { used_at: null, deleted_at: null, expires_at: '2026-12-19T12:00:00Z' };

  it('is open until used, revoked or expired', () => {
    expect(inviteState(base, now)).toBe('open');
    expect(inviteState({ ...base, deleted_at: '2026-12-12T13:00:00Z' }, now)).toBe('revoked');
    expect(inviteState({ ...base, expires_at: '2026-12-12T12:00:00Z' }, now)).toBe('expired');
    expect(inviteState({ ...base, used_at: '2026-12-12T11:00:00Z' }, now)).toBe('joined');
  });

  it('keeps a used invite as joined even after it is revoked or expires', () => {
    expect(inviteState({ used_at: '2026-12-12T11:00:00Z', deleted_at: '2026-12-12T13:00:00Z', expires_at: '2026-12-01T00:00:00Z' }, now)).toBe('joined');
  });
});
