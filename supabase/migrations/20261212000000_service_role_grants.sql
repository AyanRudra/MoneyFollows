-- Newer Supabase projects no longer give the API roles access to new tables by default.
-- The init migration already grants `authenticated` exactly what the app needs and revokes
-- `anon` table by table, but it relied on the old default for `service_role`. The `api` Edge
-- Function uses the service role for every server-side query (tick, connector, capture,
-- share pages, account), so grant it explicitly here, including tables added later.
-- The service role stays server-only; anon and authenticated grants are unchanged.

grant usage on schema public to service_role;
grant select, insert, update, delete on all tables in schema public to service_role;
grant usage, select on all sequences in schema public to service_role;

alter default privileges in schema public grant select, insert, update, delete on tables to service_role;
alter default privileges in schema public grant usage, select on sequences to service_role;
