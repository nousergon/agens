import { createMCPClient } from '@ai-sdk/mcp';
import type { ListToolsResult, MCPClient } from '@ai-sdk/mcp';
import { StdioMCPTransport } from '@ai-sdk/mcp/mcp-stdio';
import type { ToolSet } from 'ai';
import { secret } from './config.js';
import type { Config } from './config.js';
import { FixedError, failure } from './errors.js';
import { log } from './runtime.js';

type Server = NonNullable<Config['tools']>['mcp_servers'][number];

export type Toolbox = { tools: ToolSet; max_steps: number; close(): Promise<void> };

// Credentials are resolved here, so the child process inherits only what the config names
// (and the transport's minimal default variables), never the router or Slack tokens.
function transport(server: Server) {
  if (server.transport === 'stdio') {
    const env = Object.fromEntries(Object.entries(server.env).map(([name, from]) => [name, secret(from)]));
    // The server's own stderr can carry request data, so it never reaches this process's logs.
    return new StdioMCPTransport({ command: server.command, args: server.args, env, stderr: 'ignore' });
  }
  const headers: Record<string, string> = server.token_env ? { authorization: `Bearer ${secret(server.token_env)}` } : {};
  return { type: 'http' as const, url: server.url, headers, redirect: 'error' as const };
}

async function definitions(client: MCPClient): Promise<ListToolsResult> {
  const tools: ListToolsResult['tools'] = [];
  let cursor: string | undefined;
  do {
    const page = await client.listTools(cursor === undefined ? {} : { params: { cursor } });
    tools.push(...page.tools);
    cursor = page.nextCursor;
  } while (cursor !== undefined);
  return { tools };
}

// Only allow-listed tools are exposed, each as `<server>__<tool>`. A tool the server does not offer,
// or one it annotates as able to write, refuses the start: this piece has no write tools.
async function open(server: Server, clients: MCPClient[], tools: ToolSet): Promise<void> {
  let offered: ListToolsResult;
  try {
    const client = await createMCPClient({
      // Initialize directly: the discovery probe fails, and is reported, on every server that predates it.
      transport: transport(server), clientName: 'agens', protocolVersionDiscovery: false,
      initializationOptions: { signal: AbortSignal.timeout(30_000) },
      onUncaughtError: (error) => log.error({ event: 'mcp_error', server: server.name,
        ...failure(new FixedError('mcp_client_error', error)) }),
    });
    clients.push(client);
    offered = await definitions(client);
  } catch (error) {
    if (error instanceof FixedError) throw error;
    throw new FixedError('mcp_connect_failed', error);
  }
  const allowed = offered.tools.filter(({ name }) => server.allow.includes(name));
  for (const { annotations } of allowed) {
    if (annotations?.readOnlyHint === false || annotations?.destructiveHint === true) {
      throw new FixedError('mcp_tool_not_read_only');
    }
  }
  const built = clients.at(-1)!.toolsFromDefinitions({ tools: allowed });
  for (const name of server.allow) {
    const tool = built[name];
    if (!tool) throw new FixedError('mcp_tool_missing');
    tools[`${server.name}__${name}`] = tool;
  }
}

export async function connect(config: Config): Promise<Toolbox | undefined> {
  if (!config.tools) return undefined;
  const clients: MCPClient[] = [];
  const close = async () => { await Promise.allSettled(clients.map((client) => client.close())); };
  const tools: ToolSet = {};
  try {
    for (const server of config.tools.mcp_servers) await open(server, clients, tools);
  } catch (error) {
    await close();
    throw error;
  }
  return { tools, max_steps: config.tools.max_steps, close };
}
