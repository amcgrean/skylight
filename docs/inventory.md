# Pantry and fridge inventory

Written 2026-12-06. Shelf-level inventory for the pantry, fridge and freezer. It replaces the Claude artifact page the household used before, and Claude reads and updates it through an MCP connector.
This file grows one section per build step.

## 1. Schema and import (step 1)

Migration: `supabase/migrations/20261206000000_inventory.sql`. It only adds things: no existing table or row changes, and the simple `pantry_items` table behind today's Pantry tab is left alone until the new Inventory tab replaces it.

| Table | What it holds |
|---|---|
| `inv_locations` | Zones per area (pantry, fridge, freezer). `sort` is the order a guided scan walks them, and `grid_area` is the zone's cell on the pantry floor plan. |
| `inv_items` | One row per product on a shelf: qty, status (in_stock, low, out), confidence, dates, photo with credit. `legacy_id` is the artifact doc id (i001...). |
| `inv_scan_sessions`, `inv_scan_photos` | A guided photo walk and its still photos. A session is `open` while the phone uploads, then uploaded, processing, reviewed. |
| `inv_item_events` | History. A trigger writes one row for every insert, update or delete of an item, so no writer can skip it. Clients can read it but not write it. |

**Where a change came from.** `inv_set_context(source, session)` tags every item change in the same transaction. `inv_upsert_items` calls it for you. Untagged changes are logged as `manual`.

**Automatic status.** When an item's qty drops to 0 its status becomes `out`. Restocking an out item makes it `in_stock`. Writing a status yourself always wins.

**`inv_upsert_items(household, items jsonb, source, session)`** is the one batch writer. The import script uses it now, and later the app, the API and Claude's `upsert_items` tool will too. Each element matches an existing item by `id` or `legacy_id` and changes only the keys it carries. A location is given by `location_id`, or by `zone` (plus `area` for "Top shelf", which exists in both the pantry and the fridge).

**Default zones** come from `inv_seed_locations(household)`, which the migration runs for every household. The pantry floor plan is the three walls unfolded side by side. Rows 1 to 4 run from the top shelf to the floor. Columns 1-2 are the left wall, 3-7 the back wall, and 8-12 the right wall from the back corner to the door. The fridge zones have no plan.

**Storage buckets.** `inventory-photos` is public and holds product photos from Open Food Facts. `inventory-scans` is private and holds the shelf photos. Objects live under `<household_id>/` and members can reach only their own.

### Importing the artifact's items

1. Export the artifact's `items` collection to a JSON file (see below).
2. Dry run, offline: `node scripts/inventory-import.mjs items.json --verbose`.
   It prints counts by area, zone, status and confidence, and lists any `loc` value it could not place.
3. Place those `loc` values with a map file and dry-run again, for example `{ "Canned goods": "Canned goods lower" }`. Pass it with `--loc-map map.json`.
4. Check photos (still a dry run): add `--check-photos`. This looks up each Open Food Facts code once, at about 100 a minute, and caches the results in the system temp folder.
5. Import: `SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... node scripts/inventory-import.mjs items.json --loc-map map.json --apply`.
   Keep the key in your shell only, never in a file in this repo. Re-running is safe: items match on `legacy_id`, and an unchanged item writes no history.

**From a phone (no terminal).** `--sql import.sql` writes the import as one SQL script for the Supabase SQL editor, to run after the migration. The editor can't download images, so those items link to the Open Food Facts photo (credit included) instead of a copy in `inventory-photos`. The first import, on 2026-12-06, was done this way, with `supabase/manual/inventory-import-2026-12-06.sql`. Scripts in `supabase/manual/` are run by hand once and are never applied by the deploy.

**Photo rules.** A photo is copied only when all of these hold:
- The item has an Open Food Facts code and a brand, and its confidence is not low.
- It isn't homemade, home-canned or unidentified.
- The Open Food Facts product carries the same brand and shares a word of the item's name.

After `--check-photos`, look over the matches. A barcode in the artifact can point at the wrong product, and `--skip-photos i059,...` drops those items' photos. The first import skipped i059, whose code is Great Value powdered-sugar mini donuts rather than the powdered sugar.

Every copied photo is stored with the credit `Photo: Open Food Facts contributors, CC BY-SA 3.0, <product link>` in `photo_credit`. Images the artifact had from anywhere else are not carried over.

**Shelf order** comes from the artifact ids: i001 becomes 10, i070 becomes 700 and i070b becomes 701. The gaps leave room to insert items.

**Exporting from the artifact.** In a Claude chat that has the artifact tools, ask:
"Read every doc in the `items` collection of artifact d8125ee7-33ad-4385-8ff5-84572b1521d4 with db_list (all pages) and give me one JSON file: an array of objects with `id` plus all the fields." The script also accepts `{ "items": [...] }`, `{ "docs": [...] }`, docs that keep their fields under `data`, and an object keyed by id.

Tests: `node --test scripts/*.test.mjs` (CI runs them).

## 2. API and photo uploads (step 2)

Written 2026-12-07. Migration: `supabase/migrations/20261207000000_inventory_api.sql`. Like the rest of Family Hub there is no separate API server: the app calls Supabase directly. Plain reads and edits go through row-level security. Anything that must be atomic, or must record where a change came from, goes through these functions, which Claude's MCP tools (step 3) will call too.

| Function or view | What it does |
|---|---|
| `inv_adjust_qty(item, delta, source, session)` | Adds or removes units, never below 0. Reaching 0 marks the item out. |
| `inv_set_status(item, status, source, session)` | Sets in_stock, low or out. |
| `inv_mark_seen(item_ids, session, source)` | Bulk "seen". With a scan session, the seen time is when that walk started. |
| `inv_barcode_add(household, upc, item_json, qty)` | The barcode **Add** mode. A known product gets one more and goes back in stock. An unknown one needs `item_json` with at least a name, and the app fills that from `upc-lookup`. |
| `inv_barcode_use(household, upc, qty)` | The barcode **Used one** mode. Returns null when nothing matches. |
| `inv_find_by_barcode(household, code)` | Matches `upc` or the Open Food Facts code, ignoring leading zeros (a UPC-A scanned as EAN-13 gains one). |
| `inv_start_scan(household, area)` | Starts a guided scan, or resumes an open one from the last 24 hours. Returns the zones in walking order with the photos already taken. The fridge walk includes the freezer. |
| `inv_add_scan_photo(session, location, w, h, taken_at)` | Reserves a photo row and its path `<household>/<session>/<photo>.jpg` in the private `inventory-scans` bucket. The app then gets a signed upload URL for that path (`storage.from('inventory-scans').createSignedUploadUrl(path)`, valid 2 hours) and uploads the 2048px JPEG with a background upload. |
| `inv_finalize_scan(session)` | Checks which photos really arrived in storage. When all have, the session becomes `uploaded`; otherwise it returns the missing photo ids so the app can retry them. |
| `inv_set_scan_status(session, status)` | Claude moves an uploaded scan to `processing`, then `reviewed`. |
| `inv_shopping_list` (view) | Everything low or out, with its zone, in walking order. |
| `inv_use_soon` (view) | Fridge and freezer food by use-by date: the expiration date, or 4 days after `made_on` for leftovers (90 in the freezer), or 7 days after `opened_on` in the fridge. `days_left` counts in the household's time zone. |

**Barcode lookups** (`upc-lookup`) now also return `image_url`, `off_code` and `photo_credit` when Open Food Facts (or one of its sister databases) knows the product, and keep them in the `products` cache. Hits cached before this change are looked up again once to pick up their photo. A barcode match is exact, so its photo is always the right product.

**`inventory-photos`** (edge function) copies product photos from Open Food Facts into the public `inventory-photos` bucket and points the item at the copy. The credit stays on the item. Body: `{ "household_id": "...", "item_ids": [...] }`. Leave out `item_ids` to copy everything still linked to Open Food Facts, up to 60 per call; call again while `remaining` is above 0. The app calls it after a barcode add. The 51 imported photos need one call (see below).

### Shipping step 2

Edge functions can't be pasted into the SQL editor, so this step uses the deploy workflow (`docs/automatic-deploys.md`). From a phone:

1. On github.com, open the repo's **Settings → Secrets and variables → Actions** and add `SUPABASE_ACCESS_TOKEN`, `SUPABASE_PROJECT_REF` and `SUPABASE_DB_PASSWORD` (the table in automatic-deploys.md says where each comes from).
2. Go to **Actions → Deploy → Run workflow**. Pick the branch, set **target** to `backend`, and set **mark_applied** to `20261013000000 20261022000000 20261206000000`.
   The run marks the three hand-applied migrations, applies `20261207000000`, and deploys all edge functions.
3. Copy the imported photos: in Supabase, open **Edge Functions → inventory-photos → Test**. Send a POST as the service role with `{ "household_id": "<id from: select id from households>" }`. Run it again until `remaining` is 0.

### Testing step 2

- `supabase/manual/inventory-api-smoke-test.sql` runs every function inside a block that rolls back, then prints one JSON row. Every `ok_` value should be true. Nothing is left behind.
- Function unit tests: `deno test supabase/functions/` (CI runs them).
