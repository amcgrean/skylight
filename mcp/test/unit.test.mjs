// Unit tests that need no database: PKCE, redirect checks, link codes, compact results.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeLinkCode, sha256hex, verifyPkce } from '../lib/crypto.mjs';
import { validRedirectUri } from '../lib/oauth.mjs';
import { compactItem, friendlyError, ilikeTerm } from '../lib/tools.mjs';
import { authorizePage } from '../lib/page.mjs';

test('PKCE S256 matches the RFC 7636 example', () => {
  const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
  assert.equal(verifyPkce(verifier, 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM'), true);
  assert.equal(verifyPkce(verifier, 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cN'), false);
  assert.equal(verifyPkce('short', 'x'), false);
  assert.equal(verifyPkce(undefined, 'x'), false);
});

test('redirect URIs: https anywhere, http only to this computer', () => {
  assert.equal(validRedirectUri('https://claude.ai/api/mcp/auth_callback'), true);
  assert.equal(validRedirectUri('http://localhost:6274/callback'), true);
  assert.equal(validRedirectUri('http://127.0.0.1/cb'), true);
  assert.equal(validRedirectUri('http://evil.example/cb'), false);
  assert.equal(validRedirectUri('https://claude.ai/cb#frag'), false);
  assert.equal(validRedirectUri('javascript:alert(1)'), false);
  assert.equal(validRedirectUri('not a url'), false);
});

test('link codes normalize the way the database hashed them', () => {
  assert.equal(normalizeLinkCode(' k7qm-4rtx '), 'K7QM4RTX');
  // encode(sha256(convert_to('K7QM4RTX','UTF8')),'hex') in Postgres
  assert.equal(sha256hex('K7QM4RTX'), sha256hex(normalizeLinkCode('k7qm 4rtx')));
});

test('compactItem drops nulls and defaults and names the zone', () => {
  const zones = new Map([['L1', { area: 'pantry', zone: 'Back wall' }]]);
  const out = compactItem({
    id: 'a', name: 'Rice', brand: null, qty: '2.00', status: 'in_stock', confidence: 'high',
    shelf_order: 0, location_id: 'L1', last_seen_at: '2026-12-06T10:00:00Z', notes: '',
  }, zones);
  assert.deepEqual(out, { id: 'a', name: 'Rice', qty: 2, area: 'pantry', zone: 'Back wall', last_seen: '2026-12-06' });
  assert.equal(compactItem({ confidence: 'low', status: 'low' }).confidence, 'low');
});

test('friendly errors and safe search terms', () => {
  assert.match(friendlyError(new Error('query returned no rows')), /list_locations/);
  assert.match(friendlyError(new Error('query returned more than one row')), /area/);
  assert.equal(ilikeTerm('50%_off,(x)'), '50\\%\\_off  x');
});

test('the sign-in page escapes what it echoes', () => {
  const html = authorizePage({ params: { state: '"><script>x</script>' }, clientName: '<b>Claude</b>' });
  assert.ok(!html.includes('<script>x'));
  assert.ok(html.includes('&lt;b&gt;Claude&lt;/b&gt;'));
});
