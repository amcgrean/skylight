// Serves the api/ handlers on plain Node, routed the way vercel.json rewrites them.
// Standalone: SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... npm run dev  (port 3000)
// The e2e test imports startServer and passes its own deps (a stub photo store).
import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { preflight } from '../lib/config.mjs';
import { authorizeGet, authorizePost, register, resourceMetadata, serverMetadata, token } from '../lib/oauth.mjs';
import { handleMcp } from '../lib/server.mjs';
import { homePage } from '../lib/page.mjs';

function route(method, path) {
  if (method === 'OPTIONS') return () => preflight();
  if (path.startsWith('/.well-known/oauth-protected-resource')) return (req, d) => resourceMetadata(d.origin);
  if (path.startsWith('/.well-known/oauth-authorization-server') || path === '/.well-known/openid-configuration') {
    return (req, d) => serverMetadata(d.origin);
  }
  if (path === '/mcp') return handleMcp;
  if (path === '/authorize') return method === 'POST' ? authorizePost : authorizeGet;
  if (path === '/token' && method === 'POST') return token;
  if (path === '/register' && method === 'POST') return register;
  if (path === '/') return (req, d) => new Response(homePage(d.origin), { headers: { 'Content-Type': 'text/html' } });
  return null;
}

export function startServer({ port = 3000, deps }) {
  const server = http.createServer(async (req, res) => {
    const origin = `http://127.0.0.1:${server.address().port}`;
    const url = new URL(req.url, origin);
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const request = new Request(url, {
      method: req.method,
      headers: Object.entries(req.headers).filter(([, v]) => typeof v === 'string'),
      body: ['GET', 'HEAD'].includes(req.method) ? undefined : Buffer.concat(chunks),
    });
    const handler = route(req.method, url.pathname);
    let response;
    try {
      response = handler ? await handler(request, { ...deps(), origin }) : new Response('Not found', { status: 404 });
    } catch (e) {
      response = new Response(String(e?.stack ?? e), { status: 500 });
    }
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { db, scanStorage } = await import('../lib/config.mjs');
  const server = await startServer({ port: Number(process.env.PORT ?? 3000), deps: () => ({ db: db(), storage: scanStorage(db()) }) });
  console.log(`Connector on http://127.0.0.1:${server.address().port}/mcp`);
}
