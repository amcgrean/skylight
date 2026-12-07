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
