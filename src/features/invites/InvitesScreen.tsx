// Settings → Invite people (/settings/invites), admin only. Make a single-use link for a
// friend, send it, see who joined, and revoke links that haven't been used.

import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { Check, CheckCircle, Clock, ClockCountdown, Copy, PaperPlaneTilt, ShareNetwork, XCircle } from '@phosphor-icons/react';
import { inviteState, type InviteState } from '@core/invites.ts';
import { useAuth } from '@/data/auth';
import { copyText } from '@/lib/device';
import { haptic } from '@/lib/haptics';
import { Button } from '@/ui/Button';
import { TextField } from '@/ui/Controls';
import { Row, Section } from '@/ui/List';
import { Screen } from '@/ui/Screen';
import { ActionSheet } from '@/ui/Sheet';
import { toast } from '@/ui/Toast';
import { createInvite, INVITE_TTL_DAYS, listInvites, restoreInvite, revokeInvite, type InviteRow } from './data';

const day = (iso: string) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
};

const STATE: Record<InviteState, { word: string; icon: ReactNode }> = {
  open: { word: 'Waiting', icon: <Clock size={18} weight="bold" aria-hidden /> },
  joined: { word: 'Joined', icon: <CheckCircle size={18} weight="fill" aria-hidden className="text-good" /> },
  expired: { word: 'Expired', icon: <ClockCountdown size={18} weight="bold" aria-hidden /> },
  revoked: { word: 'Revoked', icon: <XCircle size={18} weight="bold" aria-hidden /> },
};

function subtitleFor(row: InviteRow, state: InviteState): string {
  if (state === 'joined') return row.claimed_email ?? 'Joined';
  if (state === 'open') return `Made ${day(row.created_at)} · works until ${day(row.expires_at)}`;
  if (state === 'expired') return `Expired ${day(row.expires_at)}`;
  return `Made ${day(row.created_at)}`;
}

export function InvitesScreen() {
  const role = useAuth((s) => s.role);
  const [rows, setRows] = useState<InviteRow[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [label, setLabel] = useState('');
  const [busy, setBusy] = useState(false);
  const [fresh, setFresh] = useState<{ url: string; label: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const [revoking, setRevoking] = useState<InviteRow | null>(null);

  const load = useCallback(async () => {
    try {
      setRows(await listInvites());
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, []);

  useEffect(() => {
    if (role === 'admin') void load();
  }, [role, load]);

  if (role !== 'admin')
    return (
      <Screen title="Invite people" large={false} back="Settings" backTo="/settings">
        <p className="px-1 text-subhead text-ink-2">Only the admin of this Money Follows can invite people.</p>
      </Screen>
    );

  const make = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const url = await createInvite(label);
      haptic('success');
      setFresh({ url, label: label.trim() });
      setLabel('');
      void load();
    } catch {
      toast("Couldn't make an invite. Check your connection and try again.", { tone: 'error' });
    } finally {
      setBusy(false);
    }
  };

  const message = (url: string) => `Join me on Money Follows: ${url}\nThe link works once and expires in ${INVITE_TTL_DAYS} days.`;

  const send = async (url: string) => {
    haptic('tick');
    if (typeof navigator.share === 'function') {
      try {
        await navigator.share({ text: message(url) });
        return;
      } catch (e) {
        if ((e as DOMException).name === 'AbortError') return; // closed the share sheet
      }
    }
    if (await copyText(message(url))) toast('Invite copied. Paste it into WhatsApp or Messages.', { tone: 'info' });
    else toast('Could not share from here. Copy the link instead.', { tone: 'error' });
  };

  const copy = async (url: string) => {
    if (await copyText(url)) {
      haptic('success');
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } else toast('Could not copy. Press and hold the link to copy it.', { tone: 'error' });
  };

  const revoke = async (row: InviteRow) => {
    setRevoking(null);
    try {
      await revokeInvite(row.id);
      haptic('warning');
      void load();
      toast('Invite revoked', {
        action: {
          label: 'Undo',
          run: () => {
            restoreInvite(row.id)
              .catch(() => toast("Couldn't undo. Make a new invite instead.", { tone: 'error' }))
              .finally(() => void load());
          },
        },
      });
    } catch {
      toast("Couldn't revoke the invite. Try again.", { tone: 'error' });
    }
  };

  const now = new Date();

  return (
    <Screen title="Invite people" large={false} back="Settings" backTo="/settings">
      <p className="mb-5 px-1 text-subhead text-ink-2">
        Everyone you invite gets their own account and a private ledger only they can see. Each link works once and expires after{' '}
        {INVITE_TTL_DAYS} days.
      </p>

      <Section
        title="New invite"
        footer={fresh ? 'Anyone with this link can create an account until it is used, revoked or expires.' : undefined}
      >
        {fresh ? (
          <div className="p-4">
            {fresh.label ? <p className="mb-2 px-1 text-footnote text-ink-2">For {fresh.label}</p> : null}
            <div className="flex items-center gap-2 rounded-[12px] bg-surface-2 px-3 py-2.5">
              <code className="min-w-0 flex-1 select-all truncate font-mono text-footnote text-ink">{fresh.url}</code>
              <Button
                size="sm"
                variant="tinted"
                icon={copied ? <Check size={14} weight="bold" aria-hidden /> : <Copy size={14} aria-hidden />}
                onClick={() => void copy(fresh.url)}
              >
                {copied ? 'Copied' : 'Copy'}
              </Button>
            </div>
            <Button
              size="lg"
              block
              className="mt-3"
              icon={
                typeof navigator.share === 'function' ? (
                  <ShareNetwork size={19} weight="bold" aria-hidden />
                ) : (
                  <PaperPlaneTilt size={19} weight="bold" aria-hidden />
                )
              }
              onClick={() => void send(fresh.url)}
            >
              {typeof navigator.share === 'function' ? 'Send invite' : 'Copy invite message'}
            </Button>
            <Button variant="plain" block className="mt-1" onClick={() => setFresh(null)}>
              Make another invite
            </Button>
          </div>
        ) : (
          <div className="p-4">
            <TextField
              label="Who is it for? (optional)"
              name="invite-label"
              autoCapitalize="words"
              enterKeyHint="go"
              maxLength={80}
              placeholder="A name, so you know who joined"
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void make();
              }}
            />
            <Button size="lg" block className="mt-3" loading={busy} onClick={() => void make()}>
              Create invite link
            </Button>
          </div>
        )}
      </Section>

      <Section title="Invites" footer={rows?.some((r) => inviteState(r, now) === 'open') ? 'Tap a waiting invite to revoke it.' : undefined}>
        {failed ? (
          <div className="px-4 py-5 text-subhead text-ink-2">Couldn't load invites. Check your connection.</div>
        ) : rows === null ? (
          <div className="px-4 py-5 text-subhead text-ink-3">Loading…</div>
        ) : rows.length === 0 ? (
          <div className="px-4 py-5 text-subhead text-ink-3">No invites yet.</div>
        ) : (
          rows.map((row) => {
            const state = inviteState(row, now);
            return (
              <Row
                key={row.id}
                icon={STATE[state].icon}
                title={row.label ?? 'Invite'}
                subtitle={subtitleFor(row, state)}
                detail={STATE[state].word}
                chevron={false}
                onClick={state === 'open' ? () => setRevoking(row) : undefined}
              />
            );
          })
        )}
      </Section>

      <ActionSheet
        open={revoking !== null}
        onClose={() => setRevoking(null)}
        title="Revoke this invite?"
        message="The link stops working. You can make a new one at any time."
        actions={[{ label: 'Revoke invite', tone: 'destructive', onSelect: () => revoking && void revoke(revoking) }]}
      />
    </Screen>
  );
}
