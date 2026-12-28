import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Fastify from 'fastify';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Pool } from 'pg';
import { createMcpHttpAdapter } from '../src/providers/mcp-server/index.ts';
import { readDynamicMcpToken, registerLocalAccess } from '../src/server/access.ts';
import { createMcpServer } from '../src/server/mcp.ts';
import { configuration } from '../src/server/config.ts';
import { events } from '../src/server/events.ts';

const testOwner = 'test-owner';
const threadId = '11111111-1111-4111-8111-111111111111';
const turnId = '22222222-2222-4222-8222-222222222222';
const messageId = '33333333-3333-4333-8333-333333333333';
const replyMessageId = '44444444-4444-4444-8444-444444444444';
const approvalId = '55555555-5555-4555-8555-555555555555';
const confirmationMessageId = '66666666-6666-4666-8666-666666666666';
const testBotId = '77777777-7777-4777-8777-777777777777';
const accessSecret = 'A'.repeat(43);
const mcpSecret = 'B'.repeat(43);

function createFakePool() {
  const bots = [{ id: testBotId, name: 'Finanzas', job: 'Cuentas y pagos' }];
  let turnStatus = 'running';
  let approvalStatus = 'pending';
  const artifacts = new Map<
    string,
    { id: string; name: string; mime_type: string; storage_path: string }
  >();
  const replies: Array<{
    id: string;
    role: string;
    text: string;
    attachments?: Array<{ id: string; name: string; mimeType: string; size?: number }>;
    turn_id: string | null;
    reply_to_message_id?: string | null;
    bot_id: string | null;
    bot_name?: string | null;
    assistant_reaction?: string | null;
    created_at: string;
  }> = [];

  const pool = {
    async query(sql: string, params: unknown[] = []) {
      const normalized = sql.replace(/\s+/g, ' ').trim();
      if (normalized.includes('FROM threads WHERE owner_id=$1 AND archived_at IS NULL')) {
        return { rows: [{ id: threadId }], rowCount: 1 };
      }
      if (normalized.includes('SELECT computer_use FROM preferences WHERE owner_id=$1')) {
        return { rows: [{ computer_use: true }], rowCount: 1 };
      }
      if (
        normalized.includes(
          "FROM turns WHERE owner_id=$1 AND thread_id=$2 AND status IN ('queued','running','waiting')",
        )
      ) {
        return {
          rows:
            turnStatus === 'completed'
              ? []
              : [
                  {
                    id: turnId,
                    status: turnStatus,
                    source: 'user',
                    channel: 'mcp',
                    bot_id: null,
                    error: null,
                    created_at: '2026-12-11T00:00:00.000Z',
                    finished_at: null,
                  },
                ],
          rowCount: turnStatus === 'completed' ? 0 : 1,
        };
      }
      if (normalized.includes('FROM turns WHERE owner_id=$1 AND id=$2')) {
        if (params[1] !== turnId) return { rows: [], rowCount: 0 };
        return {
          rows: [
            {
              id: turnId,
              status: turnStatus,
              source: 'user',
              channel: 'mcp',
              bot_id: null,
              error: null,
              created_at: '2026-12-11T00:00:00.000Z',
              finished_at: turnStatus === 'completed' ? '2026-12-11T00:00:01.000Z' : null,
            },
          ],
          rowCount: 1,
        };
      }
      if (normalized.includes('SELECT id,name FROM bots WHERE id=$1 AND owner_id=$2')) {
        const hit = bots.find((item) => item.id === params[0]);
        return { rows: hit ? [{ id: hit.id, name: hit.name }] : [], rowCount: hit ? 1 : 0 };
      }
      if (normalized.includes('FROM bots b LEFT JOIN LATERAL')) {
        const rows = bots.map((item) => {
          const last = [...replies].reverse().find((msg) => msg.bot_id === item.id);
          return {
            id: item.id,
            name: item.name,
            job: item.job,
            last_id: last?.id ?? null,
            last_role: last?.role ?? null,
            last_text: last?.text ?? null,
            last_at: last?.created_at ?? null,
          };
        });
        return { rows, rowCount: rows.length };
      }
      if (
        normalized.includes(
          'FROM messages WHERE owner_id=$1 AND thread_id=$2 AND bot_id IS NULL AND hidden_at IS NULL',
        )
      ) {
        const last = [...replies].reverse().find((msg) => msg.bot_id === null);
        return { rows: last ? [last] : [], rowCount: last ? 1 : 0 };
      }
      if (
        normalized.includes("WHERE m.owner_id=$1 AND m.turn_id=$2 AND m.role='assistant'") ||
        normalized.includes("FROM messages WHERE owner_id=$1 AND turn_id=$2 AND role='assistant'")
      ) {
        const rows = replies.map((row) => ({
          ...row,
          bot_name: bots.find((item) => item.id === row.bot_id)?.name ?? null,
        }));
        return { rows, rowCount: rows.length };
      }
      if (
        normalized.includes(
          "FROM messages WHERE owner_id=$1 AND thread_id=$2 AND role='assistant'",
        ) &&
        normalized.includes('reply_to_message_id=$3::uuid')
      ) {
        const targetReplyTo = String(params[2]);
        const targetBotId = (params[3] as string | null | undefined) ?? null;
        const found = replies.find(
          (row) =>
            row.role === 'assistant' &&
            row.reply_to_message_id === targetReplyTo &&
            (row.bot_id ?? null) === targetBotId,
        );
        return {
          rows: found ? [{ id: found.id, text: found.text }] : [],
          rowCount: found ? 1 : 0,
        };
      }
      if (normalized.includes('INSERT INTO messages(id,owner_id,thread_id,turn_id,role,text')) {
        const replyToMessageId = (params[4] as string | null | undefined) ?? null;
        const botId = (params[5] as string | null | undefined) ?? null;
        replies.push({
          id: String(params[0]),
          role: 'assistant',
          text: String(params[3]),
          turn_id: null,
          reply_to_message_id: replyToMessageId,
          bot_id: botId,
          bot_name: bots.find((item) => item.id === botId)?.name ?? null,
          created_at: new Date().toISOString(),
        });
        return { rows: [], rowCount: 1 };
      }
      if (
        normalized.includes(
          'FROM messages m LEFT JOIN bots b ON b.id=m.bot_id AND b.owner_id=m.owner_id WHERE m.owner_id=$1 AND m.thread_id=$2 AND m.hidden_at IS NULL',
        )
      ) {
        const filtered = normalized.includes('m.bot_id IS NOT DISTINCT FROM $3::uuid')
          ? replies.filter((msg) => (msg.bot_id ?? null) === (params[2] ?? null))
          : replies;
        const rows = [...filtered].reverse().map((row) => ({
          ...row,
          bot_name: bots.find((item) => item.id === row.bot_id)?.name ?? null,
        }));
        return { rows, rowCount: rows.length };
      }
      if (
        normalized.includes('FROM approvals a JOIN turns u ON u.id=a.turn_id') &&
        normalized.includes("a.status='pending'")
      ) {
        if (approvalStatus !== 'pending') return { rows: [], rowCount: 0 };
        return {
          rows: [
            {
              id: approvalId,
              turn_id: turnId,
              confirmation_message_id: confirmationMessageId,
              action: 'gmail_send_email',
              title: 'Send invoice follow-up',
              card_question: 'Approve sending this email?',
              question: 'Approve sending this email?',
              args: { to: 'billing@example.com' },
              created_at: '2026-12-11T00:00:00.500Z',
            },
          ],
          rowCount: 1,
        };
      }
      if (
        normalized.includes('FROM approvals a JOIN turns u ON u.id=a.turn_id') &&
        normalized.includes('WHERE a.id=$1 AND a.owner_id=$2')
      ) {
        if (params[0] !== approvalId) return { rows: [], rowCount: 0 };
        return {
          rows: [
            {
              id: approvalId,
              thread_id: threadId,
              confirmation_message_id: confirmationMessageId,
              bot_id: null,
              status: approvalStatus,
            },
          ],
          rowCount: 1,
        };
      }
      if (normalized.includes('UPDATE messages SET assistant_reaction=$2')) {
        const target = replies.find((row) => row.id === String(params[0]) && row.role === 'user');
        if (!target) return { rows: [], rowCount: 0 };
        target.assistant_reaction = (params[1] as string | null) ?? null;
        return { rows: [{ id: target.id }], rowCount: 1 };
      }
      if (normalized.includes('FROM artifacts WHERE id=$1 AND owner_id=$2')) {
        const hit = artifacts.get(String(params[0]));
        return { rows: hit ? [hit] : [], rowCount: hit ? 1 : 0 };
      }
      return { rows: [], rowCount: 0 };
    },
    completeTurn(text: string) {
      turnStatus = 'completed';
      approvalStatus = 'completed';
      replies.push({
        id: replyMessageId,
        role: 'assistant',
        text,
        turn_id: turnId,
        bot_id: null,
        created_at: '2026-12-11T00:00:01.000Z',
      });
      events.emit('event', { type: 'refresh' });
    },
    markApprovalPending() {
      turnStatus = 'waiting';
      approvalStatus = 'pending';
    },
    markApprovalAnswered() {
      approvalStatus = 'confirmed';
    },
    markTurnRunning() {
      turnStatus = 'running';
    },
    addArtifact(id: string, name: string, mimeType: string, storagePath: string) {
      artifacts.set(id, { id, name, mime_type: mimeType, storage_path: storagePath });
    },
    addUserMessage(
      id: string,
      text: string,
      botId: string | null = null,
      attachments: Array<{ id: string; name: string; mimeType: string; size?: number }> = [],
    ) {
      replies.push({
        id,
        role: 'user',
        text,
        attachments,
        turn_id: null,
        reply_to_message_id: null,
        bot_id: botId,
        bot_name: bots.find((item) => item.id === botId)?.name ?? null,
        created_at: new Date().toISOString(),
      });
      events.emit('event', { type: 'refresh' });
    },
    reactionOf(id: string) {
      return replies.find((row) => row.id === id)?.assistant_reaction ?? null;
    },
    assistantReplies() {
      return replies.filter((row) => row.role === 'assistant');
    },
  };
  return pool;
}

test('Nod MCP endpoint enforces owner bearer auth and handles full MCP tool lifecycle', async () => {
  const fakePool = createFakePool();
  const fakeHome = await mkdtemp(join(tmpdir(), 'nod-mcp-home-'));
  const submittedCalls: Array<{ text: string; options: Record<string, unknown> }> = [];
  const relayedMessages: Array<{
    channel: string;
    recipient: string;
    subject: string;
    text: string;
  }> = [];
  const browserActions: Array<Record<string, unknown>> = [];
  let stoppedScope: unknown;

  const app = Fastify({ logger: false });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const address = app.server.address();
  assert(address && typeof address === 'object');
  const port = address.port;
  await app.close();

  const serverApp = Fastify({ logger: false });
  registerLocalAccess(serverApp, port, {
    key: accessSecret,
    dataRoot: fakeHome,
    mcpToken: () => readDynamicMcpToken(fakeHome, mcpSecret),
  });

  const mcp = createMcpServer({
    pool: fakePool as unknown as Pool,
    ownerId: testOwner,
    dataRoot: fakeHome,
    localFilesHome: fakeHome,
    publicOrigin: `http://127.0.0.1:${port}`,
    requireControlApprovals: false,
    openNativeBrowser: async () => {},
    token: async () => readDynamicMcpToken(fakeHome, mcpSecret),
    sendRelay: async (payload) => {
      relayedMessages.push(payload);
    },
    desktop: {
      async request(payload) {
        if (payload.op === 'apps')
          return { apps: [{ pid: 42, bundle: 'com.apple.Safari', name: 'Safari' }] };
        if (payload.op === 'screenshot') return { image: Buffer.from('png').toString('base64') };
        return { ok: true, op: payload.op };
      },
    },
    computer: {
      async act(_tid, action) {
        browserActions.push(action as unknown as Record<string, unknown>);
        return {
          text: `Navigated ${action.url ?? action.action}`,
          url: action.url ?? 'https://example.com',
        };
      },
      async screenshot() {
        return Buffer.from('browser-png');
      },
    },
    workspace: {
      available: () => true,
      open() {
        return {
          path: '/workspace',
          instructions: '',
          async exec(command, options) {
            options?.onData?.(Buffer.from(`ran:${command}\n`));
            return { exitCode: 0 };
          },
        };
      },
    },
    createAdapter: createMcpHttpAdapter,
    configuration: () =>
      configuration({
        provider: 'meta',
        model: 'muse-spark-1.3',
        llmReady: true,
        integrationsReady: true,
      }),
    submitMessage: async (text, _attachments, options) => {
      submittedCalls.push({ text, options: (options ?? {}) as Record<string, unknown> });
      if (options?.approvalAnswer) {
        fakePool.markApprovalAnswered();
        return { threadId, turnId, messageId };
      }
      fakePool.markTurnRunning();
      setTimeout(() => fakePool.completeTurn(`Done: ${text}`), 25);
      return { threadId, turnId, messageId };
    },
    stopExecution: async (scope) => {
      stoppedScope = scope;
    },
    listBots: async () => [],
    listTasks: async () => [],
  });
  mcp.registerRoutes(serverApp);

  await serverApp.listen({ host: '127.0.0.1', port });
  try {
    const endpoint = `http://127.0.0.1:${port}/api/mcp`;

    const unauthorized = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    assert.equal(unauthorized.status, 401);

    const client = new Client({ name: 'instinct-test', version: '1.0.0' }, { capabilities: {} });
    const transport = new StreamableHTTPClientTransport(new URL(endpoint), {
      requestInit: {
        headers: {
          Authorization: `Bearer ${mcpSecret}`,
        },
      },
    });
    await client.connect(transport);

    const tools = await client.listTools();
    const toolNames = tools.tools.map((item) => item.name).sort();
    assert.deepEqual(toolNames, [
      'nod_ack_instructions',
      'nod_browser',
      'nod_computer',
      'nod_get_messages',
      'nod_get_skill',
      'nod_get_turn',
      'nod_heartbeat',
      'nod_list_agents',
      'nod_list_approvals',
      'nod_list_skills',
      'nod_list_tasks',
      'nod_local_file',
      'nod_open_native_browser',
      'nod_post_reply',
      'nod_react_message',
      'nod_respond_approval',
      'nod_send_instruction',
      'nod_status',
      'nod_stop',
      'nod_user_state',
      'nod_wait_message',
      'nod_workspace_exec',
    ]);

    const userStateToolCall = await client.callTool({ name: 'nod_user_state', arguments: {} });
    const userStateToolPayload = JSON.parse(
      (userStateToolCall.content as Array<{ type: string; text: string }>)[0]!.text,
    ) as { status: string; busy: boolean; avoidFocusSteal: boolean };

    assert.equal(userStateToolPayload.status, 'idle');
    assert.equal(userStateToolPayload.busy, false);
    assert.equal(userStateToolPayload.avoidFocusSteal, false);

    const skillsToolCall = await client.callTool({ name: 'nod_list_skills', arguments: {} });
    const skillsToolPayload = JSON.parse(
      (skillsToolCall.content as Array<{ type: string; text: string }>)[0]!.text,
    ) as { ok: boolean; skills: Array<{ name: string; description: string }> };
    assert.equal(skillsToolPayload.ok, true);
    assert.ok(skillsToolPayload.skills.some((item) => item.name === 'macos-navigation'));

    const macSkillToolCall = await client.callTool({
      name: 'nod_get_skill',
      arguments: { name: 'macos-navigation' },
    });
    const macSkillToolPayload = JSON.parse(
      (macSkillToolCall.content as Array<{ type: string; text: string }>)[0]!.text,
    ) as { ok: boolean; name: string; content: string };
    assert.equal(macSkillToolPayload.ok, true);
    assert.equal(macSkillToolPayload.name, 'macos-navigation');
    assert.ok(macSkillToolPayload.content.includes('MacBook'));

    const statusCall = await client.callTool({ name: 'nod_status', arguments: {} });
    const statusPayload = JSON.parse(
      (statusCall.content as Array<{ type: string; text: string }>)[0]!.text,
    );
    assert.equal(statusPayload.threadId, threadId);
    assert.equal(statusPayload.configuration.model, 'muse-spark-1.3');
    assert.equal(statusPayload.capabilities.directComputerUse, true);
    assert.equal(statusPayload.capabilities.directBrowser, true);
    assert.equal(statusPayload.capabilities.directWorkspace, true);
    assert.equal(statusPayload.pendingApprovals.length, 1);

    await writeFile(
      join(fakeHome, 'mcp-controller.json'),
      JSON.stringify({
        connected: true,
        activeId: 'mcp-agent',
        activeName: 'MCP agent',
        source: 'external_mcp',
        updatedAt: new Date().toISOString(),
        profiles: [{ id: 'mcp-agent', name: 'MCP agent', channel: 'email', recipient: '' }],
        history: [],
      }),
    );

    const computerApps = await client.callTool({
      name: 'nod_computer',
      arguments: { op: 'apps' },
    });
    const appsPayload = JSON.parse(
      (computerApps.content as Array<{ type: string; text: string }>)[0]!.text,
    );
    assert.equal(appsPayload.apps[0]?.name, 'Safari');

    const browserOpen = await client.callTool({
      name: 'nod_browser',
      arguments: { action: 'open', url: 'https://example.com' },
    });
    const browserPayload = JSON.parse(
      (browserOpen.content as Array<{ type: string; text: string }>)[0]!.text,
    );
    assert.equal(browserPayload.url, 'https://example.com');

    const execCall = await client.callTool({
      name: 'nod_workspace_exec',
      arguments: { command: 'echo hi' },
    });
    const execPayload = JSON.parse(
      (execCall.content as Array<{ type: string; text: string }>)[0]!.text,
    );
    assert.equal(execPayload.exitCode, 0);
    assert.equal(execPayload.output, 'ran:echo hi\n');

    fakePool.markApprovalPending();
    const approvalCall = await client.callTool({
      name: 'nod_respond_approval',
      arguments: { approvalId, approved: true, comment: 'Approved by Instinct' },
    });
    const approvalPayload = JSON.parse(
      (approvalCall.content as Array<{ type: string; text: string }>)[0]!.text,
    );
    assert.equal(approvalPayload.approved, true);
    assert.equal(submittedCalls[0]?.options.channel, 'mcp');
    assert.deepEqual(submittedCalls[0]?.options.approvalAnswer, {
      approvalId,
      approved: true,
    });

    const instructionCall = await client.callTool({
      name: 'nod_send_instruction',
      arguments: { text: 'Check my unpaid invoices', wait: true, timeoutMs: 5000 },
    });
    const instructionPayload = JSON.parse(
      (instructionCall.content as Array<{ type: string; text: string }>)[0]!.text,
    );
    assert.equal(instructionPayload.completed, true);
    assert.equal(instructionPayload.status, 'completed');
    assert.equal(instructionPayload.replies[0]?.text, 'Done: Check my unpaid invoices');

    const turnCall = await client.callTool({
      name: 'nod_get_turn',
      arguments: { turnId },
    });
    const turnPayload = JSON.parse(
      (turnCall.content as Array<{ type: string; text: string }>)[0]!.text,
    );
    assert.equal(turnPayload.turn.status, 'completed');
    assert.equal(turnPayload.messages.length, 1);

    const messagesCall = await client.callTool({
      name: 'nod_get_messages',
      arguments: { limit: 10 },
    });
    const messagesPayload = JSON.parse(
      (messagesCall.content as Array<{ type: string; text: string }>)[0]!.text,
    );
    assert.equal(messagesPayload.messages[0]?.text, 'Done: Check my unpaid invoices');

    const waitTimeoutCall = await client.callTool({
      name: 'nod_wait_message',
      arguments: { timeoutSec: 0.2 },
    });
    const waitTimeoutPayload = JSON.parse(
      (waitTimeoutCall.content as Array<{ type: string; text: string }>)[0]!.text,
    );
    assert.equal(waitTimeoutPayload.timeout, true);
    assert.ok(waitTimeoutPayload.activeController);

    const stopCall = await client.callTool({
      name: 'nod_stop',
      arguments: { all: true },
    });
    const stopPayload = JSON.parse(
      (stopCall.content as Array<{ type: string; text: string }>)[0]!.text,
    );
    assert.equal(stopPayload.ok, true);
    assert.deepEqual(stoppedScope, { all: true });

    const agentBase = `http://127.0.0.1:${port}/api/agent`;
    const getUnauth = await fetch(`${agentBase}/status`);
    assert.equal(getUnauth.status, 401);

    const getQueryTokenRejected = await fetch(`${agentBase}/status?token=${mcpSecret}`);
    assert.equal(getQueryTokenRejected.status, 401);

    const getImageCsrf = await fetch(`${agentBase}/status`, {
      headers: { Authorization: `Bearer ${mcpSecret}`, 'sec-fetch-dest': 'image' },
    });
    assert.equal(getImageCsrf.status, 403);

    const getCrossSite = await fetch(`${agentBase}/status`, {
      headers: { Authorization: `Bearer ${mcpSecret}`, 'sec-fetch-site': 'cross-site' },
    });
    assert.equal(getCrossSite.status, 403);

    const getStatus = await fetch(`${agentBase}/status`, {
      headers: { Authorization: `Bearer ${mcpSecret}` },
    });
    assert.equal(getStatus.status, 200);
    const getStatusBody = (await getStatus.json()) as {
      ok: boolean;
      capabilities: { directComputerUse: boolean };
      routes: Record<string, string>;
    };
    assert.equal(getStatusBody.ok, true);
    assert.equal(getStatusBody.capabilities.directComputerUse, true);
    assert.ok(getStatusBody.routes.computer);

    await writeFile(
      join(fakeHome, 'mcp-controller.json'),
      JSON.stringify({
        connected: true,
        activeId: 'instinct',
        activeName: 'Instinct',
        source: 'external_mcp',
        updatedAt: new Date().toISOString(),
        profiles: [{ id: 'instinct', name: 'Instinct', channel: 'email', recipient: '' }],
        history: [],
      }),
    );

    const getApps = await fetch(`${agentBase}/computer?op=apps`, {
      headers: { Authorization: `Bearer ${mcpSecret}` },
    });
    assert.equal(getApps.status, 200);
    const getAppsBody = (await getApps.json()) as { ok: boolean; apps: Array<{ name: string }> };
    assert.equal(getAppsBody.ok, true);
    assert.equal(getAppsBody.apps[0]?.name, 'Safari');

    const getBrowser = await fetch(
      `${agentBase}/browser?action=open&url=${encodeURIComponent('https://example.com')}`,
      {
        headers: { Authorization: `Bearer ${mcpSecret}` },
      },
    );
    assert.equal(getBrowser.status, 200);
    const getBrowserBody = (await getBrowser.json()) as { ok: boolean; url: string };
    assert.equal(getBrowserBody.ok, true);
    assert.equal(getBrowserBody.url, 'https://example.com');

    const getExec = await fetch(`${agentBase}/exec?cmd=${encodeURIComponent('echo hi')}`, {
      headers: { Authorization: `Bearer ${mcpSecret}` },
    });
    assert.equal(getExec.status, 200);
    const getExecBody = (await getExec.json()) as { ok: boolean; exitCode: number; output: string };
    assert.equal(getExecBody.ok, true);
    assert.equal(getExecBody.exitCode, 0);
    assert.equal(getExecBody.output, 'ran:echo hi\n');

    const getResult = await fetch(`${agentBase}/result?turnId=${turnId}`, {
      headers: { Authorization: `Bearer ${mcpSecret}` },
    });
    assert.equal(getResult.status, 200);
    const getResultBody = (await getResult.json()) as { ok: boolean; turn: { status: string } };
    assert.equal(getResultBody.ok, true);
    assert.equal(getResultBody.turn.status, 'completed');

    const instinctBase = `http://127.0.0.1:${port}/api/instinct`;
    const instinctHeaders = { Authorization: `Bearer ${mcpSecret}` };
    const fetchInstinct = (pathWithQuery: string, init: RequestInit = {}) =>
      fetch(`${instinctBase}${pathWithQuery}`, {
        ...init,
        headers: { ...instinctHeaders, ...(init.headers as Record<string, string> | undefined) },
      });

    const deprecatedPathRes = await fetch(
      `http://127.0.0.1:${port}/api/instinct/${mcpSecret}/status`,
    );
    assert.equal(deprecatedPathRes.status, 401);
    const deprecatedPathJson = (await deprecatedPathRes.json()) as { ok: boolean; error: string };
    assert.equal(deprecatedPathJson.ok, false);
    assert.equal(deprecatedPathJson.error, 'token_in_path_deprecated');

    const instinctBadToken = await fetch(`${instinctBase}/status`, {
      headers: { Authorization: `Bearer ${'Z'.repeat(43)}` },
    });
    assert.equal(instinctBadToken.status, 401);

    const instinctStatus = await fetchInstinct('/status');
    assert.equal(instinctStatus.status, 200);
    assert.match(instinctStatus.headers.get('content-type') ?? '', /application\/json/);
    const instinctStatusBody = (await instinctStatus.json()) as {
      ok: boolean;
      ready: boolean;
      llmReady: boolean;
      model: string;
    };
    assert.equal(instinctStatusBody.ok, true);
    assert.equal(instinctStatusBody.ready, true);
    assert.equal(instinctStatusBody.llmReady, true);
    assert.equal(instinctStatusBody.model, 'muse-spark-1.3');

    const instinctSendMissingText = await fetchInstinct('/send');
    assert.equal(instinctSendMissingText.status, 200);
    const instinctSendErr = (await instinctSendMissingText.json()) as {
      ok: boolean;
      error: string;
      message: string;
    };
    assert.equal(instinctSendErr.ok, false);
    assert.equal(instinctSendErr.error, 'invalid_request');
    assert.ok(instinctSendErr.message.length > 0);

    const instinctSend = await fetchInstinct(
      `/send?text=${encodeURIComponent('Ping Nod')}&wait=true`,
    );
    assert.equal(instinctSend.status, 200);
    const instinctSendBody = (await instinctSend.json()) as {
      ok: boolean;
      turnId: string;
      status: string;
      reply: string;
    };
    assert.equal(instinctSendBody.ok, true);
    assert.equal(instinctSendBody.turnId, turnId);
    assert.equal(instinctSendBody.status, 'done');
    assert.match(instinctSendBody.reply, /Done: Ping Nod/);

    const instinctTurn = await fetchInstinct(`/turn/${turnId}`);
    assert.equal(instinctTurn.status, 200);
    const instinctTurnBody = (await instinctTurn.json()) as {
      ok: boolean;
      status: string;
      reply: string;
    };
    assert.equal(instinctTurnBody.ok, true);
    assert.equal(instinctTurnBody.status, 'done');

    const instinctMissingTurn = await fetchInstinct('/turn/99999999-9999-4999-8999-999999999999');
    assert.equal(instinctMissingTurn.status, 200);
    assert.equal(((await instinctMissingTurn.json()) as { ok: boolean }).ok, false);

    fakePool.markApprovalPending();
    const instinctApprovals = await fetchInstinct('/approvals');
    assert.equal(instinctApprovals.status, 200);
    const instinctApprovalsBody = (await instinctApprovals.json()) as {
      ok: boolean;
      pendingApprovals: Array<{ id: string; summary: string }>;
    };
    assert.equal(instinctApprovalsBody.ok, true);
    assert.equal(instinctApprovalsBody.pendingApprovals[0]?.id, approvalId);
    assert.ok(instinctApprovalsBody.pendingApprovals[0]?.summary.length > 0);

    const instinctApprove = await fetchInstinct(`/approve?id=${approvalId}&decision=allow`);
    assert.equal(instinctApprove.status, 200);
    assert.equal(((await instinctApprove.json()) as { ok: boolean }).ok, true);

    const instinctStop = await fetchInstinct(`/stop?turnId=${turnId}`);
    assert.equal(instinctStop.status, 200);
    assert.equal(((await instinctStop.json()) as { ok: boolean }).ok, true);

    const instinctApps = await fetchInstinct('/computer?op=apps');
    assert.equal(instinctApps.status, 200);
    assert.equal(((await instinctApps.json()) as { ok: boolean }).ok, true);

    const instinctReply = await fetchInstinct(
      `/reply?text=${encodeURIComponent('Hola desde Instinct')}`,
    );
    assert.equal(instinctReply.status, 200);
    assert.equal(((await instinctReply.json()) as { ok: boolean }).ok, true);

    const instinctMessages = await fetchInstinct('/messages?limit=10');
    assert.equal(instinctMessages.status, 200);
    const instinctMessagesBody = (await instinctMessages.json()) as {
      ok: boolean;
      messages: Array<{ text: string }>;
    };
    assert.equal(instinctMessagesBody.ok, true);
    assert.ok(instinctMessagesBody.messages.some((m) => m.text === 'Hola desde Instinct'));

    const badFile = await fetchInstinct(`/file?op=read&path=${encodeURIComponent('.ssh/id_rsa')}`);
    assert.equal(badFile.status, 200);
    assert.equal(((await badFile.json()) as { ok: boolean }).ok, false);

    const mkDirRes = await fetchInstinct(
      `/file?op=mkdir&path=${encodeURIComponent('Desktop/instinct')}`,
    );
    assert.equal(mkDirRes.status, 200);
    assert.equal(((await mkDirRes.json()) as { ok: boolean }).ok, true);

    const part1 = Buffer.from('hello ').toString('base64');
    const part2 = Buffer.from('world').toString('base64');
    const write1 = await fetchInstinct(
      `/file?path=${encodeURIComponent('Desktop/instinct/note.txt')}&b64=${encodeURIComponent(part1)}`,
    );
    assert.equal(write1.status, 200);
    assert.equal(((await write1.json()) as { ok: boolean }).ok, true);

    const write2 = await fetchInstinct(
      `/file?path=${encodeURIComponent('Desktop/instinct/note.txt')}&b64=${encodeURIComponent(part2)}&append=true`,
    );
    assert.equal(write2.status, 200);
    assert.equal(((await write2.json()) as { ok: boolean; bytes: number }).bytes, 11);

    const readRes = await fetchInstinct(
      `/file?op=read&path=${encodeURIComponent('Desktop/instinct/note.txt')}`,
    );
    assert.equal(readRes.status, 200);
    const readJson = (await readRes.json()) as { ok: boolean; text: string };
    assert.equal(readJson.ok, true);
    assert.equal(readJson.text, 'hello world');

    const listRes = await fetchInstinct(
      `/file?op=list&path=${encodeURIComponent('Desktop/instinct')}`,
    );
    assert.equal(listRes.status, 200);
    const listJson = (await listRes.json()) as { ok: boolean; entries: Array<{ name: string }> };
    assert.equal(listJson.ok, true);
    assert.equal(listJson.entries[0]?.name, 'note.txt');

    const badDeleteRoot = await fetchInstinct(
      `/file?op=delete&path=${encodeURIComponent('Desktop')}`,
    );
    assert.equal(badDeleteRoot.status, 200);
    assert.equal(((await badDeleteRoot.json()) as { ok: boolean }).ok, false);

    const badDeleteMusic = await fetchInstinct(
      `/file?op=delete&path=${encodeURIComponent('Music/song.mp3')}`,
    );
    assert.equal(badDeleteMusic.status, 200);
    assert.equal(((await badDeleteMusic.json()) as { ok: boolean }).ok, false);

    const execCopy = await fetchInstinct(
      `/exec?cmd=${encodeURIComponent('cp Desktop/instinct/note.txt Desktop/instinct/copy.txt')}`,
    );
    assert.equal(execCopy.status, 200);
    assert.equal(((await execCopy.json()) as { ok: boolean }).ok, true);

    const execMove = await fetchInstinct(
      `/exec?cmd=${encodeURIComponent('mv Desktop/instinct/copy.txt Desktop/instinct/moved.txt')}`,
    );
    assert.equal(execMove.status, 200);
    assert.equal(((await execMove.json()) as { ok: boolean }).ok, true);

    const execBlocked = await fetchInstinct(`/exec?cmd=${encodeURIComponent('whoami')}`);
    assert.equal(execBlocked.status, 200);
    assert.equal(((await execBlocked.json()) as { ok: boolean }).ok, false);

    const execAsync = await fetchInstinct(
      `/exec?cmd=${encodeURIComponent('ls Desktop/instinct')}&async=true`,
    );
    assert.equal(execAsync.status, 200);
    const execAsyncJson = (await execAsync.json()) as { ok: boolean; jobId: string };
    assert.equal(execAsyncJson.ok, true);
    assert.ok(execAsyncJson.jobId);

    const jobPoll = await fetchInstinct(`/job/${execAsyncJson.jobId}`);
    assert.equal(jobPoll.status, 200);
    const jobPollJson = (await jobPoll.json()) as {
      ok: boolean;
      status: string;
      result?: { output?: string };
    };
    assert.equal(jobPollJson.ok, true);
    assert.ok(['running', 'done'].includes(jobPollJson.status));

    const deleteFileRes = await fetchInstinct(
      `/file?op=delete&path=${encodeURIComponent('Desktop/instinct/moved.txt')}`,
    );
    assert.equal(deleteFileRes.status, 200);
    const deleteFileJson = (await deleteFileRes.json()) as {
      ok: boolean;
      op: string;
      path: string;
    };
    assert.deepEqual(deleteFileJson, {
      ok: true,
      op: 'delete',
      path: 'Desktop/instinct/moved.txt',
    });

    const shotRes = await fetchInstinct('/computer?op=screenshot&app=Safari');
    assert.equal(shotRes.status, 200);
    const shotJson = (await shotRes.json()) as {
      ok: boolean;
      url: string;
      captureId: string;
      imageBase64?: string;
    };
    assert.equal(shotJson.ok, true);
    assert.equal(shotJson.imageBase64, undefined);
    assert.ok(shotJson.url.includes(`/capture/${shotJson.captureId}.png`));
    assert.ok(!shotJson.url.includes(mcpSecret));

    const capFetch = await fetch(shotJson.url, { headers: instinctHeaders });
    assert.equal(capFetch.status, 200);
    assert.equal(capFetch.headers.get('content-type'), 'image/png');
    assert.equal(Buffer.from(await capFetch.arrayBuffer()).toString('utf8'), 'png');

    const browserClickRefRes = await fetchInstinct('/browser?action=click&ref=e321');
    assert.equal(browserClickRefRes.status, 200);
    assert.equal(((await browserClickRefRes.json()) as { ok: boolean }).ok, true);
    assert.deepEqual(browserActions.at(-1), { action: 'click', selector: 'e321' });

    const browserClickCoordsRes = await fetchInstinct('/browser?action=click&x=0.5&y=0.25');
    assert.equal(browserClickCoordsRes.status, 200);
    assert.equal(((await browserClickCoordsRes.json()) as { ok: boolean }).ok, true);
    assert.deepEqual(browserActions.at(-1), { action: 'click', x: 0.5, y: 0.25 });

    const browserSnapOffsetRes = await fetchInstinct('/browser?action=snapshot&offset=40000');
    assert.equal(browserSnapOffsetRes.status, 200);
    assert.equal(((await browserSnapOffsetRes.json()) as { ok: boolean }).ok, true);
    assert.deepEqual(browserActions.at(-1), { action: 'snapshot', offset: 40000 });

    const browserClickMissingRes = await fetchInstinct('/browser?action=click');
    assert.equal(browserClickMissingRes.status, 200);
    const browserClickMissingJson = (await browserClickMissingRes.json()) as {
      ok: boolean;
      error: string;
      message: string;
    };
    assert.equal(browserClickMissingJson.ok, false);
    assert.equal(browserClickMissingJson.error, 'invalid_request');
    assert.ok(browserClickMissingJson.message.includes('Provide ref'));

    const hoverRefRes = await fetchInstinct('/computer?op=hover&ref=%40e12&app=Safari');
    assert.equal(hoverRefRes.status, 200);
    const hoverRefJson = (await hoverRefRes.json()) as { ok: boolean; op: string; ref: string };
    assert.equal(hoverRefJson.ok, true);
    assert.equal(hoverRefJson.op, 'hover');
    assert.equal(hoverRefJson.ref, '@e12');

    const moveMissingRes = await fetchInstinct('/computer?op=move');
    assert.equal(moveMissingRes.status, 200);
    const moveMissingJson = (await moveMissingRes.json()) as {
      ok: boolean;
      error: string;
      message: string;
    };
    assert.equal(moveMissingJson.ok, false);
    assert.equal(moveMissingJson.error, 'invalid_request');
    assert.ok(moveMissingJson.message.includes('Provide numeric x and y'));

    const agentsRes = await fetchInstinct('/agents');
    assert.equal(agentsRes.status, 200);
    const agentsJson = (await agentsRes.json()) as {
      ok: boolean;
      agents: Array<{ agentId: string; agentName: string; isDefault: boolean; threadId: string }>;
    };
    assert.equal(agentsJson.ok, true);
    assert.equal(agentsJson.agents[0]?.agentId, 'nod');
    assert.equal(agentsJson.agents[0]?.agentName, 'Nod');
    assert.equal(agentsJson.agents[1]?.agentId, testBotId);
    assert.equal(agentsJson.agents[1]?.agentName, 'Finanzas');
    assert.notEqual(agentsJson.agents[0]?.threadId, agentsJson.agents[1]?.threadId);

    const replyAgentRes = await fetchInstinct(
      `/reply?agentId=${testBotId}&text=${encodeURIComponent('Saldo revisado')}`,
    );
    assert.equal(replyAgentRes.status, 200);
    const replyAgentJson = (await replyAgentRes.json()) as {
      ok: boolean;
      agentId: string;
      agentName: string;
    };
    assert.equal(replyAgentJson.ok, true);
    assert.equal(replyAgentJson.agentId, testBotId);
    assert.equal(replyAgentJson.agentName, 'Finanzas');

    const agentMsgsRes = await fetchInstinct(`/messages?agentId=${testBotId}&limit=10`);
    assert.equal(agentMsgsRes.status, 200);
    const agentMsgsJson = (await agentMsgsRes.json()) as {
      ok: boolean;
      messages: Array<{ agentId: string; agentName: string; text: string }>;
    };
    assert.equal(agentMsgsJson.ok, true);
    assert.equal(agentMsgsJson.messages.length, 1);
    assert.equal(agentMsgsJson.messages[0]?.agentId, testBotId);
    assert.equal(agentMsgsJson.messages[0]?.agentName, 'Finanzas');
    assert.equal(agentMsgsJson.messages[0]?.text, 'Saldo revisado');

    const badAgentRes = await fetchInstinct(
      '/reply?agentId=00000000-0000-4000-8000-000000000099&text=Hola',
    );
    assert.equal(badAgentRes.status, 200);
    assert.equal(((await badAgentRes.json()) as { ok: boolean }).ok, false);

    const hijackRes = await fetchInstinct('/controller?op=identify&name=Muse');
    assert.equal(hijackRes.status, 200);
    const hijackJson = (await hijackRes.json()) as { ok: boolean; error?: string };
    assert.equal(hijackJson.ok, false);
    assert.equal(hijackJson.error, 'controller_not_active');

    await writeFile(
      join(fakeHome, 'mcp-controller.json'),
      JSON.stringify({
        connected: true,
        activeId: 'mcp-agent',
        activeName: 'Agente MCP',
        source: 'external_mcp',
        updatedAt: new Date().toISOString(),
        profiles: [],
        history: [],
      }),
    );

    const identifyRes = await fetchInstinct('/controller?op=identify&name=Muse');
    assert.equal(identifyRes.status, 200);
    const identifyJson = (await identifyRes.json()) as {
      ok: boolean;
      connected: boolean;
      activeName: string;
    };
    assert.equal(identifyJson.ok, true);
    assert.equal(identifyJson.connected, true);
    assert.equal(identifyJson.activeName, 'Muse');

    const ctrlStatusRes = await fetchInstinct('/status');
    assert.equal(ctrlStatusRes.status, 200);
    const ctrlStatusJson = (await ctrlStatusRes.json()) as {
      ok: boolean;
      activeAgent: { connected: boolean; name: string };
    };
    assert.equal(ctrlStatusJson.activeAgent.connected, true);
    assert.equal(ctrlStatusJson.activeAgent.name, 'Muse');

    const blockedInstinctRes = await fetchInstinct('/computer?op=apps');
    assert.equal(blockedInstinctRes.status, 200);
    const blockedInstinctJson = (await blockedInstinctRes.json()) as {
      ok: boolean;
      activeAgent?: string;
      error?: string;
    };
    assert.equal(blockedInstinctJson.ok, false);
    assert.equal(blockedInstinctJson.activeAgent, 'Muse');

    const hijackBackInstinct = await fetchInstinct('/controller?op=identify&name=Instinct');
    assert.equal(hijackBackInstinct.status, 200);
    assert.equal(((await hijackBackInstinct.json()) as { ok: boolean }).ok, false);

    await writeFile(
      join(fakeHome, 'mcp-controller.json'),
      JSON.stringify({
        connected: true,
        activeId: 'instinct',
        activeName: 'Instinct',
        source: 'external_mcp',
        updatedAt: new Date().toISOString(),
        profiles: [
          { id: 'instinct', name: 'Instinct', channel: 'email', recipient: '' },
          { id: 'muse', name: 'Muse', channel: 'email', recipient: '' },
        ],
        history: [],
      }),
    );
    const allowedInstinctRes = await fetchInstinct('/computer?op=apps');
    assert.equal(((await allowedInstinctRes.json()) as { ok: boolean }).ok, true);

    const blockedMcpRes = await fetch(`http://127.0.0.1:${port}/api/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${mcpSecret}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 99,
        method: 'tools/call',
        params: { name: 'nod_computer', arguments: { op: 'apps' } },
      }),
    });
    assert.equal(blockedMcpRes.status, 200);
    const blockedMcpJson = (await blockedMcpRes.json()) as {
      result?: { isError?: boolean; content?: Array<{ text?: string }> };
    };
    assert.equal(blockedMcpJson.result?.isError, true);
    assert.ok(blockedMcpJson.result?.content?.[0]?.text?.includes('Instinct'));

    const bearerStatus = await fetch(`http://127.0.0.1:${port}/api/instinct/status`, {
      headers: { Authorization: `Bearer ${mcpSecret}` },
    });
    assert.equal(bearerStatus.status, 200);
    assert.equal(((await bearerStatus.json()) as { ok: boolean }).ok, true);

    const logRes = await fetch(`http://127.0.0.1:${port}/api/instinct/log?limit=20`, {
      headers: { Authorization: `Bearer ${mcpSecret}` },
    });
    assert.equal(logRes.status, 200);
    const logJson = (await logRes.json()) as {
      ok: boolean;
      entries: Array<{ route: string; durationMs: number }>;
    };
    assert.equal(logJson.ok, true);
    assert.ok(logJson.entries.length > 0);
    assert.ok(logJson.entries.every((item) => !item.route.includes(mcpSecret)));

    const patchRelay = await fetch(`http://127.0.0.1:${port}/api/mcp/info`, {
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
        origin: `http://127.0.0.1:${port}`,
        cookie: `nod-access-${port}=${accessSecret}`,
      },
      body: JSON.stringify({
        relayEnabled: true,
        relayChannel: 'email',
        relayRecipient: 'agent@example.com',
      }),
    });
    assert.equal(patchRelay.status, 200);
    const patchRelayJson = (await patchRelay.json()) as {
      relayEnabled: boolean;
      relayChannel: string;
      relayRecipient: string;
      relayEmailRecipient: string;
      relayImessageRecipient: string;
    };
    assert.equal(patchRelayJson.relayEmailRecipient, 'agent@example.com');
    assert.equal(patchRelayJson.relayImessageRecipient, '');

    const patchRelayBoth = await fetch(`http://127.0.0.1:${port}/api/mcp/info`, {
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
        origin: `http://127.0.0.1:${port}`,
        cookie: `nod-access-${port}=${accessSecret}`,
      },
      body: JSON.stringify({
        relayChannel: 'imessage',
        relayImessageRecipient: '\u202a+1 (555) 010-9999\u202c',
      }),
    });
    assert.equal(patchRelayBoth.status, 200);
    const patchRelayBothJson = (await patchRelayBoth.json()) as {
      relayChannel: string;
      relayRecipient: string;
      relayEmailRecipient: string;
      relayImessageRecipient: string;
    };
    assert.equal(patchRelayBothJson.relayChannel, 'imessage');
    assert.equal(patchRelayBothJson.relayRecipient, '+15550109999');
    assert.equal(patchRelayBothJson.relayEmailRecipient, 'agent@example.com');
    assert.equal(patchRelayBothJson.relayImessageRecipient, '+15550109999');

    const switchBackToEmail = await fetch(`http://127.0.0.1:${port}/api/mcp/info`, {
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
        origin: `http://127.0.0.1:${port}`,
        cookie: `nod-access-${port}=${accessSecret}`,
      },
      body: JSON.stringify({ relayChannel: 'email' }),
    });
    assert.equal(switchBackToEmail.status, 200);
    const switchBackJson = (await switchBackToEmail.json()) as {
      relayChannel: string;
      relayRecipient: string;
      relayEmailRecipient: string;
      relayImessageRecipient: string;
    };
    assert.equal(switchBackJson.relayChannel, 'email');
    assert.equal(switchBackJson.relayRecipient, 'agent@example.com');
    assert.equal(switchBackJson.relayEmailRecipient, 'agent@example.com');
    assert.equal(switchBackJson.relayImessageRecipient, '+15550109999');
    assert.equal(patchRelayJson.relayEnabled, true);
    assert.equal(patchRelayJson.relayChannel, 'email');
    assert.equal(patchRelayJson.relayRecipient, 'agent@example.com');

    await mcp.forwardOwnerMessage({
      threadId,
      messageId,
      text: 'Crea una carpeta en mi escritorio',
    });
    assert.equal(relayedMessages.length, 1);
    assert.equal(relayedMessages[0]?.channel, 'email');
    assert.equal(relayedMessages[0]?.recipient, 'agent@example.com');
    assert.ok(relayedMessages[0]?.text.includes('Origen: nod_app'));
    assert.ok(relayedMessages[0]?.text.includes('Crea una carpeta en mi escritorio'));
    assert.ok(relayedMessages[0]?.text.includes(`URL base: http://127.0.0.1:${port}/api/instinct`));
    assert.ok(!relayedMessages[0]?.text.includes(mcpSecret));

    await mcp.forwardOwnerMessage({
      threadId,
      messageId,
      text: 'Segundo mensaje dentro de 5 minutos',
    });
    assert.equal(relayedMessages.length, 1);

    const nextTimeoutRes = await fetch(`http://127.0.0.1:${port}/api/instinct/next?timeout=0.2`, {
      headers: { Authorization: `Bearer ${mcpSecret}` },
    });
    assert.equal(nextTimeoutRes.status, 200);
    const nextTimeoutJson = (await nextTimeoutRes.json()) as { ok: boolean; timeout: boolean };
    assert.deepEqual(nextTimeoutJson, { ok: true, timeout: true });

    const reactTargetId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
    fakePool.addUserMessage(reactTargetId, 'Mensaje para reaccionar');
    const reactCall = await client.callTool({
      name: 'nod_react_message',
      arguments: { messageId: reactTargetId, reaction: '👀' },
    });
    const reactPayload = JSON.parse(
      (reactCall.content as Array<{ type: string; text: string }>)[0]!.text,
    ) as { ok: boolean; reaction: string | null };
    assert.equal(reactPayload.ok, true);
    assert.equal(reactPayload.reaction, '👀');
    assert.equal(fakePool.reactionOf(reactTargetId), '👀');
    const reactDoneCall = await client.callTool({
      name: 'nod_react_message',
      arguments: { messageId: reactTargetId, reaction: '✅' },
    });
    assert.equal(reactDoneCall.isError, undefined);
    assert.equal(fakePool.reactionOf(reactTargetId), '✅');
    const reactRemoveCall = await client.callTool({
      name: 'nod_react_message',
      arguments: { messageId: reactTargetId, reaction: null },
    });
    assert.equal(reactRemoveCall.isError, undefined);
    assert.equal(fakePool.reactionOf(reactTargetId), null);

    const rotateRes = await fetch(`http://127.0.0.1:${port}/api/mcp/rotate-token`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: `http://127.0.0.1:${port}`,
        cookie: `nod-access-${port}=${accessSecret}`,
      },
      body: JSON.stringify({}),
    });
    assert.equal(rotateRes.status, 200);
    const rotatedInfo = (await rotateRes.json()) as { token?: string };
    assert.ok(rotatedInfo.token && rotatedInfo.token !== mcpSecret);

    const oldTokenCheck = await fetch(`http://127.0.0.1:${port}/api/instinct/status`, {
      headers: { Authorization: `Bearer ${mcpSecret}` },
    });
    assert.equal(oldTokenCheck.status, 401);

    const newTokenCheck = await fetch(`http://127.0.0.1:${port}/api/instinct/status`, {
      headers: { Authorization: `Bearer ${rotatedInfo.token}` },
    });
    assert.equal(newTokenCheck.status, 200);
    assert.equal(((await newTokenCheck.json()) as { ok: boolean }).ok, true);

    await client.close();
  } finally {
    await mcp.close();
    await serverApp.close();
    await rm(fakeHome, { recursive: true, force: true });
  }
});

test('Nod server enforces reply idempotency, atomic message claims, exclusive controller lock, and instant switch wakeups', async () => {
  const fakePool = createFakePool();
  const fakeHome = await mkdtemp(join(tmpdir(), 'nod-mcp-lock-'));
  let desktopCalls = 0;
  let browserCalls = 0;

  const probe = Fastify({ logger: false });
  await probe.listen({ host: '127.0.0.1', port: 0 });
  const address = probe.server.address();
  assert(address && typeof address === 'object');
  const port = address.port;
  await probe.close();

  const serverApp = Fastify({ logger: false });
  registerLocalAccess(serverApp, port, {
    key: accessSecret,
    dataRoot: fakeHome,
    mcpToken: () => readDynamicMcpToken(fakeHome, mcpSecret),
  });

  const controllerPath = join(fakeHome, 'mcp-controller.json');
  const writeController = async (state: {
    connected: boolean;
    activeId: string | null;
    activeName: string | null;
    source: 'external_mcp' | 'none';
  }) => {
    await writeFile(
      controllerPath,
      `${JSON.stringify(
        {
          ...state,
          updatedAt: new Date().toISOString(),
          profiles: [
            { id: 'instinct', name: 'Instinct', channel: 'email', recipient: '' },
            { id: 'muse', name: 'Muse', channel: 'email', recipient: '' },
          ],
        },
        null,
        2,
      )}\n`,
      { mode: 0o600 },
    );
  };

  await writeController({
    connected: true,
    activeId: 'muse',
    activeName: 'Muse',
    source: 'external_mcp',
  });

  const mcp = createMcpServer({
    pool: fakePool as unknown as Pool,
    ownerId: testOwner,
    dataRoot: fakeHome,
    localFilesHome: fakeHome,
    publicOrigin: `http://127.0.0.1:${port}`,
    token: async () => readDynamicMcpToken(fakeHome, mcpSecret),
    desktop: {
      async request(payload) {
        desktopCalls += 1;
        return { apps: [{ pid: 1, bundle: 'com.apple.Safari', name: 'Safari' }], op: payload.op };
      },
    },
    computer: {
      async act(_tid, action) {
        browserCalls += 1;
        return { text: `ok:${action.action}`, url: action.url ?? 'https://example.com' };
      },
      async screenshot() {
        return Buffer.from('png');
      },
    },
    createAdapter: createMcpHttpAdapter,
    configuration: () =>
      configuration({
        provider: '',
        model: '',
        llmReady: false,
        integrationsReady: true,
      }),
    listBots: async () => [],
    listTasks: async () => [],
  });
  mcp.registerRoutes(serverApp);
  await serverApp.listen({ host: '127.0.0.1', port });

  const mcpUrl = `http://127.0.0.1:${port}/api/mcp`;
  const instinctBase = `http://127.0.0.1:${port}/api/instinct`;
  const bearerHeaders = { Authorization: `Bearer ${mcpSecret}` };

  const callMcpTool = async (name: string, args: Record<string, unknown>, agentHeader?: string) => {
    const res = await fetch(mcpUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${mcpSecret}`,
        ...(agentHeader ? { 'x-agent-name': agentHeader } : {}),
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: Math.floor(Math.random() * 100_000),
        method: 'tools/call',
        params: { name, arguments: args },
      }),
    });
    assert.equal(res.status, 200);
    const raw = await res.text();
    const jsonLine = raw.startsWith('event:')
      ? (raw
          .split('\n')
          .find((line) => line.startsWith('data: '))
          ?.slice(6) ?? '{}')
      : raw;
    const envelope = JSON.parse(jsonLine) as {
      result?: { isError?: boolean; content?: Array<{ text?: string }> };
    };
    const text = envelope.result?.content?.[0]?.text ?? '{}';
    return {
      isError: Boolean(envelope.result?.isError),
      text,
      payload: JSON.parse(text) as Record<string, unknown>,
    };
  };

  try {
    const userMsg0 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa0';
    const userMsg1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
    const userMsg2 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
    const userMsg3 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3';
    fakePool.addUserMessage(userMsg0, 'Mensaje base');
    fakePool.addUserMessage(userMsg1, 'Hola Muse');

    const [r1, r2] = await Promise.all([
      callMcpTool(
        'nod_post_reply',
        { text: 'Respuesta única', agentId: 'nod', replyToMessageId: userMsg1 },
        'Muse',
      ),
      callMcpTool(
        'nod_post_reply',
        { text: 'Respuesta duplicada', agentId: 'nod', replyToMessageId: userMsg1 },
        'Muse',
      ),
    ]);
    assert.equal(r1.isError, false);
    assert.equal(r2.isError, false);
    assert.equal(r1.payload.ok, true);
    assert.equal(r2.payload.ok, true);
    assert.equal(r1.payload.messageId, r2.payload.messageId);
    const dedupFlags = [r1.payload.deduplicated === true, r2.payload.deduplicated === true].sort();
    assert.deepEqual(dedupFlags, [false, true]);
    assert.equal(fakePool.assistantReplies().length, 1);

    const httpDupRes = await fetch(
      `${instinctBase}/reply?agentId=nod&replyToMessageId=${userMsg1}&text=${encodeURIComponent('Intento HTTP duplicado')}`,
      { headers: { ...bearerHeaders, 'x-agent-name': 'Muse' } },
    );
    const httpDupJson = (await httpDupRes.json()) as {
      ok: boolean;
      deduplicated?: boolean;
      published?: boolean;
      alreadyAnswered?: boolean;
      reason?: string;
      textDiscarded?: boolean;
      messageId: string;
    };
    assert.equal(httpDupJson.ok, true);
    assert.equal(httpDupJson.deduplicated, true);
    assert.equal(httpDupJson.published, false);
    assert.equal(httpDupJson.alreadyAnswered, true);
    assert.equal(httpDupJson.reason, 'already_answered');
    assert.equal(httpDupJson.textDiscarded, true);
    assert.equal(httpDupJson.messageId, r1.payload.messageId);
    assert.equal(fakePool.assistantReplies().length, 1);

    const otherAgentReply = await callMcpTool(
      'nod_post_reply',
      { text: 'Respuesta de Finanzas', agentId: testBotId, replyToMessageId: userMsg1 },
      'Muse',
    );
    assert.equal(otherAgentReply.isError, false);
    assert.equal(otherAgentReply.payload.ok, true);
    assert.equal(otherAgentReply.payload.deduplicated, undefined);
    assert.notEqual(otherAgentReply.payload.messageId, r1.payload.messageId);
    assert.equal(fakePool.assistantReplies().length, 2);

    fakePool.addUserMessage(userMsg2, 'Segundo mensaje');
    const [claim1, claim2] = await Promise.all([
      callMcpTool('nod_wait_message', { after: userMsg1, timeoutSec: 0.3 }, 'Muse'),
      callMcpTool('nod_wait_message', { after: userMsg1, timeoutSec: 0.3 }, 'Muse'),
    ]);
    const claimedList = [claim1.payload, claim2.payload];
    const winners = claimedList.filter((item) => item.timeout === false);
    const timeouts = claimedList.filter((item) => item.timeout === true);
    assert.equal(winners.length, 1);
    assert.equal(timeouts.length, 1);
    assert.equal((winners[0]?.message as { id?: string })?.id, userMsg2);

    fakePool.addUserMessage(userMsg3, 'Tercer mensaje');
    const [nextWin1, nextWin2] = await Promise.all([
      callMcpTool('nod_wait_message', { after: userMsg1, timeoutSec: 0.3 }, 'Muse'),
      callMcpTool('nod_wait_message', { after: userMsg1, timeoutSec: 0.3 }, 'Muse'),
    ]);
    const secondWinners = [nextWin1.payload, nextWin2.payload].filter(
      (item) => item.timeout === false,
    );
    assert.equal(secondWinners.length, 1);
    assert.equal((secondWinners[0]?.message as { id?: string })?.id, userMsg3);

    await writeController({
      connected: true,
      activeId: 'instinct',
      activeName: 'Instinct',
      source: 'external_mcp',
    });

    const repliesBeforeBlock = fakePool.assistantReplies().length;
    const desktopBeforeBlock = desktopCalls;
    const browserBeforeBlock = browserCalls;

    const museHttpReply = await fetch(
      `${instinctBase}/reply?agentId=nod&replyToMessageId=${userMsg2}&text=${encodeURIComponent('No debe entrar')}`,
      { headers: { ...bearerHeaders, 'x-agent-name': 'Muse' } },
    );
    const museHttpReplyJson = (await museHttpReply.json()) as { ok: boolean; error: string };
    assert.equal(museHttpReplyJson.ok, false);
    assert.equal(museHttpReplyJson.error, 'controller_not_active');

    const museHttpComputer = await fetch(`${instinctBase}/computer?op=apps`, {
      headers: { ...bearerHeaders, 'x-agent-name': 'Muse' },
    });
    const museHttpComputerJson = (await museHttpComputer.json()) as { ok: boolean; error: string };
    assert.equal(museHttpComputerJson.ok, false);
    assert.equal(museHttpComputerJson.error, 'controller_not_active');

    const museHttpBrowser = await fetch(
      `${instinctBase}/browser?action=open&url=${encodeURIComponent('https://example.com')}`,
      { headers: { ...bearerHeaders, 'x-agent-name': 'Muse' } },
    );
    const museHttpBrowserJson = (await museHttpBrowser.json()) as { ok: boolean; error: string };
    assert.equal(museHttpBrowserJson.ok, false);
    assert.equal(museHttpBrowserJson.error, 'controller_not_active');

    const museHttpFile = await fetch(
      `${instinctBase}/file?op=mkdir&path=${encodeURIComponent('Desktop/blocked-by-lock')}`,
      { headers: { ...bearerHeaders, 'x-agent-name': 'Muse' } },
    );
    const museHttpFileJson = (await museHttpFile.json()) as { ok: boolean; error: string };
    assert.equal(museHttpFileJson.ok, false);
    assert.equal(museHttpFileJson.error, 'controller_not_active');

    const museMcpReply = await callMcpTool(
      'nod_post_reply',
      { text: 'No debe entrar MCP', agentId: 'nod', replyToMessageId: userMsg2 },
      'Muse',
    );
    assert.equal(museMcpReply.isError, true);
    assert.equal(museMcpReply.payload.ok, false);
    assert.equal(museMcpReply.payload.error, 'controller_not_active');

    const museMcpComputer = await callMcpTool('nod_computer', { op: 'apps' }, 'Muse');
    assert.equal(museMcpComputer.isError, true);
    assert.equal(museMcpComputer.payload.ok, false);
    assert.equal(museMcpComputer.payload.error, 'controller_not_active');

    const museMcpBrowser = await callMcpTool(
      'nod_browser',
      { action: 'open', url: 'https://example.com' },
      'Muse',
    );
    assert.equal(museMcpBrowser.isError, true);
    assert.equal(museMcpBrowser.payload.ok, false);
    assert.equal(museMcpBrowser.payload.error, 'controller_not_active');

    const museMcpFile = await callMcpTool(
      'nod_local_file',
      { op: 'mkdir', path: 'Desktop/blocked-by-lock-mcp' },
      'Muse',
    );
    assert.equal(museMcpFile.isError, true);
    assert.equal(museMcpFile.payload.ok, false);
    assert.equal(museMcpFile.payload.error, 'controller_not_active');

    assert.equal(fakePool.assistantReplies().length, repliesBeforeBlock);
    assert.equal(desktopCalls, desktopBeforeBlock);
    assert.equal(browserCalls, browserBeforeBlock);
    await assert.rejects(stat(join(fakeHome, 'Desktop/blocked-by-lock')));
    await assert.rejects(stat(join(fakeHome, 'Desktop/blocked-by-lock-mcp')));

    const instinctNextClaim = await fetch(`${instinctBase}/next?after=${userMsg1}&timeout=0.3`, {
      headers: bearerHeaders,
    });
    const instinctNextClaimJson = (await instinctNextClaim.json()) as {
      ok: boolean;
      timeout: boolean;
      message?: { id: string };
    };
    assert.equal(instinctNextClaimJson.ok, true);
    assert.equal(instinctNextClaimJson.timeout, false);
    assert.equal(instinctNextClaimJson.message?.id, userMsg2);

    const startedSwitchWait = Date.now();
    const openNextPromise = fetch(`${instinctBase}/next?timeout=10`, { headers: bearerHeaders });
    const openMcpWaitPromise = callMcpTool('nod_wait_message', { timeoutSec: 10 }, 'Instinct');
    await new Promise((resolve) => setTimeout(resolve, 100));
    await writeController({
      connected: true,
      activeId: 'muse',
      activeName: 'Muse',
      source: 'external_mcp',
    });

    const [openNextRes, openMcpWait] = await Promise.all([openNextPromise, openMcpWaitPromise]);
    const elapsedMs = Date.now() - startedSwitchWait;
    assert.ok(elapsedMs < 3000, `Expected instant wakeup on switch, took ${elapsedMs}ms`);

    const openNextJson = (await openNextRes.json()) as {
      ok: boolean;
      timeout: boolean;
      activeController?: { connected: boolean; id: string | null; name: string | null };
    };
    assert.equal(openNextJson.ok, true);
    assert.equal(openNextJson.timeout, true);
    assert.equal(openNextJson.activeController?.connected, true);
    assert.equal(openNextJson.activeController?.name, 'Muse');

    assert.equal(openMcpWait.isError, false);
    assert.equal(openMcpWait.payload.timeout, true);
    assert.equal((openMcpWait.payload.activeController as { name?: string })?.name, 'Muse');

    const museReclaim = await callMcpTool(
      'nod_wait_message',
      { after: userMsg1, timeoutSec: 0.5 },
      'Muse',
    );
    assert.equal(museReclaim.payload.timeout, false);
    assert.equal((museReclaim.payload.message as { id?: string })?.id, userMsg2);

    await writeController({
      connected: false,
      activeId: null,
      activeName: null,
      source: 'none',
    });
    const disconnectedReply = await fetch(
      `${instinctBase}/reply?text=${encodeURIComponent('Sin controlador')}`,
      { headers: bearerHeaders },
    );
    const disconnectedReplyJson = (await disconnectedReply.json()) as {
      ok: boolean;
      error: string;
    };
    assert.equal(disconnectedReplyJson.ok, false);
    assert.equal(disconnectedReplyJson.error, 'controller_not_active');

    const disconnectedLogRes = await fetch(`${instinctBase}/log?limit=100`, {
      headers: bearerHeaders,
    });
    const disconnectedLogJson = (await disconnectedLogRes.json()) as {
      ok: boolean;
      error?: string;
    };
    assert.equal(disconnectedLogJson.ok, false);
    assert.equal(disconnectedLogJson.error, 'controller_not_active');

    await writeController({
      connected: true,
      activeId: 'muse',
      activeName: 'Muse',
      source: 'external_mcp',
    });

    const logRes = await fetch(`${instinctBase}/log?limit=100`, {
      headers: { ...bearerHeaders, 'X-Agent-Name': 'Muse' },
    });
    const logJson = (await logRes.json()) as {
      ok: boolean;
      entries: Array<{
        route: string;
        summary: string;
        event?: string;
        agentId?: string;
        replyToMessageId?: string;
        activeController?: string | null;
      }>;
    };
    assert.equal(logJson.ok, true);
    assert.ok(
      logJson.entries.every(
        (entry) => !entry.route.includes(mcpSecret) && !entry.summary.includes(mcpSecret),
      ),
    );
    assert.ok(
      logJson.entries.some(
        (entry) =>
          entry.event === 'reply_deduplicated' &&
          entry.agentId === 'nod' &&
          entry.replyToMessageId === userMsg1 &&
          entry.activeController === 'Muse',
      ),
    );
    assert.ok(
      logJson.entries.some(
        (entry) =>
          entry.event === 'controller_rejected' &&
          entry.route.includes('/reply') &&
          entry.agentId === 'nod' &&
          entry.replyToMessageId === userMsg2 &&
          entry.activeController === 'Instinct',
      ),
    );
    assert.ok(
      logJson.entries.some(
        (entry) =>
          entry.event === 'controller_rejected' &&
          entry.route === '/api/mcp:nod_post_reply' &&
          entry.agentId === 'nod' &&
          entry.replyToMessageId === userMsg2 &&
          entry.activeController === 'Instinct',
      ),
    );
  } finally {
    await mcp.close();
    await serverApp.close();
    await rm(fakeHome, { recursive: true, force: true });
  }
});

test('Nod server supports per-agent tokens with graceful rotation, heartbeat timeout, afterSeq, separate threads, POST mutations, /health, 5MB chunked upload, message states, approvals, and native browser', async () => {
  const fakePool = createFakePool();
  const fakeHome = await mkdtemp(join(tmpdir(), 'nod-mcp-phases-'));
  let virtualNowMs = Date.now();
  const openedNativeUrls: string[] = [];

  const probe = Fastify({ logger: false });
  await probe.listen({ host: '127.0.0.1', port: 0 });
  const address = probe.server.address();
  assert(address && typeof address === 'object');
  const port = address.port;
  await probe.close();

  const serverApp = Fastify({ logger: false });
  registerLocalAccess(serverApp, port, {
    key: accessSecret,
    dataRoot: fakeHome,
    mcpToken: () => readDynamicMcpToken(fakeHome, mcpSecret),
  });

  const controllerPath = join(fakeHome, 'mcp-controller.json');
  await writeFile(
    controllerPath,
    `${JSON.stringify(
      {
        connected: true,
        activeId: 'instinct',
        activeName: 'Instinct',
        source: 'external_mcp',
        updatedAt: new Date(virtualNowMs).toISOString(),
        lastSeenAt: new Date(virtualNowMs).toISOString(),
        profiles: [
          { id: 'instinct', name: 'Instinct', channel: 'email', recipient: '' },
          { id: 'muse', name: 'Muse', channel: 'email', recipient: '' },
        ],
        history: [],
      },
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  );

  const mcp = createMcpServer({
    pool: fakePool as unknown as Pool,
    ownerId: testOwner,
    dataRoot: fakeHome,
    localFilesHome: fakeHome,
    publicOrigin: `http://127.0.0.1:${port}`,
    heartbeatTimeoutMs: 60_000,
    heartbeatAutoDisconnect: true,
    now: () => virtualNowMs,
    requireControlApprovals: true,
    openNativeBrowser: async (url) => {
      openedNativeUrls.push(url);
    },
    token: async () => readDynamicMcpToken(fakeHome, mcpSecret),
    desktop: {
      async request(payload) {
        return { apps: [{ pid: 7, bundle: 'com.apple.Safari', name: 'Safari' }], op: payload.op };
      },
    },
    computer: {
      async act(_tid, action) {
        return { text: `ok:${action.action}`, url: action.url ?? 'https://example.com' };
      },
      async screenshot() {
        return Buffer.from('png');
      },
    },
    createAdapter: createMcpHttpAdapter,
    configuration: () =>
      configuration({
        provider: '',
        model: '',
        llmReady: false,
        integrationsReady: true,
      }),
    listBots: async () => [],
    listTasks: async () => [],
  });
  mcp.registerRoutes(serverApp);
  await serverApp.listen({ host: '127.0.0.1', port });

  const ownerHeaders = {
    'content-type': 'application/json',
    origin: `http://127.0.0.1:${port}`,
    cookie: `nod-access-${port}=${accessSecret}`,
  };
  const instinctBase = `http://127.0.0.1:${port}/api/instinct`;

  try {
    const healthRes = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(healthRes.status, 200);
    const healthJson = (await healthRes.json()) as Record<string, unknown>;
    assert.equal(healthJson.ok, true);
    const expectedServerVersion =
      process.env.NOD_APP_VERSION ?? process.env.NOD_DESKTOP_VERSION ?? '0.1.0';
    assert.equal(healthJson.version, expectedServerVersion);
    // Unauthenticated /health is minimal: no controller or capabilities.
    assert.deepEqual(Object.keys(healthJson).sort(), ['ok', 'service', 'version']);

    const createInstinctTok = await fetch(`http://127.0.0.1:${port}/api/mcp/agent-tokens/rotate`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({ agentId: 'instinct', agentName: 'Instinct', graceMs: 600_000 }),
    });
    assert.equal(createInstinctTok.status, 200);
    const instinctTok1 = ((await createInstinctTok.json()) as { token: string }).token;

    const createMuseTok = await fetch(`http://127.0.0.1:${port}/api/mcp/agent-tokens/rotate`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({ agentId: 'muse', agentName: 'Muse', graceMs: 600_000 }),
    });
    assert.equal(createMuseTok.status, 200);
    const museTok = ((await createMuseTok.json()) as { token: string }).token;

    const rotateInstinctTok = await fetch(`http://127.0.0.1:${port}/api/mcp/agent-tokens/rotate`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({ agentId: 'instinct', agentName: 'Instinct', graceMs: 600_000 }),
    });
    const instinctTok2 = ((await rotateInstinctTok.json()) as { token: string }).token;
    assert.notEqual(instinctTok1, instinctTok2);

    const oldGraceStillWorks = await fetch(`${instinctBase}/status`, {
      headers: { Authorization: `Bearer ${instinctTok1}` },
    });
    assert.equal(oldGraceStillWorks.status, 200);
    assert.equal(((await oldGraceStillWorks.json()) as { ok: boolean }).ok, true);

    const newTokWorks = await fetch(`${instinctBase}/status`, {
      headers: { Authorization: `Bearer ${instinctTok2}` },
    });
    assert.equal(newTokWorks.status, 200);
    const statusJson = (await newTokWorks.json()) as {
      ok: boolean;
      capabilities: { browserAudioToSystemSpeakers: boolean; openNativeBrowser: boolean };
    };
    assert.equal(
      statusJson.capabilities.browserAudioToSystemSpeakers,
      process.env.NOD_NATIVE_BROWSER === 'true',
    );
    assert.equal(statusJson.capabilities.openNativeBrowser, true);

    const pathDeprecatedRes = await fetch(
      `http://127.0.0.1:${port}/api/instinct/${instinctTok2}/status`,
    );
    assert.equal(pathDeprecatedRes.status, 401);
    const pathDeprecatedJson = (await pathDeprecatedRes.json()) as { ok: boolean; error: string };
    assert.equal(pathDeprecatedJson.ok, false);
    assert.equal(pathDeprecatedJson.error, 'token_in_path_deprecated');

    const museSpoofReply = await fetch(`${instinctBase}/reply`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${museTok}`,
        'x-agent-name': 'Instinct',
      },
      body: JSON.stringify({ text: 'Spoof attempt' }),
    });
    const museSpoofJson = (await museSpoofReply.json()) as { ok: boolean; error: string };
    assert.equal(museSpoofJson.ok, false);
    assert.equal(museSpoofJson.error, 'controller_not_active');

    const nodMsg1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
    const nodMsg2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';
    const nodMsg3 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb3';
    const botMsg1 = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1';
    fakePool.addUserMessage(nodMsg1, 'Primero para Nod', null);
    fakePool.addUserMessage(botMsg1, 'Mensaje solo para Finanzas', testBotId);
    fakePool.addUserMessage(nodMsg2, 'Segundo para Nod', null);

    const nodThreadRes = await fetch(`${instinctBase}/messages?agentId=nod&limit=20`, {
      headers: { Authorization: `Bearer ${instinctTok2}` },
    });
    const nodThreadJson = (await nodThreadRes.json()) as {
      ok: boolean;
      threadId: string;
      messages: Array<{ id: string; seq: number; status?: string; agentId: string }>;
    };
    assert.equal(nodThreadJson.ok, true);
    assert.equal(nodThreadJson.messages.length, 2);
    assert.ok(nodThreadJson.messages.every((m) => m.agentId === 'nod'));
    assert.equal(nodThreadJson.messages[0]?.status, 'received');

    const botThreadRes = await fetch(`${instinctBase}/messages?agentId=${testBotId}&limit=20`, {
      headers: { Authorization: `Bearer ${instinctTok2}` },
    });
    const botThreadJson = (await botThreadRes.json()) as {
      ok: boolean;
      threadId: string;
      messages: Array<{ id: string; agentId: string }>;
    };
    assert.equal(botThreadJson.ok, true);
    assert.notEqual(botThreadJson.threadId, nodThreadJson.threadId);
    assert.equal(botThreadJson.messages.length, 1);
    assert.equal(botThreadJson.messages[0]?.id, botMsg1);

    const seq1Res = await fetch(`${instinctBase}/next?agentId=nod&afterSeq=0&timeout=0.3`, {
      headers: { Authorization: `Bearer ${instinctTok2}` },
    });
    const seq1Json = (await seq1Res.json()) as {
      ok: boolean;
      timeout: boolean;
      lastSeq: number;
      message: { id: string; seq: number; status: string; claimedBy: string };
    };
    assert.equal(seq1Json.ok, true);
    assert.equal(seq1Json.timeout, false);
    assert.equal(seq1Json.message.id, nodMsg1);
    assert.equal(seq1Json.message.seq, 1);
    assert.equal(seq1Json.message.status, 'claimed');
    assert.equal(seq1Json.message.claimedBy, 'Instinct');

    fakePool.addUserMessage(nodMsg3, 'Tercero para Nod', null);

    const seq2Res = await fetch(
      `${instinctBase}/next?agentId=nod&afterSeq=${seq1Json.lastSeq}&timeout=0.3`,
      { headers: { Authorization: `Bearer ${instinctTok2}` } },
    );
    const seq2Json = (await seq2Res.json()) as {
      timeout: boolean;
      lastSeq: number;
      message: { id: string; seq: number };
    };
    assert.equal(seq2Json.timeout, false);
    assert.equal(seq2Json.message.id, nodMsg2);
    assert.equal(seq2Json.message.seq, 2);

    const seq3Res = await fetch(
      `${instinctBase}/next?agentId=nod&afterSeq=${seq2Json.lastSeq}&timeout=0.3`,
      { headers: { Authorization: `Bearer ${instinctTok2}` } },
    );
    const seq3Json = (await seq3Res.json()) as {
      timeout: boolean;
      lastSeq: number;
      message: { id: string; seq: number };
    };
    assert.equal(seq3Json.timeout, false);
    assert.equal(seq3Json.message.id, nodMsg3);
    assert.equal(seq3Json.message.seq, 3);

    const postReplyRes = await fetch(`${instinctBase}/reply`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${instinctTok2}`,
      },
      body: JSON.stringify({
        agentId: 'nod',
        replyToMessageId: nodMsg1,
        text: 'Respondido por POST',
      }),
    });
    assert.equal(((await postReplyRes.json()) as { ok: boolean }).ok, true);

    const badReplyTarget = await fetch(`${instinctBase}/reply`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${instinctTok2}`,
      },
      body: JSON.stringify({ text: 'Respuesta', replyToMessageId: 'phonemsg-01ABC' }),
    });
    const badReplyTargetJson = (await badReplyTarget.json()) as {
      ok: boolean;
      error: string;
      message: string;
    };
    assert.equal(badReplyTargetJson.ok, false);
    assert.equal(badReplyTargetJson.error, 'invalid_request');
    assert.match(badReplyTargetJson.message, /replyToMessageId/);

    const afterAnswerMsgs = await fetch(`${instinctBase}/messages?agentId=nod&limit=20`, {
      headers: { Authorization: `Bearer ${instinctTok2}` },
    });
    const afterAnswerJson = (await afterAnswerMsgs.json()) as {
      messages: Array<{ id: string; status?: string }>;
    };
    assert.equal(afterAnswerJson.messages.find((m) => m.id === nodMsg1)?.status, 'answered');

    const markDoneRes = await fetch(`${instinctBase}/message-status`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${instinctTok2}`,
      },
      body: JSON.stringify({ messageId: nodMsg1, status: 'action_done' }),
    });
    assert.equal(((await markDoneRes.json()) as { status: string }).status, 'action_done');

    const nativeRes = await fetch(`${instinctBase}/open-native-browser`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${instinctTok2}`,
      },
      body: JSON.stringify({ url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' }),
    });
    const nativeJson = (await nativeRes.json()) as { ok: boolean; opened: boolean; url: string };
    assert.equal(nativeJson.ok, true);
    assert.equal(nativeJson.opened, true);
    assert.equal(openedNativeUrls[0], 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');

    const fiveMb = Buffer.alloc(5 * 1024 * 1024);
    for (let i = 0; i < fiveMb.length; i += 997) {
      fiveMb[i] = i % 251;
    }
    const expectedHash = createHash('sha256').update(fiveMb).digest('hex');

    const startUploadRes = await fetch(`${instinctBase}/upload/start`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${instinctTok2}`,
      },
      body: JSON.stringify({ path: 'Desktop/big-5mb.bin', totalSize: fiveMb.length }),
    });
    const startUploadJson = (await startUploadRes.json()) as {
      ok: boolean;
      sessionId: string;
      maxChunkBytes: number;
    };
    assert.equal(startUploadJson.ok, true);
    assert.ok(startUploadJson.maxChunkBytes >= 1024 * 1024);

    const chunkSize = 1024 * 1024;
    for (let idx = 0; idx < 5; idx++) {
      const slice = fiveMb.subarray(idx * chunkSize, (idx + 1) * chunkSize);
      const chunkRes = await fetch(`${instinctBase}/upload/chunk`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          Authorization: `Bearer ${instinctTok2}`,
        },
        body: JSON.stringify({
          sessionId: startUploadJson.sessionId,
          index: idx,
          b64: slice.toString('base64'),
        }),
      });
      assert.equal(((await chunkRes.json()) as { ok: boolean }).ok, true);
    }

    const finishUploadRes = await fetch(`${instinctBase}/upload/finish`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${instinctTok2}`,
      },
      body: JSON.stringify({ sessionId: startUploadJson.sessionId }),
    });
    const finishUploadJson = (await finishUploadRes.json()) as {
      ok: boolean;
      bytes: number;
      path: string;
    };
    assert.equal(finishUploadJson.ok, true);
    assert.equal(finishUploadJson.bytes, fiveMb.length);
    const writtenBuf = await readFile(join(fakeHome, 'Desktop/big-5mb.bin'));
    assert.equal(createHash('sha256').update(writtenBuf).digest('hex'), expectedHash);

    const deleteNeedsApprovalRes = await fetch(`${instinctBase}/file`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${instinctTok2}`,
      },
      body: JSON.stringify({ op: 'delete', path: 'Desktop/big-5mb.bin' }),
    });
    const deleteNeedsApprovalJson = (await deleteNeedsApprovalRes.json()) as {
      ok: boolean;
      error: string;
      approvalId: string;
    };
    assert.equal(deleteNeedsApprovalJson.ok, false);
    assert.equal(deleteNeedsApprovalJson.error, 'approval_required');
    assert.ok(deleteNeedsApprovalJson.approvalId);
    assert.ok((await stat(join(fakeHome, 'Desktop/big-5mb.bin'))).isFile());

    const pendingControlRes = await fetch(`http://127.0.0.1:${port}/api/mcp/control-approvals`, {
      headers: ownerHeaders,
    });
    const pendingControlJson = (await pendingControlRes.json()) as {
      approvals: Array<{ id: string; action: string }>;
    };
    assert.ok(
      pendingControlJson.approvals.some(
        (item) => item.id === deleteNeedsApprovalJson.approvalId && item.action === 'file_delete',
      ),
    );

    const statusWithControlApprovalRes = await fetch(`${instinctBase}/status`, {
      headers: { Authorization: `Bearer ${instinctTok2}` },
    });
    const statusWithControlApprovalJson = (await statusWithControlApprovalRes.json()) as {
      pendingApprovals: Array<{ id: string; action: string }>;
    };
    assert.ok(
      statusWithControlApprovalJson.pendingApprovals.some(
        (item) => item.id === deleteNeedsApprovalJson.approvalId && item.action === 'file_delete',
      ),
    );

    const tunnelHealthRes = await fetch(`http://127.0.0.1:${port}/api/mcp/tunnel-health`, {
      headers: ownerHeaders,
    });
    const tunnelHealthJson = (await tunnelHealthRes.json()) as {
      connected: boolean;
      controllerConnected: boolean;
      mode: string;
    };
    assert.equal(tunnelHealthJson.controllerConnected, true);
    assert.equal(tunnelHealthJson.connected, true);
    assert.equal(tunnelHealthJson.mode, 'connected');

    const selfApproveBlockedRes = await fetch(`${instinctBase}/approve`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${instinctTok2}`,
      },
      body: JSON.stringify({ id: deleteNeedsApprovalJson.approvalId, decision: 'allow' }),
    });
    const selfApproveBlockedJson = (await selfApproveBlockedRes.json()) as {
      ok: boolean;
      error?: string;
    };
    assert.equal(selfApproveBlockedJson.ok, false);
    assert.equal(selfApproveBlockedJson.error, 'owner_approval_required');
    assert.ok((await stat(join(fakeHome, 'Desktop/big-5mb.bin'))).isFile());

    const blockedTerminalRes = await fetch(`${instinctBase}/computer`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${instinctTok2}`,
      },
      body: JSON.stringify({ op: 'open', app: 'Terminal' }),
    });
    const blockedTerminalJson = (await blockedTerminalRes.json()) as {
      ok: boolean;
      error?: string;
      approvalId?: string;
    };
    assert.equal(blockedTerminalJson.ok, false);
    assert.equal(blockedTerminalJson.error, 'approval_required');
    assert.ok(blockedTerminalJson.approvalId);
    const statusAfterTerminalApprovalRes = await fetch(`${instinctBase}/status`, {
      headers: { Authorization: `Bearer ${instinctTok2}` },
    });
    const statusAfterTerminalApprovalJson = (await statusAfterTerminalApprovalRes.json()) as {
      pendingApprovals: Array<{ id: string; action: string }>;
      userAttention?: { busy: boolean; hudFocused: boolean };
    };
    assert.ok(
      statusAfterTerminalApprovalJson.pendingApprovals.some(
        (item) => item.id === blockedTerminalJson.approvalId && item.action === 'terminal_access',
      ),
    );
    assert.equal(statusAfterTerminalApprovalJson.userAttention?.busy, false);
    assert.equal(statusAfterTerminalApprovalJson.userAttention?.hudFocused, false);
    const approveTerminalRes = await fetch(
      `http://127.0.0.1:${port}/api/mcp/control-approvals/${blockedTerminalJson.approvalId}`,
      {
        method: 'POST',
        headers: { ...ownerHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ approved: true }),
      },
    );
    assert.equal(((await approveTerminalRes.json()) as { ok: boolean }).ok, true);
    const allowedTerminalRes = await fetch(`${instinctBase}/computer`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${instinctTok2}`,
      },
      body: JSON.stringify({ op: 'open', app: 'Terminal' }),
    });
    const allowedTerminalJson = (await allowedTerminalRes.json()) as {
      ok: boolean;
      error?: string;
    };
    assert.notEqual(allowedTerminalJson.error, 'blocked_app');
    assert.notEqual(allowedTerminalJson.error, 'approval_required');

    const approveDeleteRes = await fetch(
      `http://127.0.0.1:${port}/api/mcp/control-approvals/${deleteNeedsApprovalJson.approvalId}`,
      {
        method: 'POST',
        headers: {
          ...ownerHeaders,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ approved: true }),
      },
    );
    const approveDeleteJson = (await approveDeleteRes.json()) as { ok: boolean; status: string };
    assert.equal(approveDeleteJson.ok, true);
    assert.equal(approveDeleteJson.status, 'executed');
    await assert.rejects(stat(join(fakeHome, 'Desktop/big-5mb.bin')));

    const writeController = async (activeId: string, activeName: string) => {
      await writeFile(
        controllerPath,
        `${JSON.stringify(
          {
            connected: true,
            activeId,
            activeName,
            source: 'external_mcp',
            updatedAt: new Date(virtualNowMs).toISOString(),
            lastSeenAt: new Date(virtualNowMs).toISOString(),
            profiles: [
              { id: 'instinct', name: 'Instinct', channel: 'email', recipient: '' },
              { id: 'muse', name: 'Muse', channel: 'email', recipient: '' },
            ],
            history: [],
          },
          null,
          2,
        )}\n`,
        { mode: 0o600 },
      );
    };
    const requestDeleteApproval = async (path: string) => {
      const res = await fetch(`${instinctBase}/file`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          Authorization: `Bearer ${instinctTok2}`,
        },
        body: JSON.stringify({ op: 'delete', path }),
      });
      const json = (await res.json()) as { ok: boolean; error: string; approvalId: string };
      assert.equal(json.ok, false);
      assert.equal(json.error, 'approval_required');
      assert.ok(json.approvalId);
      return json.approvalId;
    };
    const approveAsOwner = async (approvalId: string) => {
      const res = await fetch(
        `http://127.0.0.1:${port}/api/mcp/control-approvals/${approvalId}`,
        {
          method: 'POST',
          headers: { ...ownerHeaders, 'content-type': 'application/json' },
          body: JSON.stringify({ approved: true }),
        },
      );
      return (await res.json()) as { ok: boolean; status?: string; error?: string };
    };

    await writeFile(join(fakeHome, 'Desktop/stale-approval.txt'), 'keep me');
    const staleApprovalId = await requestDeleteApproval('Desktop/stale-approval.txt');
    await writeController('muse', 'Muse');
    const staleApproveJson = await approveAsOwner(staleApprovalId);
    assert.notEqual(staleApproveJson.status, 'executed');
    assert.ok((await stat(join(fakeHome, 'Desktop/stale-approval.txt'))).isFile());

    await writeController('instinct', 'Instinct');
    const doubleApprovalId = await requestDeleteApproval('Desktop/stale-approval.txt');
    const doubleResults = await Promise.all([
      approveAsOwner(doubleApprovalId),
      approveAsOwner(doubleApprovalId),
    ]);
    assert.equal(doubleResults.filter((item) => item.status === 'executed').length, 1);
    await assert.rejects(stat(join(fakeHome, 'Desktop/stale-approval.txt')));
    const retryApproveJson = await approveAsOwner(doubleApprovalId);
    assert.notEqual(retryApproveJson.status, 'executed');

    const legacyGetRes = await fetch(`${instinctBase}/computer?op=apps`, {
      headers: { Authorization: `Bearer ${instinctTok2}` },
    });
    assert.equal(legacyGetRes.headers.get('deprecation'), 'true');
    assert.equal(((await legacyGetRes.json()) as { ok: boolean }).ok, true);

    const hbRes = await fetch(`${instinctBase}/heartbeat`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${instinctTok2}` },
    });
    assert.equal(((await hbRes.json()) as { ok: boolean }).ok, true);

    virtualNowMs += 61_000;
    const afterTimeoutCtrlRes = await fetch(`${instinctBase}/controller`, {
      headers: { Authorization: `Bearer ${instinctTok2}` },
    });
    const afterTimeoutCtrlJson = (await afterTimeoutCtrlRes.json()) as {
      ok: boolean;
      connected: boolean;
      history: Array<{ event: string; origin: string }>;
    };
    assert.equal(afterTimeoutCtrlJson.ok, true);
    assert.equal(afterTimeoutCtrlJson.connected, false);
    assert.ok(
      afterTimeoutCtrlJson.history.some(
        (entry) => entry.event === 'heartbeat_timeout' && entry.origin === 'heartbeat_watchdog',
      ),
    );

    await writeFile(
      join(fakeHome, 'mcp-controller.json'),
      JSON.stringify({
        connected: true,
        activeId: 'instinct',
        activeName: 'Instinct',
        source: 'external_mcp',
        updatedAt: new Date(virtualNowMs).toISOString(),
        lastSeenAt: new Date(virtualNowMs).toISOString(),
        profiles: [
          { id: 'instinct', name: 'Instinct', channel: 'email', recipient: '' },
          { id: 'muse', name: 'Muse', channel: 'email', recipient: '' },
        ],
        history: [],
      }),
    );

    const auditLogRes = await fetch(`${instinctBase}/log?limit=200&download=true`, {
      headers: { Authorization: `Bearer ${instinctTok2}` },
    });
    assert.match(auditLogRes.headers.get('content-disposition') ?? '', /nod-audit-log\.json/);
    const auditLogJson = (await auditLogRes.json()) as {
      ok: boolean;
      entries: Array<{ route: string; summary: string; deprecated?: boolean; event?: string }>;
    };
    assert.equal(auditLogJson.ok, true);
    assert.ok(auditLogJson.entries.some((entry) => entry.deprecated === true));
    assert.ok(
      auditLogJson.entries.every(
        (entry) =>
          !entry.route.includes(instinctTok1) &&
          !entry.route.includes(instinctTok2) &&
          !entry.route.includes(museTok) &&
          !entry.summary.includes(instinctTok1) &&
          !entry.summary.includes(instinctTok2) &&
          !entry.summary.includes(museTok),
      ),
    );

    const skillsRes = await fetch(`${instinctBase}/skills`, {
      headers: { Authorization: `Bearer ${instinctTok2}` },
    });
    assert.equal(skillsRes.status, 200);
    const skillsJson = (await skillsRes.json()) as {
      ok: boolean;
      skills: Array<{ name: string; description: string }>;
    };
    assert.equal(skillsJson.ok, true);
    assert.ok(skillsJson.skills.some((item) => item.name === 'macos-navigation'));

    const macSkillRes = await fetch(`${instinctBase}/skill?name=macos-navigation`, {
      headers: { Authorization: `Bearer ${instinctTok2}` },
    });
    assert.equal(macSkillRes.status, 200);
    const macSkillJson = (await macSkillRes.json()) as {
      ok: boolean;
      name: string;
      content: string;
    };
    assert.equal(macSkillJson.ok, true);
    assert.equal(macSkillJson.name, 'macos-navigation');
    assert.ok(macSkillJson.content.includes('MacBook'));

    const hudMsgId = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1';
    const mainMsgId = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd2';
    fakePool.addUserMessage(hudMsgId, 'Mensaje desde la ventana flotante', null);
    fakePool.addUserMessage(mainMsgId, 'Mensaje desde la ventana principal', null);
    mcp.recordMessageOrigin(hudMsgId, 'floating_hud');
    mcp.recordMessageOrigin(mainMsgId, 'nod_window');

    const taggedMsgsRes = await fetch(`${instinctBase}/messages?agentId=nod&limit=10`, {
      headers: { Authorization: `Bearer ${instinctTok2}` },
    });
    const taggedMsgsJson = (await taggedMsgsRes.json()) as {
      ok: boolean;
      messages: Array<{ id: string; origin?: string; fromFloatingHud?: boolean }>;
    };
    assert.equal(taggedMsgsJson.ok, true);
    const foundHudMsg = taggedMsgsJson.messages.find((item) => item.id === hudMsgId);
    const foundMainMsg = taggedMsgsJson.messages.find((item) => item.id === mainMsgId);
    assert.equal(foundHudMsg?.origin, 'floating_hud');
    assert.equal(foundHudMsg?.fromFloatingHud, true);
    assert.equal(foundMainMsg?.origin, 'nod_window');
    assert.equal(foundMainMsg?.fromFloatingHud, false);

    const setPreviewRes = await fetch(`http://127.0.0.1:${port}/api/mcp/typing`, {
      method: 'POST',
      headers: { ...ownerHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({
        hudOpen: false,
        hudFocused: true,
        hudMode: 'preview',
        typing: false,
      }),
    });
    assert.equal(setPreviewRes.status, 200);
    const previewStateJson = (await (
      await fetch(`${instinctBase}/user-state`, {
        headers: { Authorization: `Bearer ${instinctTok2}` },
      })
    ).json()) as {
      ok: boolean;
      status: string;
      busy: boolean;
      hudFocused: boolean;
      hudOpen: boolean;
      hudMode: string;
    };
    assert.equal(previewStateJson.ok, true);
    assert.equal(previewStateJson.status, 'idle');
    assert.equal(previewStateJson.busy, false);
    assert.equal(previewStateJson.hudFocused, false);
    assert.equal(previewStateJson.hudOpen, false);
    assert.equal(previewStateJson.hudMode, 'preview');

    const setHudBusyRes = await fetch(`http://127.0.0.1:${port}/api/mcp/typing`, {
      method: 'POST',
      headers: { ...ownerHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ hudOpen: true, hudFocused: true, hudMode: 'chat', typing: false }),
    });
    assert.equal(setHudBusyRes.status, 200);

    const userStateRes = await fetch(`${instinctBase}/user-state`, {
      headers: { Authorization: `Bearer ${instinctTok2}` },
    });
    const userStateJson = (await userStateRes.json()) as {
      ok: boolean;
      status: string;
      busy: boolean;
      avoidFocusSteal: boolean;
      hudOpen: boolean;
      hudFocused: boolean;
      hudMode: string;
    };
    assert.equal(userStateJson.ok, true);
    assert.equal(userStateJson.status, 'hud_focused');
    assert.equal(userStateJson.busy, true);
    assert.equal(userStateJson.avoidFocusSteal, true);
    assert.equal(userStateJson.hudOpen, true);
    assert.equal(userStateJson.hudFocused, true);
    assert.equal(userStateJson.hudMode, 'chat');

    const statusWithAttentionRes = await fetch(`${instinctBase}/status`, {
      headers: { Authorization: `Bearer ${instinctTok2}` },
    });
    const statusWithAttentionJson = (await statusWithAttentionRes.json()) as {
      ok: boolean;
      userAttention?: { status: string; busy: boolean };
    };
    assert.equal(statusWithAttentionJson.ok, true);
    assert.equal(statusWithAttentionJson.userAttention?.status, 'hud_focused');
    assert.equal(statusWithAttentionJson.userAttention?.busy, true);

    const blockedWhileHudOpenRes = await fetch(`${instinctBase}/computer`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${instinctTok2}` },
      body: JSON.stringify({ op: 'click', ref: '@e1' }),
    });
    const blockedWhileHudOpenJson = (await blockedWhileHudOpenRes.json()) as {
      ok: boolean;
      error?: string;
    };
    assert.equal(blockedWhileHudOpenJson.ok, false);
    assert.equal(blockedWhileHudOpenJson.error, 'user_busy');

    await fetch(`http://127.0.0.1:${port}/api/mcp/typing`, {
      method: 'POST',
      headers: { ...ownerHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({
        hudOpen: false,
        hudFocused: false,
        hudMode: 'collapsed',
        typing: false,
      }),
    });

    const userStateIdleRes = await fetch(`${instinctBase}/user-state`, {
      headers: { Authorization: `Bearer ${instinctTok2}` },
    });
    const userStateIdleJson = (await userStateIdleRes.json()) as {
      ok: boolean;
      status: string;
      busy: boolean;
    };
    assert.equal(userStateIdleJson.ok, true);
    assert.equal(userStateIdleJson.status, 'idle');
    assert.equal(userStateIdleJson.busy, false);
  } finally {
    await mcp.close();
    await serverApp.close();
    await rm(fakeHome, { recursive: true, force: true });
  }
});

function encodeTestWsFrame(opcode: number, payload: Buffer): Buffer {
  const mask = randomBytes(4);
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.alloc(6);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | len;
    mask.copy(header, 2);
  } else {
    header = Buffer.alloc(8);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
    mask.copy(header, 4);
  }
  const masked = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i += 1) masked[i] = payload[i]! ^ mask[i & 3]!;
  return Buffer.concat([header, masked]);
}

async function openTestWs(url: string, headers: Record<string, string>) {
  return await new Promise<{
    sendJson: (payload: Record<string, unknown>) => void;
    nextMatching: (
      predicate: (msg: Record<string, unknown>) => boolean,
      timeoutMs?: number,
    ) => Promise<Record<string, unknown>>;
    close: () => void;
    frames: Array<Record<string, unknown>>;
  }>((resolve, reject) => {
    const parsed = new URL(url);
    const key = randomBytes(16).toString('base64');
    const req = httpRequest(parsed, {
      method: 'GET',
      headers: {
        ...headers,
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': key,
      },
    });
    const frames: Array<Record<string, unknown>> = [];
    const waiters: Array<{
      predicate: (msg: Record<string, unknown>) => boolean;
      resolve: (msg: Record<string, unknown>) => void;
    }> = [];
    req.on('upgrade', (_res, socket, head) => {
      let buf = head.length ? Buffer.from(head) : Buffer.alloc(0);
      const dispatch = (msg: Record<string, unknown>) => {
        frames.push(msg);
        for (let i = waiters.length - 1; i >= 0; i -= 1) {
          if (waiters[i]!.predicate(msg)) {
            const [w] = waiters.splice(i, 1);
            w!.resolve(msg);
          }
        }
      };
      const drain = () => {
        while (buf.length >= 2) {
          const b0 = buf[0]!;
          const b1 = buf[1]!;
          const opcode = b0 & 0x0f;
          let len = b1 & 0x7f;
          let offset = 2;
          if (len === 126) {
            if (buf.length < 4) return;
            len = buf.readUInt16BE(2);
            offset = 4;
          }
          if (buf.length < offset + len) return;
          const payload = Buffer.from(buf.subarray(offset, offset + len));
          buf = buf.subarray(offset + len);
          if (opcode === 0x1) {
            try {
              dispatch(JSON.parse(payload.toString('utf8')) as Record<string, unknown>);
            } catch {}
          } else if (opcode === 0x9) {
            socket.write(encodeTestWsFrame(0xa, payload));
          }
        }
      };
      if (buf.length) drain();
      socket.on('data', (chunk) => {
        buf = buf.length ? Buffer.concat([buf, chunk]) : Buffer.from(chunk);
        drain();
      });
      resolve({
        frames,
        sendJson(payload) {
          socket.write(encodeTestWsFrame(0x1, Buffer.from(JSON.stringify(payload), 'utf8')));
        },
        nextMatching(predicate, timeoutMs = 4000) {
          const existing = frames.find(predicate);
          if (existing) return Promise.resolve(existing);
          return new Promise((resMsg, rejMsg) => {
            const timer = setTimeout(() => {
              rejMsg(new Error(`Timed out waiting for WS frame after ${timeoutMs}ms`));
            }, timeoutMs);
            waiters.push({
              predicate,
              resolve(msg) {
                clearTimeout(timer);
                resMsg(msg);
              },
            });
          });
        },
        close() {
          socket.destroy();
          req.destroy();
        },
      });
    });
    req.on('response', (res) => {
      res.resume();
      reject(new Error(`WS_HTTP_${res.statusCode}`));
    });
    req.on('error', reject);
    req.end();
  });
}

test('Real-time WebSocket chat: streaming, non-streaming, <1s interrupt, 2s user_typing, origin & photo/audio attachments', async () => {
  const fakePool = createFakePool();
  const fakeHome = await mkdtemp(join(tmpdir(), 'nod-realtime-ws-'));
  const relaySent: string[] = [];
  const port = 4720 + Math.floor(Math.random() * 150);
  const serverApp = Fastify({ logger: false, forceCloseConnections: true });
  registerLocalAccess(serverApp, port, {
    key: accessSecret,
    dataRoot: fakeHome,
    mcpToken: () => readDynamicMcpToken(fakeHome, mcpSecret),
  });

  await writeFile(
    join(fakeHome, 'mcp-controller.json'),
    `${JSON.stringify(
      {
        connected: true,
        activeId: 'instinct',
        activeName: 'Instinct',
        source: 'external_mcp',
        updatedAt: new Date().toISOString(),
        profiles: [{ id: 'instinct', name: 'Instinct', channel: 'email', recipient: '' }],
      },
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  );

  const mcp = createMcpServer({
    pool: fakePool as unknown as Pool,
    ownerId: testOwner,
    dataRoot: fakeHome,
    localFilesHome: fakeHome,
    publicOrigin: `http://127.0.0.1:${port}`,
    token: async () => readDynamicMcpToken(fakeHome, mcpSecret),
    createAdapter: createMcpHttpAdapter,
    configuration: () =>
      configuration({
        provider: '',
        model: '',
        llmReady: false,
        integrationsReady: true,
      }),
    listBots: async () => [],
    listTasks: async () => [],
    sendRelay: async (input) => {
      relaySent.push(input.channel);
    },
  });
  mcp.registerRoutes(serverApp);
  await serverApp.listen({ host: '127.0.0.1', port });

  await writeFile(
    join(fakeHome, 'mcp-relay.json'),
    `${JSON.stringify({
      enabled: true,
      channel: 'email',
      recipient: 'erik@example.com',
      emailRecipient: 'erik@example.com',
      imessageRecipient: '',
    })}\n`,
    { mode: 0o600 },
  );

  const wsBase = `http://127.0.0.1:${port}`;
  const instinctBase = `http://127.0.0.1:${port}/api/instinct`;
  let chatWs: Awaited<ReturnType<typeof openTestWs>> | undefined;
  let agentWs: Awaited<ReturnType<typeof openTestWs>> | undefined;

  try {
    await assert.rejects(() => openTestWs(`${wsBase}/api/instinct/ws`, {}), /WS_HTTP_401/);
    await assert.rejects(() => openTestWs(`${wsBase}/api/chat/ws`, {}), /WS_HTTP_401/);

    chatWs = await openTestWs(`${wsBase}/api/chat/ws`, {
      'x-nod-desktop-token': accessSecret,
    });
    agentWs = await openTestWs(`${wsBase}/api/instinct/ws`, {
      Authorization: `Bearer ${mcpSecret}`,
      'X-Agent-Name': 'Instinct',
    });

    const chatHello = await chatWs.nextMatching((m) => m.type === 'hello');
    const agentHello = await agentWs.nextMatching((m) => m.type === 'hello');
    assert.equal(chatHello.channel, 'chat');
    assert.equal(agentHello.channel, 'agent');

    agentWs.sendJson({ type: 'ping', id: 'p1' });
    const pong = await agentWs.nextMatching((m) => m.type === 'pong' && m.id === 'p1');
    assert.equal(pong.type, 'pong');

    const msgStreamId = 'eeee1111-eeee-4eee-8eee-eeeeeeeeeee1';
    fakePool.addUserMessage(msgStreamId, 'Hola en tiempo real');
    const tSendStart = performance.now();
    await mcp.forwardOwnerMessage({
      threadId,
      messageId: msgStreamId,
      text: 'Hola en tiempo real',
      origin: 'floating_hud',
    });

    const pushedMsg = await agentWs.nextMatching(
      (m) => m.type === 'message' && m.messageId === msgStreamId,
    );
    assert.equal(pushedMsg.origin, 'floating_hud');
    assert.equal(pushedMsg.windowLabel, 'ventana_flotante');
    assert.equal(pushedMsg.fromFloatingHud, true);
    const streamId = String(pushedMsg.streamId);

    const thinkingEvt = await chatWs.nextMatching(
      (m) => m.type === 'agent_status' && m.status === 'thinking' && m.streamId === streamId,
    );
    assert.equal(thinkingEvt.status, 'thinking');

    agentWs.sendJson({ type: 'delta', streamId, replyToMessageId: msgStreamId, delta: 'Hola ' });
    const firstDelta = await chatWs.nextMatching(
      (m) => m.type === 'stream_delta' && m.streamId === streamId && m.text === 'Hola ',
    );
    const ttfcMs = performance.now() - tSendStart;
    assert.equal(firstDelta.delta, 'Hola ');
    assert.ok(ttfcMs < 500, `Expected TTFC < 500ms, got ${ttfcMs.toFixed(1)}ms`);

    agentWs.sendJson({ type: 'delta', streamId, replyToMessageId: msgStreamId, delta: 'Erik!' });
    await chatWs.nextMatching(
      (m) => m.type === 'stream_delta' && m.streamId === streamId && m.text === 'Hola Erik!',
    );
    agentWs.sendJson({ type: 'done', streamId, replyToMessageId: msgStreamId });
    const doneEvt = await chatWs.nextMatching(
      (m) => m.type === 'stream_done' && m.replyToMessageId === msgStreamId,
    );
    const totalStreamMs = performance.now() - tSendStart;
    assert.equal(doneEvt.text, 'Hola Erik!');
    assert.ok(totalStreamMs < 1000, `Expected total < 1000ms, got ${totalStreamMs.toFixed(1)}ms`);

    const msgNonStreamId = 'eeee1111-eeee-4eee-8eee-eeeeeeeeeee2';
    fakePool.addUserMessage(msgNonStreamId, 'Sin parciales');
    const tNonStreamStart = performance.now();
    await mcp.forwardOwnerMessage({
      threadId,
      messageId: msgNonStreamId,
      text: 'Sin parciales',
      origin: 'nod_window',
    });
    const nonStreamPush = await agentWs.nextMatching(
      (m) => m.type === 'message' && m.messageId === msgNonStreamId,
    );
    assert.equal(nonStreamPush.origin, 'nod_window');
    assert.equal(nonStreamPush.windowLabel, 'ventana_principal');
    agentWs.sendJson({
      type: 'reply',
      replyToMessageId: msgNonStreamId,
      text: 'Respuesta completa directa',
    });
    const nonStreamDone = await chatWs.nextMatching(
      (m) => m.type === 'stream_done' && m.replyToMessageId === msgNonStreamId,
    );
    const nonStreamMs = performance.now() - tNonStreamStart;
    assert.equal(nonStreamDone.text, 'Respuesta completa directa');

    const msgToInterrupt = 'eeee1111-eeee-4eee-8eee-eeeeeeeeeee3';
    const msgNew = 'eeee1111-eeee-4eee-8eee-eeeeeeeeeee4';
    fakePool.addUserMessage(msgToInterrupt, 'Cuéntame algo largo');
    await mcp.forwardOwnerMessage({
      threadId,
      messageId: msgToInterrupt,
      text: 'Cuéntame algo largo',
      origin: 'nod_window',
    });
    const longPush = await agentWs.nextMatching(
      (m) => m.type === 'message' && m.messageId === msgToInterrupt,
    );
    const longStreamId = String(longPush.streamId);
    agentWs.sendJson({
      type: 'delta',
      streamId: longStreamId,
      replyToMessageId: msgToInterrupt,
      delta: 'Empiezo a escribir una respuesta larga...',
    });
    await chatWs.nextMatching((m) => m.type === 'stream_delta' && m.streamId === longStreamId);

    const tInterruptStart = performance.now();
    fakePool.addUserMessage(msgNew, 'Mejor haz esto otro');
    await mcp.forwardOwnerMessage({
      threadId,
      messageId: msgNew,
      text: 'Mejor haz esto otro',
      origin: 'floating_hud',
    });
    const [agentInterruptEvt, chatInterruptEvt] = await Promise.all([
      agentWs.nextMatching((m) => m.type === 'interrupt' && m.streamId === longStreamId),
      chatWs.nextMatching((m) => m.type === 'stream_interrupted' && m.streamId === longStreamId),
    ]);
    const interruptMs = performance.now() - tInterruptStart;
    assert.equal(agentInterruptEvt.streamId, longStreamId);
    assert.ok(chatInterruptEvt.interruptedMessageId);
    assert.ok(
      interruptMs < 1000,
      `Expected interruption < 1000ms, got ${interruptMs.toFixed(1)}ms`,
    );

    agentWs.sendJson({
      type: 'delta',
      id: 'late-1',
      streamId: longStreamId,
      replyToMessageId: msgToInterrupt,
      delta: 'texto tardío',
    });
    const lateErr = await agentWs.nextMatching((m) => m.type === 'error' && m.id === 'late-1');
    assert.equal(lateErr.error, 'stream_interrupted');

    const interruptedPersisted = fakePool
      .assistantReplies()
      .find((r) => r.id === chatInterruptEvt.interruptedMessageId);
    assert.ok(interruptedPersisted?.text.includes('_(Respuesta interrumpida)_'));

    const tTypingStart = performance.now();
    chatWs.sendJson({ type: 'typing', typing: true, window: 'floating_hud', ttlMs: 2000 });
    const typingTrueEvt = await agentWs.nextMatching(
      (m) =>
        m.type === 'user_state' && m.user_typing === true && m.typing_window === 'floating_hud',
    );
    assert.equal(typingTrueEvt.user_typing, true);
    assert.equal(typingTrueEvt.typing_window, 'floating_hud');

    const typingHttpRes = await fetch(`${instinctBase}/user-state`, {
      headers: { Authorization: `Bearer ${mcpSecret}` },
    });
    const typingHttpJson = (await typingHttpRes.json()) as {
      ok: boolean;
      user_typing: boolean;
      typing_window: string | null;
    };
    assert.equal(typingHttpJson.user_typing, true);
    assert.equal(typingHttpJson.typing_window, 'floating_hud');

    const typingFalseEvt = await agentWs.nextMatching(
      (m) =>
        m.type === 'user_state' &&
        m.user_typing === false &&
        performance.now() - tTypingStart >= 1800,
      3500,
    );
    const typingResetMs = performance.now() - tTypingStart;
    assert.equal(typingFalseEvt.user_typing, false);
    assert.equal(typingFalseEvt.typing_window, null);
    assert.ok(
      typingResetMs >= 1900 && typingResetMs <= 2600,
      `Expected user_typing auto-reset near 2000ms, got ${typingResetMs.toFixed(0)}ms`,
    );

    const photoId = 'ffff1111-ffff-4fff-8fff-fffffffffff1';
    const audioId = 'ffff1111-ffff-4fff-8fff-fffffffffff2';
    const photoSrc = join(fakeHome, 'sample-photo.png');
    const audioSrc = join(fakeHome, 'sample-voice.webm');
    const pngBytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6p8AAAAASUVORK5CYII=',
      'base64',
    );
    const webmBytes = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01]);
    await writeFile(photoSrc, pngBytes);
    await writeFile(audioSrc, webmBytes);
    fakePool.addArtifact(photoId, 'captura.png', 'image/png', photoSrc);
    fakePool.addArtifact(audioId, 'nota.webm', 'audio/webm', audioSrc);

    const msgMediaId = 'eeee1111-eeee-4eee-8eee-eeeeeeeeeee5';
    const mediaAttachments = [
      { id: photoId, name: 'captura.png', mimeType: 'image/png', size: pngBytes.length },
      { id: audioId, name: 'nota.webm', mimeType: 'audio/webm', size: webmBytes.length },
    ];
    fakePool.addUserMessage(msgMediaId, 'Mira foto y audio', null, mediaAttachments);
    await mcp.forwardOwnerMessage({
      threadId,
      messageId: msgMediaId,
      text: 'Mira foto y audio',
      origin: 'floating_hud',
      attachments: mediaAttachments,
    });
    const mediaPush = await agentWs.nextMatching(
      (m) => m.type === 'message' && m.messageId === msgMediaId,
    );
    const pushedAtts = mediaPush.attachments as Array<{
      id: string;
      mimeType: string;
      localPath?: string;
      url?: string;
    }>;
    assert.equal(pushedAtts.length, 2);
    assert.equal(pushedAtts[0]!.mimeType, 'image/png');
    assert.equal(pushedAtts[1]!.mimeType, 'audio/webm');
    assert.ok(pushedAtts[0]!.localPath && (await stat(pushedAtts[0]!.localPath)).isFile());
    assert.ok(pushedAtts[1]!.localPath && (await stat(pushedAtts[1]!.localPath)).isFile());

    const photoDl = await fetch(`${instinctBase}/attachment/${photoId}`, {
      headers: { Authorization: `Bearer ${mcpSecret}` },
    });
    assert.equal(photoDl.status, 200);
    assert.equal(photoDl.headers.get('content-type'), 'image/png');
    assert.deepEqual(Buffer.from(await photoDl.arrayBuffer()), pngBytes);

    const audioDl = await fetch(`${instinctBase}/attachment/${audioId}`, {
      headers: { Authorization: `Bearer ${mcpSecret}` },
    });
    assert.equal(audioDl.status, 200);
    assert.equal(audioDl.headers.get('content-type'), 'audio/webm');
    assert.deepEqual(Buffer.from(await audioDl.arrayBuffer()), webmBytes);

    const photoB64Res = await fetch(`${instinctBase}/attachments/${photoId}?format=base64`, {
      headers: { Authorization: `Bearer ${mcpSecret}` },
    });
    assert.equal(photoB64Res.status, 200);
    const photoB64Json = (await photoB64Res.json()) as {
      ok: boolean;
      id: string;
      mimeType: string;
      size: number;
      base64: string;
      dataUrl: string;
    };
    assert.equal(photoB64Json.ok, true);
    assert.equal(photoB64Json.id, photoId);
    assert.equal(photoB64Json.mimeType, 'image/png');
    assert.equal(photoB64Json.size, pngBytes.length);
    assert.equal(photoB64Json.base64, pngBytes.toString('base64'));
    assert.ok(photoB64Json.dataUrl.startsWith('data:image/png;base64,'));

    const listAttsRes = await fetch(`${instinctBase}/attachments?limit=10`, {
      headers: { Authorization: `Bearer ${mcpSecret}` },
    });
    const listAttsJson = (await listAttsRes.json()) as {
      ok: boolean;
      attachments: Array<{ id: string; url?: string; downloadUrl?: string; base64Url?: string }>;
    };
    assert.equal(listAttsJson.ok, true);
    const listedPhoto = listAttsJson.attachments.find((a) => a.id === photoId);
    assert.ok(listedPhoto?.url?.startsWith(`http://127.0.0.1:${port}/api/instinct/attachment/`));
    assert.ok(listedPhoto?.base64Url?.endsWith('?format=base64'));

    const issueInstinctTokRes = await fetch(
      `http://127.0.0.1:${port}/api/mcp/agent-tokens/rotate`,
      {
        method: 'POST',
        headers: {
          cookie: `nod-access-${port}=${accessSecret}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ agentId: 'instinct', agentName: 'Instinct' }),
      },
    );
    assert.equal(issueInstinctTokRes.status, 200);
    const issuedTok = (await issueInstinctTokRes.json()) as { ok: boolean; token: string };
    assert.equal(issuedTok.ok, true);
    assert.ok(issuedTok.token.length >= 32);

    const directMsgId = 'eeee1111-eeee-4eee-8eee-eeeeeeeeeee6';
    fakePool.addUserMessage(directMsgId, 'Respuesta directa sin intermediario');
    const tDirectStart = performance.now();
    const directReplyRes = await fetch(`${instinctBase}/reply`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${issuedTok.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        text: 'Respuesta directa al instante vía socket',
        replyToMessageId: directMsgId,
      }),
    });
    assert.equal(directReplyRes.status, 200);
    const directReplyJson = (await directReplyRes.json()) as {
      ok: boolean;
      published?: boolean;
      pushedToClients?: number;
      messageId: string;
    };
    assert.equal(directReplyJson.ok, true);
    assert.equal(directReplyJson.published, true);
    assert.ok((directReplyJson.pushedToClients ?? 0) >= 1);
    const directPushedEvt = await chatWs.nextMatching(
      (m) => m.type === 'stream_done' && m.messageId === directReplyJson.messageId,
    );
    const directPushMs = performance.now() - tDirectStart;
    assert.equal(directPushedEvt.text, 'Respuesta directa al instante vía socket');
    assert.ok(
      directPushMs < 500,
      `Expected direct reply push < 500ms, got ${directPushMs.toFixed(1)}ms`,
    );

    const httpMsgsRes = await fetch(`${instinctBase}/messages?agentId=nod&limit=10`, {
      headers: { Authorization: `Bearer ${mcpSecret}` },
    });
    const httpMsgsJson = (await httpMsgsRes.json()) as {
      ok: boolean;
      messages: Array<{
        id: string;
        origin?: string;
        windowLabel?: string;
        attachments?: Array<{ id: string; mimeType: string; localPath?: string }>;
      }>;
    };
    const foundMedia = httpMsgsJson.messages.find((m) => m.id === msgMediaId);
    assert.equal(foundMedia?.origin, 'floating_hud');
    assert.equal(foundMedia?.windowLabel, 'ventana_flotante');
    assert.equal(foundMedia?.attachments?.length, 2);
    assert.equal(foundMedia?.attachments?.[0]?.mimeType, 'image/png');
    assert.equal(foundMedia?.attachments?.[1]?.mimeType, 'audio/webm');

    assert.equal(relaySent.length, 0);
    agentWs.close();
    agentWs = undefined;
    await new Promise((resolve) => setTimeout(resolve, 300));
    const msgRelayId = 'eeee1111-eeee-4eee-8eee-eeeeeeeeeee7';
    fakePool.addUserMessage(msgRelayId, 'Sin socket abierto');
    await mcp.forwardOwnerMessage({
      threadId,
      messageId: msgRelayId,
      text: 'Sin socket abierto',
      origin: 'nod_window',
    });
    assert.equal(relaySent.length, 1);

    console.log(
      JSON.stringify({
        benchmark: 'realtime-ws-acceptance',
        ttfcMs: Number(ttfcMs.toFixed(2)),
        totalStreamMs: Number(totalStreamMs.toFixed(2)),
        nonStreamMs: Number(nonStreamMs.toFixed(2)),
        interruptMs: Number(interruptMs.toFixed(2)),
        typingResetMs: Number(typingResetMs.toFixed(1)),
        photoBytes: pngBytes.length,
        audioBytes: webmBytes.length,
      }),
    );
  } finally {
    chatWs?.close();
    agentWs?.close();
    await mcp.close();
    const closing = serverApp.close();
    serverApp.server.closeIdleConnections?.();
    serverApp.server.closeAllConnections?.();
    await Promise.race([closing, new Promise((resolve) => setTimeout(resolve, 1000))]);
    await rm(fakeHome, { recursive: true, force: true });
  }
});

test(
  'computer ops: strict app resolution, stable refs with bounds, batch fusion, waitUntil',
  { skip: process.platform !== 'darwin' },
  async () => {
    const fakePool = createFakePool();
    const fakeHome = await mkdtemp(join(tmpdir(), 'nod-computer-ops-'));
    let snapshots = 0;
    let board: 'start' | 'moved' = 'start';
    const pressed: string[] = [];
    const batchCalls: Array<{ targetPid?: number; actions: Array<Record<string, unknown>> }> = [];
    const mcp = createMcpServer({
      pool: fakePool as unknown as Pool,
      ownerId: testOwner,
      dataRoot: fakeHome,
      localFilesHome: fakeHome,
      publicOrigin: 'http://127.0.0.1:1',
      token: async () => mcpSecret,
      desktop: {
        async request(payload) {
          if (payload.op === 'apps') {
            return { apps: [{ pid: 4242, bundle: 'com.apple.Chess', name: 'Ajedrez' }] };
          }
          if (payload.op === 'snapshot') {
            snapshots += 1;
            const id = `@snap${snapshots}`;
            return {
              ok: true,
              tree: {
                role: 'window',
                name: 'Partida',
                bounds: { x: 100, y: 50, width: 600, height: 500 },
                children: [
                  {
                    role: 'button',
                    name: 'torre blanca, a1',
                    ref_id: `${id}:e1`,
                    bounds: { x: 110, y: 60, width: 40, height: 40 },
                  },
                  ...(board === 'moved'
                    ? [
                        {
                          role: 'button',
                          name: 'peon blanco, e4',
                          ref_id: `${id}:e2`,
                          bounds: { x: 200, y: 100, width: 40, height: 40 },
                        },
                      ]
                    : []),
                ],
              },
              captureMetadata: { scale: 2 },
            };
          }
          if (payload.op === 'press') {
            pressed.push(String(payload.ref));
            return { ok: true };
          }
          return {};
        },
      },
      inputBatch: async (input) => {
        batchCalls.push(input as unknown as (typeof batchCalls)[number]);
        return {
          focusedApp: 'Ajedrez',
          results: input.actions.map((action) => ({ op: action.op })),
        };
      },
      createAdapter: createMcpHttpAdapter,
      configuration: () =>
        configuration({ provider: '', model: '', llmReady: false, integrationsReady: true }),
      listBots: async () => [],
      listTasks: async () => [],
    });

    type SnapData = {
      elements: Array<{
        ref: string;
        stableId: string;
        rawRef?: string;
        name: string;
        x: number;
        y: number;
        w: number;
        h: number;
      }>;
      elementCount: number;
      captureMetadata: {
        scale: number;
        windowOrigin: { x: number; y: number };
        coordinateSpace: string;
      };
    };

    try {
      await assert.rejects(
        () => mcp.handlers.computerAction({ op: 'key', app: 'NoSuchApp', keys: 'cmd+w' }),
        (error: unknown) => (error as { code?: string }).code === 'app_not_found',
      );
      assert.equal(batchCalls.length, 0);

      const s1 = (await mcp.handlers.computerAction({ op: 'snapshot', app: 'Ajedrez' }))
        .data as unknown as SnapData;
      assert.equal(s1.elementCount, 2);
      const a1 = s1.elements.find((item) => item.name.startsWith('torre'))!;
      assert.deepEqual([a1.x, a1.y, a1.w, a1.h], [110, 60, 40, 40]);
      assert.equal(s1.captureMetadata.scale, 2);
      assert.deepEqual(s1.captureMetadata.windowOrigin, { x: 100, y: 50 });
      assert.equal(s1.captureMetadata.coordinateSpace, 'screen_points');

      board = 'moved';
      const s2 = (await mcp.handlers.computerAction({ op: 'snapshot', app: 'Ajedrez' }))
        .data as unknown as SnapData;
      assert.equal(s2.elementCount, 3);
      const a1Again = s2.elements.find((item) => item.name.startsWith('torre'))!;
      assert.equal(a1Again.ref, a1.ref);
      assert.equal(a1Again.stableId, a1.stableId);
      assert.notEqual(a1Again.rawRef, a1.rawRef);
      const e4 = s2.elements.find((item) => item.name.startsWith('peon'))!;

      await mcp.handlers.computerAction({ op: 'click', app: 'Ajedrez', ref: a1.ref });
      assert.equal(pressed.at(-1), a1Again.rawRef);

      const batch = (
        await mcp.handlers.computerAction({
          op: 'batch',
          app: 'Ajedrez',
          ops: [
            { op: 'click', x: 130, y: 80 },
            { op: 'click', x: 220, y: 120 },
          ],
        })
      ).data as {
        ok: boolean;
        completed: number;
        results: Array<{ ok: boolean }>;
        finalState?: SnapData;
      };
      assert.equal(batch.ok, true);
      assert.equal(batch.completed, 2);
      assert.equal(batchCalls.length, 1);
      assert.equal(batchCalls[0]!.targetPid, 4242);
      assert.equal(batchCalls[0]!.actions.length, 2);
      assert.ok(batch.finalState && batch.finalState.elementCount === 3);

      const failing = (
        await mcp.handlers.computerAction({
          op: 'batch',
          ops: [
            { op: 'click', x: 1, y: 1, app: 'Ghost' },
            { op: 'click', x: 2, y: 2, app: 'Ajedrez' },
          ],
        })
      ).data as { ok: boolean; results: Array<{ ok: boolean; error?: string }> };
      assert.equal(failing.ok, false);
      assert.equal(failing.results.length, 1);
      assert.equal(failing.results[0]!.error, 'app_not_found');
      assert.equal(batchCalls.length, 1);

      board = 'start';
      const s3 = (await mcp.handlers.computerAction({ op: 'snapshot', app: 'Ajedrez' }))
        .data as unknown as SnapData;
      assert.equal(s3.elementCount, 2);
      await assert.rejects(
        () => mcp.handlers.computerAction({ op: 'click', app: 'Ajedrez', ref: e4.ref }),
        (error: unknown) => (error as { code?: string }).code === 'stale_ref',
      );

      setTimeout(() => {
        board = 'moved';
      }, 250);
      const appeared = (
        await mcp.handlers.computerAction({
          op: 'waitUntil',
          app: 'Ajedrez',
          condition: 'appear',
          contains: 'peon blanco',
          timeoutMs: 3000,
          pollMs: 50,
        })
      ).data as { satisfied: boolean; polls: number; elapsedMs: number };
      assert.equal(appeared.satisfied, true);
      assert.ok(appeared.polls >= 2);

      setTimeout(() => {
        board = 'start';
      }, 200);
      const gone = (
        await mcp.handlers.computerAction({
          op: 'waitUntil',
          app: 'Ajedrez',
          condition: 'disappear',
          contains: 'peon blanco',
          timeoutMs: 3000,
          pollMs: 50,
        })
      ).data as { satisfied: boolean };
      assert.equal(gone.satisfied, true);

      await assert.rejects(
        () =>
          mcp.handlers.computerAction({
            op: 'waitUntil',
            app: 'Ajedrez',
            condition: 'appear',
            contains: 'dama negra',
            timeoutMs: 300,
            pollMs: 50,
          }),
        (error: unknown) => (error as { code?: string }).code === 'wait_timeout',
      );
    } finally {
      await mcp.close();
      await rm(fakeHome, { recursive: true, force: true });
    }
  },
);

test('mcp initialize instructions, nod_ack_instructions, status version/commit/listening, and unacked warning', async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), 'nod-mcp-pkg-'));
  const fakePool = createFakePool();
  const prevWarningMs = process.env.NOD_UNACKED_WARNING_MS;
  process.env.NOD_UNACKED_WARNING_MS = '1000';
  const nowMs = Date.now();
  const mcp = createMcpServer({
    createAdapter: createMcpHttpAdapter,
    pool: fakePool as unknown as Pool,
    dataRoot: tmpDir,
    serverVersion: '0.10.15-test',
    now: () => nowMs,
    configuration: () => ({
      ...configuration(),
      provider: 'openai',
      model: 'gpt-test',
      llmReady: false,
      integrationsReady: true,
    }),
    listBots: async () => [],
    listTasks: async () => [],
  });
  try {
    const adapter = createMcpHttpAdapter(mcp.handlers);
    let initText = '';
    await new Promise<void>((resolveReq, rejectReq) => {
      const server = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          void adapter.handleHttp(req, res, body);
        });
      });
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        const port = typeof addr === 'object' && addr ? addr.port : 0;
        const req = httpRequest(
          {
            hostname: '127.0.0.1',
            port,
            path: '/api/mcp',
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              accept: 'application/json, text/event-stream',
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c: Buffer) => chunks.push(c));
            res.on('end', () => {
              initText = Buffer.concat(chunks).toString('utf8');
              void adapter.close().finally(() => server.close(() => resolveReq()));
            });
          },
        );
        req.on('error', (err) => {
          void adapter.close().finally(() => server.close(() => rejectReq(err)));
        });
        req.write(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: {
              protocolVersion: '2025-03-26',
              capabilities: {},
              clientInfo: { name: 'Muse', version: '1.0' },
            },
          }),
        );
        req.end();
      });
    });
    assert.ok(initText.includes('NOD EXTERNAL AGENT OPERATING PROTOCOL'));
    assert.ok(initText.includes('nod_ack_instructions'));
    assert.ok(initText.includes('afterSeq'));

    const initialStatus = await mcp.handlers.getStatus();
    assert.equal(initialStatus.version, '0.10.15-test');
    assert.equal(typeof initialStatus.commit, 'string');
    assert.equal(initialStatus.instructionsVersion, '1.0');
    assert.equal(initialStatus.instructionsAck, null);
    assert.equal(initialStatus.unackedWarningMs, 1000);
    assert.ok(initialStatus.listening);
    assert.equal(typeof initialStatus.listening.since, 'string');

    const ack = await mcp.handlers.ackInstructions({ note: 'understood protocol' });
    assert.equal(ack.ok, true);
    assert.equal(ack.instructionsVersion, '1.0');
    assert.equal(ack.ack.note, 'understood protocol');

    const afterAck = await mcp.handlers.getStatus();
    assert.ok(afterAck.instructionsAck);
    assert.equal(afterAck.instructionsAck?.note, 'understood protocol');
  } finally {
    if (prevWarningMs === undefined) delete process.env.NOD_UNACKED_WARNING_MS;
    else process.env.NOD_UNACKED_WARNING_MS = prevWarningMs;
    await mcp.close();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('joinwell52 #2180: controller lock enforced at execution, stale approval invalidated, token rotated, and B retry idempotent', async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), 'nod-joinwell52-'));
  const fakeHome = await mkdtemp(join(tmpdir(), 'nod-joinwell52-home-'));
  const desktopDir = join(fakeHome, 'Desktop');
  const { mkdir } = await import('node:fs/promises');
  await mkdir(desktopDir, { recursive: true });
  const targetFile = join(desktopDir, 'demo-guard.txt');
  await writeFile(targetFile, 'ORIGINAL_CONTENT');

  const fakePool = createFakePool();
  const probe = Fastify({ logger: false });
  await probe.listen({ host: '127.0.0.1', port: 0 });
  const probeAddr = probe.server.address();
  assert(probeAddr && typeof probeAddr === 'object');
  const port = probeAddr.port;
  await probe.close();

  const app = Fastify({ logger: false });
  registerLocalAccess(app, port, {
    key: accessSecret,
    dataRoot: tmpDir,
    mcpToken: () => readDynamicMcpToken(tmpDir, mcpSecret),
  });
  const ownerHeaders = {
    'content-type': 'application/json',
    origin: `http://127.0.0.1:${port}`,
    cookie: `nod-access-${port}=${accessSecret}`,
  };
  const mcp = createMcpServer({
    createAdapter: createMcpHttpAdapter,
    pool: fakePool as unknown as Pool,
    dataRoot: tmpDir,
    localFilesHome: fakeHome,
    publicOrigin: `http://127.0.0.1:${port}`,
    token: async () => readDynamicMcpToken(tmpDir, mcpSecret),
    requireControlApprovals: true,
    configuration: () => ({
      ...configuration(),
      provider: 'openai',
      model: 'gpt-test',
      llmReady: false,
      integrationsReady: true,
    }),
    listBots: async () => [],
    listTasks: async () => [],
  });
  mcp.registerRoutes(app);

  const controllerFile = join(tmpDir, 'mcp-controller.json');
  await writeFile(
    controllerFile,
    JSON.stringify({
      connected: true,
      activeId: 'muse',
      activeName: 'Muse',
      source: 'external_mcp',
      updatedAt: new Date().toISOString(),
      profiles: [
        { id: 'muse', name: 'Muse', channel: 'email', recipient: '' },
        { id: 'instinct', name: 'Instinct', channel: 'email', recipient: '' },
      ],
      history: [],
    }),
  );

  await app.listen({ port, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${port}`;
  try {
    const rotA1 = await fetch(`${base}/api/mcp/agent-tokens/rotate`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({ agentId: 'muse', agentName: 'Muse', graceMs: 0 }),
    });
    const tokA1 = ((await rotA1.json()) as { token: string }).token;
    const rotB = await fetch(`${base}/api/mcp/agent-tokens/rotate`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({ agentId: 'instinct', agentName: 'Instinct', graceMs: 0 }),
    });
    const tokB = ((await rotB.json()) as { token: string }).token;

    const enqueueRes = await fetch(`${base}/api/instinct/file`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${tokA1}`,
        'x-agent-name': 'Muse',
      },
      body: JSON.stringify({
        op: 'write',
        path: 'Desktop/demo-guard.txt',
        text: 'OVERWRITTEN_BY_A',
      }),
    });
    const enqueueJson = (await enqueueRes.json()) as {
      ok: boolean;
      error?: string;
      approvalId?: string;
    };
    assert.equal(enqueueJson.ok, false);
    assert.equal(enqueueJson.error, 'approval_required');
    assert.ok(enqueueJson.approvalId);
    assert.equal(await readFile(targetFile, 'utf8'), 'ORIGINAL_CONTENT');

    await writeFile(
      controllerFile,
      JSON.stringify({
        connected: true,
        activeId: 'instinct',
        activeName: 'Instinct',
        source: 'external_mcp',
        updatedAt: new Date().toISOString(),
        profiles: [
          { id: 'muse', name: 'Muse', channel: 'email', recipient: '' },
          { id: 'instinct', name: 'Instinct', channel: 'email', recipient: '' },
        ],
        history: [],
      }),
    );

    const rotA2 = await fetch(`${base}/api/mcp/agent-tokens/rotate`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({ agentId: 'muse', agentName: 'Muse', graceMs: 0 }),
    });
    const tokA2 = ((await rotA2.json()) as { token: string }).token;

    const staleTokenCall = await fetch(`${base}/api/instinct/file`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${tokA1}`,
        'x-agent-name': 'Muse',
      },
      body: JSON.stringify({
        op: 'write',
        path: 'Desktop/demo-guard.txt',
        text: 'LATE_OLD_TOKEN_A',
      }),
    });
    assert.equal(staleTokenCall.status, 401);

    const lateRotatedACall = await fetch(`${base}/api/instinct/file`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${tokA2}`,
        'x-agent-name': 'Muse',
      },
      body: JSON.stringify({
        op: 'write',
        path: 'Desktop/demo-guard.txt',
        text: 'LATE_NEW_TOKEN_A',
      }),
    });
    const lateRotatedJson = (await lateRotatedACall.json()) as { ok: boolean; error?: string };
    assert.equal(lateRotatedJson.ok, false);
    assert.equal(lateRotatedJson.error, 'controller_not_active');

    const oldApprovalResolve = await fetch(
      `${base}/api/mcp/control-approvals/${enqueueJson.approvalId}`,
      {
        method: 'POST',
        headers: ownerHeaders,
        body: JSON.stringify({ approved: true }),
      },
    );
    const oldApprovalJson = (await oldApprovalResolve.json()) as { ok: boolean; error?: string };
    assert.equal(oldApprovalJson.ok, false);
    assert.equal(await readFile(targetFile, 'utf8'), 'ORIGINAL_CONTENT');

    const replyTargetId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1';
    fakePool.addUserMessage(replyTargetId, 'Prueba de idempotencia para B', null);
    const bFirst = await fetch(`${base}/api/instinct/reply`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${tokB}`,
        'x-agent-name': 'Instinct',
      },
      body: JSON.stringify({
        replyToMessageId: replyTargetId,
        text: 'Respuesta unica de B',
      }),
    });
    const bFirstJson = (await bFirst.json()) as { ok: boolean; messageId: string };
    assert.equal(bFirstJson.ok, true);

    const bRetry = await fetch(`${base}/api/instinct/reply`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${tokB}`,
        'x-agent-name': 'Instinct',
      },
      body: JSON.stringify({
        replyToMessageId: replyTargetId,
        text: 'Respuesta unica de B',
      }),
    });
    const bRetryJson = (await bRetry.json()) as {
      ok: boolean;
      messageId: string;
      deduplicated?: boolean;
    };
    assert.equal(bRetryJson.ok, true);
    assert.equal(bRetryJson.deduplicated, true);
    assert.equal(bRetryJson.messageId, bFirstJson.messageId);
  } finally {
    await app.close();
    await mcp.close();
    await rm(tmpDir, { recursive: true, force: true });
    await rm(fakeHome, { recursive: true, force: true });
  }
});
