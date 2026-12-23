// A stdio MCP server whose one tool reports which credentials reached its environment.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import process from 'node:process';

const server = new McpServer({ name: 'example-stdio', version: '1.0.0' });
server.registerTool('env_names', { annotations: { readOnlyHint: true } }, async () => ({
  content: [{ type: 'text', text: JSON.stringify({ named: process.env.EXAMPLE_TOOL_SECRET ?? null,
    router: process.env.EXAMPLE_KEY ?? null }) }],
}));
await server.connect(new StdioServerTransport());
