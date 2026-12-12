// Small pieces the shared-group screens use: an avatar for an account, the group as a list row,
// and turning a picked day into the instant the server keeps.

import { Link } from 'react-router';
import { CaretRight } from '@phosphor-icons/react';
import { clock, zonedNow, zonedToUtc } from '@core/dates.ts';
import type { SharedGroup, SharedPerson } from '@core/shared.ts';
import type { ColorName, LocalDate, Minor } from '@core/types.ts';
import { spokenAmountText } from '@/features/settings/privacy';
import { useBaseCurrency } from '@/data/hooks';
import { usePrefs } from '@/lib/prefs';
import { GroupPlate } from '../groups/GroupRow';
import { PersonAvatar } from '../people/PersonAvatar';
import { BalanceAmount, firstName } from '../people/parts';

const COLORS: ColorName[] = ['blue', 'pink', 'orange', 'purple', 'green', 'teal', 'indigo', 'brown'];

/** The same colour for an account on every device. */
export function sharedColor(userId: string): ColorName {
  let h = 0;
  for (let i = 0; i < userId.length; i++) h = (h * 31 + userId.charCodeAt(i)) >>> 0;
  return COLORS[h % COLORS.length]!;
}

/** An account's avatar; the signed-in person is drawn as "you". */
export function SharedAvatar({ userId, me, people, size = 36, done }: { userId: string; me: string; people: Map<string, SharedPerson>; size?: number; done?: boolean }) {
  if (userId === me) return <PersonAvatar person={null} size={size} done={done} />;
  const name = people.get(userId)?.name ?? 'Someone';
  return <PersonAvatar person={{ name, color: sharedColor(userId), emoji: null }} size={size} done={done} />;
}

/** "You, Rahul and Dev". */
export function memberNames(ids: string[], me: string, people: Map<string, SharedPerson>): string {
  const names = [...ids].sort((a, b) => Number(b === me) - Number(a === me)).map((id) => (id === me ? 'You' : firstName(people.get(id)?.name ?? 'Someone')));
  if (names.length <= 1) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/** Today keeps the exact moment; another day keeps the current clock time on that day. */
export function instantOn(date: LocalDate, today: LocalDate, timeZone: string, now = new Date()): string {
  if (date === today) return now.toISOString();
  return zonedToUtc(date, clock(zonedNow(timeZone, now).minutes), timeZone).toISOString();
}

export function SharedGroupRow({ group, members, net, active, me, people }: { group: SharedGroup; members: string[]; net: Minor; active: boolean; me: string; people: Map<string, SharedPerson> }) {
  const currency = useBaseCurrency();
  const hideAmounts = usePrefs((s) => s.hideAmounts);
  const word = net === 0 ? (active ? 'settled' : 'no expenses yet') : net > 0 ? 'you are owed' : 'you owe';
  const who = memberNames(members, me, people);
  return (
    <Link
      to={`/shared/${group.id}`}
      aria-label={`${group.name}, shared with ${who}, ${net === 0 ? word : `${word} ${spokenAmountText(Math.abs(net), currency, hideAmounts)}`}`}
      className="row flex min-h-[60px] items-center gap-3 pr-4 pl-4 text-left transition-colors duration-150 hover:bg-press/60 active:bg-press"
      onClick={() => (document.documentElement.dataset.nav = 'push')}
    >
      <GroupPlate group={group} size={40} />
      <span className="flex min-w-0 flex-1 items-center gap-3 self-stretch py-2.5 [.row:not(:last-child)_&]:shadow-[inset_0_-0.5px_0_0_var(--color-hairline)]">
        <span className="min-w-0 flex-1">
          <span className="block truncate text-body">{group.name}</span>
          <span className="block truncate text-footnote text-ink-2">{who}</span>
        </span>
        <span className="shrink-0 text-right" aria-hidden>
          {net === 0 ? (
            <span className="text-subhead text-ink-2">{active ? 'Settled' : 'No expenses'}</span>
          ) : (
            <>
              <BalanceAmount balance={net} size="body" />
              <span className="block text-footnote text-ink-2">{word}</span>
            </>
          )}
        </span>
        <CaretRight size={13} weight="bold" className="shrink-0 text-ink-3/80" aria-hidden />
      </span>
    </Link>
  );
}
