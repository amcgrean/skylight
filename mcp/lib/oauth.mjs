// A small OAuth 2.1 authorization server for the inventory connector.
//
//   GET  /.well-known/oauth-protected-resource    where to sign in (RFC 9728)
//   GET  /.well-known/oauth-authorization-server  endpoints (RFC 8414)
//   POST /register    dynamic client registration (RFC 7591); public clients, PKCE only
//   GET  /authorize   the sign-in page: asks for a link code made in Family Hub
//   POST /authorize   checks the link code, redirects back with an authorization code
//   POST /token       authorization_code (with PKCE S256) and refresh_token (rotating)
//
// A link code is made by a signed-in member (inv_create_link_code) and works once, for
// 15 minutes. It decides which household the tokens belong to.

import { randomUUID } from 'node:crypto';
import { ACCESS_TTL, CODE_TTL, REFRESH_TTL, SCOPE, cors, json } from './config.mjs';
import { normalizeLinkCode, randomToken, sha256hex, verifyPkce } from './crypto.mjs';
import { authorizePage } from './page.mjs';

export function resourceMetadata(origin) {
  return json({
    resource: `${origin}/mcp`,
    authorization_servers: [origin],
    scopes_supported: [SCOPE],
    bearer_methods_supported: ['header'],
    resource_name: 'Family Hub inventory',
  });
}

export function serverMetadata(origin) {
  return json({
    issuer: origin,
    authorization_endpoint: `${origin}/authorize`,
    token_endpoint: `${origin}/token`,
    registration_endpoint: `${origin}/register`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    scopes_supported: [SCOPE],
  });
}

const oauthError = (status, error, description) =>
  json({ error, ...(description ? { error_description: description } : {}) }, status);

/** https anywhere, or http only back to this computer (desktop apps). No fragments. */
export function validRedirectUri(raw) {
  try {
    const u = new URL(raw);
    if (u.hash) return false;
    if (u.protocol === 'https:') return true;
    return u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  } catch {
    return false;
  }
}

export async function register(req, { db }) {
  let body;
  try {
    body = await req.json();
  } catch {
    return oauthError(400, 'invalid_client_metadata', 'Expected a JSON body');
  }
  const uris = Array.isArray(body?.redirect_uris) ? body.redirect_uris.map(String) : [];
  if (!uris.length || uris.length > 5 || !uris.every(validRedirectUri)) {
    return oauthError(400, 'invalid_redirect_uri', 'redirect_uris must be 1 to 5 https URLs');
  }
  const client = {
    client_id: `hc_${randomToken(16)}`,
    client_name: String(body.client_name ?? 'MCP client').slice(0, 100),
    redirect_uris: uris,
  };
  const { error } = await db.from('inv_oauth_clients').insert(client);
  if (error) return oauthError(500, 'server_error', error.message);
  return json({
    ...client,
    client_id_issued_at: Math.floor(Date.now() / 1000),
    token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
  }, 201);
}

const AUTH_FIELDS = ['response_type', 'client_id', 'redirect_uri', 'state', 'code_challenge',
  'code_challenge_method', 'scope', 'resource'];

// Checks an authorization request. Problems with the client or its redirect URI are shown
// on the page (never redirect to an unverified address); the rest go back to the client.
async function checkRequest(get, db) {
  const p = Object.fromEntries(AUTH_FIELDS.map((k) => [k, String(get(k) ?? '')]));
  const { data: client } = await db.from('inv_oauth_clients').select('*').eq('client_id', p.client_id).maybeSingle();
  if (!client) return { fatal: 'This app is not registered here. Remove the connector in Claude and add it again.' };
  if (!client.redirect_uris.includes(p.redirect_uri)) return { fatal: 'This sign-in link has the wrong return address.' };
  if (p.response_type !== 'code') return { p, client, back: { error: 'unsupported_response_type' } };
  if (!p.code_challenge || p.code_challenge_method !== 'S256') {
    return { p, client, back: { error: 'invalid_request', error_description: 'PKCE with S256 is required' } };
  }
  return { p, client };
}

function redirectTo(uri, params) {
  const u = new URL(uri);
  for (const [k, v] of Object.entries(params)) if (v) u.searchParams.set(k, v);
  return new Response(null, { status: 302, headers: { Location: u.toString(), 'Cache-Control': 'no-store' } });
}

const html = (body, status = 200) =>
  new Response(body, { status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY' } });

export async function authorizeGet(req, { db }) {
  const params = new URL(req.url).searchParams;
  const r = await checkRequest((k) => params.get(k), db);
  if (r.fatal) return html(authorizePage({ fatal: r.fatal }), 400);
  if (r.back) return redirectTo(r.p.redirect_uri, { ...r.back, state: r.p.state });
  return html(authorizePage({ params: r.p, clientName: r.client.client_name }));
}

export async function authorizePost(req, { db, origin }) {
  const form = await req.formData();
  const r = await checkRequest((k) => form.get(k), db);
  if (r.fatal) return html(authorizePage({ fatal: r.fatal }), 400);
  if (r.back) return redirectTo(r.p.redirect_uri, { ...r.back, state: r.p.state });

  if (form.get('action') === 'deny') {
    return redirectTo(r.p.redirect_uri, { error: 'access_denied', state: r.p.state });
  }

  const now = new Date().toISOString();
  const { data: used } = await db.from('inv_link_codes')
    .update({ used_at: now })
    .eq('code_hash', sha256hex(normalizeLinkCode(form.get('link_code'))))
    .is('used_at', null)
    .gt('expires_at', now)
    .select('household_id, member_id');
  if (!used?.length) {
    await new Promise((res) => setTimeout(res, 600)); // slow down guessing
    return html(authorizePage({
      params: r.p, clientName: r.client.client_name,
      error: "That code didn't work. Codes work once and expire after 15 minutes: make a new one in Family Hub.",
    }), 400);
  }

  const code = randomToken(32);
  const { error } = await db.from('inv_oauth_codes').insert({
    code_hash: sha256hex(code),
    client_id: r.client.client_id,
    household_id: used[0].household_id,
    member_id: used[0].member_id,
    redirect_uri: r.p.redirect_uri,
    code_challenge: r.p.code_challenge,
    expires_at: new Date(Date.now() + CODE_TTL * 1000).toISOString(),
  });
  if (error) return html(authorizePage({ fatal: `Could not finish signing in: ${error.message}` }), 500);
  return redirectTo(r.p.redirect_uri, { code, state: r.p.state, iss: origin });
}

async function readParams(req) {
  const type = req.headers.get('content-type') ?? '';
  if (type.includes('application/json')) return new Map(Object.entries(await req.json()).map(([k, v]) => [k, String(v)]));
  const form = await req.formData();
  return new Map([...form.entries()].map(([k, v]) => [k, String(v)]));
}

/** client_id from the body, or from HTTP Basic auth if a client sends it that way. */
function clientIdOf(req, params) {
  if (params.get('client_id')) return params.get('client_id');
  const basic = /^Basic\s+(.+)$/i.exec(req.headers.get('authorization') ?? '');
  if (!basic) return null;
  return decodeURIComponent(Buffer.from(basic[1], 'base64').toString('utf8').split(':')[0]);
}

async function issueTokens(db, grant) {
  const access = randomToken(32);
  const refresh = randomToken(32);
  const now = Date.now();
  const { error } = await db.from('inv_oauth_tokens').insert([
    { token_hash: sha256hex(access), kind: 'access', ...grant, expires_at: new Date(now + ACCESS_TTL * 1000).toISOString() },
    { token_hash: sha256hex(refresh), kind: 'refresh', ...grant, expires_at: new Date(now + REFRESH_TTL * 1000).toISOString() },
  ]);
  if (error) return oauthError(500, 'server_error', error.message);
  return json({ access_token: access, token_type: 'Bearer', expires_in: ACCESS_TTL, refresh_token: refresh, scope: SCOPE });
}

export async function token(req, { db }) {
  let params;
  try {
    params = await readParams(req);
  } catch {
    return oauthError(400, 'invalid_request', 'Could not read the request body');
  }
  const clientId = clientIdOf(req, params);
  const now = new Date().toISOString();

  if (params.get('grant_type') === 'authorization_code') {
    const { data } = await db.from('inv_oauth_codes')
      .update({ used_at: now })
      .eq('code_hash', sha256hex(params.get('code') ?? ''))
      .is('used_at', null)
      .gt('expires_at', now)
      .select('*');
    const row = data?.[0];
    if (!row) return oauthError(400, 'invalid_grant', 'Unknown, used or expired code');
    if (clientId && clientId !== row.client_id) return oauthError(400, 'invalid_grant', 'Code was issued to another client');
    if (params.get('redirect_uri') && params.get('redirect_uri') !== row.redirect_uri) {
      return oauthError(400, 'invalid_grant', 'redirect_uri does not match');
    }
    if (!verifyPkce(params.get('code_verifier'), row.code_challenge)) return oauthError(400, 'invalid_grant', 'PKCE check failed');
    return issueTokens(db, {
      grant_id: randomUUID(), client_id: row.client_id, household_id: row.household_id, member_id: row.member_id,
    });
  }

  if (params.get('grant_type') === 'refresh_token') {
    const hash = sha256hex(params.get('refresh_token') ?? '');
    const { data: row } = await db.from('inv_oauth_tokens').select('*')
      .eq('token_hash', hash).eq('kind', 'refresh').maybeSingle();
    if (!row) return oauthError(400, 'invalid_grant', 'Unknown refresh token');
    if (clientId && clientId !== row.client_id) return oauthError(400, 'invalid_grant', 'Token was issued to another client');
    if (row.revoked_at) {
      // A used refresh token came back: someone may have copied it. End the whole connection.
      await db.from('inv_oauth_tokens').update({ revoked_at: now }).eq('grant_id', row.grant_id).is('revoked_at', null);
      return oauthError(400, 'invalid_grant', 'Refresh token was already used; sign in again');
    }
    if (row.expires_at <= now) return oauthError(400, 'invalid_grant', 'Refresh token expired; sign in again');
    const { data: spent } = await db.from('inv_oauth_tokens').update({ revoked_at: now })
      .eq('token_hash', hash).is('revoked_at', null).select('token_hash');
    if (!spent?.length) return oauthError(400, 'invalid_grant', 'Refresh token was already used');
    return issueTokens(db, {
      grant_id: row.grant_id, client_id: row.client_id, household_id: row.household_id, member_id: row.member_id,
    });
  }

  return oauthError(400, 'unsupported_grant_type');
}

/** The household behind a bearer access token, or null. */
export async function authenticate(req, db) {
  const m = /^Bearer\s+(\S+)$/i.exec(req.headers.get('authorization') ?? '');
  if (!m) return null;
  const hash = sha256hex(m[1]);
  const { data } = await db.from('inv_oauth_tokens')
    .select('household_id, member_id, grant_id, expires_at, revoked_at, last_used_at')
    .eq('token_hash', hash).eq('kind', 'access').maybeSingle();
  if (!data || data.revoked_at || new Date(data.expires_at) <= new Date()) return null;
  if (!data.last_used_at || Date.now() - new Date(data.last_used_at).getTime() > 5 * 60 * 1000) {
    await db.from('inv_oauth_tokens').update({ last_used_at: new Date().toISOString() }).eq('token_hash', hash);
  }
  return data;
}

export function unauthorized(origin, invalid) {
  return json({ error: invalid ? 'invalid_token' : 'unauthorized' }, 401, {
    'WWW-Authenticate': `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`
      + (invalid ? ', error="invalid_token"' : ''),
    ...cors,
  });
}
