// Settings, the Supabase admin client and small HTTP helpers shared by the api/ handlers.
import { createClient } from '@supabase/supabase-js';

export const ACCESS_TTL = 60 * 60;            // 1 hour
export const REFRESH_TTL = 30 * 24 * 60 * 60; // 30 days, rotated on every use
export const CODE_TTL = 10 * 60;              // authorization codes: 10 minutes
export const SCOPE = 'inventory';

export const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'authorization, content-type, mcp-protocol-version, mcp-session-id, last-event-id',
  'Access-Control-Expose-Headers': 'WWW-Authenticate, Mcp-Session-Id',
};

export function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...cors, ...headers },
  });
}

export const preflight = () => new Response(null, { status: 204, headers: cors });

let admin;
/** Service-role client. Every query the server makes is scoped to a household by hand. */
export function db() {
  if (!admin) {
    const url = process.env.SUPABASE_URL;
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!url || !key) throw new Error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set');
    admin = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
  }
  return admin;
}

/** The public origin, e.g. https://hearth-inventory.vercel.app (PUBLIC_ORIGIN wins if set). */
export function originOf(req) {
  return (process.env.PUBLIC_ORIGIN || new URL(req.url).origin).replace(/\/$/, '');
}

/** Shelf photos from a guided scan, read with the service role. */
export function scanStorage(client) {
  return {
    async download(path) {
      const { data, error } = await client.storage.from('inventory-scans').download(path);
      if (error) throw new Error(`Could not read photo ${path}: ${error.message}`);
      return new Uint8Array(await data.arrayBuffer());
    },
  };
}

export const deps = (req) => ({ db: db(), storage: scanStorage(db()), origin: originOf(req) });
