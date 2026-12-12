// Make or change a shared group: a name, a kind, and who is in it, picked from the people with an
// account on this Money Follows. Everyone in it sees the group, adds expenses and settles up from
// their own account. Changes go to the server; the sheet waits for it before closing.

import { useMemo, useState } from 'react';
import { SignOut, X } from '@phosphor-icons/react';
import type { SharedGroup } from '@core/shared.ts';
import type { ColorName, GroupKind } from '@core/types.ts';
import { useAuth } from '@/data/auth';
import { useIsDesktop } from '@/data/hooks';
import { haptic } from '@/lib/haptics';
import { useGo } from '@/lib/nav';
import { useMoneyText } from '@/ui/Amount';
import { Button } from '@/ui/Button';
import { InlineInput, Segmented } from '@/ui/Controls';
import { FieldRow, Section } from '@/ui/List';
import { ActionSheet, Sheet, SheetButton } from '@/ui/Sheet';
import { toast } from '@/ui/Toast';
import { NativeSelect } from '../accounts/Form';
import { ColorPicker } from '../categories/Pickers';
import { GROUP_KIND_EMOJI, GROUP_KIND_LABEL } from '../groups/data';
import { addSharedMembers, createSharedGroup, nameIn, removeSharedMember, updateSharedGroup, useSharedGroupView, useSharedMemberMap, useSharedPeople, useSharedSnapshot } from './data';
import { SharedAvatar } from './parts';

interface Draft {
  name: string;
  kind: GroupKind;
  emoji: string;
  /** Typed by hand, so changing the kind leaves it. */
  emojiTouched: boolean;
  color: ColorName;
  /** People to add (not yet in the group). */
  adding: string[];
}

const blank = (): Draft => ({ name: '', kind: 'trip', emoji: GROUP_KIND_EMOJI.trip, emojiTouched: false, color: 'teal', adding: [] });

export function SharedGroupSheet({
  open,
  onClose,
  group,
  onSaved,
  onPrivate,
}: {
  open: boolean;
  onClose: () => void;
  group?: SharedGroup | null;
  onSaved?: (id: string) => void;
  /** Make a private group instead (people who are not on Money Follows). */
  onPrivate?: () => void;
}) {
  const snap = useSharedSnapshot();
  const people = useSharedPeople();
  const memberMap = useSharedMemberMap();
  const desktop = useIsDesktop();
  const role = useAuth((s) => s.role);
  const go = useGo();
  const money = useMoneyText();
  const me = snap.me;
  const current = useMemo(() => (group ? (memberMap.get(group.id) ?? []) : [me]), [group, memberMap, me]);
  const view = useSharedGroupView(group?.id ?? '');

  const load = (): Draft => (group ? { name: group.name, kind: group.kind, emoji: group.emoji ?? '', emojiTouched: true, color: group.color, adding: [] } : blank());
  const [draft, setDraft] = useState<Draft>(load);
  const [seen, setSeen] = useState(open);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [removing, setRemoving] = useState<string | null>(null);
  const [leaving, setLeaving] = useState(false);
  if (open !== seen) {
    setSeen(open);
    if (open) {
      setDraft(load());
      setError(null);
      setBusy(false);
    }
  }
  const set = (patch: Partial<Draft>) => setDraft((d) => ({ ...d, ...patch }));
  const editing = !!group;

  const available = useMemo(
    () => snap.people.filter((p) => p.user_id !== me && !current.includes(p.user_id) && !draft.adding.includes(p.user_id)),
    [snap.people, me, current, draft.adding],
  );
  const myNet = view.nets.get(me) ?? 0;

  const save = async () => {
    const name = draft.name.trim();
    if (!name) return setError('Give the group a name.');
    if (!editing && !draft.adding.length) return setError('Add at least one person.');
    setBusy(true);
    setError(null);
    const input = { name, kind: draft.kind, emoji: draft.emoji.trim() || null, color: draft.color };
    if (group) {
      const r = await updateSharedGroup(group.id, input);
      const r2 = r.ok ? await addSharedMembers(group.id, draft.adding) : r;
      setBusy(false);
      if (!r2.ok) return setError(r2.message);
      haptic('success');
      toast(`Saved ${name}`);
      onSaved?.(group.id);
      onClose();
    } else {
      const r = await createSharedGroup(input, draft.adding);
      setBusy(false);
      if (!r.ok) return setError(r.message);
      haptic('success');
      toast(`Made ${name}. Everyone in it can see it now.`);
      onSaved?.(r.value);
      onClose();
    }
  };

  const doRemove = async (userId: string) => {
    if (!group) return;
    setBusy(true);
    const r = await removeSharedMember(group.id, userId);
    setBusy(false);
    if (!r.ok) return setError(r.message);
    haptic('success');
    toast(`${nameIn(people, me, userId)} left ${group.name}`);
  };

  const doLeave = async () => {
    if (!group) return;
    setBusy(true);
    const r = await removeSharedMember(group.id, me);
    setBusy(false);
    if (!r.ok) return setError(r.message);
    haptic('success');
    onClose();
    toast(`You left ${group.name}. Its entries stay in your history.`);
    go('/people', 'pop', { replace: true });
  };

  return (
    <>
      <Sheet
        open={open}
        onClose={onClose}
        size="large"
        title={editing ? 'Edit group' : 'New shared group'}
        leading={<SheetButton onClick={onClose}>Cancel</SheetButton>}
        trailing={
          <SheetButton strong disabled={busy} onClick={save}>
            {busy ? 'Saving' : editing ? 'Save' : 'Make group'}
          </SheetButton>
        }
      >
        <form
          className="space-y-6 px-4 pt-2 pb-6"
          onSubmit={(e) => {
            e.preventDefault();
            save();
          }}
        >
          <Segmented<GroupKind>
            label="Kind"
            value={draft.kind}
            onChange={(kind) => set({ kind, emoji: draft.emojiTouched ? draft.emoji : GROUP_KIND_EMOJI[kind] })}
            options={(Object.keys(GROUP_KIND_LABEL) as GroupKind[]).map((k) => ({ value: k, label: GROUP_KIND_LABEL[k] }))}
          />

          <Section>
            <FieldRow label="Name">
              <InlineInput value={draft.name} maxLength={60} onChange={(e) => set({ name: e.target.value })} placeholder={draft.kind === 'trip' ? 'Goa trip' : draft.kind === 'home' ? 'Flat 4B' : 'Name'} autoComplete="off" autoCapitalize="words" enterKeyHint="done" aria-label="Name" autoFocus={!editing && desktop} />
            </FieldRow>
            <FieldRow label="Emoji">
              <InlineInput value={draft.emoji} maxLength={8} onChange={(e) => set({ emoji: e.target.value, emojiTouched: true })} placeholder="Optional" autoComplete="off" aria-label="Emoji" />
            </FieldRow>
          </Section>

          <div>
            <p className="eyebrow mb-2 px-4">Who is in it</p>
            <div className="card-flat overflow-hidden">
              {current.map((id) => (
                <div key={id} className="row flex min-h-14 items-center gap-3 pr-2 pl-4">
                  <SharedAvatar userId={id} me={me} people={people} size={32} />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-body">{nameIn(people, me, id)}</span>
                    {id !== me && people.get(id)?.email ? <span className="block truncate text-footnote text-ink-2">{people.get(id)!.email}</span> : null}
                  </span>
                  {editing && id !== me ? (
                    <button type="button" aria-label={`Take ${nameIn(people, me, id)} out of the group`} disabled={busy} onClick={() => setRemoving(id)} className="relative grid size-11 place-items-center rounded-full text-ink-3 hover:text-ink disabled:opacity-40">
                      <X size={16} weight="bold" aria-hidden />
                    </button>
                  ) : null}
                </div>
              ))}
              {draft.adding.map((id) => (
                <div key={id} className="row flex min-h-14 items-center gap-3 pr-2 pl-4">
                  <SharedAvatar userId={id} me={me} people={people} size={32} />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-body">{nameIn(people, me, id)}</span>
                    <span className="block truncate text-footnote text-ink-2">{editing ? 'Joins when you save' : people.get(id)?.email}</span>
                  </span>
                  <button type="button" aria-label={`Don't add ${nameIn(people, me, id)}`} onClick={() => set({ adding: draft.adding.filter((x) => x !== id) })} className="relative grid size-11 place-items-center rounded-full text-ink-3 hover:text-ink">
                    <X size={16} weight="bold" aria-hidden />
                  </button>
                </div>
              ))}
              {available.length ? (
                <FieldRow label={<span className="font-medium text-tint">Add a person</span>}>
                  <NativeSelect
                    value=""
                    aria-label="Add a person"
                    onChange={(e) => {
                      const id = e.target.value;
                      if (!id) return;
                      haptic();
                      set({ adding: [...draft.adding, id] });
                      setError(null);
                    }}
                  >
                    <option value="">Choose</option>
                    {available.map((p) => (
                      <option key={p.user_id} value={p.user_id}>
                        {p.name}
                      </option>
                    ))}
                  </NativeSelect>
                </FieldRow>
              ) : null}
            </div>
            <p className="mt-2 px-4 text-footnote text-ink-2">
              {available.length
                ? 'Everyone in it sees the group, adds expenses and settles up from their own account.'
                : snap.people.length <= 1
                  ? role === 'admin'
                    ? 'Nobody else has an account yet. Invite people from Settings, then add them here.'
                    : 'Nobody else has an account yet. Ask whoever invited you to invite them.'
                  : 'Everyone with an account is in it.'}
            </p>
          </div>

          <div>
            <p className="eyebrow mb-2 px-4">Colour</p>
            <div className="card-flat p-2">
              <ColorPicker value={draft.color} onChange={(color) => set({ color })} name="Group colour" />
            </div>
          </div>

          {error ? (
            <p role="alert" className="px-1 text-subhead font-medium text-bad">
              {error}
            </p>
          ) : null}
          <button type="submit" hidden />

          {group ? (
            <div className="space-y-2 pt-2">
              {myNet === 0 ? (
                <Button variant="destructive" block icon={<SignOut size={18} aria-hidden />} disabled={busy} onClick={() => setLeaving(true)}>
                  Leave group
                </Button>
              ) : (
                <p className="px-2 text-center text-footnote text-ink-2">
                  Settle up before you leave: {myNet > 0 ? `you are owed ${money(myNet)}` : `you owe ${money(-myNet)}`}.
                </p>
              )}
            </div>
          ) : onPrivate ? (
            <p className="px-2 text-center text-footnote text-ink-2">
              Splitting with people who are not on Money Follows?{' '}
              <button
                type="button"
                className="font-medium text-tint underline-offset-2 hover:underline"
                onClick={() => {
                  onClose();
                  onPrivate();
                }}
              >
                Make a private group
              </button>
            </p>
          ) : null}
        </form>
      </Sheet>
      <ActionSheet
        open={!!removing}
        onClose={() => setRemoving(null)}
        title={removing ? `Take ${nameIn(people, me, removing)} out of ${group?.name ?? 'the group'}?` : undefined}
        message="Only once their balance is zero. Their past expenses stay in the group."
        actions={[{ label: 'Take out', tone: 'destructive', onSelect: () => removing && doRemove(removing) }]}
      />
      <ActionSheet
        open={leaving}
        onClose={() => setLeaving(false)}
        title={group ? `Leave ${group.name}?` : undefined}
        message="You stop seeing it. Its entries stay in your history, and someone in it can add you back."
        actions={[{ label: 'Leave group', tone: 'destructive', onSelect: doLeave }]}
      />
    </>
  );
}
