// People: who owes you and who you owe, then your groups and trips. It is the People tab (and the
// Mac sidebar item). The top card is the one number that matters; below it, people grouped by who
// owes whom, so what needs a nudge is first.

import { useMemo, useState } from 'react';
import { Link } from 'react-router';
import { CaretRight, HandCoins, Plus, UsersThree } from '@phosphor-icons/react';
import { owedTotals } from '@core/people.ts';
import { spokenAmountText } from '@/features/settings/privacy';
import type { Person } from '@core/types.ts';
import { useBaseCurrency } from '@/data/hooks';
import { useGo } from '@/lib/nav';
import { usePrefs } from '@/lib/prefs';
import { Amount } from '@/ui/Amount';
import { Button, IconButton } from '@/ui/Button';
import { Section } from '@/ui/List';
import { Screen } from '@/ui/Screen';
import { Collapse } from '@/ui/Motion';
import { GroupRow } from '../groups/GroupRow';
import { GroupSheet } from '../groups/GroupSheet';
import { useGroups, useMemberMap } from '../groups/data';
import { SharedGroupSheet } from '../shared/SharedGroupSheet';
import { SharedGroupRow } from '../shared/parts';
import { useShared, useSharedGroupActivity, useSharedGroups, useSharedMemberMap, useSharedNets, useSharedPeople, useSharedSnapshot, useSharedTotals } from '../shared/data';
import { LendSheet } from './LendSheet';
import { PersonAvatar } from './PersonAvatar';
import { PersonSheet } from './PersonSheet';
import { sortBalances, useAllPeople, usePersonBalances } from './data';
import { BalanceAmount, EmptyCard, balanceWord } from './parts';

export function PeopleScreen() {
  const go = useGo();
  const everyone = useAllPeople();
  const balances = usePersonBalances();
  const groups = useGroups();
  const members = useMemberMap();
  const [adding, setAdding] = useState(false);
  const [lending, setLending] = useState(false);
  const [newGroup, setNewGroup] = useState(false);
  const [newShared, setNewShared] = useState(false);
  const sharedGroups = useSharedGroups();
  const sharedMembers = useSharedMemberMap();
  const sharedNets = useSharedNets();
  const sharedActive = useSharedGroupActivity();
  const sharedPeople = useSharedPeople();
  const me = useSharedSnapshot().me;
  const sharedTotals = useSharedTotals();
  // Shared groups need the server set up for them; until then a new group is a private one.
  const sharedReady = useShared((s) => s.status !== 'unavailable');
  const groupCount = sharedGroups.length + groups.length;
  const [showArchived, setShowArchived] = useState(false);

  const { listed, archived } = useMemo(() => {
    const live = everyone.filter((p) => !p.archived || (balances.get(p.id) ?? 0) !== 0);
    return { listed: live, archived: everyone.filter((p) => !live.includes(p)) };
  }, [everyone, balances]);
  const sections = useMemo(() => sortBalances(listed, balances), [listed, balances]);
  const totals = useMemo(() => {
    const own = owedTotals(new Map(listed.map((p) => [p.id, balances.get(p.id) ?? 0])));
    return { owedToMe: own.owedToMe + sharedTotals.owedToMe, iOwe: own.iOwe + sharedTotals.iOwe };
  }, [listed, balances, sharedTotals]);
  const currency = useBaseCurrency();
  const hideAmounts = usePrefs((s) => s.hideAmounts);
  const open = totals.owedToMe > 0 || totals.iOwe > 0;

  return (
    <Screen
      title="People"
      ambient
      width="wide"
      trailing={
        <IconButton label="Add person" onClick={() => setAdding(true)}>
          <Plus size={22} weight="bold" />
        </IconButton>
      }
    >
      <div className="flex flex-col gap-5">
        {everyone.length === 0 && groupCount === 0 ? (
          <EmptyCard
            title="No one yet"
            action={
              <div className="flex flex-col items-center gap-2">
                <Button onClick={() => setAdding(true)} icon={<Plus size={18} weight="bold" aria-hidden />}>
                  Add a person
                </Button>
                {/* A fresh account has no group yet, so the Groups section isn't on screen: start one here. */}
                <Button variant="tinted" onClick={() => (sharedReady ? setNewShared(true) : setNewGroup(true))} icon={<UsersThree size={18} weight="bold" aria-hidden />}>
                  New group or trip
                </Button>
              </div>
            }
          >
            Add the friends you split with, or start a group with people who have Money Follows accounts.
          </EmptyCard>
        ) : (
          <>
            <section className="hero p-5" aria-label={open ? `You are owed ${spokenAmountText(totals.owedToMe, currency, hideAmounts)}. You owe ${spokenAmountText(totals.iOwe, currency, hideAmounts)}.` : 'All square'}>
              {open ? (
                <div className="grid grid-cols-2 gap-4">
                  <div>
                    <p className="text-subhead font-medium text-ink-2">You are owed</p>
                    <Amount value={totals.owedToMe} size="large" kind="neutral" roll className={totals.owedToMe > 0 ? 'text-income' : ''} />
                  </div>
                  <div>
                    <p className="text-subhead font-medium text-ink-2">You owe</p>
                    <Amount value={totals.iOwe} size="large" kind="neutral" roll />
                  </div>
                </div>
              ) : (
                <div>
                  <p className="type-display text-title2">All square</p>
                  <p className="mt-0.5 text-subhead text-ink-2">Nobody owes anybody right now.</p>
                </div>
              )}
            </section>

            <Button variant="tinted" block icon={<HandCoins size={18} aria-hidden />} onClick={() => setLending(true)}>
              Lend or borrow
            </Button>

            <div className="lg:grid lg:grid-cols-2 lg:items-start lg:gap-x-6">
              <div>
                {sections.owesYou.length ? (
                  <Section title="Owes you">
                    {sections.owesYou.map((p) => (
                      <PersonRow key={p.id} person={p} balance={balances.get(p.id) ?? 0} />
                    ))}
                  </Section>
                ) : null}
                {sections.youOwe.length ? (
                  <Section title="You owe">
                    {sections.youOwe.map((p) => (
                      <PersonRow key={p.id} person={p} balance={balances.get(p.id) ?? 0} />
                    ))}
                  </Section>
                ) : null}
                {sections.settled.length ? (
                  <Section title={open ? 'Settled' : 'People'}>
                    {sections.settled.map((p) => (
                      <PersonRow key={p.id} person={p} balance={0} />
                    ))}
                  </Section>
                ) : null}
                {archived.length ? (
                  <div className="mt-4">
                    <button type="button" aria-expanded={showArchived} onClick={() => setShowArchived((v) => !v)} className="flex h-11 items-center gap-1 px-4 text-subhead font-medium text-ink-2">
                      Archived ({archived.length})
                      <CaretRight size={13} weight="bold" className={`transition-transform duration-200 ${showArchived ? 'rotate-90' : ''}`} aria-hidden />
                    </button>
                    <Collapse show={showArchived}>
                      <Section>
                        {archived.map((p) => (
                          <PersonRow key={p.id} person={p} balance={0} />
                        ))}
                      </Section>
                    </Collapse>
                  </div>
                ) : null}
              </div>

              <div className="mt-7 lg:mt-0">
              <Section title="Groups and trips">
                {sharedGroups.slice(0, 4).map((g) => (
                  <SharedGroupRow key={g.id} group={g} members={sharedMembers.get(g.id) ?? []} net={sharedNets.get(g.id) ?? 0} active={sharedActive.has(g.id)} me={me} people={sharedPeople} />
                ))}
                {groups.slice(0, Math.max(0, 4 - sharedGroups.length)).map((g) => (
                  <GroupRow key={g.id} group={g} members={members.get(g.id)?.length ?? 0} />
                ))}
                {groupCount > 4 ? (
                  <Link to="/groups" className="row flex min-h-12 items-center justify-between px-4 text-body font-medium text-tint hover:bg-press/60 active:bg-press">
                    All {groupCount} groups
                    <CaretRight size={13} weight="bold" aria-hidden />
                  </Link>
                ) : null}
                <button type="button" onClick={() => (sharedReady ? setNewShared(true) : setNewGroup(true))} className="row flex min-h-12 w-full items-center gap-2 px-4 text-left text-body font-medium text-tint hover:bg-press/60 active:bg-press">
                  <Plus size={16} weight="bold" aria-hidden />
                  New group or trip
                </button>
              </Section>
              </div>
            </div>
          </>
        )}
      </div>
      <PersonSheet open={adding} onClose={() => setAdding(false)} />
      <LendSheet open={lending} onClose={() => setLending(false)} />
      <GroupSheet open={newGroup} onClose={() => setNewGroup(false)} />
      <SharedGroupSheet open={newShared} onClose={() => setNewShared(false)} onSaved={(id) => go(`/shared/${id}`)} onPrivate={() => setNewGroup(true)} />
    </Screen>
  );
}

function PersonRow({ person, balance }: { person: Person; balance: number }) {
  const currency = useBaseCurrency();
  const hideAmounts = usePrefs((s) => s.hideAmounts);
  const word = balanceWord(balance);
  return (
    <Link
      to={`/people/${person.id}`}
      aria-label={balance === 0 ? `${person.name}, settled` : `${person.name}, ${word} ${spokenAmountText(Math.abs(balance), currency, hideAmounts)}`}
      className="row flex min-h-[60px] items-center gap-3 pr-4 pl-4 text-left transition-colors duration-150 hover:bg-press/60 active:bg-press"
      onClick={() => (document.documentElement.dataset.nav = 'push')}
    >
      <PersonAvatar person={person} size={40} />
      <span className="flex min-w-0 flex-1 items-center gap-3 self-stretch py-2.5 [.row:not(:last-child)_&]:shadow-[inset_0_-0.5px_0_0_var(--color-hairline)]">
        <span className="min-w-0 flex-1">
          <span className="block truncate text-body">{person.name}</span>
          {person.archived ? <span className="block text-footnote text-ink-2">Archived</span> : person.upi_id ? <span className="block truncate text-footnote text-ink-2">{person.upi_id}</span> : null}
        </span>
        <span className="shrink-0 text-right" aria-hidden>
          {balance === 0 ? (
            <span className="text-subhead text-ink-2">Settled</span>
          ) : (
            <>
              <BalanceAmount balance={balance} size="body" />
              <span className="block text-footnote text-ink-2">{word}</span>
            </>
          )}
        </span>
        <CaretRight size={13} weight="bold" className="shrink-0 text-ink-3/80" aria-hidden />
      </span>
    </Link>
  );
}
