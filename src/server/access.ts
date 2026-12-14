import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { chmod, link, lstat, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { join } from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';

const token = /^[A-Za-z0-9_-]{43}$/;
const mcpTokenPattern = /^[A-Za-z0-9_-]{43,}$/;
const cachedMcpTokens = new Map<string, { mtimeMs: number; value?: string }>();
const cachedPublicHosts = new Map<string, { mtimeMs: number; value?: string }>();

export interface AgentTokenRecord {
  agentId: string;
  agentName: string;
  current: string;
  previous?: string;
  previousExpiresAt?: string;
  rotatedAt: string;
}

export interface AuthenticatedAgentIdentity {
  agentId: string;
  agentName: string;
}

const cachedAgentTokens = new Map<string, { mtimeMs: number; records: AgentTokenRecord[] }>();
const authenticatedAgents = new WeakMap<IncomingMessage, AuthenticatedAgentIdentity>();
const upgradeAuthorizers = new WeakMap<
  FastifyInstance,
  (
    request: IncomingMessage,
    kind: 'agent' | 'owner',
  ) => { ok: boolean; owner: boolean; agentId?: string; agentName?: string }
>();

export function authorizeWebSocketUpgrade(
  app: FastifyInstance,
  request: IncomingMessage,
  kind: 'agent' | 'owner',
): { ok: boolean; owner: boolean; agentId?: string; agentName?: string } {
  const fn = upgradeAuthorizers.get(app);
  if (!fn) return { ok: false, owner: false };
  return fn(request, kind);
}

export function getAuthenticatedAgent(
  request: IncomingMessage,
): AuthenticatedAgentIdentity | undefined {
  return authenticatedAgents.get(request);
}

export function readAgentTokensSync(dataRoot: string): AgentTokenRecord[] {
  const filePath = join(dataRoot, 'mcp-agent-tokens.json');
  try {
    const info = statSync(filePath);
    const cached = cachedAgentTokens.get(filePath);
    if (cached && cached.mtimeMs === info.mtimeMs) return cached.records;
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as {
      tokens?: Array<Partial<AgentTokenRecord>>;
    };
    const records: AgentTokenRecord[] = Array.isArray(parsed.tokens)
      ? parsed.tokens
          .filter((item): item is AgentTokenRecord =>
            Boolean(
              item &&
              typeof item.agentId === 'string' &&
              typeof item.agentName === 'string' &&
              typeof item.current === 'string' &&
              mcpTokenPattern.test(item.current),
            ),
          )
          .map((item) => ({
            agentId: item.agentId.trim(),
            agentName: item.agentName.trim(),
            current: item.current.trim(),
            ...(typeof item.previous === 'string' && mcpTokenPattern.test(item.previous)
              ? { previous: item.previous.trim() }
              : {}),
            ...(typeof item.previousExpiresAt === 'string'
              ? { previousExpiresAt: item.previousExpiresAt }
              : {}),
            rotatedAt:
              typeof item.rotatedAt === 'string' ? item.rotatedAt : new Date().toISOString(),
          }))
      : [];
    cachedAgentTokens.set(filePath, { mtimeMs: info.mtimeMs, records });
    return records;
  } catch {
    cachedAgentTokens.delete(filePath);
    return [];
  }
}

export function matchAgentTokenSync(
  dataRoot: string,
  candidate: string,
  nowMs: number = Date.now(),
): AuthenticatedAgentIdentity | undefined {
  if (!candidate || !mcpTokenPattern.test(candidate)) return undefined;
  const candidateBuf = Buffer.from(candidate);
  const records = readAgentTokensSync(dataRoot);
  for (const record of records) {
    const currentBuf = Buffer.from(record.current);
    if (candidateBuf.length === currentBuf.length && timingSafeEqual(candidateBuf, currentBuf)) {
      return { agentId: record.agentId, agentName: record.agentName };
    }
    if (record.previous) {
      const expiresMs = record.previousExpiresAt ? Date.parse(record.previousExpiresAt) : 0;
      if (Number.isFinite(expiresMs) && expiresMs > nowMs) {
        const prevBuf = Buffer.from(record.previous);
        if (candidateBuf.length === prevBuf.length && timingSafeEqual(candidateBuf, prevBuf)) {
          return { agentId: record.agentId, agentName: record.agentName };
        }
      }
    }
  }
  return undefined;
}

export async function rotateAgentToken(
  dataRoot: string,
  input: { agentId: string; agentName?: string; graceMs?: number; nowMs?: number },
): Promise<{
  record: AgentTokenRecord;
  records: AgentTokenRecord[];
}> {
  const filePath = join(dataRoot, 'mcp-agent-tokens.json');
  const cleanId = input.agentId
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  if (!cleanId) throw new Error('Provide a valid agentId.');
  const existing = readAgentTokensSync(dataRoot);
  const prev = existing.find((item) => item.agentId === cleanId);
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const graceMs = Math.max(0, Math.min(24 * 60 * 60 * 1000, input.graceMs ?? 10 * 60 * 1000));
  const fresh = randomBytes(32).toString('base64url');
  const nextRecord: AgentTokenRecord = {
    agentId: cleanId,
    agentName: (input.agentName?.trim() || prev?.agentName || cleanId).slice(0, 60),
    current: fresh,
    ...(prev && graceMs > 0
      ? {
          previous: prev.current,
          previousExpiresAt: new Date(nowMs + graceMs).toISOString(),
        }
      : {}),
    rotatedAt: nowIso,
  };
  const records = prev
    ? existing.map((item) => (item.agentId === cleanId ? nextRecord : item))
    : [...existing, nextRecord];
  await mkdir(dataRoot, { recursive: true, mode: 0o700 });
  await writeFile(filePath, `${JSON.stringify({ tokens: records }, null, 2)}\n`, { mode: 0o600 });
  cachedAgentTokens.delete(filePath);
  return { record: nextRecord, records };
}

export function listAllKnownTokensSync(dataRoot: string, fallbackEnvToken?: string): string[] {
  const values = new Set<string>();
  const globalToken = readDynamicMcpToken(dataRoot, fallbackEnvToken);
  if (globalToken) values.add(globalToken);
  for (const record of readAgentTokensSync(dataRoot)) {
    values.add(record.current);
    if (record.previous) values.add(record.previous);
  }
  return [...values];
}

export function readDynamicMcpToken(
  dataRoot: string,
  fallbackEnvToken?: string,
): string | undefined {
  const tokenPath = process.env.NOD_MCP_TOKEN_FILE?.trim() || join(dataRoot, 'mcp-token');
  try {
    const info = statSync(tokenPath);
    const cached = cachedMcpTokens.get(tokenPath);
    if (cached && cached.mtimeMs === info.mtimeMs) return cached.value ?? fallbackEnvToken;
    const raw = readFileSync(tokenPath, 'utf8').trim();
    const valid = mcpTokenPattern.test(raw) ? raw : undefined;
    cachedMcpTokens.set(tokenPath, { mtimeMs: info.mtimeMs, value: valid });
    return valid ?? fallbackEnvToken;
  } catch {
    cachedMcpTokens.delete(tokenPath);
    if (fallbackEnvToken !== undefined) return fallbackEnvToken;
    const envRaw = process.env.NOD_MCP_TOKEN?.trim();
    return envRaw && mcpTokenPattern.test(envRaw) ? envRaw : undefined;
  }
}

export function readSavedPublicHost(dataRoot: string): string | undefined {
  const filePath = join(dataRoot, 'mcp-public-url.json');
  try {
    const info = statSync(filePath);
    const cached = cachedPublicHosts.get(filePath);
    if (cached && cached.mtimeMs === info.mtimeMs) return cached.value;
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as { publicUrl?: unknown };
    let hostValue: string | undefined;
    if (typeof parsed.publicUrl === 'string' && parsed.publicUrl.trim()) {
      try {
        hostValue = new URL(parsed.publicUrl.trim()).host;
      } catch {}
    }
    cachedPublicHosts.set(filePath, { mtimeMs: info.mtimeMs, value: hostValue });
    return hostValue;
  } catch {
    cachedPublicHosts.delete(filePath);
    return undefined;
  }
}

async function localKey(dataRoot: string, name: 'access-key' | 'trace-key') {
  const path = join(dataRoot, name);
  if (!token.test(await readFile(path, 'utf8').catch(() => ''))) {
    await mkdir(dataRoot, { recursive: true, mode: 0o700 });
    const draft = `${path}.${randomUUID()}`;
    await writeFile(draft, randomBytes(32).toString('base64url'), { flag: 'wx', mode: 0o600 });
    await link(draft, path)
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST') throw error;
      })
      .finally(() => rm(draft, { force: true }));
  }
  const info = await lstat(path);
  const key = info.isFile() ? await readFile(path, 'utf8') : '';
  if (!token.test(key)) throw new Error(`Delete ${path} and restart Nod.`);
  if (info.mode & 0o077) await chmod(path, 0o600);
  return key;
}

export const accessKey = (dataRoot: string) => localKey(dataRoot, 'access-key');
export const traceKey = (dataRoot: string) => localKey(dataRoot, 'trace-key');

export const accessCookie = (port: number) => `nod-access-${port}`;

export function registerLocalAccess(
  app: FastifyInstance,
  port: number,
  access: {
    key: string;
    dataRoot?: string;
    desktop?: boolean;
    origin?: string;
    bearer?: boolean;
    mcpToken?: string | (() => string | undefined);
    extraAgentHost?: () => string | undefined;
  },
) {
  const desktop = access.desktop === true;
  const origin = access.origin ? new URL(access.origin) : undefined;
  const loopbackOrigin =
    !desktop &&
    origin?.protocol === 'http:' &&
    ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname);
  const hosts = new Set(
    desktop
      ? [`127.0.0.1:${port}`]
      : loopbackOrigin
        ? ['localhost', '127.0.0.1', '[::1]'].map((name) => {
            const url = new URL(origin.origin);
            url.hostname = name;
            return url.host;
          })
        : origin
          ? [origin.host]
          : ['localhost', '127.0.0.1', '[::1]'].map(
              (name) => new URL(`http://${name}:${port}`).host,
            ),
  );
  const expected = Buffer.from(access.key);
  const currentMcpBuffer = () => {
    const raw = typeof access.mcpToken === 'function' ? access.mcpToken() : access.mcpToken;
    const trimmed = raw?.trim();
    return trimmed ? Buffer.from(trimmed) : undefined;
  };
  const cookie = accessCookie(port);
  const matchesBuffer = (value: unknown, target: Buffer) => {
    const actual = typeof value === 'string' ? Buffer.from(value) : undefined;
    return !!actual && actual.length === target.length && timingSafeEqual(actual, target);
  };
  const matches = (value: unknown) => matchesBuffer(value, expected);
  upgradeAuthorizers.set(app, (request, kind) => {
    const requestHost = String(request.headers.host ?? '');
    const extraHost = access.extraAgentHost?.();
    const isExtraHost = Boolean(extraHost && requestHost.toLowerCase() === extraHost.toLowerCase());
    if (kind === 'owner' && !hosts.has(requestHost)) return { ok: false, owner: false };
    if (kind === 'agent' && !hosts.has(requestHost) && !isExtraHost)
      return { ok: false, owner: false };
    if (request.headers.origin) {
      let requested: URL;
      try {
        requested = new URL(request.headers.origin);
      } catch {
        return { ok: false, owner: false };
      }
      const allowedExtraOrigin =
        kind === 'agent' &&
        isExtraHost &&
        requested.protocol === 'https:' &&
        requested.host.toLowerCase() === extraHost?.toLowerCase();
      if (
        !allowedExtraOrigin &&
        ((origin && !loopbackOrigin
          ? request.headers.origin !== origin.origin
          : requested.protocol !== 'http:' ||
            request.headers.origin !== requested.origin ||
            !hosts.has(requested.host)) ||
          (desktop && request.headers.origin !== `http://127.0.0.1:${port}`))
      )
        return { ok: false, owner: false };
    }
    const authHeader =
      typeof request.headers.authorization === 'string'
        ? /^Bearer ([^\s]+)$/i.exec(request.headers.authorization)?.[1]
        : undefined;
    const desktopHeader =
      typeof request.headers['x-nod-desktop-token'] === 'string'
        ? request.headers['x-nod-desktop-token']
        : undefined;
    const cookieVal = request.headers.cookie
      ?.split(';')
      .map((part) => part.trim())
      .find((part) => part.startsWith(`${cookie}=`))
      ?.slice(cookie.length + 1);
    if (kind === 'owner') {
      const tokenCandidate = desktop ? desktopHeader : (authHeader ?? cookieVal ?? desktopHeader);
      if (matches(tokenCandidate)) return { ok: true, owner: true };
      return { ok: false, owner: false };
    }
    const expectedMcp = currentMcpBuffer();
    const candidate = authHeader ?? (desktop ? desktopHeader : undefined);
    if (typeof candidate === 'string' && access.dataRoot) {
      const matchedAgent = matchAgentTokenSync(access.dataRoot, candidate);
      if (matchedAgent) {
        authenticatedAgents.set(request, matchedAgent);
        return {
          ok: true,
          owner: false,
          agentId: matchedAgent.agentId,
          agentName: matchedAgent.agentName,
        };
      }
    }
    if (expectedMcp && matchesBuffer(candidate, expectedMcp)) return { ok: true, owner: true };
    if (matches(candidate)) return { ok: true, owner: true };
    return { ok: false, owner: false };
  });
  const bearerToken = (request: FastifyRequest) =>
    typeof request.headers.authorization === 'string'
      ? /^Bearer ([^\s]+)$/i.exec(request.headers.authorization)?.[1]
      : undefined;
  const isInstinctPath = (path: string) =>
    path === '/api/instinct' || path.startsWith('/api/instinct/');
  const isLegacyAgentPath = (path: string) =>
    path === '/api/agent' || path.startsWith('/api/agent/');
  const isAgentApiPath = (path: string) => isLegacyAgentPath(path) || isInstinctPath(path);
  const pathToken = (path: string) => {
    const match = /^\/api\/instinct\/([A-Za-z0-9_-]{32,})(?:\/|$)/.exec(path);
    return match?.[1];
  };
  const presented = (request: FastifyRequest, path: string, expectedMcp: Buffer | undefined) =>
    desktop
      ? path === '/api/mcp' || isAgentApiPath(path)
        ? (bearerToken(request) ?? request.headers['x-nod-desktop-token'])
        : request.headers['x-nod-desktop-token']
      : (access.bearer || path === '/api/mcp' || isAgentApiPath(path)) &&
          request.headers.authorization !== undefined
        ? bearerToken(request)
        : expectedMcp !== undefined && request.headers.authorization !== undefined
          ? bearerToken(request)
          : request.headers.cookie
              ?.split(';')
              .map((part) => part.trim())
              .find((part) => part.startsWith(`${cookie}=`))
              ?.slice(cookie.length + 1);
  const authorized = (request: FastifyRequest, path: string) => {
    const expectedMcp = currentMcpBuffer();
    const tokenValue = presented(request, path, expectedMcp);
    if (path === '/api/mcp' || isAgentApiPath(path)) {
      if (typeof tokenValue === 'string' && access.dataRoot) {
        const matchedAgent = matchAgentTokenSync(access.dataRoot, tokenValue);
        if (matchedAgent) {
          authenticatedAgents.set(request.raw, matchedAgent);
          return true;
        }
      }
      if (expectedMcp && matchesBuffer(tokenValue, expectedMcp)) return true;
    }
    return matches(tokenValue);
  };
  const pages = new Set([
    '/',
    '/tasks',
    '/memory',
    '/usage',
    '/vault',
    '/artifacts',
    '/trust',
    '/apps',
    '/onboarding',
    '/connected.html',
    '/channels',
    '/settings',
    '/settings/models',
    '/settings/mcp',
    '/settings/apps',
    '/settings/memory',
    '/settings/skills',
    '/browser',
    '/privacy',
    '/privacy/',
  ]);
  app.addHook('onRequest', async (request, reply) => {
    reply
      .header('X-Content-Type-Options', 'nosniff')
      .header('Referrer-Policy', 'no-referrer')
      .header('Cache-Control', 'no-store')
      .header('Content-Security-Policy', "frame-ancestors 'none'");
    const path = request.url.split('?')[0];
    const requestHost = request.headers.host || '';
    const extraHost = access.extraAgentHost?.();
    const isExtraHost = Boolean(extraHost && requestHost.toLowerCase() === extraHost.toLowerCase());
    if (isExtraHost && request.method === 'GET' && (path === '/' || path === '/healthz')) {
      return reply.code(200).send({
        ok: true,
        service: 'nod-mcp',
      });
    }
    const allowedExtraPath = path === '/api/mcp' || path === '/health' || isAgentApiPath(path);
    if (!hosts.has(requestHost) && !(isExtraHost && allowedExtraPath))
      return reply.code(403).send({
        ok: false,
        error: 'unauthorized',
        message: 'This host is not permitted.',
      });
    if (
      !desktop &&
      request.method === 'POST' &&
      ['/api/webhooks/composio', '/api/webhooks/telegram', '/api/webhooks/whatsapp'].includes(path)
    )
      return;
    if (!desktop && request.method === 'GET' && path === '/api/webhooks/whatsapp') return;
    if (request.headers.origin) {
      let requested: URL;
      try {
        requested = new URL(request.headers.origin);
      } catch {
        return reply.code(403).send({ error: 'Invalid origin.' });
      }
      const allowedExtraOrigin =
        isExtraHost &&
        allowedExtraPath &&
        requested.protocol === 'https:' &&
        requested.host.toLowerCase() === extraHost?.toLowerCase();
      if (
        !allowedExtraOrigin &&
        ((origin && !loopbackOrigin
          ? request.headers.origin !== origin.origin
          : requested.protocol !== 'http:' ||
            request.headers.origin !== requested.origin ||
            !hosts.has(requested.host)) ||
          (desktop && request.headers.origin !== `http://127.0.0.1:${port}`))
      )
        return reply.code(403).send({ error: 'This origin is not permitted.' });
    }
    const pageNavigation =
      request.method === 'GET' &&
      (pages.has(path) || /^\/payments\/[A-Za-z0-9_-]+\/?$/.test(path)) &&
      request.headers['sec-fetch-mode'] === 'navigate' &&
      request.headers['sec-fetch-dest'] === 'document';
    const state = new URLSearchParams(request.url.split('?')[1]).getAll('state');
    const appCallback =
      request.method === 'GET' &&
      ['/api/apps/callback', '/api/models/oauth/callback'].includes(path) &&
      state.length === 1 &&
      token.test(state[0]);
    const connectionBridge =
      !desktop &&
      ['GET', 'POST'].includes(request.method) &&
      /^\/api\/apps\/connect\/[A-Za-z0-9_-]{43}$/.test(request.url);
    if (isInstinctPath(path) && pathToken(path) !== undefined) {
      return reply.code(401).send({
        ok: false,
        error: 'token_in_path_deprecated',
        message:
          'Token authentication in the URL path (/api/instinct/{token}/*) has been removed. Send Authorization: Bearer <token> to /api/instinct/* instead.',
      });
    }
    const open =
      appCallback ||
      connectionBridge ||
      (request.method === 'GET' && (path === '/health' || path === '/api/instinct/health')) ||
      (!desktop &&
        ((request.method === 'POST' && path === '/api/access') ||
          (request.method === 'GET' && path === '/api/privacy')));
    if (
      !open &&
      (path === '/api' ||
        path.startsWith('/api/') ||
        request.routeOptions.url?.startsWith('/api/')) &&
      !authorized(request, path)
    ) {
      if (path === '/api/mcp' || isAgentApiPath(path)) {
        return reply.code(401).send({
          ok: false,
          error: 'unauthorized',
          message: 'Provide a valid Authorization: Bearer token.',
        });
      }
      return reply.code(401).send({
        error: desktop
          ? 'Open Nod in the desktop app.'
          : access.bearer
            ? 'Enter your server authentication token.'
            : 'Open Nod from the link in your terminal.',
      });
    }
    if (isAgentApiPath(path)) {
      const dest = request.headers['sec-fetch-dest'];
      if (typeof dest === 'string' && dest !== '' && dest !== 'empty' && dest !== 'document')
        return reply.code(403).send({
          ok: false,
          error: 'unauthorized',
          message: 'Embedded resource requests are not permitted.',
        });
    }
    if (
      request.headers['sec-fetch-site'] === 'cross-site' &&
      !appCallback &&
      !pageNavigation &&
      !(
        connectionBridge &&
        request.method === 'GET' &&
        request.headers['sec-fetch-mode'] === 'navigate' &&
        request.headers['sec-fetch-dest'] === 'document'
      )
    )
      return reply.code(403).send({ error: 'Cross-site requests are not permitted.' });
  });
  if (!desktop)
    app.post('/api/access', { bodyLimit: 4096 }, async (request, reply) => {
      if (!matches((request.body as { key?: unknown } | undefined)?.key))
        return reply.code(401).send({ error: 'This link is no longer valid.' });
      return reply
        .header(
          'Set-Cookie',
          `${cookie}=${access.key}; Path=/; HttpOnly; SameSite=Strict; Max-Age=34560000${origin?.protocol === 'https:' ? '; Secure' : ''}`,
        )
        .code(204)
        .send();
    });
}
