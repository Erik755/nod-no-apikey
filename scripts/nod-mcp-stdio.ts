import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

async function resolveToken(): Promise<string> {
  const fromEnv =
    process.env.NOD_MCP_TOKEN?.trim() ||
    process.env.NOD_AUTH_TOKEN?.trim() ||
    process.env.NOD_TOKEN?.trim();
  if (fromEnv) return fromEnv;
  const dataRoot = resolve(process.env.NOD_DATA_ROOT || '.local');
  const fileToken = (await readFile(resolve(dataRoot, 'access-key'), 'utf8').catch(() => '')).trim();
  if (fileToken) return fileToken;
  throw new Error('Set NOD_MCP_TOKEN, NOD_AUTH_TOKEN, or NOD_TOKEN before starting nod-mcp-stdio.');
}

async function main() {
  const baseUrl = (process.env.NOD_URL || 'http://localhost:4310').replace(/\/+$/, '');
  const mcpUrl = new URL(baseUrl.endsWith('/api/mcp') ? baseUrl : `${baseUrl}/api/mcp`);
  const token = await resolveToken();

  const upstream = new Client(
    { name: 'nod-mcp-stdio-bridge', version: '0.1.0' },
    { capabilities: {} },
  );
  const httpTransport = new StreamableHTTPClientTransport(mcpUrl, {
    requestInit: {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    },
  });
  await upstream.connect(httpTransport);

  const server = new Server(
    { name: 'nod', version: '0.1.0' },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async (request) => {
    return upstream.listTools(request.params);
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    return upstream.callTool({
      name: request.params.name,
      arguments: request.params.arguments,
    });
  });

  const stdioTransport = new StdioServerTransport();
  await server.connect(stdioTransport);

  const shutdown = async () => {
    await server.close().catch(() => {});
    await upstream.close().catch(() => {});
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

void main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`nod-mcp-stdio: ${message}`);
  process.exit(1);
});
