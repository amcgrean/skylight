// End-to-end: link code -> client registration -> sign-in page -> tokens -> every MCP
// tool -> refresh rotation and reuse detection. Runs against a local PostgREST (see
// test/e2e-local.sh); skipped unless E2E_POSTGREST and E2E_JWT_SECRET are set.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import sharp from 'sharp';
import { startServer } from './dev-server.mjs';

const { E2E_POSTGREST, E2E_JWT_SECRET } = process.env;
const skip = !E2E_POSTGREST || !E2E_JWT_SECRET ? 'set E2E_POSTGREST and E2E_JWT_SECRET (bash test/e2e-local.sh)' : false;

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
function serviceKey() {
  const body = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ role: 'service_role', exp: Math.floor(Date.now() / 1000) + 3600 })}`;
  return `${body}.${createHmac('sha256', E2E_JWT_SECRET).update(body).digest('base64url')}`;
}

let proxy, server, base, db, photo;
const state = {};

before(async () => {
  if (skip) return;
  // supabase-js calls /rest/v1/...; PostgREST serves at /
  proxy = http.createServer((req, res) => {
    const u = new URL(E2E_POSTGREST);
    const p = http.request({ host: u.hostname, port: u.port, path: req.url.replace(/^\/rest\/v1/, ''), method: req.method, headers: req.headers },
      (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
    req.pipe(p);
  });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  db = createClient(`http://127.0.0.1:${proxy.address().port}`, serviceKey(), { auth: { persistSession: false } });
  photo = await sharp({ create: { width: 3000, height: 2000, channels: 3, background: '#c8a070' } }).jpeg().toBuffer();
  const storage = { async download(path) { if (path.includes('missing')) throw new Error('not found'); return photo; } };
  server = await startServer({ port: 0, deps: () => ({ db, storage }) });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => { server?.close(); proxy?.close(); });

const form = (o) => new URLSearchParams(o);
const pkce = () => {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
};

async function signIn(clientId, redirect) {
  const { data: code, error } = await db.rpc('inv_create_link_code');
  assert.ifError(error);
  assert.match(code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  const { verifier, challenge } = pkce();
  const params = { response_type: 'code', client_id: clientId, redirect_uri: redirect, state: 'st8', code_challenge: challenge, code_challenge_method: 'S256' };
  const res = await fetch(`${base}/authorize`, { method: 'POST', body: form({ ...params, link_code: code.toLowerCase().replace('-', ' '), action: 'allow' }), redirect: 'manual' });
  assert.equal(res.status, 302);
  const loc = new URL(res.headers.get('location'));
  assert.equal(loc.searchParams.get('state'), 'st8');
  assert.equal(loc.searchParams.get('iss'), base);
  return { linkCode: code, code: loc.searchParams.get('code'), verifier, params };
}

async function tokenCall(body) {
  const res = await fetch(`${base}/token`, { method: 'POST', body: form(body) });
  return { status: res.status, body: await res.json() };
}

async function mcpClient(accessToken) {
  const client = new Client({ name: 'e2e', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${accessToken}` } } }));
  return client;
}
const call = async (client, name, args = {}) => {
  const r = await client.callTool({ name, arguments: args });
  const text = r.content.find((c) => c.type === 'text')?.text;
  return { r, data: text ? JSON.parse(text) : null, isError: !!r.isError };
};

test('discovery and the 401 that starts sign-in', { skip }, async () => {
  const pr = await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).json();
  assert.equal(pr.resource, `${base}/mcp`);
  assert.deepEqual(pr.authorization_servers, [base]);
  const as = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json();
  assert.equal(as.token_endpoint, `${base}/token`);
  assert.deepEqual(as.code_challenge_methods_supported, ['S256']);
  const res = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(res.status, 401);
  assert.match(res.headers.get('www-authenticate'), /resource_metadata="http:\/\/127\.0\.0\.1:\d+\/\.well-known\/oauth-protected-resource"/);
});

test('registration, sign-in page and tokens', { skip }, async () => {
  const bad = await fetch(`${base}/register`, { method: 'POST', body: JSON.stringify({ redirect_uris: ['http://evil.example/cb'] }), headers: { 'content-type': 'application/json' } });
  assert.equal(bad.status, 400);
  const reg = await fetch(`${base}/register`, { method: 'POST', body: JSON.stringify({ client_name: 'Claude', redirect_uris: ['https://claude.ai/api/mcp/auth_callback'] }), headers: { 'content-type': 'application/json' } });
  assert.equal(reg.status, 201);
  const client = await reg.json();
  const redirect = client.redirect_uris[0];
  state.clientId = client.client_id;

  const qs = form({ response_type: 'code', client_id: client.client_id, redirect_uri: redirect, state: 'x', code_challenge: 'c'.repeat(43), code_challenge_method: 'S256' });
  const page = await fetch(`${base}/authorize?${qs}`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Link code/);
  const wrongRedirect = await fetch(`${base}/authorize?${qs.toString().replace('claude.ai', 'evil.example')}`, { redirect: 'manual' });
  assert.equal(wrongRedirect.status, 400, 'never redirects to an unregistered address');
  const noPkce = await fetch(`${base}/authorize?${qs.toString().replace('S256', 'plain')}`, { redirect: 'manual' });
  assert.equal(noPkce.status, 302);
  assert.equal(new URL(noPkce.headers.get('location')).searchParams.get('error'), 'invalid_request');

  const badCode = await fetch(`${base}/authorize`, { method: 'POST', body: form({ ...Object.fromEntries(qs), link_code: 'AAAA-AAAA', action: 'allow' }), redirect: 'manual' });
  assert.equal(badCode.status, 400);
  assert.match(await badCode.text(), /Codes work once/);

  const s = await signIn(client.client_id, redirect);
  // a link code works once
  const again = await fetch(`${base}/authorize`, { method: 'POST', body: form({ ...s.params, link_code: s.linkCode, action: 'allow' }), redirect: 'manual' });
  assert.equal(again.status, 400);

  const wrongVerifier = await tokenCall({ grant_type: 'authorization_code', code: s.code, client_id: client.client_id, redirect_uri: redirect, code_verifier: 'x'.repeat(43) });
  assert.equal(wrongVerifier.body.error, 'invalid_grant');
  // the code was spent by that failed attempt; sign in again
  const s2 = await signIn(client.client_id, redirect);
  const ok = await tokenCall({ grant_type: 'authorization_code', code: s2.code, client_id: client.client_id, redirect_uri: redirect, code_verifier: s2.verifier });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.token_type, 'Bearer');
  const reuse = await tokenCall({ grant_type: 'authorization_code', code: s2.code, client_id: client.client_id, code_verifier: s2.verifier });
  assert.equal(reuse.body.error, 'invalid_grant');
  Object.assign(state, { access: ok.body.access_token, refresh: ok.body.refresh_token });
});

test('the tools, scoped to the household', { skip }, async () => {
  const client = await mcpClient(state.access);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), ['adjust_qty', 'get_items_by_location', 'get_scan_photos', 'list_locations', 'list_scans',
    'mark_seen', 'search_items', 'set_scan_status', 'set_status', 'shopping_list', 'upsert_items', 'use_soon']);

  const locs = (await call(client, 'list_locations')).data;
  assert.ok(locs.length >= 21);
  const total = locs.reduce((n, l) => n + l.items, 0);
  assert.equal(total, 210);
  const middle = locs.find((l) => l.zone === 'Middle shelf');

  const search = (await call(client, 'search_items', { query: 'salsa' })).data;
  assert.ok(search.count >= 1, 'salsa is in the import');
  assert.ok(!('household_id' in search.items[0]));

  const added = await call(client, 'upsert_items', { items: [
    { name: 'Chili leftovers', zone: 'middle shelf', area: 'fridge', made_on: new Date(Date.now() - 3 * 864e5).toISOString().slice(0, 10), qty: 1, unit: 'container', confidence: 'medium', seen: true },
  ] });
  assert.equal(added.isError, false, JSON.stringify(added.data));
  const chili = added.data.items[0];
  assert.equal(chili.zone, 'Middle shelf');
  assert.equal(chili.confidence, 'medium');
  assert.ok(chili.last_seen);

  const unknownZone = await call(client, 'upsert_items', { items: [{ name: 'X', zone: 'Attic' }] });
  assert.equal(unknownZone.isError, true);
  assert.match(unknownZone.data.error, /list_locations/);

  const byLoc = (await call(client, 'get_items_by_location', { location_id: middle.location_id })).data;
  assert.ok(byLoc.items.some((i) => i.id === chili.id));

  const used = (await call(client, 'adjust_qty', { item_id: chili.id, delta: -1 })).data;
  assert.equal(used.status, 'out');
  assert.equal((await call(client, 'set_status', { item_id: chili.id, status: 'low' })).data.status, 'low');
  assert.ok((await call(client, 'shopping_list')).data.items.some((i) => i.id === chili.id));
  const soon = (await call(client, 'use_soon', { days: 7 })).data;
  const chiliSoon = soon.items.find((i) => i.id === chili.id);
  assert.equal(chiliSoon.days_left, 1);

  // another household's item is invisible
  const { data: other } = await db.from('households').insert({ name: 'Neighbours' }).select('id').single();
  const { data: theirs } = await db.from('inv_items').insert({ household_id: other.id, name: 'Their soup' }).select('id').single();
  const blocked = await call(client, 'adjust_qty', { item_id: theirs.id, delta: -1 });
  assert.equal(blocked.isError, true);
  assert.equal((await call(client, 'search_items', { query: 'Their soup' })).data.count, 0);

  // a scan with two photos, one of them missing from storage
  const { data: hh } = await db.from('households').select('id').eq('name', 'Test home').single();
  const { data: scan } = await db.from('inv_scan_sessions').insert({ household_id: hh.id, area: 'fridge', status: 'uploaded', finalized_at: new Date().toISOString() }).select('id').single();
  const now = new Date().toISOString();
  await db.from('inv_scan_photos').insert([
    { session_id: scan.id, household_id: hh.id, location_id: middle.location_id, storage_path: `${hh.id}/${scan.id}/a.jpg`, uploaded_at: now, taken_at: now },
    { session_id: scan.id, household_id: hh.id, location_id: middle.location_id, storage_path: `${hh.id}/${scan.id}/missing.jpg`, uploaded_at: now, taken_at: now },
  ]);
  const scans = (await call(client, 'list_scans', { status: 'uploaded' })).data;
  assert.equal(scans[0].session_id, scan.id);
  assert.deepEqual(scans[0].zones, ['Middle shelf']);

  const photos = await call(client, 'get_scan_photos', { session_id: scan.id });
  const image = photos.r.content.find((c) => c.type === 'image');
  const meta = await sharp(Buffer.from(image.data, 'base64')).metadata();
  assert.equal(Math.max(meta.width, meta.height), 1568);
  assert.ok(photos.r.content.some((c) => c.type === 'text' && c.text.includes('photo unavailable')));
  assert.equal((await call(client, 'list_scans')).data[0].status, 'processing');

  const seen = (await call(client, 'mark_seen', { session_id: scan.id, location_ids: [middle.location_id] })).data;
  assert.ok(seen.marked >= 1);
  assert.equal((await call(client, 'set_scan_status', { session_id: scan.id, status: 'reviewed' })).data.status, 'reviewed');

  const { data: events } = await db.from('inv_item_events').select('type, source').eq('item_id', chili.id).order('id');
  assert.deepEqual(events.map((e) => `${e.type}/${e.source}`), ['added/claude', 'out/claude', 'edited/claude', 'seen/scan']);
  await client.close();
});

test('refresh tokens rotate, and a reused one ends the connection', { skip }, async () => {
  const r1 = await tokenCall({ grant_type: 'refresh_token', refresh_token: state.refresh, client_id: state.clientId });
  assert.equal(r1.status, 200);
  assert.notEqual(r1.body.refresh_token, state.refresh);
  const reused = await tokenCall({ grant_type: 'refresh_token', refresh_token: state.refresh, client_id: state.clientId });
  assert.equal(reused.body.error, 'invalid_grant');
  const res = await fetch(`${base}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${r1.body.access_token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
  assert.equal(res.status, 401);
  assert.match(res.headers.get('www-authenticate'), /invalid_token/);
  const r2 = await tokenCall({ grant_type: 'refresh_token', refresh_token: r1.body.refresh_token, client_id: state.clientId });
  assert.equal(r2.body.error, 'invalid_grant', 'the whole grant was revoked');
});
