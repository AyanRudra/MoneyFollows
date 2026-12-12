-- Money Follows is invite-only. The first account is the admin; everyone after that joins
-- with a single-use invite the admin makes in Settings. Row-level security already limits
-- every row to its user_id, so each person gets their own private ledger.
--
-- Accounts are created by the `api` function (POST /account), which claims the invite first.
-- The guard below refuses any new auth.users row without a fresh claim, so even turning on
-- public sign-up in Supabase by mistake can't let strangers in.

drop trigger if exists mf_single_owner on auth.users;
drop function if exists private.guard_single_owner();

-- ─── Invites ───────────────────────────────────────────────────────────────
-- Only a SHA-256 hash of each code is stored; the link is shown to the admin once.
create table public.invites (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  code_hash text not null unique check (code_hash ~ '^[0-9a-f]{64}$'),
  label text check (label is null or char_length(label) <= 80),
  expires_at timestamptz not null default now() + interval '7 days',
  claimed_email text check (claimed_email is null or char_length(claimed_email) <= 320),
  claimed_at timestamptz,
  used_by uuid references auth.users (id) on delete set null,
  used_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  check (expires_at > created_at and expires_at <= created_at + interval '30 days')
);
create index invites_user on public.invites (user_id);
create index invites_open_claims on public.invites (claimed_email) where used_at is null;

create trigger touch_updated_at before update on public.invites
  for each row execute function private.touch_updated_at();

-- The admin role lives in app_metadata, which only the server can set. 'owner' is the role
-- the single-owner version gave its account, so an account made before this change still counts.
alter table public.invites enable row level security;
create policy "Admin manages own invites" on public.invites for all to authenticated
  using (
    (select auth.uid()) = user_id
    and (select auth.jwt() -> 'app_metadata' ->> 'mf_role') in ('admin', 'owner')
  )
  with check (
    (select auth.uid()) = user_id
    and (select auth.jwt() -> 'app_metadata' ->> 'mf_role') in ('admin', 'owner')
  );
revoke all on public.invites from anon, authenticated;
-- The admin can make an invite and revoke it (deleted_at); claims and use are server-only.
grant select on public.invites to authenticated;
grant insert (user_id, code_hash, label, expires_at) on public.invites to authenticated;
grant update (deleted_at) on public.invites to authenticated;
grant select, insert, update, delete on public.invites to service_role;

-- ─── Claiming an invite (server only) ──────────────────────────────────────
-- Claim an invite for an email, atomically. Returns the invite id, or null when the code is
-- unknown, used, revoked, expired, or claimed for another email in the last 10 minutes. A
-- claim that never became an account (a closed tab, a failed request) frees up after that.
create or replace function public.mf_claim_invite(p_code_hash text, p_email text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare claimed uuid;
begin
  update public.invites
     set claimed_email = lower(p_email), claimed_at = now()
   where code_hash = p_code_hash
     and used_at is null
     and deleted_at is null
     and expires_at > now()
     and (claimed_at is null or claimed_at < now() - interval '10 minutes' or claimed_email = lower(p_email))
  returning id into claimed;
  return claimed;
end $$;

-- Give a claim back when the account couldn't be created.
create or replace function public.mf_release_invite(p_invite uuid)
returns void language sql security definer set search_path = '' as $$
  update public.invites set claimed_email = null, claimed_at = null where id = p_invite and used_at is null;
$$;

revoke all on function public.mf_claim_invite(text, text) from public, anon, authenticated;
revoke all on function public.mf_release_invite(uuid) from public, anon, authenticated;
grant execute on function public.mf_claim_invite(text, text) to service_role;
grant execute on function public.mf_release_invite(uuid) to service_role;

-- ─── Who may have an account ───────────────────────────────────────────────
-- The first account (the admin) needs nothing; every later one needs a fresh claim for its
-- email. The advisory lock makes two sign-ups at the same moment wait for each other, so only
-- one of them can be the first.
create or replace function private.guard_invite_only()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('mf_accounts'));
  if not exists (select 1 from auth.users) then
    return new;
  end if;
  if exists (
    select 1 from public.invites i
     where i.claimed_email = lower(new.email)
       and i.used_at is null
       and i.deleted_at is null
       and i.expires_at > now()
       and i.claimed_at > now() - interval '10 minutes'
  ) then
    return new;
  end if;
  raise exception 'Money Follows is invite-only.' using errcode = 'P0001';
end $$;

create trigger mf_invite_only before insert on auth.users
  for each row execute function private.guard_invite_only();

-- Mark the claimed invite as used by the new account.
create or replace function private.use_invite()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  update public.invites
     set used_by = new.id, used_at = now()
   where id = (
     select i.id from public.invites i
      where i.claimed_email = lower(new.email)
        and i.used_at is null
        and i.deleted_at is null
        and i.claimed_at > now() - interval '10 minutes'
      order by i.claimed_at desc
      limit 1
   );
  return new;
end $$;

create trigger mf_use_invite after insert on auth.users
  for each row execute function private.use_invite();
