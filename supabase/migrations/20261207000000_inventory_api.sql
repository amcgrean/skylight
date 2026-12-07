-- Family Hub: inventory API (2026-12-07). Step 2 of the inventory feature (docs/inventory.md).
--
-- The app talks to Supabase directly, as everywhere else in Family Hub: plain table reads
-- and simple edits go through row-level security, and anything that must be atomic or
-- tagged with a source goes through the functions below. Claude's MCP tools (step 3)
-- call the same functions. Nothing here drops or rewrites existing data.
--
--   inv_adjust_qty, inv_set_status, inv_mark_seen   item changes with a source
--   inv_barcode_add, inv_barcode_use                barcode "Add" and "Used one"
--   inv_start_scan, inv_add_scan_photo,             guided scan: a session, one row per
--   inv_finalize_scan, inv_set_scan_status          photo, then a check that all arrived
--   inv_shopping_list, inv_use_soon                 read-only views

-- ---------------------------------------------------------------------------
-- Barcode cache: keep the product photo too (only from the Open*Facts databases, whose
-- images are CC BY-SA and credited on the item).
-- ---------------------------------------------------------------------------
alter table public.products add column if not exists image_url text;
alter table public.products add column if not exists off_code  text;

-- ---------------------------------------------------------------------------
-- Item changes
-- ---------------------------------------------------------------------------

-- Adds or removes units (never below 0). Reaching 0 marks the item out.
create or replace function public.inv_adjust_qty(
  p_item uuid, p_delta numeric, p_source text default 'manual', p_session uuid default null
)
returns public.inv_items
language plpgsql security invoker set search_path = public
as $$
declare v_row public.inv_items;
begin
  perform public.inv_set_context(p_source, p_session);
  update public.inv_items set qty = greatest(qty + p_delta, 0)
   where id = p_item
  returning * into v_row;
  if v_row.id is null then raise exception 'No item %', p_item; end if;
  return v_row;
end $$;

create or replace function public.inv_set_status(
  p_item uuid, p_status text, p_source text default 'manual', p_session uuid default null
)
returns public.inv_items
language plpgsql security invoker set search_path = public
as $$
declare v_row public.inv_items;
begin
  perform public.inv_set_context(p_source, p_session);
  update public.inv_items set status = p_status where id = p_item returning * into v_row;
  if v_row.id is null then raise exception 'No item %', p_item; end if;
  return v_row;
end $$;

-- Marks items as seen. With a scan session, "seen" is when that walk started.
create or replace function public.inv_mark_seen(
  p_items uuid[], p_session uuid default null, p_source text default 'scan'
)
returns int
language plpgsql security invoker set search_path = public
as $$
declare
  v_at timestamptz;
  v_n  int;
begin
  perform public.inv_set_context(p_source, p_session);
  select s.created_at into v_at from public.inv_scan_sessions s where s.id = p_session;
  update public.inv_items set last_seen_at = coalesce(v_at, now())
   where id = any(p_items);
  get diagnostics v_n = row_count;
  return v_n;
end $$;

-- ---------------------------------------------------------------------------
-- Barcodes. A scanned code matches an item's upc or its Open Food Facts code, ignoring
-- leading zeros (a UPC-A read as EAN-13 gains one).
-- ---------------------------------------------------------------------------
create or replace function public.inv_find_by_barcode(p_household uuid, p_code text)
returns setof public.inv_items
language sql stable security invoker set search_path = public
as $$
  select i.* from public.inv_items i
   where i.household_id = p_household
     and nullif(ltrim(regexp_replace(p_code, '\D', '', 'g'), '0'), '') is not null
     and ltrim(regexp_replace(p_code, '\D', '', 'g'), '0')
         in (ltrim(coalesce(i.upc, ''), '0'), ltrim(coalesce(i.off_code, ''), '0'))
   order by (i.qty > 0) desc, i.opened_on nulls last, i.shelf_order;
$$;

-- "Add": one more of a product we already have (back in stock), or a new item.
-- p_item carries the new item's fields (name, brand, category, zone/area or location_id,
-- photo_url, photo_credit, off_code); it is ignored when the product is already known.
create or replace function public.inv_barcode_add(
  p_household uuid, p_upc text, p_item jsonb default '{}'::jsonb, p_qty numeric default 1
)
returns public.inv_items
language plpgsql security invoker set search_path = public
as $$
declare
  v_code text := regexp_replace(p_upc, '\D', '', 'g');
  v_row  public.inv_items;
begin
  if length(v_code) < 8 then raise exception 'Not a barcode: %', p_upc; end if;
  perform public.inv_set_context('barcode');

  select * into v_row from public.inv_find_by_barcode(p_household, v_code) limit 1;
  if v_row.id is not null then
    update public.inv_items
       set qty = qty + p_qty, status = 'in_stock', last_seen_at = now(),
           upc = coalesce(upc, v_code)
     where id = v_row.id
    returning * into v_row;
    return v_row;
  end if;

  if coalesce(trim(p_item ->> 'name'), '') = '' then
    raise exception 'New product %: a name is needed', v_code;
  end if;
  select * into v_row from public.inv_upsert_items(
    p_household,
    jsonb_build_array(p_item || jsonb_build_object(
      'upc', v_code, 'qty', p_qty, 'last_seen_at', now(),
      'shelf_order', coalesce((p_item ->> 'shelf_order')::int, 999999))),
    'barcode');
  return v_row;
end $$;

-- "Used one": one fewer of the scanned product. Returns null when nothing matches, so
-- the app can offer to add it instead.
create or replace function public.inv_barcode_use(p_household uuid, p_upc text, p_qty numeric default 1)
returns public.inv_items
language plpgsql security invoker set search_path = public
as $$
declare v_row public.inv_items;
begin
  select * into v_row from public.inv_find_by_barcode(p_household, p_upc) limit 1;
  if v_row.id is null then return null; end if;
  return public.inv_adjust_qty(v_row.id, -p_qty, 'barcode');
end $$;

-- ---------------------------------------------------------------------------
-- Guided scans
--
--   1. inv_start_scan(household, area) returns the session and the zones to walk, with
--      any photos already taken. An open session from the last 24 hours is resumed.
--   2. Per photo, inv_add_scan_photo() reserves a row and a storage path; the app then
--      uploads the JPEG there with a signed upload URL (storage.createSignedUploadUrl).
--   3. inv_finalize_scan() checks every photo arrived. When all have, the session moves
--      to 'uploaded' for Claude to read; otherwise it lists what's missing.
-- ---------------------------------------------------------------------------
create or replace function public.inv_start_scan(p_household uuid, p_area text)
returns jsonb
language plpgsql security invoker set search_path = public
as $$
declare
  v_session public.inv_scan_sessions;
  v_member  uuid;
  v_resumed boolean := true;
begin
  if p_area not in ('pantry', 'fridge', 'freezer') then raise exception 'Unknown area %', p_area; end if;
  select m.id into v_member from public.members m
   where m.user_id = auth.uid() and m.household_id = p_household;

  select * into v_session from public.inv_scan_sessions s
   where s.household_id = p_household and s.area = p_area and s.status = 'open'
     and s.created_at > now() - interval '24 hours'
   order by s.created_at desc limit 1;

  if v_session.id is null then
    v_resumed := false;
    insert into public.inv_scan_sessions (household_id, area, created_by)
    values (p_household, p_area, v_member)
    returning * into v_session;
  end if;

  return jsonb_build_object(
    'session', to_jsonb(v_session),
    'resumed', v_resumed,
    'zones', coalesce((
      select jsonb_agg(jsonb_build_object(
               'location_id', l.id, 'zone', l.zone, 'sort', l.sort,
               'photos', coalesce((
                 select jsonb_agg(jsonb_build_object(
                          'id', p.id, 'storage_path', p.storage_path,
                          'uploaded', p.uploaded_at is not null) order by p.created_at)
                   from public.inv_scan_photos p
                  where p.session_id = v_session.id and p.location_id = l.id), '[]'::jsonb))
             order by l.sort, l.zone)
        from public.inv_locations l
       where l.household_id = p_household
         and (l.area = p_area or (p_area = 'fridge' and l.area = 'freezer'))), '[]'::jsonb));
end $$;

create or replace function public.inv_add_scan_photo(
  p_session uuid, p_location uuid, p_width int default null, p_height int default null,
  p_taken_at timestamptz default null
)
returns public.inv_scan_photos
language plpgsql security invoker set search_path = public
as $$
declare
  v_session public.inv_scan_sessions;
  v_id      uuid := gen_random_uuid();
  v_row     public.inv_scan_photos;
begin
  select * into v_session from public.inv_scan_sessions where id = p_session;
  if v_session.id is null then raise exception 'No scan session %', p_session; end if;
  if v_session.status <> 'open' then raise exception 'Scan session % is already %', p_session, v_session.status; end if;

  insert into public.inv_scan_photos
    (id, session_id, household_id, location_id, storage_path, width, height, taken_at)
  values
    (v_id, p_session, v_session.household_id, p_location,
     v_session.household_id || '/' || p_session || '/' || v_id || '.jpg',
     p_width, p_height, coalesce(p_taken_at, now()))
  returning * into v_row;
  return v_row;
end $$;

create or replace function public.inv_finalize_scan(p_session uuid)
returns jsonb
language plpgsql security invoker set search_path = public, storage
as $$
declare
  v_session public.inv_scan_sessions;
  v_total   int;
  v_missing jsonb;
begin
  select * into v_session from public.inv_scan_sessions where id = p_session;
  if v_session.id is null then raise exception 'No scan session %', p_session; end if;

  update public.inv_scan_photos p set uploaded_at = now()
   where p.session_id = p_session and p.uploaded_at is null
     and exists (select 1 from storage.objects o
                  where o.bucket_id = 'inventory-scans' and o.name = p.storage_path);

  select count(*),
         coalesce(jsonb_agg(p.id) filter (where p.uploaded_at is null), '[]'::jsonb)
    into v_total, v_missing
    from public.inv_scan_photos p where p.session_id = p_session;

  if v_session.status = 'open' and v_total > 0 and jsonb_array_length(v_missing) = 0 then
    update public.inv_scan_sessions set status = 'uploaded', finalized_at = now()
     where id = p_session returning * into v_session;
  end if;

  return jsonb_build_object('session_id', p_session, 'status', v_session.status,
                            'photos', v_total, 'missing', v_missing);
end $$;

-- Claude moves an uploaded session to processing, then reviewed.
create or replace function public.inv_set_scan_status(p_session uuid, p_status text)
returns public.inv_scan_sessions
language plpgsql security invoker set search_path = public
as $$
declare v_row public.inv_scan_sessions;
begin
  if p_status not in ('processing', 'reviewed') then
    raise exception 'A scan can only be moved to processing or reviewed';
  end if;
  update public.inv_scan_sessions set status = p_status
   where id = p_session and status in ('uploaded', 'processing', 'reviewed')
  returning * into v_row;
  if v_row.id is null then raise exception 'Scan % is not uploaded yet', p_session; end if;
  return v_row;
end $$;

-- ---------------------------------------------------------------------------
-- Views. security_invoker makes them follow the caller's row-level security.
-- ---------------------------------------------------------------------------

-- Everything low or out, in the order you'd walk past it.
create or replace view public.inv_shopping_list with (security_invoker = true) as
select i.id, i.household_id, i.name, i.brand, i.category, i.status, i.qty, i.unit,
       i.photo_url, l.area, l.zone, l.sort as zone_sort, i.shelf_order
  from public.inv_items i
  left join public.inv_locations l on l.id = i.location_id
 where i.status in ('low', 'out');

-- Fridge and freezer food by the date it should be used. Without an expiration date:
-- leftovers keep 4 days in the fridge (90 in the freezer) from made_on, and an opened
-- fridge item 7 days from opened_on.
create or replace view public.inv_use_soon with (security_invoker = true) as
select v.*, v.use_by - (now() at time zone h.timezone)::date as days_left
  from (
    select i.id, i.household_id, i.name, i.brand, i.qty, i.unit, i.status, i.photo_url,
           l.area, l.zone, i.made_on, i.opened_on, i.expires_on,
           least(i.expires_on,
                 i.made_on + case when l.area = 'freezer' then 90 else 4 end,
                 case when l.area = 'fridge' then i.opened_on + 7 end) as use_by
      from public.inv_items i
      join public.inv_locations l on l.id = i.location_id
     where l.area in ('fridge', 'freezer') and i.status <> 'out'
  ) v
  join public.households h on h.id = v.household_id
 where v.use_by is not null;

grant select on public.inv_shopping_list, public.inv_use_soon to authenticated;
grant execute on function
  public.inv_adjust_qty(uuid, numeric, text, uuid),
  public.inv_set_status(uuid, text, text, uuid),
  public.inv_mark_seen(uuid[], uuid, text),
  public.inv_find_by_barcode(uuid, text),
  public.inv_barcode_add(uuid, text, jsonb, numeric),
  public.inv_barcode_use(uuid, text, numeric),
  public.inv_start_scan(uuid, text),
  public.inv_add_scan_photo(uuid, uuid, int, int, timestamptz),
  public.inv_finalize_scan(uuid),
  public.inv_set_scan_status(uuid, text)
to authenticated;
