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

## 3. Claude connector: MCP server and sign-in (step 3)

Written 2026-12-07. Code: `mcp/` (a small Vercel project). Migration: `supabase/migrations/20261208000000_inventory_connector.sql`.

**What it is.** A remote MCP server that claude.ai adds as a custom connector. Claude can read the inventory, look at the shelf photos from a guided scan and write back what it sees. It runs on Vercel, not as a Supabase edge function, because claude.ai needs OAuth discovery files at the root of the host (`/.well-known/...`) and an HTML sign-in page, and Supabase's function domain serves neither. The data stays in Supabase: the server talks to it with the service role and scopes every query to the household of the token by hand.

**Sign-in.** Family Hub signs in with Apple inside the app only, so the connector has its own small OAuth 2.1 server (dynamic client registration, PKCE S256, 1-hour access tokens, 30-day refresh tokens that rotate on every use; a reused refresh token ends that connection). Its sign-in page asks for a **link code**: a one-time code like `K7QM-4RTX`, valid 15 minutes, made with `inv_create_link_code()`. Until the app's Settings screen has a button (step 4), make one in the Supabase SQL editor with `select inv_create_link_code();`. Codes and tokens are stored only as SHA-256 hashes, in tables with row-level security and no policies. `inv_list_connections(household)` and `inv_revoke_connection(household, grant)` list and disconnect connections.

**Tools** (all return compact JSON; nulls and defaults are left out):

| Tool | Does |
|---|---|
| `list_locations` | Zones in walking order with item counts and the floor-plan cell. |
| `search_items` | Name, brand or category substring; optional area and status filters. |
| `get_items_by_location` | One zone, left to right. |
| `upsert_items` | Batch add or change, up to 100. Location by zone name or id. `seen: true` stamps last seen. Never sets photos. |
| `adjust_qty`, `set_status` | One item's count or status. |
| `mark_seen` | Bulk "still there" for a scan, by item or by whole zone. |
| `shopping_list`, `use_soon` | The two views from step 2. |
| `list_scans`, `get_scan_photos`, `set_scan_status` | Find uploaded scans, read their photos (up to 6 per call, resized to 1568px, each labelled with its zone), mark them reviewed. Opening an uploaded scan marks it processing. |

Every change goes through the step 2 functions, so it writes an `inv_item_events` row with source `claude` (or `scan` for `mark_seen`).

### Shipping step 3

1. **Migration.** Actions → Deploy → Run workflow on this branch, target `backend`. Nothing to mark applied.
2. **Vercel project.** New project from the `amcgrean/skylight` repo with **Root Directory** `mcp` and no framework preset. Environment variables: `SUPABASE_URL` = `https://gqdmiiplctvcxbeqijxa.supabase.co` and `SUPABASE_SERVICE_ROLE_KEY` = the service_role key (Supabase → Project Settings → API keys; the legacy JWT or a new `sb_secret_` key both work). Set them for Production. Deploy to production: claude.ai must reach the server without Vercel's preview protection.
3. **Check it.** Open `https://<project>.vercel.app/.well-known/oauth-protected-resource`: it should show JSON with `"resource": "https://<project>.vercel.app/mcp"`.
4. **Connect.** In the SQL editor run `select inv_create_link_code();`. In claude.ai: Settings → Connectors → Add custom connector, URL `https://<project>.vercel.app/mcp`, no client id or secret. The sign-in page opens; enter the code and tap Connect.
5. **Try it.** Ask Claude "what's on the shopping list?" or "what in the fridge should we use soon?".

### Testing step 3

- `cd mcp && npm test`: unit tests (PKCE vector from RFC 7636, redirect rules, link codes, result shaping, page escaping).
- `cd mcp && bash test/e2e-local.sh`: starts Postgres 17 and PostgREST in Docker, applies every migration plus the 2026-12-06 import, and runs the whole flow: link code, registration, the sign-in page, tokens, all 12 tools (including that another household's items stay invisible and that photos come back at 1568px), then refresh rotation and reuse detection. CI runs both.
- `cd mcp && SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... npm run dev` serves the connector on port 3000 against a real project.

## 4. The Kitchen tab (step 4)

Written 2026-12-08. Code: `mobile/src/app/(tabs)/inventory.tsx` and the screens it opens (`zone`, `item`, `barcode`, `shopping`, `shelf-scan`), with the data layer in `mobile/src/services/inventoryApi.ts`, `mobile/src/state/inventory.ts` and `mobile/src/state/scanQueue.ts`. Demo mode (no Supabase settings) runs on sample data from `inventoryDemoData.ts`.

**What's on it.** A new **Kitchen** tab with Pantry and Fridge views:

- **Pantry**: a floor plan of the three walls built from each zone's `grid_area`. Each shelf shows its item count and a pink dot when something is low or out. Tap a shelf for its items as photo tiles, left to right, with Low and Out badges and a "?" on items Claude was not sure about.
- **Fridge**: a **Use soon** list (same rule as the `inv_use_soon` view), a **Leftovers** button that adds an item dated today, and the fridge and freezer zones.
- **Search** across everything.
- **Item sheet**: a minus and plus that change the count right away (each tap is logged), In stock / Running low / Out, name, brand, unit, where it lives (Move), made, opened and expiry dates, notes, "Looks right" to clear the "?", and Remove.
- **Barcode**: **Add** counts one more of a known product, or adds a new one named by `upc-lookup` (with its Open Food Facts photo, then copied into the family's bucket by `inventory-photos`). **Used one** takes one away; at zero it is out. The camera comes back after each scan.
- **Shopping**: everything low or out in walking order, with Copy and Share, and "Got it" to put it back in stock.
- **Settings → Claude**: the connector address, a **Make a link code** button (replaces the SQL editor step), and each connection with Disconnect.

**Guided shelf scan.** Scan shelves walks the zones in order (the fridge walk includes the freezer). Take one still per zone, or two for a wide shelf; Skip what didn't change. Each photo is shrunk to 2048px, saved in the app's documents folder and queued. The queue uploads one photo at a time with a background upload to a signed storage URL, survives the app closing, and retries with a growing wait (up to 5 minutes) when there is no signal. **Finish** marks the scan done; once every photo is up the app calls `inv_finalize_scan` and the scan becomes `uploaded` for Claude. The Kitchen tab shows the scan's state: uploading, sent, Claude reading, checked.

**New native code.** `expo-image-manipulator` and `expo-file-system`, so this needs a new app build; it can't arrive over the air.

### Testing step 4

- `cd mobile && npx tsc --noEmit && npx expo lint`.
- `npx expo run:ios` without a `.env` runs Demo mode in the simulator: the floor plan, shelves, item sheet, barcode (type a number), shopping list and use-soon list all work on sample data. The simulator has no camera, so shelf photos need a phone.
- On a phone with the live build: scan the pantry, Finish, wait for "Scan sent", then in Claude: "Read my latest pantry scan and update the inventory." The changes show up on the phone within a second or two (realtime).
