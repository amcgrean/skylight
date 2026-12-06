// Pure helpers for inventory-import.mjs: turning the artifact's `items` docs into rows
// for public.inv_upsert_items. No network or file access here, so it's easy to test.

// Default zones, matching inv_seed_locations() in 20261206000000_inventory.sql.
export const DEFAULT_ZONES = [
  ['pantry', 'Wall rack'], ['pantry', 'Floor'], ['pantry', 'Top shelf'],
  ['pantry', 'Baking shelf'], ['pantry', 'Canister shelf'], ['pantry', 'Coffee counter'],
  ['pantry', 'Tea corner'], ['pantry', 'Canned goods upper'], ['pantry', 'Canned goods lower'],
  ['pantry', 'Dry goods upper'], ['pantry', 'Dry goods lower'], ['pantry', 'Cereal shelf'],
  ['pantry', 'Kid snack shelf'], ['pantry', 'Snack counter'], ['pantry', 'Under counter'],
  ['fridge', 'Top shelf'], ['fridge', 'Middle shelf'], ['fridge', 'Bottom shelf'],
  ['fridge', 'Crisper drawers'], ['fridge', 'Door'], ['freezer', 'Freezer'],
].map(([area, zone]) => ({ area, zone }));

export const OFF_CREDIT = 'Open Food Facts contributors, CC BY-SA 3.0';

// Accepts what an export is likely to look like: an array of docs, { items | docs: [...] },
// or an object keyed by doc id. A doc's fields may sit at the top level or under `data`.
// The artifact's own export groups items by shelf, { defaults, shelves: [{ zone, items }] }:
// each item takes its shelf's zone as `loc` and any missing field from `defaults`.
export function loadDocs(json) {
  if (Array.isArray(json?.shelves)) {
    const defaults = json.defaults ?? {};
    return json.shelves.flatMap((shelf) =>
      (shelf.items ?? []).map((d) => ({ ...defaults, loc: shelf.zone, ...d, id: d.id == null ? undefined : String(d.id) })),
    );
  }
  let list = json;
  if (!Array.isArray(list)) list = json?.items ?? json?.docs ?? json?.documents ?? json;
  if (!Array.isArray(list)) {
    list = Object.entries(list ?? {}).map(([id, v]) => ({ id, ...(v ?? {}) }));
  }
  return list.map((d) => {
    const fields = d?.data && typeof d.data === 'object' ? d.data : d;
    const id = d?.id ?? d?._id ?? d?.key ?? fields?.id;
    return { ...fields, id: id == null ? undefined : String(id) };
  });
}

// i001 -> 10, i070 -> 700, i070b -> 701, i070c -> 702. Gaps of 10 leave room to insert.
export function shelfOrder(id) {
  const m = /^i(\d+)([a-z]?)$/i.exec(String(id ?? '').trim());
  if (!m) return null;
  const suffix = m[2] ? m[2].toLowerCase().charCodeAt(0) - 97 : 0; // a or none = 0, b = 1
  return Number(m[1]) * 10 + suffix;
}

const FRACTIONS = { '½': 0.5, '¼': 0.25, '¾': 0.75, '⅓': 1 / 3, '⅔': 2 / 3 };

// "3" -> 3, 2 -> 2, "2 cans" -> 2 + unit, "~4" -> 4, "1/2" or "½" -> 0.5.
export function parseQty(raw) {
  if (raw == null || raw === '') return { qty: 1, warning: 'no qty, set to 1' };
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw >= 0 ? { qty: raw } : { qty: 1, warning: `bad qty ${raw}` };
  }
  let s = String(raw).trim().replace(/^[~≈]|^about\s+|^approx\.?\s+/i, '');
  for (const [glyph, value] of Object.entries(FRACTIONS)) s = s.replace(glyph, ` ${value}`);
  const m = /^(\d+(?:\.\d+)?)(?:\s+(\d+(?:\.\d+)?))?(?:\s*\/\s*(\d+))?\s*(.*)$/.exec(s.trim());
  if (!m) return { qty: 1, warning: `qty "${raw}" not a number, set to 1` };
  let qty;
  if (m[3]) qty = Number(m[1]) / Number(m[3]);      // "1/2"
  else qty = Number(m[1]) + (m[2] ? Number(m[2]) : 0); // "1 0.5" from "1½"
  const unit = m[4].trim().replace(/^x\s*/i, '') || undefined;
  return { qty: Math.round(qty * 100) / 100, unit };
}

export function mapStatus(raw) {
  const s = String(raw ?? '').trim().toLowerCase();
  if (s === 'in stock' || s === 'instock' || s === 'in_stock' || s === '') return 'in_stock';
  if (s === 'low') return 'low';
  if (s === 'out' || s === 'out of stock') return 'out';
  return null;
}

export function mapConfidence(raw) {
  const s = String(raw ?? '').trim().toLowerCase();
  return ['high', 'medium', 'low'].includes(s) ? s : null;
}

const GENERIC = new Set(['shelf', 'shelves', 'shelve', 'goods', 'good', 'corner', 'counter', 'drawer', 'the', 'pantry', 'on', 'in', 'of', 'and', '&']);
// Words the household uses for a zone that aren't in its name.
const SYNONYMS = { wire: ['wall', 'rack'], basket: ['wall', 'rack'], refrigerator: ['fridge'] };
const tokens = (s) =>
  String(s ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .map((t) => (t.length > 3 && t.endsWith('s') ? t.slice(0, -1) : t));

// Maps the artifact's free-text `loc` to a zone. Order: an alias from --loc-map, an exact
// zone name, then the zone whose distinguishing words all appear in `loc` (most words wins).
// "fridge"/"freezer" in the text narrows the area; otherwise the pantry wins a tie.
export function mapLocation(loc, zones = DEFAULT_ZONES, aliases = {}) {
  const raw = String(loc ?? '').trim();
  if (!raw) return { error: 'no loc' };
  const alias = aliases[raw] ?? aliases[raw.toLowerCase()];
  if (alias) {
    const z = typeof alias === 'string' ? { zone: alias } : alias;
    const hit = zones.find(
      (x) => x.zone.toLowerCase() === z.zone.toLowerCase() && (!z.area || x.area === z.area),
    );
    return hit ? { ...hit } : { error: `alias for "${raw}" names unknown zone "${z.zone}"` };
  }

  const words = new Set(tokens(raw));
  for (const [word, adds] of Object.entries(SYNONYMS)) if (words.has(word)) adds.forEach((a) => words.add(a));
  let area = null;
  if (words.has('freezer')) area = 'freezer';
  else if (words.has('fridge') || words.has('refrigerator')) area = 'fridge';
  const pool = zones.filter((z) => !area || z.area === area);

  const exact = pool.filter((z) => z.zone.toLowerCase() === raw.toLowerCase());
  if (exact.length) return { ...(exact.find((z) => z.area === 'pantry') ?? exact[0]) };

  let best = [];
  let bestScore = 0;
  for (const z of pool) {
    const key = tokens(z.zone).filter((t) => !GENERIC.has(t));
    if (!key.length || !key.every((t) => words.has(t))) continue;
    if (key.length > bestScore) [best, bestScore] = [[z], key.length];
    else if (key.length === bestScore) best.push(z);
  }
  if (best.length > 1 && !area) {
    const pantry = best.filter((z) => z.area === 'pantry');
    if (pantry.length === 1) best = pantry;
  }
  if (best.length === 1) return { ...best[0] };
  if (best.length > 1) return { error: `"${raw}" fits ${best.map((z) => z.zone).join(' / ')}` };
  return { error: `"${raw}" matches no zone` };
}

const NO_STOCK_PHOTO = /home[\s-]?(made|canned)|homemade|leftover|bulk|unlabel|unidentified|mystery|mason jar/i;

// Whether an item may get an Open Food Facts photo at all. Brand-confident items only:
// never unbranded, home-canned or unidentified ones.
export function photoEligibility(doc) {
  const code = String(doc.off ?? '').trim();
  if (!code) return { ok: false, reason: 'no off code' };
  if (!/^\d{6,14}$/.test(code)) return { ok: false, reason: 'off code not a barcode' };
  if (!String(doc.brand ?? '').trim()) return { ok: false, reason: 'no brand' };
  if (mapConfidence(doc.conf) === 'low') return { ok: false, reason: 'low confidence' };
  if (NO_STOCK_PHOTO.test(`${doc.name ?? ''} ${doc.brand ?? ''} ${doc.notes ?? ''} ${doc.cat ?? ''}`)) {
    return { ok: false, reason: 'homemade or unidentified' };
  }
  return { ok: true, code };
}

const BRAND_NOISE = new Set(['the', 'co', 'company', 'inc', 'llc', 'brand', 'brands', 'foods', 'food', 's']);
const brandTokens = (s) =>
  String(s ?? '')
    .toLowerCase()
    .replace(/['’]s\b/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length > 1 && !BRAND_NOISE.has(t));

const squash = (s) => String(s ?? '').toLowerCase().replace(/['’]s\b/g, '').replace(/[^a-z0-9]/g, '');

// The brand shows up on both sides. Open Food Facts often keeps the brand only in the
// product name ("Sweet Harvest Pineapple Slices"), spells it differently ("Hyvee" for
// Hy-Vee), or lists the product line as the brand ("Oreo" for our "Nabisco ... Oreo cookies").
export function brandAgrees(doc, product) {
  const mine = squash(doc.brand);
  if (mine.length < 2) return false;
  const theirBrands = String(product.brands ?? '').split(',').map(squash).filter((b) => b.length >= 2);
  if (theirBrands.some((b) => b === mine || (b.length >= 4 && mine.includes(b)) || (mine.length >= 4 && b.includes(mine)))) return true;
  const theirTokens = new Set(brandTokens(product.brands));
  if (brandTokens(doc.brand).some((t) => t.length > 2 && theirTokens.has(t))) return true;
  if (mine.length >= 4 && squash(`${product.product_name ?? ''} ${product.generic_name ?? ''}`).includes(mine)) return true;
  const myName = squash(doc.name);
  return theirBrands.some((b) => b.length >= 4 && myName.includes(b));
}

// The Open Food Facts product must carry the item's brand and share a word of its name.
export function offMatches(doc, product) {
  if (!product) return { ok: false, reason: 'not on Open Food Facts' };
  if (!brandAgrees(doc, product)) {
    return { ok: false, reason: `brand mismatch (${product.brands || 'none'})` };
  }
  const nameWords = tokens(doc.name).filter((t) => t.length > 2 && !GENERIC.has(t));
  const offName = new Set(tokens(`${product.product_name ?? ''} ${product.generic_name ?? ''} ${product.brands ?? ''}`));
  if (nameWords.length && !nameWords.some((t) => offName.has(t))) {
    return { ok: false, reason: `name mismatch (${product.product_name || 'none'})` };
  }
  const image = product.image_front_url || product.image_url;
  if (!image) return { ok: false, reason: 'no image on Open Food Facts' };
  return { ok: true, image };
}

export const photoCredit = (code) => `Photo: ${OFF_CREDIT}, https://world.openfoodfacts.org/product/${code}`;

// One artifact doc -> one inv_upsert_items element, plus any problems found on the way.
export function toItem(doc, { zones = DEFAULT_ZONES, aliases = {} } = {}) {
  const problems = [];
  const id = doc.id;
  if (!id) problems.push('no doc id');
  const name = String(doc.name ?? '').trim();
  if (!name) problems.push('no name');

  const { qty, unit, warning } = parseQty(doc.qty);
  const status = mapStatus(doc.status);
  const confidence = mapConfidence(doc.conf);
  const loc = mapLocation(doc.loc, zones, aliases);
  const order = shelfOrder(id);
  const seen = /^\d{4}-\d{2}-\d{2}$/.test(String(doc.seen ?? '')) ? `${doc.seen}T12:00:00Z` : null;

  const notes = [];
  if (warning) notes.push(warning);
  if (status == null) notes.push(`status "${doc.status}" unknown, set to in stock`);
  if (confidence == null) notes.push(`conf "${doc.conf ?? ''}" unknown, set to medium`);
  if (order == null) notes.push(`id "${id}" not in iNNN form, sorted last`);
  if (doc.seen && !seen) notes.push(`seen "${doc.seen}" not a date`);

  const row = {
    legacy_id: id,
    name,
    brand: str(doc.brand),
    category: str(doc.cat),
    off_code: str(doc.off),
    qty,
    unit: unit ?? null,
    status: status ?? 'in_stock',
    confidence: confidence ?? 'medium',
    notes: str(doc.notes),
    last_seen_at: seen,
    shelf_order: order ?? 999999,
  };
  // A qty like "2 cans (1 dented)" keeps its original wording in the notes.
  if (typeof doc.qty === 'string' && unit && /[^a-z\s]/i.test(unit)) {
    row.notes = [row.notes, `qty was "${doc.qty}"`].filter(Boolean).join(' | ');
  }
  if (loc.error) problems.push(`loc: ${loc.error}`);
  else Object.assign(row, { area: loc.area, zone: loc.zone });

  return { row, problems, notes, photo: photoEligibility(doc) };
}

function str(v) {
  const s = v == null ? '' : String(v).trim();
  return s || null;
}

// Tallies for the dry-run report.
export function summarize(results) {
  const count = (fn) =>
    results.reduce((acc, r) => {
      const k = fn(r);
      if (k != null) acc[k] = (acc[k] ?? 0) + 1;
      return acc;
    }, {});
  return {
    docs: results.length,
    importable: results.filter((r) => !r.problems.length).length,
    blocked: results.filter((r) => r.problems.length).length,
    byArea: count((r) => r.row.area ?? 'unmapped'),
    byZone: count((r) => (r.row.zone ? `${r.row.area}: ${r.row.zone}` : null)),
    byStatus: count((r) => r.row.status),
    byConfidence: count((r) => r.row.confidence),
    photoEligible: results.filter((r) => r.photo.ok).length,
    photoSkipped: count((r) => (r.photo.ok ? null : r.photo.reason)),
    unmappedLocs: count((r) => (r.row.zone ? null : r.problems.find((p) => p.startsWith('loc:')) ?? null)),
    duplicateIds: Object.entries(count((r) => r.row.legacy_id ?? null))
      .filter(([, n]) => n > 1)
      .map(([id]) => id),
  };
}
