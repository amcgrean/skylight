// Run with: node --test scripts/*.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  loadDocs,
  mapLocation,
  mapStatus,
  offMatches,
  parseQty,
  photoEligibility,
  shelfOrder,
  summarize,
  toItem,
} from './inventory-import-lib.mjs';

test('loadDocs accepts arrays, wrapped lists and id-keyed objects', () => {
  assert.deepEqual(loadDocs([{ _id: 'i001', name: 'A' }]), [{ _id: 'i001', name: 'A', id: 'i001' }]);
  assert.equal(loadDocs({ items: [{ id: 'i002', data: { name: 'B' } }] })[0].name, 'B');
  assert.equal(loadDocs({ docs: [{ id: 'i003', name: 'C' }] })[0].id, 'i003');
  assert.deepEqual(loadDocs({ i004: { name: 'D' } }), [{ id: 'i004', name: 'D' }]);
});

test('shelfOrder keeps artifact id order, lettered ids right after their number', () => {
  const ids = ['i071', 'i070c', 'i001', 'i070', 'i070d', 'i070b', 'i205'];
  const sorted = [...ids].sort((a, b) => shelfOrder(a) - shelfOrder(b));
  assert.deepEqual(sorted, ['i001', 'i070', 'i070b', 'i070c', 'i070d', 'i071', 'i205']);
  assert.equal(shelfOrder('x12'), null);
});

test('parseQty reads numbers, units and fractions', () => {
  assert.deepEqual(parseQty(3), { qty: 3 });
  assert.deepEqual(parseQty('2'), { qty: 2, unit: undefined });
  assert.deepEqual(parseQty('2 cans'), { qty: 2, unit: 'cans' });
  assert.deepEqual(parseQty('~4'), { qty: 4, unit: undefined });
  assert.equal(parseQty('1/2').qty, 0.5);
  assert.equal(parseQty('½ bag').qty, 0.5);
  assert.equal(parseQty('1½').qty, 1.5);
  assert.equal(parseQty('x3').qty, 1); // not a number: flagged
  assert.match(parseQty('several').warning, /not a number/);
  assert.match(parseQty(null).warning, /no qty/);
});

test('mapStatus covers the artifact values', () => {
  assert.equal(mapStatus('In stock'), 'in_stock');
  assert.equal(mapStatus('Low'), 'low');
  assert.equal(mapStatus('Out'), 'out');
  assert.equal(mapStatus('Gone?'), null);
});

test('mapLocation places pantry zones by their distinguishing words', () => {
  assert.equal(mapLocation('Canned goods upper').zone, 'Canned goods upper');
  assert.equal(mapLocation('canned - lower shelf').zone, 'Canned goods lower');
  assert.equal(mapLocation('Wire rack, left wall').zone, 'Wall rack');
  assert.equal(mapLocation('Wire baskets').zone, 'Wall rack');
  assert.equal(mapLocation('Tea').zone, 'Tea corner');
  assert.equal(mapLocation('Kid snacks').zone, 'Kid snack shelf');
  assert.equal(mapLocation('Snack counter').zone, 'Snack counter');
  // "Top shelf" exists in pantry and fridge: pantry unless the text says fridge
  assert.deepEqual(mapLocation('Top shelf'), { area: 'pantry', zone: 'Top shelf' });
  assert.deepEqual(mapLocation('Fridge top shelf'), { area: 'fridge', zone: 'Top shelf' });
  assert.deepEqual(mapLocation('freezer'), { area: 'freezer', zone: 'Freezer' });
  // ambiguous or unknown is reported, never guessed
  assert.match(mapLocation('Canned goods').error, /matches no zone|fits/);
  assert.match(mapLocation('Garage').error, /matches no zone/);
});

test('mapLocation uses --loc-map aliases first', () => {
  const aliases = { 'Canned goods': 'Canned goods lower', Fridge: { area: 'fridge', zone: 'Middle shelf' } };
  assert.equal(mapLocation('Canned goods', undefined, aliases).zone, 'Canned goods lower');
  assert.deepEqual(mapLocation('Fridge', undefined, aliases), { area: 'fridge', zone: 'Middle shelf' });
  assert.match(mapLocation('X', undefined, { X: 'Attic' }).error, /unknown zone "Attic"/);
});

test('photos only for branded, confident, store-bought items', () => {
  const base = { name: 'Black beans', brand: "Bush's", conf: 'High', off: '0039400016045' };
  assert.equal(photoEligibility(base).ok, true);
  assert.equal(photoEligibility({ ...base, off: '' }).reason, 'no off code');
  assert.equal(photoEligibility({ ...base, brand: '' }).reason, 'no brand');
  assert.equal(photoEligibility({ ...base, conf: 'Low' }).reason, 'low confidence');
  assert.equal(photoEligibility({ ...base, notes: 'home-canned 2025' }).reason, 'homemade or unidentified');
  assert.equal(photoEligibility({ ...base, name: 'Homemade salsa' }).reason, 'homemade or unidentified');
});

test('offMatches requires the brand and a word of the name', () => {
  const doc = { name: 'Black beans', brand: "Bush's" };
  const product = { brands: "Bush's Best", product_name: 'Black Beans', image_front_url: 'https://img/x.jpg' };
  assert.deepEqual(offMatches(doc, product), { ok: true, image: 'https://img/x.jpg' });
  assert.match(offMatches(doc, { ...product, brands: 'Goya' }).reason, /brand mismatch/);
  assert.match(offMatches(doc, { ...product, product_name: 'Baked Beans Original' }).ok ? '' : 'x', /^$/);
  assert.match(offMatches(doc, { ...product, product_name: 'Grillin Sauce' }).reason, /name mismatch/);
  assert.match(offMatches(doc, { ...product, image_front_url: '', image_url: '' }).reason, /no image/);
  assert.equal(offMatches(doc, null).reason, 'not on Open Food Facts');
});

test('toItem builds an inv_upsert_items row and summarize counts it', () => {
  const docs = [
    { id: 'i002', name: 'Flour', brand: 'King Arthur', qty: '2 bags', loc: 'Baking shelf', status: 'Low', conf: 'High', seen: '2026-11-30', cat: 'Baking', off: '0071012010509' },
    { id: 'i001', name: 'Peach jam', qty: 3, loc: 'Wall rack', status: 'In stock', conf: 'Medium', notes: 'home-canned' },
    { id: 'i003', name: 'Mystery can', qty: 1, loc: 'Garage', status: 'Out', conf: 'Low' },
  ];
  const results = docs.map((d) => toItem(d));
  const [flour] = results;
  assert.deepEqual(flour.row, {
    legacy_id: 'i002', name: 'Flour', brand: 'King Arthur', category: 'Baking', off_code: '0071012010509',
    qty: 2, unit: 'bags', status: 'low', confidence: 'high', notes: null,
    last_seen_at: '2026-11-30T12:00:00Z', shelf_order: 20, area: 'pantry', zone: 'Baking shelf',
  });
  assert.deepEqual(flour.problems, []);

  const s = summarize(results);
  assert.equal(s.docs, 3);
  assert.equal(s.importable, 2);
  assert.equal(s.blocked, 1);
  assert.deepEqual(s.byStatus, { low: 1, in_stock: 1, out: 1 });
  assert.equal(s.photoEligible, 1);
  assert.deepEqual(s.photoSkipped, { 'no off code': 2 });
  assert.deepEqual(s.unmappedLocs, { 'loc: "Garage" matches no zone': 1 });
});
