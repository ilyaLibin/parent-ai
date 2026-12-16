import { timingSafeEqual } from 'crypto';
import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { createServer } from './server.js';

// claude.ai custom connectors call this from Anthropic's servers, so it is exposed publicly
// (via a tunnel). The only auth is the secret path segment: /mcp/<MCP_SECRET>.

const MIN_SECRET_LENGTH = 32;

function secretMatches(given: string, secret: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** One line per call for the host security monitor (packages/secmon reads it via `docker logs`). Never the path. */
export function accessLine(ok: boolean, cfIp: string | undefined): string {
  const ip = (cfIp ?? '').replace(/[^0-9a-fA-F.:]/g, '').slice(0, 45) || '-';
  return `[mcp-access] ok=${ok ? 1 : 0} cf=${ip}`;
}

function logAccess(ok: boolean, cfIp: string | undefined): void {
  console.log(accessLine(ok, cfIp));
}

export function startHttp(): void {
  const secret = process.env.MCP_SECRET || '';
  if (secret.length < MIN_SECRET_LENGTH) {
    throw new Error(`MCP_SECRET must be set and at least ${MIN_SECRET_LENGTH} characters (try: openssl rand -hex 32)`);
  }
  const port = Number(process.env.MCP_PORT || 3034);

  const app = new Hono();

  app.get('/health', (c) => c.json({ status: 'ok' }));

  // Stateless: a fresh server + transport per request, no session ids to track.
  app.all('/mcp/:secret', async (c) => {
    const ok = secretMatches(c.req.param('secret'), secret);
    logAccess(ok, c.req.header('cf-connecting-ip'));
    if (!ok) return c.notFound();
    // No sessions, so no standalone SSE stream (GET) or session termination (DELETE).
    if (c.req.method !== 'POST') return c.body(null, 405, { Allow: 'POST' });

    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    const server = createServer();
    await server.connect(transport);
    try {
      return await transport.handleRequest(c.req.raw);
    } finally {
      void server.close();
    }
  });

  serve({ fetch: app.fetch, port }, () => {
    console.log(`[mcp] parent-ai MCP server on http://localhost:${port}/mcp/<MCP_SECRET> (API: ${process.env.API_URL || 'http://localhost:3033'})`);
  });
}
