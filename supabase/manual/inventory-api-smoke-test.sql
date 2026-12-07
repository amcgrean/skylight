-- Family Hub inventory API smoke test (step 2). Paste into the Supabase SQL editor and Run.
-- It exercises the API, then rolls every change back: nothing is left behind. The result is
-- one row of JSON; every "ok_" value should be true.

create or replace function pg_temp.inv_smoke() returns jsonb
language plpgsql as $smoke$
declare
  hh   uuid := (select id from public.households limit 1);
  r    jsonb := '{}'::jsonb;
  item public.inv_items;
  scan jsonb;
  sid  uuid;
  fin  jsonb;
begin
  begin
    -- barcode "Used one" then "Add" on an imported item, by its Open Food Facts code
    select * into item from public.inv_items
     where household_id = hh and off_code is not null and qty >= 1 order by shelf_order limit 1;
    r := r || jsonb_build_object('item', item.name, 'qty_before', item.qty);
    item := public.inv_barcode_use(hh, item.off_code);
    r := r || jsonb_build_object('qty_after_use', item.qty);
    item := public.inv_barcode_add(hh, item.off_code);
    r := r || jsonb_build_object('ok_barcode', item.status = 'in_stock' and (r ->> 'qty_before')::numeric = item.qty);

    -- a new product by barcode
    item := public.inv_barcode_add(hh, '0000000000017', '{"name":"Smoke test crackers","zone":"Dry goods upper"}');
    r := r || jsonb_build_object('ok_new_barcode_item', item.location_id is not null);

    -- guided scan: start, one photo, finalize reports it missing (nothing was uploaded)
    scan := public.inv_start_scan(hh, 'pantry');
    sid := (scan -> 'session' ->> 'id')::uuid;
    perform public.inv_add_scan_photo(sid, (scan -> 'zones' -> 0 ->> 'location_id')::uuid, 2048, 1536);
    fin := public.inv_finalize_scan(sid);
    r := r || jsonb_build_object(
      'zones', jsonb_array_length(scan -> 'zones'),
      'ok_scan', fin ->> 'status' = 'open' and jsonb_array_length(fin -> 'missing') = 1);

    -- fridge leftovers show up in use soon
    perform public.inv_upsert_items(hh, jsonb_build_array(jsonb_build_object(
      'name', 'Smoke test leftovers', 'area', 'fridge', 'zone', 'Middle shelf', 'made_on', current_date)));
    r := r || jsonb_build_object(
      'ok_use_soon', exists (select 1 from public.inv_use_soon where name = 'Smoke test leftovers' and days_left between 3 and 5),
      'shopping_list', (select count(*) from public.inv_shopping_list where household_id = hh),
      'ok_history', (select count(*) from public.inv_item_events where source = 'barcode' and at > now() - interval '1 minute') >= 3,
      'ok_buckets', (select count(*) from storage.buckets where id in ('inventory-photos', 'inventory-scans')) = 2,
      'ok_photo_columns', exists (select 1 from information_schema.columns
                                  where table_name = 'products' and column_name = 'image_url'));

    raise exception using errcode = 'P0001', message = 'smoke-rollback';
  exception when sqlstate 'P0001' then
    if sqlerrm <> 'smoke-rollback' then raise; end if;
  end;
  return r || jsonb_build_object('rolled_back', true);
end $smoke$;

select pg_temp.inv_smoke() as result;
