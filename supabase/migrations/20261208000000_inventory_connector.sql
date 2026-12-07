-- Family Hub: Claude connector sign-in (2026-12-08). Step 3 of the inventory feature.
--
-- The inventory MCP server (mcp/, on Vercel) is its own small OAuth 2.1 server, because
-- claude.ai connects through OAuth and Family Hub only has native Sign in with Apple.
-- A signed-in member creates a one-time link code; the connector's sign-in page asks for
-- it, and from then on Claude holds tokens tied to that household.
--
-- Codes and tokens are stored only as SHA-256 hashes. These tables have row-level
-- security with no policies, so only the server (service role) reads them; members see
-- and revoke their connections through the functions at the bottom.

create table public.inv_link_codes (
  code_hash     text primary key,
  household_id  uuid not null references public.households on delete cascade,
  member_id     uuid references public.members on delete set null,
  created_at    timestamptz not null default now(),
  expires_at    timestamptz not null default now() + interval '15 minutes',
  used_at       timestamptz
);

-- Clients that registered themselves (OAuth dynamic client registration), e.g. claude.ai.
create table public.inv_oauth_clients (
  client_id      text primary key,
  client_name    text,
  redirect_uris  text[] not null,
  created_at     timestamptz not null default now()
);

create table public.inv_oauth_codes (
  code_hash       text primary key,
  client_id       text not null references public.inv_oauth_clients on delete cascade,
  household_id    uuid not null references public.households on delete cascade,
  member_id       uuid references public.members on delete set null,
  redirect_uri    text not null,
  code_challenge  text not null,                -- PKCE, S256
  expires_at      timestamptz not null,
  used_at         timestamptz
);

-- Access and refresh tokens. grant_id ties together every token issued from one sign-in
-- (one "connection"), so a connection can be revoked as a whole.
create table public.inv_oauth_tokens (
  token_hash    text primary key,
  kind          text not null check (kind in ('access', 'refresh')),
  grant_id      uuid not null,
  client_id     text not null references public.inv_oauth_clients on delete cascade,
  household_id  uuid not null references public.households on delete cascade,
  member_id     uuid references public.members on delete set null,
  expires_at    timestamptz not null,
  revoked_at    timestamptz,
  created_at    timestamptz not null default now(),
  last_used_at  timestamptz
);
create index on public.inv_oauth_tokens (grant_id);
create index on public.inv_oauth_tokens (household_id);

alter table public.inv_link_codes    enable row level security;
alter table public.inv_oauth_clients enable row level security;
alter table public.inv_oauth_codes   enable row level security;
alter table public.inv_oauth_tokens  enable row level security;

-- ---------------------------------------------------------------------------
-- Member-facing functions. Callable by signed-in members for their own household, and
-- from the SQL editor (where there is no signed-in user) for any household.
-- ---------------------------------------------------------------------------
create or replace function public.inv_check_caller(p_household uuid)
returns void
language plpgsql stable security definer set search_path = public
as $$
begin
  if auth.uid() is not null and not public.is_household_member(p_household) then
    raise exception 'Not a member of this household';
  end if;
end $$;

-- A one-time code like "K7QM-4RTX", valid for 15 minutes. Shown once; only its hash is kept.
create or replace function public.inv_create_link_code(p_household uuid default null)
returns text
language plpgsql volatile security definer set search_path = public
as $$
declare
  alphabet constant text := 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';  -- no 0/O, 1/I/L
  v_household uuid := p_household;
  v_member    uuid;
  v_bytes     bytea := uuid_send(gen_random_uuid()) || uuid_send(gen_random_uuid());
  v_code      text := '';
begin
  if v_household is null then
    select m.household_id into v_household from public.members m where m.user_id = auth.uid();
  end if;
  if v_household is null then
    if (select count(*) from public.households) <> 1 then
      raise exception 'More than one household: pass its id';
    end if;
    select h.id into v_household from public.households h;
  end if;
  perform public.inv_check_caller(v_household);
  select m.id into v_member from public.members m where m.user_id = auth.uid();

  for i in 0..7 loop
    v_code := v_code || substr(alphabet, 1 + get_byte(v_bytes, i) % length(alphabet), 1);
  end loop;

  insert into public.inv_link_codes (code_hash, household_id, member_id)
  values (encode(sha256(convert_to(v_code, 'UTF8')), 'hex'), v_household, v_member);
  return substr(v_code, 1, 4) || '-' || substr(v_code, 5, 4);
end $$;

-- Who is connected: one row per sign-in that still has a live token.
create or replace function public.inv_list_connections(p_household uuid)
returns table (grant_id uuid, client_name text, connected_at timestamptz, last_used_at timestamptz)
language plpgsql stable security definer set search_path = public
as $$
begin
  perform public.inv_check_caller(p_household);
  return query
    select t.grant_id, max(c.client_name), min(t.created_at), max(t.last_used_at)
      from public.inv_oauth_tokens t
      join public.inv_oauth_clients c on c.client_id = t.client_id
     where t.household_id = p_household
     group by t.grant_id
    having bool_or(t.revoked_at is null and t.expires_at > now())
     order by min(t.created_at);
end $$;

-- Disconnects one sign-in, or every connection when p_grant is null. Returns tokens revoked.
create or replace function public.inv_revoke_connection(p_household uuid, p_grant uuid default null)
returns int
language plpgsql volatile security definer set search_path = public
as $$
declare v_n int;
begin
  perform public.inv_check_caller(p_household);
  update public.inv_oauth_tokens set revoked_at = now()
   where household_id = p_household and revoked_at is null
     and (p_grant is null or grant_id = p_grant);
  get diagnostics v_n = row_count;
  return v_n;
end $$;

-- Supabase grants new functions to anon by default; these are for members only.
revoke execute on function public.inv_check_caller(uuid) from public, anon;
revoke execute on function public.inv_create_link_code(uuid) from public, anon;
revoke execute on function public.inv_list_connections(uuid) from public, anon;
revoke execute on function public.inv_revoke_connection(uuid, uuid) from public, anon;
grant execute on function public.inv_create_link_code(uuid) to authenticated;
grant execute on function public.inv_list_connections(uuid) to authenticated;
grant execute on function public.inv_revoke_connection(uuid, uuid) to authenticated;
grant execute on function public.inv_create_link_code(uuid) to service_role;
