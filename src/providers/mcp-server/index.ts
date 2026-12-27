import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import type { McpHttpAdapter, McpServerHandlers } from '../../ports/mcp-server.ts';
import { MCP_OPERATING_INSTRUCTIONS } from '../../shared/mcp-config.ts';

function jsonResult(data: unknown) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
  };
}

function errorResult(error: unknown) {
  const errObj = error as Error & { code?: string; details?: Record<string, unknown> };
  const message = error instanceof Error ? error.message : 'Request failed.';
  const code = typeof errObj?.code === 'string' && errObj.code ? errObj.code : 'internal_error';
  return {
    isError: true,
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify({
          ok: false,
          error: code,
          message,
          ...(errObj?.details ?? {}),
        }),
      },
    ],
  };
}

export function createNodMcpServer(handlers: McpServerHandlers) {
  const server = new McpServer(
    {
      name: 'nod',
      version: '0.1.0',
    },
    {
      instructions: MCP_OPERATING_INSTRUCTIONS,
    },
  );

  server.registerTool(
    'nod_status',
    {
      title: 'Get Nod Status',
      description:
        'Returns Nod active thread, configured model provider, activeController, live userAttention (whether the owner is typing or has the Floating HUD open/focused), running turns, pending approvals, and bots.',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => {
      try {
        return jsonResult(await handlers.getStatus());
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'nod_user_state',
    {
      title: 'Get Owner Focus & Floating HUD State',
      description:
        'Checks whether the owner is currently typing or has the Nod Floating HUD open/focused (userAttention.busy / avoidFocusSteal). Call this before desktop actions that steal focus so you never interrupt the owner.',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => {
      try {
        return jsonResult(handlers.getUserAttention());
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'nod_send_instruction',
    {
      title: 'Send Instruction to Nod',
      description:
        'Sends an instruction or task prompt to Nod (or a specific bot) as an owner message. Optionally waits for Nod to finish the turn or pause on an approval request and returns the assistant replies.',
      inputSchema: {
        text: z.string().trim().min(1).max(16000),
        botId: z.uuid().optional(),
        replyToMessageId: z.uuid().optional(),
        wait: z.boolean().default(true),
        timeoutMs: z.number().int().min(1000).max(240_000).default(60_000),
      },
    },
    async ({ text, botId, replyToMessageId, wait, timeoutMs }) => {
      try {
        return jsonResult(
          await handlers.sendInstruction({
            text,
            botId,
            replyToMessageId,
            wait,
            timeoutMs,
          }),
        );
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'nod_get_turn',
    {
      title: 'Get Nod Turn Status',
      description:
        'Retrieves the current status, assistant replies, and pending approval requests associated with a specific Nod turn ID.',
      inputSchema: {
        turnId: z.uuid(),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ turnId }) => {
      try {
        const result = await handlers.getTurn(turnId);
        if (!result) return errorResult(new Error('Turn not found.'));
        return jsonResult(result);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'nod_list_agents',
    {
      title: 'List Nod Agents',
      description:
        'Lists all active Nod agents/conversations with stable agentId, agentName, and their latest message.',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => {
      try {
        return jsonResult(await handlers.listAgents());
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'nod_get_messages',
    {
      title: 'Get Nod Messages',
      description:
        'Reads recent messages across all active Nod agents or filtered to a specific agentId ("nod" or an agent UUID).',
      inputSchema: {
        limit: z.number().int().min(1).max(100).default(20),
        agentId: z.string().max(100).optional(),
        botId: z.uuid().optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ limit, agentId, botId }) => {
      try {
        return jsonResult(await handlers.getMessages({ limit, agentId, botId }));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'nod_wait_message',
    {
      title: 'Wait for Next Owner Message in Nod (Long Poll)',
      description:
        'Waits up to timeoutSec seconds (default 25) and returns immediately the millisecond the owner sends a new message in any active Nod conversation (or a specific agentId). Pass after=<lastMessageId> on subsequent calls so no message is ever missed. Always includes activeController.',
      inputSchema: {
        timeoutSec: z.number().min(0.2).max(55).default(25),
        after: z.uuid().optional(),
        afterSeq: z.number().int().min(0).optional(),
        agentId: z.string().max(100).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ timeoutSec, after, afterSeq, agentId }) => {
      try {
        return jsonResult(await handlers.waitMessage({ timeoutSec, after, afterSeq, agentId }));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'nod_post_reply',
    {
      title: 'Post Reply to Nod Chat',
      description:
        'Posts an assistant reply message directly into the specified Nod agent conversation (default "nod") so the owner sees it in real time.',
      inputSchema: {
        text: z.string().trim().min(1).max(32_000),
        agentId: z.string().max(100).optional(),
        botId: z.uuid().optional(),
        replyToMessageId: z.uuid().optional(),
      },
    },
    async ({ text, agentId, botId, replyToMessageId }) => {
      try {
        return jsonResult(await handlers.postReply({ text, agentId, botId, replyToMessageId }));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'nod_react_message',
    {
      title: 'React to Owner Message in Nod',
      description:
        'Adds or updates one emoji reaction on an owner message instead of posting an acknowledgement bubble. Use 👀 when reading, 📝 when taking note, 👍 for ok and ✅ when done; pass null to remove. Reserve text replies for substantive status, questions or results.',
      inputSchema: {
        messageId: z.uuid(),
        reaction: z.string().trim().min(1).max(64).nullable(),
      },
    },
    async ({ messageId, reaction }) => {
      try {
        return jsonResult(await handlers.reactMessage({ messageId, reaction }));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'nod_list_approvals',
    {
      title: 'List Pending Nod Approvals',
      description:
        'Lists all pending action approvals waiting for confirmation in Nod active thread.',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => {
      try {
        return jsonResult({ pendingApprovals: await handlers.listPendingApprovals() });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'nod_respond_approval',
    {
      title: 'Respond to Pending Nod Approval',
      description: 'Approves or declines a pending Nod action confirmation by approval ID.',
      inputSchema: {
        approvalId: z.uuid(),
        approved: z.boolean(),
        comment: z.string().trim().min(1).max(2000).optional(),
      },
    },
    async ({ approvalId, approved, comment }) => {
      try {
        return jsonResult(await handlers.respondApproval({ approvalId, approved, comment }));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'nod_stop',
    {
      title: 'Stop Active Nod Turns',
      description: 'Cancels running or queued turns in Nod, optionally scoped to a specific bot.',
      inputSchema: {
        botId: z.uuid().optional(),
        all: z.boolean().optional(),
      },
    },
    async ({ botId, all }) => {
      try {
        return jsonResult(await handlers.stopExecution({ botId, all }));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'nod_list_tasks',
    {
      title: 'List Nod Tasks',
      description: 'Lists current tasks tracked in Nod active thread.',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => {
      try {
        return jsonResult({ tasks: await handlers.listTasks() });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'nod_computer',
    {
      title: 'Control Mac Desktop Apps Directly',
      description:
        'Directly observes and controls native apps on the host computer through Nod Computer Use without requiring an LLM inside Nod. Use op="apps" to list running apps, "windows" for windows (with bounds), "open" to launch an app by bundle ID, "snapshot" to get stable refs (@s1, el_...) plus x/y/w/h bounds and captureMetadata (window origin and scale), "find", "screenshot" for a PNG window capture, and "press", "click", "focus", "select", "set_value", "type", or "key" to act. Use op="waitUntil" (condition appear|disappear|change, timeoutMs) to wait for an element, and op="batch" with ops=[...] to run several steps in one request and receive the final snapshot. If app does not resolve to a running app the call fails with app_not_found and sends nothing.',
      inputSchema: {
        op: z.enum([
          'permissions',
          'apps',
          'windows',
          'open',
          'activate',
          'snapshot',
          'find',
          'screenshot',
          'press',
          'click',
          'move',
          'hover',
          'scroll',
          'focus',
          'select',
          'set_value',
          'type',
          'key',
          'sleep',
          'waitUntil',
          'wait_until',
          'batch',
          'open_native_browser',
        ]),
        url: z.string().max(4000).optional(),
        app: z.string().max(255).optional(),
        bundle: z.string().max(255).optional(),
        pid: z.number().int().positive().optional(),
        window: z.string().max(200).optional(),
        ref: z.string().max(80).optional(),
        stableId: z.string().max(80).optional(),
        role: z.string().max(40).optional(),
        label: z.string().max(200).optional(),
        contains: z.string().max(200).optional(),
        text: z.string().max(100_000).optional(),
        option: z.string().max(200).optional(),
        keys: z.string().max(40).optional(),
        menu: z.boolean().optional(),
        x: z.number().min(0).max(20_000).optional(),
        y: z.number().min(0).max(20_000).optional(),
        path: z.string().max(4000).optional(),
        durationMs: z.number().int().min(0).max(15_000).optional(),
        steps: z.number().int().min(1).max(200).optional(),
        clicks: z.number().int().min(1).max(3).optional(),
        button: z.enum(['left', 'right']).optional(),
        direction: z.enum(['up', 'down', 'left', 'right']).optional(),
        amount: z.number().int().min(1).max(100).optional(),
        condition: z.enum(['appear', 'disappear', 'change']).optional(),
        timeoutMs: z.number().int().min(100).max(60_000).optional(),
        pollMs: z.number().int().min(50).max(2000).optional(),
        includeSnapshot: z.boolean().optional(),
        includeBounds: z.boolean().optional(),
        fullScreen: z.boolean().optional(),
        waitAfterMs: z.number().int().min(0).max(5000).optional(),
        stopOnError: z.boolean().optional(),
        ops: z
          .array(
            z.object({
              op: z.enum([
                'apps',
                'windows',
                'open',
                'activate',
                'snapshot',
                'find',
                'screenshot',
                'press',
                'click',
                'move',
                'hover',
                'scroll',
                'focus',
                'select',
                'set_value',
                'type',
                'key',
                'sleep',
                'waitUntil',
                'wait_until',
              ]),
              app: z.string().max(255).optional(),
              bundle: z.string().max(255).optional(),
              pid: z.number().int().positive().optional(),
              window: z.string().max(200).optional(),
              ref: z.string().max(80).optional(),
              stableId: z.string().max(80).optional(),
              role: z.string().max(40).optional(),
              label: z.string().max(200).optional(),
              contains: z.string().max(200).optional(),
              text: z.string().max(100_000).optional(),
              option: z.string().max(200).optional(),
              keys: z.string().max(40).optional(),
              x: z.number().min(0).max(20_000).optional(),
              y: z.number().min(0).max(20_000).optional(),
              path: z.string().max(4000).optional(),
              durationMs: z.number().int().min(0).max(15_000).optional(),
              steps: z.number().int().min(1).max(200).optional(),
              clicks: z.number().int().min(1).max(3).optional(),
              button: z.enum(['left', 'right']).optional(),
              direction: z.enum(['up', 'down', 'left', 'right']).optional(),
              amount: z.number().int().min(1).max(100).optional(),
              condition: z.enum(['appear', 'disappear', 'change']).optional(),
              timeoutMs: z.number().int().min(100).max(60_000).optional(),
              pollMs: z.number().int().min(50).max(2000).optional(),
              waitAfterMs: z.number().int().min(0).max(5000).optional(),
            }),
          )
          .max(25)
          .optional(),
      },
    },
    async (input) => {
      try {
        const result = await handlers.computerAction(input);
        if (result.imageBase64) {
          return {
            content: [
              { type: 'image' as const, data: result.imageBase64, mimeType: 'image/png' },
              { type: 'text' as const, text: JSON.stringify(result.data, null, 2) },
            ],
          };
        }
        return jsonResult(result.data);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'nod_browser',
    {
      title: 'Control Nod Chromium Browser Directly',
      description:
        'Directly controls Nod built-in Chromium browser container without requiring an LLM inside Nod. Supports open, snapshot, click, fill, type, press, scroll, select, check, uncheck, hover, back, forward, reload, tab_list, tab_switch, evaluate, wait, and screenshot.',
      inputSchema: {
        action: z.enum([
          'open',
          'snapshot',
          'click',
          'fill',
          'type',
          'press',
          'scroll',
          'select',
          'check',
          'uncheck',
          'hover',
          'back',
          'forward',
          'reload',
          'tab_list',
          'tab_switch',
          'evaluate',
          'wait',
          'screenshot',
          'open_native_browser',
        ]),
        url: z.string().max(4000).optional(),
        selector: z.string().max(500).optional(),
        ref: z.string().max(500).optional(),
        text: z.string().max(50_000).optional(),
        value: z.string().max(50_000).optional(),
        key: z.string().max(100).optional(),
        script: z.string().max(50_000).optional(),
        tabId: z.string().max(100).optional(),
        direction: z.enum(['up', 'down']).optional(),
        amount: z.number().int().min(1).max(10_000).optional(),
        waitMs: z.number().int().min(1).max(60_000).optional(),
        x: z.number().min(0).max(1).optional(),
        y: z.number().min(0).max(1).optional(),
        offset: z.number().int().min(0).optional(),
        load: z.enum(['load', 'domcontentloaded', 'networkidle']).optional(),
      },
    },
    async (input) => {
      try {
        const result = await handlers.browserAction(input);
        if (result.imageBase64) {
          return {
            content: [
              { type: 'image' as const, data: result.imageBase64, mimeType: 'image/png' },
              {
                type: 'text' as const,
                text: JSON.stringify({ url: result.url ?? null }, null, 2),
              },
            ],
          };
        }
        return jsonResult(result);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'nod_workspace_exec',
    {
      title: 'Run Command in Nod Workspace Sandbox',
      description:
        'Executes a shell command directly inside Nod isolated Linux workspace container without requiring an LLM inside Nod.',
      inputSchema: {
        command: z.string().min(1).max(20_000),
        timeoutMs: z.number().int().min(1000).max(180_000).default(30_000),
      },
    },
    async ({ command, timeoutMs }) => {
      try {
        return jsonResult(await handlers.workspaceExec({ command, timeoutMs }));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'nod_local_file',
    {
      title: 'Read or Write Local Mac Files Without Shell',
      description:
        'Safely creates folders, lists directories, reads, writes text/base64 files, or deletes files/folders inside allowed user folders on the Mac (Desktop, Documents, Downloads, Pictures; plus Movies, Music, Public for read/write) without running shell commands.',
      inputSchema: {
        op: z.enum(['write', 'mkdir', 'list', 'read', 'delete']),
        path: z.string().trim().min(1).max(500),
        text: z.string().max(1_000_000).optional(),
        b64: z.string().max(5_000_000).optional(),
        append: z.boolean().optional(),
        encoding: z.enum(['utf8', 'base64']).optional(),
      },
    },
    async (input) => {
      try {
        return jsonResult(await handlers.localFile(input));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'nod_open_native_browser',
    {
      title: 'Open URL in Native Mac Browser',
      description:
        'Opens an http or https URL directly in the Mac default native browser so media and audio play through system speakers.',
      inputSchema: {
        url: z.string().trim().min(1).max(4000),
      },
    },
    async ({ url }) => {
      try {
        return jsonResult(await handlers.openNativeBrowser({ url }));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'nod_heartbeat',
    {
      title: 'Send Active Controller Heartbeat',
      description:
        'Reports active controller presence so the 60-second inactivity watchdog keeps connected=true.',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => {
      try {
        return jsonResult(await handlers.heartbeat());
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'nod_ack_instructions',
    {
      title: 'Acknowledge Nod Operating Instructions',
      description:
        'Confirms that this external agent read Nod operating instructions (listening loop, heartbeat, seq cursor, emoji ack, progress updates, focus/visibility rules). Nod records the acknowledgement per agent.',
      inputSchema: {
        version: z.string().trim().min(1).max(32).optional(),
        note: z.string().trim().min(1).max(500).optional(),
      },
    },
    async ({ version, note }) => {
      try {
        return jsonResult(await handlers.ackInstructions({ version, note }));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'nod_list_skills',
    {
      title: 'List Nod Skills',
      description:
        'Lists built-in Nod skills (including macos-navigation for MacBook desktop navigation and workflows) with their names and descriptions.',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => {
      try {
        return jsonResult(await handlers.listSkills());
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'nod_get_skill',
    {
      title: 'Read Nod Skill',
      description:
        'Returns the full Markdown instructions for a Nod skill by name (e.g. "macos-navigation").',
      inputSchema: {
        name: z.string().trim().min(1).max(80),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ name }) => {
      try {
        return jsonResult(await handlers.getSkill({ name }));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  return server;
}

export function createMcpHttpAdapter(handlers: McpServerHandlers): McpHttpAdapter {
  const active = new Set<{ close(): Promise<void> }>();
  return {
    async handleHttp(
      request: IncomingMessage,
      response: ServerResponse,
      parsedBody?: unknown,
    ): Promise<void> {
      const server = createNodMcpServer(handlers);
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
      });
      let cleaned = false;
      const cleanup = async () => {
        if (cleaned) return;
        cleaned = true;
        active.delete(entry);
        await transport.close().catch(() => {});
        await server.close().catch(() => {});
      };
      const entry = { close: cleanup };
      active.add(entry);
      response.once('close', () => {
        void cleanup();
      });
      await server.connect(transport);
      await transport.handleRequest(request, response, parsedBody);
    },
    async close() {
      await Promise.allSettled([...active].map((item) => item.close()));
      active.clear();
    },
  };
}
