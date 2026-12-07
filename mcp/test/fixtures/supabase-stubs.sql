-- Just enough of Supabase (roles, auth.uid, storage tables) to run the migrations in a
-- plain postgres:17 container. Used by test/e2e-local.sh.
create role authenticated nologin; create role anon nologin; create role service_role nologin bypassrls;
create schema auth;
create table auth.users (id uuid primary key);
create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
create schema storage;
create table storage.buckets (id text primary key, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
create table storage.objects (id uuid primary key default gen_random_uuid(), bucket_id text, name text);
alter table storage.objects enable row level security;
create function storage.foldername(name text) returns text[] language sql immutable as $$ select (string_to_array(name, '/'))[1:array_length(string_to_array(name, '/'),1)-1] $$;
grant usage on schema public, auth, storage to authenticated;
-- PostgREST logs in as authenticator and switches to the role in the JWT.
create role authenticator login password 'pw' noinherit;
grant service_role, anon, authenticated to authenticator;
grant usage on schema public, auth, storage to anon, service_role;
alter default privileges in schema public grant all on tables to service_role;
alter default privileges in schema public grant all on sequences to service_role;
