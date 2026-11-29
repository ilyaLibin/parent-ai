import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createServer } from './server.js';

// Two modes:
//   stdio (default) — spawned by Claude Code; stdout carries the protocol, so log only to stderr.
//   --http          — long-running Streamable HTTP server for claude.ai custom connectors.

async function main() {
  if (process.argv.includes('--http') || process.env.MCP_TRANSPORT === 'http') {
    const { startHttp } = await import('./http.js');
    startHttp();
    return;
  }

  await createServer().connect(new StdioServerTransport());
  console.error(`[mcp] parent-ai MCP server running on stdio (API: ${process.env.API_URL || 'http://localhost:3033'})`);
}

main().catch((err) => {
  console.error('[mcp] Fatal:', err);
  process.exit(1);
});
