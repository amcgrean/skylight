#!/usr/bin/env node
// Imports the old Claude artifact's inventory (its `items` collection, exported to JSON)
// into the inv_ tables. Dry run by default: nothing is written anywhere.
//
//   node scripts/inventory-import.mjs items.json                  dry run, offline
//   node scripts/inventory-import.mjs items.json --check-photos   dry run + Open Food Facts lookups
//   node scripts/inventory-import.mjs items.json --apply          import for real
//   node scripts/inventory-import.mjs items.json --sql out.sql    write a SQL script to paste into
//                                                                 the Supabase SQL editor instead
//
// Options:
//   --loc-map map.json   aliases for `loc` values the dry run could not place,
//                        e.g. { "Canned goods": "Canned goods lower", "Fridge": { "area": "fridge", "zone": "Middle shelf" } }
//   --no-photos          with --apply, skip copying photos
//   --skip-photos a,b    item ids whose Open Food Facts match is the wrong product
//   --verbose            list every item's problems and notes
//
// --apply needs SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in the environment (never in
// git), and HOUSEHOLD_ID when the database has more than one household. Re-running is
// safe: items match on their artifact id (legacy_id) and photos overwrite in place.
// Photos come only from Open Food Facts, only for brand-confident matches, and every one
// is stored with its CC BY-SA credit (see photoEligibility and offMatches in the lib).

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { DEFAULT_ZONES, OFF_CREDIT, loadDocs, offMatches, photoCredit, summarize, toItem } from './inventory-import-lib.mjs';

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith('--') && !isOptionValue(a));
const has = (f) => args.includes(f);
const opt = (f) => (args.includes(f) ? args[args.indexOf(f) + 1] : undefined);
function isOptionValue(a) {
  const i = args.indexOf(a);
  return i > 0 && ['--loc-map', '--skip-photos', '--sql'].includes(args[i - 1]);
}

const APPLY = has('--apply');
const SQL_OUT = opt('--sql');
const CHECK_PHOTOS = has('--check-photos') || ((APPLY || SQL_OUT) && !has('--no-photos'));
const VERBOSE = has('--verbose');
const UA = 'FamilyHub-inventory-import/1.0';
const OFF_CACHE = join(tmpdir(), 'familyhub-off-cache.json');
const OFF_IMG = 'https://images.openfoodfacts.org/images/products/';

if (!file) {
  console.error('Usage: node scripts/inventory-import.mjs <items.json> [--check-photos] [--apply] [--loc-map map.json]');
  process.exit(2);
}

const docs = loadDocs(JSON.parse(await readFile(file, 'utf8')));
const aliases = opt('--loc-map') ? JSON.parse(await readFile(opt('--loc-map'), 'utf8')) : {};

let db = null;
let zones = DEFAULT_ZONES;
if (APPLY) {
  db = await connect();
  zones = db.locations.map(({ area, zone }) => ({ area, zone }));
}

const skipPhotos = new Set((opt('--skip-photos') ?? '').split(',').map((x) => x.trim()).filter(Boolean));
const results = docs.map((d) => ({ doc: d, ...toItem(d, { zones, aliases }) }));
for (const r of results) {
  if (skipPhotos.has(r.row.legacy_id) && r.photo.ok) r.photo = { ok: false, reason: 'skipped by hand' };
}
results.sort((a, b) => a.row.shelf_order - b.row.shelf_order);

// Open Food Facts: look up each eligible code once (cached between runs), then check it
// really is the same product before taking its photo.
const offOutcome = {};
if (CHECK_PHOTOS) {
  const cache = await readJson(OFF_CACHE, {});
  const codes = [...new Set(results.filter((r) => r.photo.ok).map((r) => r.photo.code))];
  let done = 0;
  for (const code of codes) {
    if (!(code in cache)) {
      cache[code] = await offProduct(code);
      await sleep(700); // Open Food Facts allows about 100 product reads a minute
    }
    if (++done % 20 === 0) process.stderr.write(`  Open Food Facts: ${done}/${codes.length}\n`);
  }
  await writeFile(OFF_CACHE, JSON.stringify(cache));
  for (const r of results) {
    if (!r.photo.ok) continue;
    const m = offMatches(r.doc, cache[r.photo.code]);
    r.photo = { ...r.photo, ...m };
    offOutcome[m.ok ? 'photo matched' : m.reason.replace(/ \(.*/, '')] =
      (offOutcome[m.ok ? 'photo matched' : m.reason.replace(/ \(.*/, '')] ?? 0) + 1;
  }
}

report();

if (SQL_OUT) {
  if (results.some((r) => r.problems.length)) {
    console.error('\nSome items still have problems (see above). Fix them with --loc-map first.');
    process.exit(1);
  }
  await writeFile(SQL_OUT, sqlScript());
  console.log(`\nWrote ${SQL_OUT}. Paste it into the Supabase SQL editor after the inventory migration.`);
  process.exit(0);
}

if (!APPLY) {
  console.log('\nDry run: nothing was written. Add --apply to import.');
  process.exit(0);
}

const blocked = results.filter((r) => r.problems.length);
if (blocked.length) {
  console.error(`\n${blocked.length} items still have problems (see above). Fix them with --loc-map first.`);
  process.exit(1);
}

// 1. photos
let copied = 0;
if (CHECK_PHOTOS) {
  for (const r of results.filter((x) => x.photo.ok && x.photo.image)) {
    const path = `${db.household}/off/${r.photo.code}.jpg`;
    const img = await fetch(r.photo.image, { headers: { 'User-Agent': UA } });
    if (!img.ok) {
      console.warn(`  photo for ${r.row.legacy_id} failed to download (${img.status}), skipped`);
      continue;
    }
    await db.upload('inventory-photos', path, Buffer.from(await img.arrayBuffer()), img.headers.get('content-type') || 'image/jpeg');
    r.row.photo_url = `${db.url}/storage/v1/object/public/inventory-photos/${path}`;
    r.row.photo_credit = photoCredit(r.photo.code);
    copied++;
  }
}

// 2. items, 50 at a time through the same RPC the app and Claude use
let written = 0;
for (let i = 0; i < results.length; i += 50) {
  const batch = results.slice(i, i + 50).map((r) => r.row);
  const rows = await db.rpc('inv_upsert_items', {
    p_household: db.household, p_items: batch, p_source: 'import',
  });
  written += rows.length;
}
const total = await db.count('inv_items', `household_id=eq.${db.household}`);
console.log(`\nImported ${written} items (${copied} photos copied). inv_items now holds ${total} rows for this household.`);

// ---------------------------------------------------------------------------

// The SQL editor can't download images, so the script links each matched item to its
// Open Food Facts photo (with credit) instead of copying it into the bucket. To keep the
// script small enough to paste from a phone, rows leave out common values (in stock,
// high confidence, pantry, the usual seen date, the photo URL prefix and the credit text)
// and the SQL puts them back.
function sqlScript() {
  const seenCounts = {};
  for (const r of results) seenCounts[r.row.last_seen_at] = (seenCounts[r.row.last_seen_at] ?? 0) + 1;
  const usualSeen = Object.entries(seenCounts).sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  const rows = results.map((r) => {
    const row = { ...r.row };
    if (row.status === 'in_stock') delete row.status;
    if (row.confidence === 'high') delete row.confidence;
    if (row.area === 'pantry') delete row.area;
    if (row.last_seen_at === usualSeen) delete row.last_seen_at;
    if (r.photo.ok && r.photo.image) {
      if (!r.photo.image.startsWith(OFF_IMG)) throw new Error(`unexpected photo URL ${r.photo.image}`);
      row.img = r.photo.image.slice(OFF_IMG.length);
    }
    return JSON.stringify(Object.fromEntries(Object.entries(row).filter(([, v]) => v != null)));
  });
  const json = `[\n${rows.join(',\n')}\n]`;
  if (json.includes('$items$')) throw new Error('item data contains the quote tag $items$');
  const photos = results.filter((r) => r.photo.ok && r.photo.image).length;
  return `-- Family Hub: import the old artifact's pantry inventory (${results.length} items, ${photos} photos).
-- Generated by scripts/inventory-import.mjs. Run AFTER the 20261206000000_inventory migration.
-- Safe to run again: items match on their artifact id; unchanged items write no history.
do $do$
declare
  v_n int; v_household uuid; v_items jsonb;
begin
  select count(*), min(id::text)::uuid into v_n, v_household from public.households;
  if v_n <> 1 then raise exception 'Expected one household, found %', v_n; end if;
  if not exists (select 1 from public.inv_locations where household_id = v_household) then
    raise exception 'No inventory zones yet: run the inventory migration first';
  end if;
  select jsonb_agg(
           (e - 'img')
           || jsonb_build_object('area', coalesce(e ->> 'area', 'pantry'),
                                 'last_seen_at', coalesce(e ->> 'last_seen_at', ${usualSeen ? `'${usualSeen}'` : 'null'}))
           || case when e ? 'img' then jsonb_build_object(
                'photo_url', '${OFF_IMG}' || (e ->> 'img'),
                'photo_credit', 'Photo: ${OFF_CREDIT}, https://world.openfoodfacts.org/product/' || (e ->> 'off_code'))
              else '{}'::jsonb end
           order by n)
    into v_items
    from jsonb_array_elements($items$${json}$items$::jsonb) with ordinality as t(e, n);
  select count(*) into v_n from public.inv_upsert_items(v_household, v_items, 'import');
  raise notice 'Imported % items', v_n;
end
$do$;

select count(*) as items, count(photo_url) as with_photo,
       count(*) filter (where status = 'low') as low,
       count(*) filter (where confidence = 'low') as low_confidence
from public.inv_items;
`;
}

function report() {
  const s = summarize(results);
  const line = (label, v) => console.log(`  ${label.padEnd(18)} ${v}`);
  const table = (obj) => Object.entries(obj).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(', ');
  console.log(`\nInventory import ${APPLY ? '' : '(dry run) '}from ${file}`);
  line('docs', s.docs);
  line('importable', s.importable);
  line('blocked', s.blocked);
  line('by area', table(s.byArea));
  line('by status', table(s.byStatus));
  line('by confidence', table(s.byConfidence));
  line('photo eligible', s.photoEligible);
  line('photo skipped', table(s.photoSkipped) || 'none');
  if (CHECK_PHOTOS) line('Open Food Facts', table(offOutcome) || 'none');
  if (s.duplicateIds.length) line('duplicate ids', s.duplicateIds.join(', '));
  console.log('\n  By zone:');
  for (const [z, n] of Object.entries(s.byZone)) console.log(`    ${z.padEnd(30)} ${n}`);
  if (Object.keys(s.unmappedLocs).length) {
    console.log('\n  loc values that need a --loc-map entry:');
    for (const [p, n] of Object.entries(s.unmappedLocs)) console.log(`    ${p.replace(/^loc: /, '')}  (${n} items)`);
  }
  const noted = results.filter((r) => r.notes.length || r.problems.length);
  if (noted.length) {
    console.log(`\n  ${noted.length} items with notes${VERBOSE ? ':' : ' (--verbose to list)'}`);
    if (VERBOSE) {
      for (const r of noted) console.log(`    ${r.row.legacy_id} ${r.row.name}: ${[...r.problems, ...r.notes].join('; ')}`);
    }
  }
}

async function offProduct(code) {
  const url = `https://world.openfoodfacts.org/api/v2/product/${code}?fields=product_name,generic_name,brands,image_front_url,image_url`;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(15000) });
      if (res.status === 404) return null;
      if (res.status === 429 || res.status >= 500) throw new Error(`HTTP ${res.status}`);
      const body = await res.json();
      return body.status === 1 ? body.product : null;
    } catch (e) {
      if (attempt === 2) {
        console.warn(`  Open Food Facts ${code}: ${e.message}`);
        return null;
      }
      await sleep(2000 * (attempt + 1));
    }
  }
  return null;
}

async function connect() {
  const url = process.env.SUPABASE_URL?.replace(/\/$/, '');
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) {
    console.error('--apply needs SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in the environment.');
    process.exit(2);
  }
  // Legacy service_role keys are JWTs and go in both headers; new sb_secret_ keys go in apikey only.
  const headers = key.startsWith('eyJ') ? { apikey: key, Authorization: `Bearer ${key}` } : { apikey: key };
  const call = async (path, init = {}) => {
    const res = await fetch(`${url}${path}`, { ...init, headers: { ...headers, ...init.headers } });
    if (!res.ok) throw new Error(`${init.method ?? 'GET'} ${path.split('?')[0]}: ${res.status} ${await res.text()}`);
    return res;
  };
  const json = (path, init) => call(path, init).then((r) => r.json());

  let household = process.env.HOUSEHOLD_ID;
  if (!household) {
    const hs = await json('/rest/v1/households?select=id,name');
    if (hs.length !== 1) {
      console.error(`Found ${hs.length} households; set HOUSEHOLD_ID to one of: ${hs.map((h) => `${h.id} (${h.name})`).join(', ')}`);
      process.exit(2);
    }
    household = hs[0].id;
  }
  const locations = await json(`/rest/v1/inv_locations?select=area,zone&household_id=eq.${household}`);
  if (!locations.length) {
    console.error('This household has no inv_locations. Apply the 20261206000000_inventory migration first.');
    process.exit(2);
  }
  return {
    url,
    household,
    locations,
    rpc: (fn, body) =>
      json(`/rest/v1/rpc/${fn}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    upload: (bucket, path, bytes, type) =>
      call(`/storage/v1/object/${bucket}/${path}`, {
        method: 'POST', headers: { 'Content-Type': type, 'x-upsert': 'true' }, body: bytes,
      }),
    count: async (table, filter) => {
      const res = await call(`/rest/v1/${table}?select=id&${filter}`, { method: 'HEAD', headers: { Prefer: 'count=exact' } });
      return Number(res.headers.get('content-range')?.split('/')[1] ?? NaN);
    },
  };
}

async function readJson(path, fallback) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    await mkdir(tmpdir(), { recursive: true });
    return fallback;
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
