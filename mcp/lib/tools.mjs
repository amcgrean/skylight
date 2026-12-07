// The inventory tools Claude sees. Every query is scoped by hand to the household the
// access token belongs to (the server uses the service role, so row-level security does
// not do it here). Mutations go through the same database functions as the app, so each
// one writes an inv_item_events row with source "claude" (or "scan" for mark_seen).

import { z } from 'zod';
import { resizeForClaude } from './photos.mjs';

const ITEM_COLS = 'id, name, brand, category, upc, qty, unit, status, confidence, shelf_order, made_on, opened_on, expires_on, notes, last_seen_at, photo_url, location_id';
const MAX_PHOTOS = 6;

const uuid = z.string().uuid();
const area = z.enum(['pantry', 'fridge', 'freezer']);
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD');

/** Drops nulls and defaults so results stay small. */
export function compactItem(row, zones) {
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    if (v === null || v === undefined || v === '') continue;
    if (k === 'confidence' && v === 'high') continue;
    if (k === 'status' && v === 'in_stock') continue;
    if (k === 'shelf_order' && v === 0) continue;
    if (k === 'location_id' && zones?.has(v)) {
      const z = zones.get(v);
      out.area = z.area;
      out.zone = z.zone;
      continue;
    }
    if (k === 'qty') out.qty = Number(v);
    else if (k === 'last_seen_at') out.last_seen = String(v).slice(0, 10);
    else out[k] = v;
  }
  return out;
}

const ok = (data) => ({ content: [{ type: 'text', text: JSON.stringify(data) }] });
const fail = (message) => ({ content: [{ type: 'text', text: JSON.stringify({ error: message }) }], isError: true });

/** Turns Postgres errors from the shared functions into something Claude can act on. */
export function friendlyError(e) {
  const msg = e?.message ?? String(e);
  if (/query returned no rows/i.test(msg)) return 'Unknown zone. Call list_locations for the exact zone names.';
  if (/query returned more than one row/i.test(msg)) return 'That zone name exists in more than one area: add "area".';
  if (/invalid input syntax for type uuid/i.test(msg)) return 'An id is not a valid UUID.';
  if (/invalid input syntax for type date|date\/time field value out of range/i.test(msg)) return 'A date is not valid (use YYYY-MM-DD).';
  return msg;
}

/** Escapes a search term for a PostgREST ilike filter inside or(). */
export function ilikeTerm(q) {
  return String(q).replace(/[%_\\]/g, (c) => `\\${c}`).replace(/[,()."']/g, ' ').trim();
}

export function registerTools(server, { db, storage, household }) {
  async function zoneMap() {
    const { data, error } = await db.from('inv_locations').select('id, area, zone, sort, grid_area')
      .eq('household_id', household).order('area').order('sort');
    if (error) throw error;
    return new Map(data.map((l) => [l.id, l]));
  }

  /** Ids from `ids` that belong to this household. */
  async function ownItems(ids) {
    if (!ids.length) return [];
    const { data, error } = await db.from('inv_items').select('id').eq('household_id', household).in('id', ids);
    if (error) throw error;
    return data.map((r) => r.id);
  }

  async function ownSession(id) {
    const { data, error } = await db.from('inv_scan_sessions').select('id, area, status, created_at, finalized_at')
      .eq('household_id', household).eq('id', id).maybeSingle();
    if (error) throw error;
    if (!data) throw new Error(`No scan ${id} in this household`);
    return data;
  }

  const tool = (name, description, inputSchema, run, annotations = {}) =>
    server.registerTool(name, { description, inputSchema, annotations }, async (args) => {
      try {
        return await run(args ?? {});
      } catch (e) {
        return fail(friendlyError(e));
      }
    });

  const readOnly = { readOnlyHint: true };

  tool('list_locations',
    'Pantry, fridge and freezer zones in walking order, with item counts. grid_area places a pantry zone on the floor plan (row / col / row-end / col-end).',
    {},
    async () => {
      const zones = await zoneMap();
      const { data, error } = await db.from('inv_items').select('location_id').eq('household_id', household);
      if (error) throw error;
      const counts = new Map();
      for (const r of data) counts.set(r.location_id, (counts.get(r.location_id) ?? 0) + 1);
      return ok([...zones.values()].map((l) => ({
        location_id: l.id, area: l.area, zone: l.zone, ...(l.grid_area ? { grid_area: l.grid_area } : {}),
        items: counts.get(l.id) ?? 0,
      })).concat(counts.get(null) ? [{ zone: null, note: 'no location', items: counts.get(null) }] : []));
    }, readOnly);

  tool('search_items',
    'Find items by name, brand or category (case-insensitive substring), optionally in one area or with a status.',
    {
      query: z.string().max(100).optional().describe('Words to match; empty lists everything in the filter'),
      area: area.optional(),
      status: z.enum(['in_stock', 'low', 'out']).optional(),
      limit: z.number().int().min(1).max(200).default(50),
    },
    async ({ query, area: a, status, limit = 50 }) => {
      const zones = await zoneMap();
      let q = db.from('inv_items').select(ITEM_COLS).eq('household_id', household);
      const term = query ? ilikeTerm(query) : '';
      if (term) q = q.or(['name', 'brand', 'category'].map((c) => `${c}.ilike.%${term}%`).join(','));
      if (a) q = q.in('location_id', [...zones.values()].filter((l) => l.area === a).map((l) => l.id));
      if (status) q = q.eq('status', status);
      const { data, error } = await q.order('name').limit(limit);
      if (error) throw error;
      return ok({ count: data.length, items: data.map((r) => compactItem(r, zones)) });
    }, readOnly);

  tool('get_items_by_location',
    'Items in one zone, left to right (shelf_order). Use before reconciling a shelf photo.',
    {
      location_id: uuid.optional(),
      zone: z.string().optional().describe('Zone name from list_locations, if no location_id'),
      area: area.optional().describe('Needed only when the zone name exists in two areas'),
    },
    async ({ location_id, zone, area: a }) => {
      const zones = await zoneMap();
      const loc = location_id ? zones.get(location_id)
        : [...zones.values()].filter((l) => l.zone.toLowerCase() === String(zone ?? '').trim().toLowerCase() && (!a || l.area === a));
      const one = Array.isArray(loc) ? (loc.length === 1 ? loc[0] : null) : loc;
      if (!one) return fail(Array.isArray(loc) && loc.length > 1 ? 'Zone is in more than one area: add "area".' : 'Unknown zone. Call list_locations.');
      const { data, error } = await db.from('inv_items').select(ITEM_COLS)
        .eq('household_id', household).eq('location_id', one.id).order('shelf_order').order('name');
      if (error) throw error;
      return ok({
        location_id: one.id, area: one.area, zone: one.zone,
        items: data.map((r) => { const c = compactItem(r); delete c.location_id; return c; }),
      });
    }, readOnly);

  const itemInput = z.object({
    id: uuid.optional().describe('Existing item to change; omit to add a new one'),
    name: z.string().min(1).max(200).optional(),
    brand: z.string().max(100).nullable().optional(),
    category: z.string().max(60).nullable().optional(),
    upc: z.string().max(20).nullable().optional(),
    location_id: uuid.optional(),
    zone: z.string().optional(),
    area: area.optional(),
    shelf_order: z.number().int().optional(),
    qty: z.number().min(0).optional(),
    unit: z.string().max(30).nullable().optional(),
    status: z.enum(['in_stock', 'low', 'out']).optional(),
    confidence: z.enum(['high', 'medium', 'low']).optional().describe('How sure you are of what the item is; low shows a "?" in the app'),
    made_on: date.nullable().optional(),
    opened_on: date.nullable().optional(),
    expires_on: date.nullable().optional(),
    notes: z.string().max(500).nullable().optional(),
    seen: z.boolean().optional().describe('true sets last_seen_at to now (you saw it in a photo)'),
  });

  tool('upsert_items',
    'Add or change items in one batch (up to 100). Changes only the fields given. A new item needs name and a location (zone or location_id). Photos are never set here.',
    {
      items: z.array(itemInput).min(1).max(100),
      session_id: uuid.optional().describe('The scan this comes from, if any'),
    },
    async ({ items, session_id }) => {
      if (session_id) await ownSession(session_id);
      for (const [i, it] of items.entries()) {
        if (!it.id && !it.name) return fail(`items[${i}]: a new item needs a name`);
        if (!it.id && !it.zone && !it.location_id) return fail(`items[${i}]: a new item needs a zone or location_id`);
      }
      const now = new Date().toISOString();
      const payload = items.map(({ seen, ...it }) => {
        const out = Object.fromEntries(Object.entries(it).filter(([, v]) => v !== undefined));
        if (seen) out.last_seen_at = now;
        return out;
      });
      const { data, error } = await db.rpc('inv_upsert_items', {
        p_household: household, p_items: payload, p_source: 'claude', p_session: session_id ?? null,
      });
      if (error) throw error;
      const zones = await zoneMap();
      return ok({ saved: data.length, items: data.map((r) => compactItem(r, zones)) });
    });

  tool('adjust_qty',
    'Add (positive) or use up (negative) units of one item. Reaching 0 marks it out.',
    { item_id: uuid, delta: z.number().refine((n) => n !== 0, 'delta cannot be 0'), session_id: uuid.optional() },
    async ({ item_id, delta, session_id }) => {
      if (!(await ownItems([item_id])).length) return fail('No such item in this household');
      if (session_id) await ownSession(session_id);
      const { data, error } = await db.rpc('inv_adjust_qty', {
        p_item: item_id, p_delta: delta, p_source: 'claude', p_session: session_id ?? null,
      });
      if (error) throw error;
      return ok(compactItem(data));
    });

  tool('set_status',
    'Mark one item in stock, low (goes on the shopping list) or out.',
    { item_id: uuid, status: z.enum(['in_stock', 'low', 'out']), session_id: uuid.optional() },
    async ({ item_id, status, session_id }) => {
      if (!(await ownItems([item_id])).length) return fail('No such item in this household');
      if (session_id) await ownSession(session_id);
      const { data, error } = await db.rpc('inv_set_status', {
        p_item: item_id, p_status: status, p_source: 'claude', p_session: session_id ?? null,
      });
      if (error) throw error;
      return ok(compactItem(data));
    });

  tool('mark_seen',
    'Record that items were seen in a scan, without other changes. Pass item_ids, or location_ids to mark every item in those zones. last_seen becomes the time the scan started.',
    {
      session_id: uuid,
      item_ids: z.array(uuid).max(500).optional(),
      location_ids: z.array(uuid).max(50).optional(),
    },
    async ({ session_id, item_ids = [], location_ids = [] }) => {
      await ownSession(session_id);
      let ids = await ownItems(item_ids);
      if (location_ids.length) {
        const { data, error } = await db.from('inv_items').select('id')
          .eq('household_id', household).in('location_id', location_ids);
        if (error) throw error;
        ids = [...new Set([...ids, ...data.map((r) => r.id)])];
      }
      if (!ids.length) return fail('No items of this household matched');
      const { data, error } = await db.rpc('inv_mark_seen', { p_items: ids, p_session: session_id, p_source: 'scan' });
      if (error) throw error;
      return ok({ marked: data });
    });

  tool('shopping_list',
    'Everything low or out, in the order you walk past it.',
    {},
    async () => {
      const { data, error } = await db.from('inv_shopping_list')
        .select('id, name, brand, status, qty, unit, area, zone')
        .eq('household_id', household)
        .order('area').order('zone_sort').order('shelf_order');
      if (error) throw error;
      return ok({ count: data.length, items: data.map((r) => compactItem({ ...r, status: r.status })) });
    }, readOnly);

  tool('use_soon',
    'Fridge and freezer food by use-by date: the expiration date, or 4 days after made_on for leftovers (90 frozen), or 7 days after opened_on in the fridge. days_left can be negative.',
    { days: z.number().int().min(0).max(365).default(7).describe('Include items due within this many days') },
    async ({ days = 7 }) => {
      const { data, error } = await db.from('inv_use_soon')
        .select('id, name, brand, qty, unit, area, zone, made_on, opened_on, expires_on, use_by, days_left')
        .eq('household_id', household).lte('days_left', days).order('use_by');
      if (error) throw error;
      return ok({ count: data.length, items: data.map((r) => compactItem(r)) });
    }, readOnly);

  tool('list_scans',
    'Recent guided scans (newest first) with photo counts. "uploaded" scans are waiting for you.',
    { status: z.enum(['open', 'uploaded', 'processing', 'reviewed']).optional(), limit: z.number().int().min(1).max(50).default(10) },
    async ({ status, limit = 10 }) => {
      let q = db.from('inv_scan_sessions').select('id, area, status, created_at, finalized_at, inv_scan_photos(location_id, uploaded_at)')
        .eq('household_id', household);
      if (status) q = q.eq('status', status);
      const { data, error } = await q.order('created_at', { ascending: false }).limit(limit);
      if (error) throw error;
      const zones = await zoneMap();
      return ok(data.map((s) => {
        const photos = s.inv_scan_photos ?? [];
        const zonesShot = [...new Set(photos.map((p) => zones.get(p.location_id)?.zone).filter(Boolean))];
        return {
          session_id: s.id, area: s.area, status: s.status, started: s.created_at,
          ...(s.finalized_at ? { finished: s.finalized_at } : {}),
          photos: photos.length, uploaded: photos.filter((p) => p.uploaded_at).length, zones: zonesShot,
        };
      }));
    }, readOnly);

  tool('get_scan_photos',
    `Shelf photos from one scan (at most ${MAX_PHOTOS} per call, resized to fit 1568px), each labelled with its zone. Page with offset. Opening an uploaded scan marks it processing.`,
    {
      session_id: uuid,
      location_id: uuid.optional(),
      zone: z.string().optional(),
      offset: z.number().int().min(0).default(0),
      limit: z.number().int().min(1).max(MAX_PHOTOS).default(4),
    },
    async ({ session_id, location_id, zone, offset = 0, limit = 4 }) => {
      const session = await ownSession(session_id);
      const zones = await zoneMap();
      let q = db.from('inv_scan_photos').select('id, location_id, storage_path, taken_at')
        .eq('session_id', session_id).eq('household_id', household).not('uploaded_at', 'is', null);
      if (location_id) q = q.eq('location_id', location_id);
      else if (zone) {
        const ids = [...zones.values()].filter((l) => l.zone.toLowerCase() === zone.trim().toLowerCase()).map((l) => l.id);
        if (!ids.length) return fail('Unknown zone. Call list_locations.');
        q = q.in('location_id', ids);
      }
      const { data, error } = await q;
      if (error) throw error;
      const sorted = data.sort((a, b) =>
        (zones.get(a.location_id)?.sort ?? 1e9) - (zones.get(b.location_id)?.sort ?? 1e9)
        || String(a.taken_at).localeCompare(String(b.taken_at)));
      const page = sorted.slice(offset, offset + limit);
      if (!page.length) return fail(data.length ? 'offset is past the last photo' : 'No uploaded photos in this scan');

      if (session.status === 'uploaded') {
        await db.rpc('inv_set_scan_status', { p_session: session_id, p_status: 'processing' });
      }

      const content = [];
      for (const p of page) {
        const loc = zones.get(p.location_id);
        const label = { photo_id: p.id, location_id: p.location_id, area: loc?.area, zone: loc?.zone ?? 'unknown', taken_at: p.taken_at };
        try {
          const img = await resizeForClaude(await storage.download(p.storage_path));
          content.push({ type: 'text', text: JSON.stringify(label) });
          content.push({ type: 'image', data: img.toString('base64'), mimeType: 'image/jpeg' });
        } catch (e) {
          content.push({ type: 'text', text: JSON.stringify({ ...label, error: `photo unavailable: ${e.message}` }) });
        }
      }
      const next = offset + page.length;
      content.push({ type: 'text', text: JSON.stringify({ total: sorted.length, shown: `${offset + 1}-${next}`, ...(next < sorted.length ? { next_offset: next } : {}) }) });
      return { content };
    }, readOnly);

  tool('set_scan_status',
    'Mark a scan processing (you are working on it) or reviewed (done: the inventory matches the photos).',
    { session_id: uuid, status: z.enum(['processing', 'reviewed']) },
    async ({ session_id, status }) => {
      await ownSession(session_id);
      const { data, error } = await db.rpc('inv_set_scan_status', { p_session: session_id, p_status: status });
      if (error) throw error;
      return ok({ session_id: data.id, status: data.status });
    });
}

export const INSTRUCTIONS = `Family Hub household inventory: pantry, fridge and freezer.
To process a guided scan: list_scans (status "uploaded") -> get_scan_photos page by page -> for each zone, get_items_by_location and compare with the photo -> upsert_items for new or changed items (pass session_id and seen: true), adjust_qty or set_status for counts, mark_seen for items that are simply still there -> set_scan_status "reviewed".
Rules: only record what you can see; set confidence "low" or "medium" when unsure what something is; never invent or set product photos; keep shelf_order left to right; dates are YYYY-MM-DD.`;
