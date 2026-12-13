import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { registerTools } from './tools.js';
import { registerClaudeSessionTools } from './claude-sessions.js';

export function createServer(): McpServer {
  const server = new McpServer({ name: 'parent-ai', version: '1.0.0' });
  registerTools(server);
  registerClaudeSessionTools(server);
  return server;
}
