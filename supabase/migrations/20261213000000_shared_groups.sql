-- Shared groups: a group (a trip, a flat, an event) whose members are accounts on this Money
-- Follows. Every member sees the group, adds expenses and records settle-ups; each member's own
-- ledger then gets their side of it (their share as spending, their account moving when they
-- pay), written by their own app. Nobody ever writes another person's ledger.
--
-- Reads go through mf_shared_snapshot() and writes through the mf_shared_* functions below, which
-- check membership and that every split adds up. The select policies on the tables are there for
-- Realtime (change events reach members only); nothing can write the tables directly.
--
-- People are referenced by account id. Expenses and settle-ups keep plain ids (no foreign key) so a
-- group's history survives when someone deletes their account; membership rows go with it.
-- Amounts are in rupees (paise), like the rest of an India-first ledger.

-- ─── Tables ────────────────────────────────────────────────────────────────
create table public.shared_groups (
  id uuid primary key default gen_random_uuid(),
  created_by uuid not null,
  name text not null check (char_length(name) between 1 and 60),
  kind text not null default 'trip' check (kind in ('trip', 'home', 'event', 'other')),
  emoji text check (emoji is null or char_length(emoji) <= 8),
  color public.mf_color not null default 'teal',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz
);

create table public.shared_members (
  group_id uuid not null references public.shared_groups (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  added_by uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  left_at timestamptz,
  primary key (group_id, user_id)
);
create index shared_members_user on public.shared_members (user_id) where left_at is null;

create table public.shared_expenses (
  id uuid primary key default gen_random_uuid(),
  group_id uuid not null references public.shared_groups (id) on delete cascade,
  created_by uuid not null,
  paid_by uuid not null,
  amount bigint not null check (amount > 0 and amount <= 100000000000),
  description text not null check (char_length(description) between 1 and 80),
  -- The adder's category name, so each member's copy can land in their own category of that name.
  category_hint text check (category_hint is null or char_length(category_hint) <= 60),
  -- The payer's own account. Only set when the payer added it; only ever shown back to the payer.
  payer_account_id uuid,
  occurred_at timestamptz not null default now(),
  note text check (note is null or char_length(note) <= 500),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz
);
create index shared_expenses_group on public.shared_expenses (group_id);

create table public.shared_splits (
  expense_id uuid not null references public.shared_expenses (id) on delete cascade,
  user_id uuid not null,
  amount bigint not null check (amount > 0),
  primary key (expense_id, user_id)
);

create table public.shared_settlements (
  id uuid primary key default gen_random_uuid(),
  group_id uuid not null references public.shared_groups (id) on delete cascade,
  created_by uuid not null,
  from_user uuid not null,
  to_user uuid not null,
  amount bigint not null check (amount > 0 and amount <= 100000000000),
  -- Each side's own account, set only by that side; only ever shown back to them.
  from_account_id uuid,
  to_account_id uuid,
  occurred_at timestamptz not null default now(),
  note text check (note is null or char_length(note) <= 500),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  check (from_user <> to_user)
);
create index shared_settlements_group on public.shared_settlements (group_id);

create trigger touch_updated_at before update on public.shared_groups for each row execute function private.touch_updated_at();
create trigger touch_updated_at before update on public.shared_members for each row execute function private.touch_updated_at();
create trigger touch_updated_at before update on public.shared_expenses for each row execute function private.touch_updated_at();
create trigger touch_updated_at before update on public.shared_settlements for each row execute function private.touch_updated_at();

-- ─── Helpers ───────────────────────────────────────────────────────────────
-- Is the signed-in person a current member of this group? (Only ever answers about the caller.)
create or replace function public.mf_is_shared_member(p_group uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.shared_members m
     where m.group_id = p_group and m.user_id = (select auth.uid()) and m.left_at is null
  );
$$;

create or replace function private.shared_active(p_group uuid, p_user uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.shared_members m where m.group_id = p_group and m.user_id = p_user and m.left_at is null);
$$;

-- A member's balance in a group: positive = the group owes them.
create or replace function private.shared_net(p_group uuid, p_user uuid)
returns bigint language sql stable security definer set search_path = '' as $$
  select coalesce((select sum(e.amount) from public.shared_expenses e where e.group_id = p_group and e.paid_by = p_user and e.deleted_at is null), 0)
       - coalesce((select sum(s.amount) from public.shared_splits s join public.shared_expenses e on e.id = s.expense_id
                     where e.group_id = p_group and e.deleted_at is null and s.user_id = p_user), 0)
       + coalesce((select sum(t.amount) from public.shared_settlements t where t.group_id = p_group and t.from_user = p_user and t.deleted_at is null), 0)
       - coalesce((select sum(t.amount) from public.shared_settlements t where t.group_id = p_group and t.to_user = p_user and t.deleted_at is null), 0);
$$;

create or replace function private.shared_me()
returns uuid language plpgsql stable set search_path = '' as $$
declare me uuid := auth.uid();
begin
  if me is null then raise exception 'Sign in first.' using errcode = '42501'; end if;
  return me;
end $$;

-- ─── Row-level security (reads, for Realtime) ─────────────────────────────
alter table public.shared_groups enable row level security;
alter table public.shared_members enable row level security;
alter table public.shared_expenses enable row level security;
alter table public.shared_splits enable row level security;
alter table public.shared_settlements enable row level security;

create policy "Members read the group" on public.shared_groups for select to authenticated using (public.mf_is_shared_member(id));
create policy "Members read the members" on public.shared_members for select to authenticated using (public.mf_is_shared_member(group_id));
create policy "Members read expenses" on public.shared_expenses for select to authenticated using (public.mf_is_shared_member(group_id));
create policy "Members read splits" on public.shared_splits for select to authenticated
  using (exists (select 1 from public.shared_expenses e where e.id = expense_id and public.mf_is_shared_member(e.group_id)));
create policy "Members read settle-ups" on public.shared_settlements for select to authenticated using (public.mf_is_shared_member(group_id));

revoke all on public.shared_groups, public.shared_members, public.shared_expenses, public.shared_splits, public.shared_settlements from anon, authenticated;
grant select on public.shared_groups, public.shared_members, public.shared_splits to authenticated;
-- Every column but the account ids: a member's account stays theirs, in table reads and in Realtime
-- events alike (Realtime sends only the columns the subscriber may select).
grant select (id, group_id, created_by, paid_by, amount, description, category_hint, occurred_at, note, created_at, updated_at, deleted_at)
  on public.shared_expenses to authenticated;
grant select (id, group_id, created_by, from_user, to_user, amount, occurred_at, note, created_at, updated_at, deleted_at)
  on public.shared_settlements to authenticated;
grant select, insert, update, delete on public.shared_groups, public.shared_members, public.shared_expenses, public.shared_splits, public.shared_settlements to service_role;

alter publication supabase_realtime add table public.shared_groups, public.shared_members, public.shared_expenses, public.shared_settlements;

-- ─── Reading ───────────────────────────────────────────────────────────────
-- Everything the app needs in one call: my groups, their members, live expenses with splits,
-- live settle-ups, and the people on this Money Follows (for names and the member picker).
create or replace function public.mf_shared_snapshot()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  me uuid := private.shared_me();
  gids uuid[];
begin
  select coalesce(array_agg(m.group_id), '{}') into gids from public.shared_members m where m.user_id = me and m.left_at is null;
  return jsonb_build_object(
    'me', me,
    'groups', coalesce((
      select jsonb_agg(jsonb_build_object('id', g.id, 'created_by', g.created_by, 'name', g.name, 'kind', g.kind, 'emoji', g.emoji, 'color', g.color, 'created_at', g.created_at, 'updated_at', g.updated_at) order by g.created_at desc)
        from public.shared_groups g where g.id = any(gids) and g.deleted_at is null), '[]'::jsonb),
    'members', coalesce((
      select jsonb_agg(jsonb_build_object('group_id', m.group_id, 'user_id', m.user_id, 'created_at', m.created_at, 'left_at', m.left_at))
        from public.shared_members m where m.group_id = any(gids)), '[]'::jsonb),
    'expenses', coalesce((
      select jsonb_agg(jsonb_build_object(
          'id', e.id, 'group_id', e.group_id, 'created_by', e.created_by, 'paid_by', e.paid_by, 'amount', e.amount,
          'description', e.description, 'category_hint', e.category_hint,
          'payer_account_id', case when e.paid_by = me then e.payer_account_id end,
          'occurred_at', e.occurred_at, 'note', e.note, 'created_at', e.created_at, 'updated_at', e.updated_at,
          'splits', coalesce((select jsonb_agg(jsonb_build_object('user_id', s.user_id, 'amount', s.amount)) from public.shared_splits s where s.expense_id = e.id), '[]'::jsonb)
        ) order by e.occurred_at desc)
        from public.shared_expenses e where e.group_id = any(gids) and e.deleted_at is null), '[]'::jsonb),
    'settlements', coalesce((
      select jsonb_agg(jsonb_build_object(
          'id', t.id, 'group_id', t.group_id, 'created_by', t.created_by, 'from_user', t.from_user, 'to_user', t.to_user, 'amount', t.amount,
          'from_account_id', case when t.from_user = me then t.from_account_id end,
          'to_account_id', case when t.to_user = me then t.to_account_id end,
          'occurred_at', t.occurred_at, 'note', t.note, 'created_at', t.created_at, 'updated_at', t.updated_at
        ) order by t.occurred_at desc)
        from public.shared_settlements t where t.group_id = any(gids) and t.deleted_at is null), '[]'::jsonb),
    'people', coalesce((
      select jsonb_agg(jsonb_build_object('user_id', d.id, 'name', d.name, 'email', d.email) order by lower(d.name))
        from (select u.id, coalesce(nullif(btrim(p.display_name), ''), split_part(u.email, '@', 1)) as name, u.email
                from auth.users u left join public.profiles p on p.id = u.id) d), '[]'::jsonb)
  );
end $$;

-- ─── Groups and members ────────────────────────────────────────────────────
create or replace function public.mf_shared_create_group(p_name text, p_kind text, p_emoji text, p_color text, p_members uuid[])
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  me uuid := private.shared_me();
  gid uuid;
begin
  if cardinality(coalesce(p_members, '{}')) > 50 then raise exception 'A group can have up to 50 people.' using errcode = '22023'; end if;
  insert into public.shared_groups (created_by, name, kind, emoji, color)
  values (me, btrim(p_name), coalesce(p_kind, 'trip'), nullif(btrim(coalesce(p_emoji, '')), ''), coalesce(p_color, 'teal')::public.mf_color)
  returning id into gid;
  insert into public.shared_members (group_id, user_id, added_by) values (gid, me, me);
  insert into public.shared_members (group_id, user_id, added_by)
    select gid, u.id, me from auth.users u where u.id = any(coalesce(p_members, '{}')) and u.id <> me
    on conflict do nothing;
  return gid;
end $$;

create or replace function public.mf_shared_update_group(p_group uuid, p_name text, p_kind text, p_emoji text, p_color text)
returns void language plpgsql security definer set search_path = '' as $$
declare me uuid := private.shared_me();
begin
  if not private.shared_active(p_group, me) then raise exception 'You are not in this group.' using errcode = '42501'; end if;
  update public.shared_groups
     set name = btrim(p_name), kind = coalesce(p_kind, kind), emoji = nullif(btrim(coalesce(p_emoji, '')), ''), color = coalesce(p_color::public.mf_color, color)
   where id = p_group;
end $$;

create or replace function public.mf_shared_add_members(p_group uuid, p_members uuid[])
returns void language plpgsql security definer set search_path = '' as $$
declare me uuid := private.shared_me();
begin
  if not private.shared_active(p_group, me) then raise exception 'You are not in this group.' using errcode = '42501'; end if;
  if (select count(*) from public.shared_members m where m.group_id = p_group and m.left_at is null) + cardinality(coalesce(p_members, '{}')) > 50 then
    raise exception 'A group can have up to 50 people.' using errcode = '22023';
  end if;
  insert into public.shared_members (group_id, user_id, added_by)
    select p_group, u.id, me from auth.users u where u.id = any(coalesce(p_members, '{}'))
    on conflict (group_id, user_id) do update set left_at = null, added_by = excluded.added_by
      where public.shared_members.left_at is not null;
end $$;

-- Take someone out of the group, or leave it yourself. Only once their balance is zero, so nobody
-- walks away from money they owe or are owed.
create or replace function public.mf_shared_remove_member(p_group uuid, p_user uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare me uuid := private.shared_me();
begin
  if not private.shared_active(p_group, me) then raise exception 'You are not in this group.' using errcode = '42501'; end if;
  if private.shared_net(p_group, p_user) <> 0 then
    raise exception 'Settle up first: there is still a balance to clear.' using errcode = '22023';
  end if;
  update public.shared_members set left_at = now() where group_id = p_group and user_id = p_user and left_at is null;
end $$;

-- ─── Expenses ──────────────────────────────────────────────────────────────
-- Add or change an expense with its split, all at once. Only whoever added an expense changes it.
-- p_expense: { id, group_id, paid_by, amount, description, category_hint, payer_account_id,
--              occurred_at, note, splits: [{ user_id, amount }] }
create or replace function public.mf_shared_save_expense(p_expense jsonb)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  me uuid := private.shared_me();
  v_id uuid := coalesce(nullif(p_expense->>'id', '')::uuid, gen_random_uuid());
  v_group uuid := (p_expense->>'group_id')::uuid;
  v_paid_by uuid := (p_expense->>'paid_by')::uuid;
  v_amount bigint := (p_expense->>'amount')::bigint;
  v_old public.shared_expenses;
  v_exists boolean;
  v_total bigint;
  v_count integer;
  v_people integer;
  v_bad integer;
begin
  if not private.shared_active(v_group, me) then raise exception 'You are not in this group.' using errcode = '42501'; end if;
  select * into v_old from public.shared_expenses where id = v_id;
  v_exists := found;
  if v_exists and (v_old.created_by <> me or v_old.group_id <> v_group) then
    raise exception 'Only the person who added this expense can change it.' using errcode = '42501';
  end if;
  if not private.shared_active(v_group, v_paid_by) then raise exception 'Whoever paid must be in the group.' using errcode = '22023'; end if;

  select coalesce(sum((s->>'amount')::bigint), 0), count(*), count(distinct s->>'user_id'),
         count(*) filter (where (s->>'amount')::bigint <= 0 or not private.shared_active(v_group, (s->>'user_id')::uuid))
    into v_total, v_count, v_people, v_bad
    from jsonb_array_elements(coalesce(p_expense->'splits', '[]'::jsonb)) s;
  if v_count = 0 or v_bad > 0 or v_people <> v_count then raise exception 'Split it between people in the group.' using errcode = '22023'; end if;
  if v_total <> v_amount then raise exception 'The split has to add up to the amount.' using errcode = '22023'; end if;

  insert into public.shared_expenses (id, group_id, created_by, paid_by, amount, description, category_hint, payer_account_id, occurred_at, note)
  values (
    v_id, v_group, me, v_paid_by, v_amount, btrim(p_expense->>'description'),
    nullif(btrim(coalesce(p_expense->>'category_hint', '')), ''),
    case when v_paid_by = me then nullif(p_expense->>'payer_account_id', '')::uuid end,
    coalesce(nullif(p_expense->>'occurred_at', '')::timestamptz, now()),
    nullif(btrim(coalesce(p_expense->>'note', '')), '')
  )
  on conflict (id) do update set
    paid_by = excluded.paid_by, amount = excluded.amount, description = excluded.description,
    category_hint = excluded.category_hint, payer_account_id = excluded.payer_account_id,
    occurred_at = excluded.occurred_at, note = excluded.note, deleted_at = null;

  delete from public.shared_splits where expense_id = v_id;
  insert into public.shared_splits (expense_id, user_id, amount)
    select v_id, (s->>'user_id')::uuid, (s->>'amount')::bigint from jsonb_array_elements(p_expense->'splits') s;
  return v_id;
end $$;

-- Delete an expense (or bring it back, for Undo). Only whoever added it.
create or replace function public.mf_shared_delete_expense(p_id uuid, p_restore boolean default false)
returns void language plpgsql security definer set search_path = '' as $$
declare me uuid := private.shared_me();
begin
  update public.shared_expenses set deleted_at = case when p_restore then null else now() end
   where id = p_id and created_by = me and private.shared_active(group_id, me);
  if not found then raise exception 'Only the person who added this expense can delete it.' using errcode = '42501'; end if;
end $$;

-- ─── Settle-ups ────────────────────────────────────────────────────────────
-- p_settlement: { id, group_id, from_user, to_user, amount, account_id, occurred_at, note }
-- account_id is the caller's own account and is kept only on the caller's side.
create or replace function public.mf_shared_save_settlement(p_settlement jsonb)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  me uuid := private.shared_me();
  v_id uuid := coalesce(nullif(p_settlement->>'id', '')::uuid, gen_random_uuid());
  v_group uuid := (p_settlement->>'group_id')::uuid;
  v_from uuid := (p_settlement->>'from_user')::uuid;
  v_to uuid := (p_settlement->>'to_user')::uuid;
  v_account uuid := nullif(p_settlement->>'account_id', '')::uuid;
begin
  if not private.shared_active(v_group, me) then raise exception 'You are not in this group.' using errcode = '42501'; end if;
  if not private.shared_active(v_group, v_from) or not private.shared_active(v_group, v_to) then
    raise exception 'Both people must be in the group.' using errcode = '22023';
  end if;
  insert into public.shared_settlements (id, group_id, created_by, from_user, to_user, amount, from_account_id, to_account_id, occurred_at, note)
  values (
    v_id, v_group, me, v_from, v_to, (p_settlement->>'amount')::bigint,
    case when v_from = me then v_account end,
    case when v_to = me then v_account end,
    coalesce(nullif(p_settlement->>'occurred_at', '')::timestamptz, now()),
    nullif(btrim(coalesce(p_settlement->>'note', '')), '')
  )
  on conflict (id) do nothing;
  return v_id;
end $$;

create or replace function public.mf_shared_delete_settlement(p_id uuid, p_restore boolean default false)
returns void language plpgsql security definer set search_path = '' as $$
declare me uuid := private.shared_me();
begin
  update public.shared_settlements set deleted_at = case when p_restore then null else now() end
   where id = p_id and created_by = me and private.shared_active(group_id, me);
  if not found then raise exception 'Only the person who recorded this payment can delete it.' using errcode = '42501'; end if;
end $$;

-- ─── Who may call what ─────────────────────────────────────────────────────
revoke all on function public.mf_is_shared_member(uuid) from public, anon;
revoke all on function public.mf_shared_snapshot() from public, anon;
revoke all on function public.mf_shared_create_group(text, text, text, text, uuid[]) from public, anon;
revoke all on function public.mf_shared_update_group(uuid, text, text, text, text) from public, anon;
revoke all on function public.mf_shared_add_members(uuid, uuid[]) from public, anon;
revoke all on function public.mf_shared_remove_member(uuid, uuid) from public, anon;
revoke all on function public.mf_shared_save_expense(jsonb) from public, anon;
revoke all on function public.mf_shared_delete_expense(uuid, boolean) from public, anon;
revoke all on function public.mf_shared_save_settlement(jsonb) from public, anon;
revoke all on function public.mf_shared_delete_settlement(uuid, boolean) from public, anon;
revoke all on function private.shared_active(uuid, uuid) from public, anon, authenticated;
revoke all on function private.shared_net(uuid, uuid) from public, anon, authenticated;
revoke all on function private.shared_me() from public, anon, authenticated;

grant execute on function public.mf_is_shared_member(uuid) to authenticated;
grant execute on function public.mf_shared_snapshot() to authenticated;
grant execute on function public.mf_shared_create_group(text, text, text, text, uuid[]) to authenticated;
grant execute on function public.mf_shared_update_group(uuid, text, text, text, text) to authenticated;
grant execute on function public.mf_shared_add_members(uuid, uuid[]) to authenticated;
grant execute on function public.mf_shared_remove_member(uuid, uuid) to authenticated;
grant execute on function public.mf_shared_save_expense(jsonb) to authenticated;
grant execute on function public.mf_shared_delete_expense(uuid, boolean) to authenticated;
grant execute on function public.mf_shared_save_settlement(jsonb) to authenticated;
grant execute on function public.mf_shared_delete_settlement(uuid, boolean) to authenticated;
