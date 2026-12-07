// The MCP endpoint (/mcp). Stateless: every request builds a server bound to the
// household of its access token, answers, and is thrown away.

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { cors } from './config.mjs';
import { authenticate, unauthorized } from './oauth.mjs';
import { INSTRUCTIONS, registerTools } from './tools.mjs';

export async function handleMcp(req, { db, storage, origin }) {
  const hasBearer = /^Bearer\s/i.test(req.headers.get('authorization') ?? '');
  const auth = await authenticate(req, db);
  if (!auth) return unauthorized(origin, hasBearer);

  const server = new McpServer(
    { name: 'family-hub-inventory', version: '1.0.0' },
    { instructions: INSTRUCTIONS },
  );
  registerTools(server, { db, storage, household: auth.household_id });

  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  try {
    const res = await transport.handleRequest(req);
    const headers = new Headers(res.headers);
    for (const [k, v] of Object.entries(cors)) headers.set(k, v);
    return new Response(res.body, { status: res.status, headers });
  } finally {
    // the JSON response is fully built by now; release the per-request server
    queueMicrotask(() => server.close().catch(() => {}));
  }
}
