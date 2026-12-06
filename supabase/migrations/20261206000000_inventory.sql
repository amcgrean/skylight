-- Family Hub: pantry and fridge inventory (2026-12-06).
--
-- Shelf-level inventory that replaces the Claude artifact page the household used before.
-- Every table starts with inv_ and is scoped to a household like the rest of the schema.
-- The simple pantry_items table from 20261022 stays untouched until the new Inventory tab
-- ships; nothing here drops or rewrites existing data.
--
--   inv_locations      zones in the pantry, fridge and freezer, in walking order
--   inv_items          one row per product on a shelf
--   inv_scan_sessions  one guided photo walk through an area
--   inv_scan_photos    the still photos from a walk, stored in the inventory-scans bucket
--   inv_item_events    history: one row per change to an item, written by a trigger
--
-- Writers say where a change came from with inv_set_context(source, session) in the same
-- transaction (the RPCs below do it for you). Without it a change is logged as 'manual'.

-- ---------------------------------------------------------------------------
-- Locations
-- ---------------------------------------------------------------------------
create table public.inv_locations (
  id            uuid primary key default gen_random_uuid(),
  household_id  uuid not null references public.households on delete cascade,
  area          text not null check (area in ('pantry', 'fridge', 'freezer')),
  zone          text not null check (length(trim(zone)) > 0),
  sort          int not null default 0,          -- guided scan walks zones in this order
  grid_area     text,                            -- floor-plan cell: 'row / col / row-end / col-end'
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  unique (household_id, area, zone)
);
create index on public.inv_locations (household_id, area, sort);

-- ---------------------------------------------------------------------------
-- Items
-- ---------------------------------------------------------------------------
create table public.inv_items (
  id            uuid primary key default gen_random_uuid(),
  household_id  uuid not null references public.households on delete cascade,
  legacy_id     text,                            -- artifact doc id (i001...), keeps imports idempotent
  name          text not null check (length(trim(name)) > 0),
  brand         text,
  category      text,
  upc           text,
  off_code      text,                            -- Open Food Facts product code
  photo_url     text,
  photo_credit  text,                            -- required whenever photo_url is a third-party image
  location_id   uuid references public.inv_locations on delete set null,
  shelf_order   int not null default 0,          -- left to right within a zone
  qty           numeric(10, 2) not null default 1 check (qty >= 0),
  unit          text,
  status        text not null default 'in_stock' check (status in ('in_stock', 'low', 'out')),
  confidence    text not null default 'high' check (confidence in ('high', 'medium', 'low')),
  made_on       date,                            -- leftovers
  opened_on     date,
  expires_on    date,
  notes         text,
  last_seen_at  timestamptz,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  unique (household_id, legacy_id)
);
create index on public.inv_items (household_id, location_id, shelf_order);
create index on public.inv_items (household_id, upc) where upc is not null;
create index on public.inv_items (household_id, status) where status <> 'in_stock';
create index on public.inv_items (household_id, expires_on) where expires_on is not null;

-- ---------------------------------------------------------------------------
-- Scans: a guided walk of still photos, one or two per zone
-- ---------------------------------------------------------------------------
create table public.inv_scan_sessions (
  id            uuid primary key default gen_random_uuid(),
  household_id  uuid not null references public.households on delete cascade,
  area          text not null check (area in ('pantry', 'fridge', 'freezer')),
  created_by    uuid references public.members on delete set null,
  -- 'open' while the phone is still uploading (so an interrupted walk can resume),
  -- then uploaded -> processing (Claude is reading it) -> reviewed.
  status        text not null default 'open'
                check (status in ('open', 'uploaded', 'processing', 'reviewed')),
  created_at    timestamptz not null default now(),
  finalized_at  timestamptz,
  updated_at    timestamptz not null default now()
);
create index on public.inv_scan_sessions (household_id, created_at desc);

create table public.inv_scan_photos (
  id            uuid primary key default gen_random_uuid(),
  session_id    uuid not null references public.inv_scan_sessions on delete cascade,
  household_id  uuid not null references public.households on delete cascade,
  location_id   uuid references public.inv_locations on delete set null,
  storage_path  text not null unique,            -- object in the inventory-scans bucket
  width         int,
  height        int,
  taken_at      timestamptz,
  uploaded_at   timestamptz,                     -- null until the upload finished
  created_at    timestamptz not null default now()
);
create index on public.inv_scan_photos (session_id);

-- ---------------------------------------------------------------------------
-- Item history. Clients only read it; the trigger below writes it.
-- ---------------------------------------------------------------------------
create table public.inv_item_events (
  id            bigint generated always as identity primary key,
  household_id  uuid not null references public.households on delete cascade,
  item_id       uuid references public.inv_items on delete set null,
  item_name     text not null,                   -- kept so history still reads after a delete
  type          text not null
                check (type in ('seen', 'added', 'used', 'out', 'edited', 'moved', 'removed')),
  qty_delta     numeric(10, 2),
  source        text not null
                check (source in ('scan', 'barcode', 'manual', 'claude', 'import')),
  session_id    uuid references public.inv_scan_sessions on delete set null,
  member_id     uuid references public.members on delete set null,
  detail        jsonb,                           -- changed fields: {"field": [old, new]}
  at            timestamptz not null default now()
);
create index on public.inv_item_events (household_id, at desc);
create index on public.inv_item_events (item_id, at desc);

create trigger inv_locations_touch before update on public.inv_locations
  for each row execute function public.touch_updated_at();
create trigger inv_items_touch before update on public.inv_items
  for each row execute function public.touch_updated_at();
create trigger inv_scan_sessions_touch before update on public.inv_scan_sessions
  for each row execute function public.touch_updated_at();

-- ---------------------------------------------------------------------------
-- Change context and the history trigger
-- ---------------------------------------------------------------------------

-- Tags every item change in the current transaction with a source and scan session.
create or replace function public.inv_set_context(p_source text, p_session uuid default null)
returns void
language plpgsql set search_path = public
as $$
begin
  if p_source not in ('scan', 'barcode', 'manual', 'claude', 'import') then
    raise exception 'Unknown inventory source: %', p_source;
  end if;
  perform set_config('inv.source', p_source, true);
  perform set_config('inv.session_id', coalesce(p_session::text, ''), true);
end $$;

-- Quantity reaching 0 marks an item out; restocking an out item marks it in stock.
-- Only reacts when qty itself changes, so an explicit status write always wins.
create or replace function public.inv_items_sync_status()
returns trigger language plpgsql as $$
begin
  if new.qty is distinct from old.qty and new.status is not distinct from old.status then
    if new.qty = 0 then
      new.status := 'out';
    elsif old.qty = 0 and old.status = 'out' then
      new.status := 'in_stock';
    end if;
  end if;
  return new;
end $$;

create trigger inv_items_status before update of qty on public.inv_items
  for each row execute function public.inv_items_sync_status();

-- Writes one inv_item_events row per insert, update or delete of an item.
create or replace function public.inv_items_log()
returns trigger
language plpgsql security definer set search_path = public
as $$
declare
  v_source  text := coalesce(nullif(current_setting('inv.source', true), ''), 'manual');
  v_session uuid := nullif(current_setting('inv.session_id', true), '')::uuid;
  v_member  uuid;
  v_old     jsonb;
  v_new     jsonb;
  v_detail  jsonb;
  v_type    text;
  v_delta   numeric;
begin
  select m.id into v_member from public.members m where m.user_id = auth.uid();

  if tg_op = 'INSERT' then
    insert into public.inv_item_events
      (household_id, item_id, item_name, type, qty_delta, source, session_id, member_id)
    values (new.household_id, new.id, new.name, 'added', new.qty, v_source, v_session, v_member);
    return new;
  elsif tg_op = 'DELETE' then
    -- item_id stays null: the row is gone, and the foreign key would refuse it
    insert into public.inv_item_events
      (household_id, item_id, item_name, type, qty_delta, source, session_id, member_id)
    values (old.household_id, null, old.name, 'removed', -old.qty, v_source, v_session, v_member);
    return old;
  end if;

  v_old := to_jsonb(old) - 'updated_at';
  v_new := to_jsonb(new) - 'updated_at';
  select jsonb_object_agg(n.key, jsonb_build_array(v_old -> n.key, n.value))
    into v_detail
    from jsonb_each(v_new) n
   where n.value is distinct from v_old -> n.key;

  if v_detail is null then
    return new;                                   -- nothing really changed
  end if;

  v_delta := nullif(new.qty - old.qty, 0);
  v_type := case
    when v_detail - 'last_seen_at' = '{}'::jsonb          then 'seen'
    when new.location_id is distinct from old.location_id then 'moved'
    when new.status = 'out' and old.status <> 'out'       then 'out'
    when new.qty < old.qty                                then 'used'
    when new.qty > old.qty                                then 'added'
    else 'edited'
  end;

  insert into public.inv_item_events
    (household_id, item_id, item_name, type, qty_delta, source, session_id, member_id, detail)
  values (new.household_id, new.id, new.name, v_type, v_delta, v_source, v_session, v_member,
          case when v_type = 'seen' then null else v_detail end);
  return new;
end $$;

create trigger inv_items_history after insert or update or delete on public.inv_items
  for each row execute function public.inv_items_log();

-- ---------------------------------------------------------------------------
-- Batch upsert, shared by the import script, the API and Claude (via MCP).
--
-- p_items is a JSON array. Each element matches an existing item by "id" or "legacy_id",
-- and only the keys it carries are changed. New items need "name". A location is given as
-- "location_id", or as "zone" (plus "area" when the zone name is not unique).
-- ---------------------------------------------------------------------------
create or replace function public.inv_upsert_items(
  p_household uuid, p_items jsonb, p_source text default 'manual', p_session uuid default null
)
returns setof public.inv_items
language plpgsql security invoker set search_path = public
as $$
declare
  p      jsonb;
  v_id   uuid;
  v_loc  uuid;
  v_row  public.inv_items;
begin
  if jsonb_typeof(p_items) <> 'array' then
    raise exception 'p_items must be a JSON array';
  end if;
  perform public.inv_set_context(p_source, p_session);

  for p in select * from jsonb_array_elements(p_items) loop
    -- resolve the location
    v_loc := null;
    if p ? 'location_id' then
      v_loc := nullif(p ->> 'location_id', '')::uuid;
    elsif p ? 'zone' then
      select l.id into strict v_loc
        from public.inv_locations l
       where l.household_id = p_household
         and lower(l.zone) = lower(trim(p ->> 'zone'))
         and (not p ? 'area' or l.area = p ->> 'area');
    end if;

    -- find an existing item
    v_id := null;
    if p ? 'id' then
      select i.id into v_id from public.inv_items i
       where i.id = (p ->> 'id')::uuid and i.household_id = p_household;
      if v_id is null then
        raise exception 'No item % in this household', p ->> 'id';
      end if;
    elsif p ? 'legacy_id' then
      select i.id into v_id from public.inv_items i
       where i.legacy_id = p ->> 'legacy_id' and i.household_id = p_household;
    end if;

    if v_id is null then
      insert into public.inv_items (
        household_id, legacy_id, name, brand, category, upc, off_code, photo_url, photo_credit,
        location_id, shelf_order, qty, unit, status, confidence, made_on, opened_on, expires_on,
        notes, last_seen_at)
      values (
        p_household, p ->> 'legacy_id', trim(p ->> 'name'), p ->> 'brand', p ->> 'category',
        p ->> 'upc', p ->> 'off_code', p ->> 'photo_url', p ->> 'photo_credit', v_loc,
        coalesce((p ->> 'shelf_order')::int, 0), coalesce((p ->> 'qty')::numeric, 1), p ->> 'unit',
        coalesce(p ->> 'status', 'in_stock'), coalesce(p ->> 'confidence', 'high'),
        (p ->> 'made_on')::date, (p ->> 'opened_on')::date, (p ->> 'expires_on')::date,
        p ->> 'notes', (p ->> 'last_seen_at')::timestamptz)
      returning * into v_row;
    else
      update public.inv_items i set
        legacy_id    = case when p ? 'legacy_id'    then p ->> 'legacy_id'    else i.legacy_id end,
        name         = case when p ? 'name'         then trim(p ->> 'name')   else i.name end,
        brand        = case when p ? 'brand'        then p ->> 'brand'        else i.brand end,
        category     = case when p ? 'category'     then p ->> 'category'     else i.category end,
        upc          = case when p ? 'upc'          then p ->> 'upc'          else i.upc end,
        off_code     = case when p ? 'off_code'     then p ->> 'off_code'     else i.off_code end,
        photo_url    = case when p ? 'photo_url'    then p ->> 'photo_url'    else i.photo_url end,
        photo_credit = case when p ? 'photo_credit' then p ->> 'photo_credit' else i.photo_credit end,
        location_id  = case when p ? 'location_id' or p ? 'zone' then v_loc   else i.location_id end,
        shelf_order  = case when p ? 'shelf_order'  then (p ->> 'shelf_order')::int else i.shelf_order end,
        qty          = case when p ? 'qty'          then (p ->> 'qty')::numeric else i.qty end,
        unit         = case when p ? 'unit'         then p ->> 'unit'         else i.unit end,
        status       = case when p ? 'status'       then p ->> 'status'       else i.status end,
        confidence   = case when p ? 'confidence'   then p ->> 'confidence'   else i.confidence end,
        made_on      = case when p ? 'made_on'      then (p ->> 'made_on')::date    else i.made_on end,
        opened_on    = case when p ? 'opened_on'    then (p ->> 'opened_on')::date  else i.opened_on end,
        expires_on   = case when p ? 'expires_on'   then (p ->> 'expires_on')::date else i.expires_on end,
        notes        = case when p ? 'notes'        then p ->> 'notes'        else i.notes end,
        last_seen_at = case when p ? 'last_seen_at' then (p ->> 'last_seen_at')::timestamptz
                            else i.last_seen_at end
      where i.id = v_id
      returning * into v_row;
    end if;
    return next v_row;
  end loop;
end $$;

-- ---------------------------------------------------------------------------
-- Default zones. Pantry, door at the front; the floor plan is the three walls unfolded
-- (rows 1-4 run top shelf to floor; columns: left wall 1-2, back wall 3-7, right wall
-- 8-12 from the back corner to the door). Zones and the plan stay editable in the app.
-- ---------------------------------------------------------------------------
create or replace function public.inv_seed_locations(p_household uuid)
returns void
language sql security invoker set search_path = public
as $$
  insert into public.inv_locations (household_id, area, zone, sort, grid_area)
  select p_household, z.area, z.zone, z.sort, z.grid_area
  from (values
    ('pantry',  'Wall rack',           10, '1 / 1 / 4 / 3'),
    ('pantry',  'Floor',               20, '4 / 1 / 5 / 3'),
    ('pantry',  'Top shelf',           30, '1 / 3 / 2 / 8'),
    ('pantry',  'Baking shelf',        40, '2 / 3 / 3 / 8'),
    ('pantry',  'Canister shelf',      50, '3 / 3 / 4 / 8'),
    ('pantry',  'Coffee counter',      60, '4 / 3 / 5 / 7'),
    ('pantry',  'Tea corner',          70, '4 / 7 / 5 / 8'),
    ('pantry',  'Canned goods upper',  80, '1 / 8 / 3 / 9'),
    ('pantry',  'Canned goods lower',  90, '3 / 8 / 5 / 9'),
    ('pantry',  'Dry goods upper',    100, '1 / 9 / 3 / 10'),
    ('pantry',  'Dry goods lower',    110, '3 / 9 / 5 / 10'),
    ('pantry',  'Cereal shelf',       120, '1 / 10 / 5 / 11'),
    ('pantry',  'Kid snack shelf',    130, '1 / 11 / 5 / 12'),
    ('pantry',  'Snack counter',      140, '1 / 12 / 4 / 13'),
    ('pantry',  'Under counter',      150, '4 / 12 / 5 / 13'),
    ('fridge',  'Top shelf',           10, null),
    ('fridge',  'Middle shelf',        20, null),
    ('fridge',  'Bottom shelf',        30, null),
    ('fridge',  'Crisper drawers',     40, null),
    ('fridge',  'Door',                50, null),
    ('freezer', 'Freezer',             60, null)
  ) as z(area, zone, sort, grid_area)
  on conflict (household_id, area, zone) do nothing;
$$;

select public.inv_seed_locations(h.id) from public.households h;

-- ---------------------------------------------------------------------------
-- Row-level security and realtime
-- ---------------------------------------------------------------------------
alter table public.inv_locations     enable row level security;
alter table public.inv_items         enable row level security;
alter table public.inv_scan_sessions enable row level security;
alter table public.inv_scan_photos   enable row level security;
alter table public.inv_item_events   enable row level security;

do $$
declare t text;
begin
  foreach t in array array['inv_locations', 'inv_items', 'inv_scan_sessions', 'inv_scan_photos']
  loop
    execute format(
      'create policy %I on public.%I for all to authenticated
         using (public.is_household_member(household_id))
         with check (public.is_household_member(household_id))',
      t || '_rw', t);
  end loop;
end $$;

create policy inv_item_events_read on public.inv_item_events for select to authenticated
  using (public.is_household_member(household_id));

grant execute on function public.inv_set_context(text, uuid) to authenticated;
grant execute on function public.inv_upsert_items(uuid, jsonb, text, uuid) to authenticated;
grant execute on function public.inv_seed_locations(uuid) to authenticated;

do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    alter publication supabase_realtime add table
      public.inv_locations, public.inv_items, public.inv_scan_sessions;
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- Storage. Objects live under '<household_id>/...', and members reach only their own.
--   inventory-photos  public product photos (Open Food Facts, credited on the item)
--   inventory-scans   private shelf photos from guided scans
-- ---------------------------------------------------------------------------
do $$
begin
  if to_regclass('storage.buckets') is null then
    raise notice 'No storage schema here, skipping buckets';
    return;
  end if;

  insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
  values
    ('inventory-photos', 'inventory-photos', true,  2 * 1024 * 1024, array['image/jpeg', 'image/png', 'image/webp']),
    ('inventory-scans',  'inventory-scans',  false, 4 * 1024 * 1024, array['image/jpeg'])
  on conflict (id) do nothing;

  create policy inventory_objects_rw on storage.objects for all to authenticated
    using (bucket_id in ('inventory-photos', 'inventory-scans')
           and public.is_household_member(((storage.foldername(name))[1])::uuid))
    with check (bucket_id in ('inventory-photos', 'inventory-scans')
                and public.is_household_member(((storage.foldername(name))[1])::uuid));
end $$;
