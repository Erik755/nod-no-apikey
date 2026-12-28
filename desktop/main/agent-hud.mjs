import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { join } from 'node:path';
import { BrowserWindow, ipcMain, screen, systemPreferences } from 'electron';

const wsMagicGuid = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function encodeClientWsFrame(opcode, payloadBuf) {
  const len = payloadBuf.length;
  const mask = randomBytes(4);
  let header;
  if (len < 126) {
    header = Buffer.alloc(6);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | len;
    mask.copy(header, 2);
  } else if (len < 65536) {
    header = Buffer.alloc(8);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
    mask.copy(header, 4);
  } else {
    header = Buffer.alloc(14);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
    mask.copy(header, 10);
  }
  const masked = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i += 1) {
    masked[i] = payloadBuf[i] ^ mask[i & 3];
  }
  return Buffer.concat([header, masked]);
}

const collapsedSize = { width: 278, height: 44 };
const previewSize = { width: 328, height: 172 };
const expandedSize = { width: 312, height: 410 };
const chatSize = { width: 344, height: 452 };

function ensureMacAppRunningHidden(appName) {
  if (process.platform !== 'darwin') return Promise.resolve();
  return new Promise((resolveDone) => {
    execFile('/usr/bin/pgrep', ['-x', appName], { timeout: 3000 }, (err) => {
      if (!err) return resolveDone();
      execFile('/usr/bin/open', ['-gj', '-a', appName], { timeout: 8000 }, () => {
        setTimeout(resolveDone, 450);
      });
    });
  });
}

const connectMailScript = [
  'on run argv',
  '  set targetAddr to item 1 of argv',
  '  set msgSubject to item 2 of argv',
  '  set msgBody to item 3 of argv',
  '  tell application "Mail"',
  '    set newMsg to make new outgoing message with properties {subject:msgSubject, content:msgBody & return & return, visible:false}',
  '    tell newMsg',
  '      make new to recipient at end of to recipients with properties {address:targetAddr}',
  '      send',
  '    end tell',
  '  end tell',
  'end run',
].join('\n');

const connectMessagesScript = [
  'on run argv',
  '  set targetBuddy to item 1 of argv',
  '  set msgText to item 2 of argv',
  '  tell application "Messages"',
  '    set sentMsg to false',
  '    try',
  '      repeat with c in chats',
  '        try',
  '          set cid to id of c',
  '          if cid ends with (";-;" & targetBuddy) then',
  '            send msgText to c',
  '            set sentMsg to true',
  '            exit repeat',
  '          end if',
  '        end try',
  '      end repeat',
  '    end try',
  '    if not sentMsg then',
  '      set imsgAcc to missing value',
  '      set smsAcc to missing value',
  '      set rcsAcc to missing value',
  '      repeat with a in accounts',
  '        try',
  '          set srvType to service type of a',
  '          if srvType is iMessage and imsgAcc is missing value then',
  '            set imsgAcc to a',
  '          else if srvType is SMS and smsAcc is missing value then',
  '            set smsAcc to a',
  '          else if srvType is RCS and rcsAcc is missing value then',
  '            set rcsAcc to a',
  '          end if',
  '        end try',
  '      end repeat',
  '      set targetAccount to imsgAcc',
  '      if targetAccount is missing value then set targetAccount to smsAcc',
  '      if targetAccount is missing value then set targetAccount to rcsAcc',
  '      if targetAccount is missing value then error "No iMessage, SMS, or RCS account available"',
  '      send msgText to participant targetBuddy of targetAccount',
  '    end if',
  '  end tell',
  'end run',
].join('\n');

function slugId(name) {
  const base = String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  return base || `agent-${Date.now().toString(36)}`;
}

function inferNameFromRecipient(recipient) {
  const clean = String(recipient || '').trim();
  if (!clean) return 'Agente MCP';
  const at = clean.indexOf('@');
  if (at > 0) {
    const domain = clean.slice(at + 1).toLowerCase();
    if (domain.includes('instinct')) return 'Instinct';
    const parts = domain.split('.').filter((part) => part && part !== 'mail' && part !== 'com');
    const host = parts[0] || clean.slice(0, at);
    return host.charAt(0).toUpperCase() + host.slice(1);
  }
  return 'Agente MCP';
}

function inferChannel(recipient, explicit) {
  if (explicit === 'email' || explicit === 'imessage' || explicit === 'both') return explicit;
  return String(recipient || '').includes('@') ? 'email' : 'imessage';
}

export function createAgentHud({
  desktopRoot,
  profileRoot,
  getPublicEndpoint,
  engineRequest,
  getEngineWsInfo,
  onVisibilityChange,
  isMainWindowFocused,
  permissionsChecker,
}) {
  const controllerPath = join(profileRoot, 'mcp-controller.json');
  const relayPath = join(profileRoot, 'mcp-relay.json');
  const relayStatusPath = join(profileRoot, 'mcp-relay-status.json');
  const posPath = join(profileRoot, 'agent-hud-pos.json');

  let win;
  let expanded = false;
  let hudMode = 'collapsed';
  let hudFocused = false;
  let userHidden = false;
  let startupPicker = false;
  let waitingForAgent = false;
  let pollTimer;
  let lastRaw = '';
  let lastMessagesKey = '';
  let ipcRegistered = false;
  let disposed = false;
  let spaceSubId;
  let hudWsSocket = null;
  let hudWsOpen = false;
  let hudWsConnecting = false;
  let hudWsReconnectTimer;
  let hudWsHeartbeatTimer;
  let hudWsReconnectAttempt = 0;
  let hudWsLastTrafficMs = 0;
  let announcedApprovalIds = new Set();
  let announcedMessageIds = new Set();
  let approvalsInitialized = false;
  let announcementReturnHidden = false;
  let previousFrontmostApp = null;

  function captureFrontmostApp() {
    if (process.platform !== 'darwin') return;
    const script =
      'ObjC.import("AppKit"); const app = $.NSWorkspace.sharedWorkspace.frontmostApplication; if (app && app.processIdentifier !== ' +
      process.pid +
      ') { String(app.processIdentifier) + "|" + ObjC.unwrap(app.bundleIdentifier || ""); } else { ""; }';
    execFile('/usr/bin/osascript', ['-l', 'JavaScript', '-e', script], { timeout: 1500 }, (err, out) => {
      if (err) return;
      const raw = String(out || '').trim();
      if (!raw) return;
      const sep = raw.indexOf('|');
      const pid = Number(sep >= 0 ? raw.slice(0, sep) : raw);
      const bundleId = sep >= 0 ? raw.slice(sep + 1).trim() : '';
      if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) {
        previousFrontmostApp = { pid, bundleId };
      }
    });
  }

  function restoreFrontmostApp() {
    if (process.platform !== 'darwin' || !previousFrontmostApp) return;
    const target = previousFrontmostApp;
    previousFrontmostApp = null;
    const script =
      'ObjC.import("AppKit"); const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(' +
      target.pid +
      '); if (app && !app.terminated) { app.activateWithOptions(3); "ok"; } else { ""; }';
    execFile('/usr/bin/osascript', ['-l', 'JavaScript', '-e', script], { timeout: 1500 }, () => {});
  }

  function cleanRecipient(value) {
    return String(value || '')
      .replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
      .trim()
      .slice(0, 160);
  }

  async function readRelay() {
    try {
      const parsed = JSON.parse(await readFile(relayPath, 'utf8'));
      const legacy = cleanRecipient(parsed?.recipient);
      const hasSplit =
        typeof parsed?.emailRecipient === 'string' || typeof parsed?.imessageRecipient === 'string';
      const emailRecipient =
        typeof parsed?.emailRecipient === 'string'
          ? cleanRecipient(parsed.emailRecipient)
          : !hasSplit && legacy.includes('@')
            ? legacy
            : '';
      const imessageRecipient =
        typeof parsed?.imessageRecipient === 'string'
          ? cleanRecipient(parsed.imessageRecipient)
          : !hasSplit && legacy && !legacy.includes('@')
            ? legacy
            : '';
      const channel = inferChannel(legacy || emailRecipient, parsed?.channel);
      return {
        enabled: parsed?.enabled === true,
        channel,
        recipient: channel === 'email' ? emailRecipient : imessageRecipient,
        emailRecipient,
        imessageRecipient,
      };
    } catch {
      return {
        enabled: false,
        channel: 'email',
        recipient: '',
        emailRecipient: '',
        imessageRecipient: '',
      };
    }
  }

  function cleanImessageHandle(value) {
    const clean = cleanRecipient(value);
    if (!clean || clean.includes('@')) return clean;
    const compact = clean.replace(/[\s().-]+/g, '');
    return compact || clean;
  }

  async function writeRelay(next) {
    const current = await readRelay();
    const keepUserChannel =
      next?.preserveChannel &&
      (current.channel === 'both' ||
        (current.channel === 'imessage' && Boolean(current.imessageRecipient)));
    const channel = keepUserChannel
      ? current.channel
      : inferChannel(next?.recipient || current.recipient, next?.channel ?? current.channel);
    const emailRecipient =
      next?.emailRecipient !== undefined
        ? cleanRecipient(next.emailRecipient)
        : next?.recipient !== undefined && (next?.channel ?? channel) === 'email'
          ? cleanRecipient(next.recipient)
          : current.emailRecipient;
    const imessageRecipient =
      next?.imessageRecipient !== undefined
        ? cleanImessageHandle(next.imessageRecipient)
        : next?.recipient !== undefined && (next?.channel ?? channel) === 'imessage'
          ? cleanImessageHandle(next.recipient)
          : cleanImessageHandle(current.imessageRecipient);
    const payload = {
      enabled: next?.enabled !== undefined ? Boolean(next.enabled) : current.enabled,
      channel,
      recipient:
        channel === 'imessage'
          ? imessageRecipient
          : channel === 'email'
            ? emailRecipient
            : emailRecipient || imessageRecipient,
      emailRecipient,
      imessageRecipient,
    };
    await writeFile(relayPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 }).catch(
      () => {},
    );
  }

  async function readControllerState() {
    try {
      const raw = await readFile(controllerPath, 'utf8');
      const parsed = JSON.parse(raw);
      const profiles = Array.isArray(parsed?.profiles)
        ? parsed.profiles
            .filter((item) => item && typeof item.id === 'string' && typeof item.name === 'string')
            .map((item) => ({
              id: item.id,
              name: item.name.trim(),
              channel: inferChannel(item.recipient, item.channel),
              recipient: typeof item.recipient === 'string' ? item.recipient.trim() : '',
              ...(typeof item.verifiedAt === 'string' ? { verifiedAt: item.verifiedAt } : {}),
            }))
        : [];
      const history = Array.isArray(parsed?.history) ? parsed.history.slice(-50) : [];
      return {
        connected: parsed?.connected === true,
        activeId: typeof parsed?.activeId === 'string' ? parsed.activeId : null,
        activeName: typeof parsed?.activeName === 'string' ? parsed.activeName : null,
        source: typeof parsed?.source === 'string' ? parsed.source : 'external_mcp',
        updatedAt:
          typeof parsed?.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
        lastSeenAt: typeof parsed?.lastSeenAt === 'string' ? parsed.lastSeenAt : undefined,
        profiles,
        history,
      };
    } catch {
      const relay = await readRelay();
      const now = new Date().toISOString();
      const initialProfiles = [];
      if (relay.recipient) {
        const inferred = inferNameFromRecipient(relay.recipient);
        initialProfiles.push({
          id: slugId(inferred),
          name: inferred,
          channel: relay.channel,
          recipient: relay.recipient,
        });
      }
      const first = initialProfiles[0] ?? null;
      const initial = {
        connected: true,
        activeId: first ? first.id : 'mcp-agent',
        activeName: first ? first.name : 'Agente MCP',
        source: 'external_mcp',
        updatedAt: now,
        profiles: initialProfiles,
      };
      await writeControllerState(initial);
      return initial;
    }
  }

  async function writeControllerState(state) {
    const raw = `${JSON.stringify(state, null, 2)}\n`;
    lastRaw = raw;
    await writeFile(controllerPath, raw, { mode: 0o600 });
  }

  async function sendConnectedNotification(profile) {
    if (process.platform !== 'darwin' || !profile.recipient) return false;
    const endpoint = (await getPublicEndpoint?.()) || '';
    const origin = endpoint ? endpoint.replace(/\/api\/mcp\/?$/, '') : '';
    const base = origin ? `${origin}/api/instinct` : '';
    const nowIso = new Date().toISOString();
    const body = [
      'Origen: nod_app',
      'Evento: agente_conectado',
      `Agente: ${profile.name}`,
      `Hora: ${nowIso}`,
      ...(base ? [`URL base: ${base}`] : []),
      'Estado: conectado y activo manejando el equipo (usar Authorization: Bearer)',
    ].join('\n');
    const targetAddr =
      profile.channel === 'email'
        ? cleanRecipient(profile.recipient)
        : cleanImessageHandle(profile.recipient);
    const args =
      profile.channel === 'email'
        ? ['-e', connectMailScript, '--', targetAddr, `[Nod] Conectado: ${profile.name}`, body]
        : ['-e', connectMessagesScript, '--', targetAddr, body];
    await ensureMacAppRunningHidden(profile.channel === 'email' ? 'Mail' : 'Messages');
    return await new Promise((resolveDone) => {
      execFile('/usr/bin/osascript', args, { timeout: 20_000, maxBuffer: 256 * 1024 }, (error) => {
        const safeError = error
          ? String(error.message || 'Agent notification failed.').replace(
              /\/api\/instinct\/[^\s]+/g,
              '/api/instinct/[redacted]',
            )
          : undefined;
        void writeFile(
          relayStatusPath,
          `${JSON.stringify(
            {
              ok: !error,
              at: nowIso,
              channel: profile.channel,
              recipient: profile.recipient,
              event: 'agent_connected',
              agent: profile.name,
              ...(safeError ? { error: safeError } : {}),
            },
            null,
            2,
          )}\n`,
          { mode: 0o600 },
        ).catch(() => {});
        resolveDone(!error);
      });
    });
  }

  async function sendStandbyNotification(profile, reason = 'pausa') {
    if (process.platform !== 'darwin' || !profile?.recipient) return false;
    const nowIso = new Date().toISOString();
    const evento = reason === 'nod_cerrado' ? 'nod_cerrado' : 'pausa';
    const subject =
      evento === 'nod_cerrado'
        ? `[Nod] Nod cerrado (${profile.name} en pausa)`
        : `[Nod] En pausa: ${profile.name}`;
    const body = [
      'Origen: nod_app',
      `Evento: ${evento}`,
      `Agente: ${profile.name}`,
      `Hora: ${nowIso}`,
      'Estado: en pausa (deja de vigilar Nod y sigue funcionando normal hasta nuevo aviso)',
    ].join('\n');
    const targetAddr =
      profile.channel === 'email'
        ? cleanRecipient(profile.recipient)
        : cleanImessageHandle(profile.recipient);
    const args =
      profile.channel === 'email'
        ? ['-e', connectMailScript, '--', targetAddr, subject, body]
        : ['-e', connectMessagesScript, '--', targetAddr, body];
    await ensureMacAppRunningHidden(profile.channel === 'email' ? 'Mail' : 'Messages');
    return await new Promise((resolveDone) => {
      execFile('/usr/bin/osascript', args, { timeout: 12_000, maxBuffer: 256 * 1024 }, (error) => {
        resolveDone(!error);
      });
    });
  }

  async function pushState(extra = {}) {
    if (!win || win.isDestroyed()) return;
    const state = await readControllerState();
    win.webContents.send('nod:hud:state', { ...state, ...extra });
  }

  async function fetchRecentMessages() {
    if (typeof engineRequest !== 'function') return [];
    try {
      const response = await engineRequest('/api/state', {
        signal: AbortSignal.timeout(4000),
      });
      if (!response.ok) return [];
      const data = await response.json();
      const raw = Array.isArray(data?.messages) ? data.messages : [];
      return raw
        .filter(
          (item) => item && (item.role === 'user' || item.role === 'assistant') && !item.hidden,
        )
        .slice(-16)
        .map((item) => ({
          id: String(item.id || ''),
          role: item.role,
          text: String(item.text || '').trim(),
          attachments: Array.isArray(item.attachments)
            ? item.attachments
                .filter((a) => a && typeof a.id === 'string')
                .map((a) => ({
                  id: String(a.id),
                  name: String(a.name || 'archivo'),
                  mimeType: String(a.mimeType || 'application/octet-stream'),
                  ...(typeof a.size === 'number' ? { size: a.size } : {}),
                }))
            : [],
          createdAt: typeof item.createdAt === 'string' ? item.createdAt : '',
          reaction:
            typeof item.assistantReaction === 'string'
              ? item.assistantReaction
              : Array.isArray(item.reactions)
                ? item.reactions.find((r) => r && r.actor === 'assistant')?.reaction || null
                : null,
        }))
        .filter((item) => item.text.length > 0 || item.attachments.length > 0);
    } catch {
      return [];
    }
  }

  async function refreshAndPushMessages() {
    if (disposed || !win || win.isDestroyed()) return;
    const messages = await fetchRecentMessages();
    const key = messages
      .map((m) => `${m.id}:${m.text.length}:${m.attachments?.length ?? 0}:${m.reaction || ''}`)
      .join('|');
    if (key !== lastMessagesKey) {
      lastMessagesKey = key;
      if (!disposed && win && !win.isDestroyed()) {
        win.webContents.send('nod:hud:messages', {
          messages,
          mainFocused: Boolean(isMainWindowFocused?.()),
        });
        const latestAssistant = [...messages].reverse().find((m) => m.role === 'assistant' && m.id);
        if (
          latestAssistant &&
          !announcedMessageIds.has(latestAssistant.id) &&
          lastMessagesKey &&
          !win.isVisible()
        ) {
          announcedMessageIds.add(latestAssistant.id);
          announceInHud({});
        } else if (latestAssistant) {
          announcedMessageIds.add(latestAssistant.id);
        }
      }
    }
  }

  async function fetchPendingApprovals() {
    if (typeof engineRequest !== 'function') return [];
    try {
      const response = await engineRequest('/api/mcp/control-approvals', {
        signal: AbortSignal.timeout(4000),
      });
      if (!response.ok) return [];
      const data = await response.json();
      return Array.isArray(data?.approvals)
        ? data.approvals.filter((item) => item && item.status === 'pending' && item.id)
        : [];
    } catch {
      return [];
    }
  }

  function announceInHud(extra) {
    if (!win || win.isDestroyed()) return;
    if (!win.isVisible()) {
      announcementReturnHidden = userHidden;
      applyFloatingBehavior(win);
      if (!waitingForAgent) {
        win.showInactive();
        applyFloatingBehavior(win);
        win.moveTop();
      }
    }
    void pushState(extra);
  }

  async function refreshAndPushHudStatus() {
    if (disposed || !win || win.isDestroyed() || typeof engineRequest !== 'function') return;
    try {
      const response = await engineRequest('/api/mcp/hud-status', {
        signal: AbortSignal.timeout(4000),
      });
      if (!response.ok) return;
      const status = await response.json();
      if (!disposed && win && !win.isDestroyed()) {
        win.webContents.send('nod:hud:status', status);
      }
      if (
        Array.isArray(status?.unackedMessages) &&
        status.unackedMessages.length > 0 &&
        !win.isVisible()
      ) {
        announceInHud({});
      }
    } catch {}
  }

  async function refreshAndPushApprovals() {
    if (disposed || !win || win.isDestroyed()) return;
    const approvals = await fetchPendingApprovals();
    win.webContents.send('nod:hud:approvals', { approvals });
    const fresh = approvals.filter((item) => !announcedApprovalIds.has(item.id));
    for (const item of approvals) announcedApprovalIds.add(item.id);
    if (!approvalsInitialized) {
      approvalsInitialized = true;
      if (!fresh.length) return;
    }
    if (fresh.length && hudMode !== 'chat' && hudMode !== 'agents') {
      announceInHud({ _showApprovalPreview: fresh[fresh.length - 1] });
    }
  }

  function sendHudWs(payload) {
    if (!hudWsOpen || !hudWsSocket || hudWsSocket.destroyed) return false;
    try {
      const buf = Buffer.from(JSON.stringify(payload), 'utf8');
      hudWsSocket.write(encodeClientWsFrame(0x1, buf));
      return true;
    } catch {
      return false;
    }
  }

  function closeHudWs() {
    clearTimeout(hudWsReconnectTimer);
    hudWsReconnectTimer = undefined;
    clearInterval(hudWsHeartbeatTimer);
    hudWsHeartbeatTimer = undefined;
    hudWsOpen = false;
    hudWsConnecting = false;
    if (hudWsSocket) {
      try {
        hudWsSocket.destroy();
      } catch {}
      hudWsSocket = null;
    }
  }

  function scheduleHudWsReconnect() {
    if (disposed || hudWsReconnectTimer) return;
    const delay = Math.min(10_000, 500 * 2 ** Math.min(hudWsReconnectAttempt, 5));
    hudWsReconnectAttempt += 1;
    hudWsReconnectTimer = setTimeout(() => {
      hudWsReconnectTimer = undefined;
      ensureHudWs();
    }, delay);
  }

  function ensureHudWs() {
    if (disposed || hudWsOpen || hudWsConnecting || typeof getEngineWsInfo !== 'function') return;
    const info = getEngineWsInfo();
    if (!info?.origin) {
      scheduleHudWsReconnect();
      return;
    }
    let parsed;
    try {
      parsed = new URL('/api/chat/ws', info.origin);
    } catch {
      scheduleHudWsReconnect();
      return;
    }
    hudWsConnecting = true;
    const key = randomBytes(16).toString('base64');
    const expectedAccept = createHash('sha1').update(`${key}${wsMagicGuid}`).digest('base64');
    const reqFn = parsed.protocol === 'https:' ? httpsRequest : httpRequest;
    const req = reqFn(parsed, {
      method: 'GET',
      headers: {
        ...(info.headers || {}),
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': key,
      },
    });
    let upgraded = false;
    req.on('upgrade', (res, socket, head) => {
      upgraded = true;
      hudWsConnecting = false;
      const accept = String(res.headers['sec-websocket-accept'] || '');
      if (accept !== expectedAccept) {
        socket.destroy();
        scheduleHudWsReconnect();
        return;
      }
      hudWsSocket = socket;
      hudWsOpen = true;
      hudWsReconnectAttempt = 0;
      hudWsLastTrafficMs = Date.now();
      let buffer = head?.length ? Buffer.from(head) : Buffer.alloc(0);
      let fragChunks = [];

      const handleText = (raw) => {
        hudWsLastTrafficMs = Date.now();
        let msg;
        try {
          msg = JSON.parse(raw);
        } catch {
          return;
        }
        if (msg.type === 'pong') return;
        if (!disposed && win && !win.isDestroyed()) {
          win.webContents.send('nod:hud:stream', {
            ...msg,
            mainFocused: Boolean(isMainWindowFocused?.()),
          });
        }
        if (
          msg.type === 'stream_done' ||
          msg.type === 'stream_interrupted' ||
          msg.type === 'user_message'
        ) {
          void refreshAndPushMessages();
        }
        if (msg.type === 'approval_required') {
          void refreshAndPushApprovals();
        }
      };

      const drain = () => {
        while (buffer.length >= 2) {
          const b0 = buffer[0];
          const b1 = buffer[1];
          const fin = (b0 & 0x80) !== 0;
          const opcode = b0 & 0x0f;
          const masked = (b1 & 0x80) !== 0;
          let len = b1 & 0x7f;
          let offset = 2;
          if (len === 126) {
            if (buffer.length < 4) return;
            len = buffer.readUInt16BE(2);
            offset = 4;
          } else if (len === 127) {
            if (buffer.length < 10) return;
            const big = buffer.readBigUInt64BE(2);
            if (big > BigInt(4 * 1024 * 1024)) {
              socket.destroy();
              return;
            }
            len = Number(big);
            offset = 10;
          }
          if (masked) offset += 4;
          if (buffer.length < offset + len) return;
          const payload = Buffer.from(buffer.subarray(offset, offset + len));
          if (masked) {
            const mask = buffer.subarray(offset - 4, offset);
            for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i & 3];
          }
          buffer = buffer.subarray(offset + len);
          hudWsLastTrafficMs = Date.now();
          if (opcode === 0x8) {
            socket.destroy();
            return;
          }
          if (opcode === 0x9) {
            try {
              socket.write(encodeClientWsFrame(0xa, payload));
            } catch {}
            continue;
          }
          if (opcode === 0xa) continue;
          if (opcode === 0x1) {
            if (fin) {
              handleText(payload.toString('utf8'));
            } else {
              fragChunks = [payload];
            }
          } else if (opcode === 0x0 && fragChunks.length) {
            fragChunks.push(payload);
            if (fin) {
              const joined = Buffer.concat(fragChunks);
              fragChunks = [];
              handleText(joined.toString('utf8'));
            }
          }
        }
      };

      if (buffer.length) drain();
      socket.on('data', (chunk) => {
        buffer = buffer.length ? Buffer.concat([buffer, chunk]) : Buffer.from(chunk);
        drain();
      });
      const onClosed = () => {
        if (hudWsSocket === socket) {
          hudWsSocket = null;
          hudWsOpen = false;
        }
        clearInterval(hudWsHeartbeatTimer);
        hudWsHeartbeatTimer = undefined;
        scheduleHudWsReconnect();
      };
      socket.on('close', onClosed);
      socket.on('error', onClosed);
      clearInterval(hudWsHeartbeatTimer);
      hudWsHeartbeatTimer = setInterval(() => {
        if (!hudWsOpen || !hudWsSocket || hudWsSocket.destroyed) return;
        if (Date.now() - hudWsLastTrafficMs > 45_000) {
          hudWsSocket.destroy();
          return;
        }
        sendHudWs({ type: 'ping' });
      }, 20_000);
    });
    req.on('response', (res) => {
      res.resume();
      if (!upgraded) {
        hudWsConnecting = false;
        scheduleHudWsReconnect();
      }
    });
    req.on('error', () => {
      if (!upgraded) {
        hudWsConnecting = false;
        scheduleHudWsReconnect();
      }
    });
    req.end();
  }

  async function syncUserAttention(extra = {}) {
    const interactiveMode = hudMode === 'chat' || hudMode === 'agents';
    const effectiveHudFocused = interactiveMode && hudFocused;
    const payload = {
      hudOpen: interactiveMode,
      hudFocused: effectiveHudFocused,
      hudMode,
      window: 'floating_hud',
      ttlMs: typeof extra.typing === 'boolean' ? 2000 : 90_000,
      ...extra,
    };
    if (!interactiveMode) {
      payload.hudOpen = false;
      payload.hudFocused = false;
    }
    if (sendHudWs({ type: 'typing', ...payload })) return;
    if (typeof engineRequest !== 'function') return;
    try {
      await engineRequest('/api/mcp/typing', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(2500),
      });
    } catch {}
  }

  function applyWindowSize(nextExpanded, nextMode) {
    if (!win || win.isDestroyed()) return;
    const prevInteractive = hudMode === 'chat' || hudMode === 'agents';
    hudMode = nextMode || (nextExpanded ? 'agents' : 'collapsed');
    expanded = hudMode !== 'collapsed';
    const interactiveMode = hudMode === 'chat' || hudMode === 'agents';
    if (interactiveMode && !prevInteractive) {
      captureFrontmostApp();
    }
    if (!interactiveMode) {
      hudFocused = false;
    }
    if (typeof win.setFocusable === 'function') {
      try {
        win.setFocusable(interactiveMode);
      } catch {}
    }
    const bounds = win.getBounds();
    const target =
      hudMode === 'chat'
        ? chatSize
        : hudMode === 'agents'
          ? expandedSize
          : hudMode === 'preview'
            ? previewSize
            : collapsedSize;
    const area = screen.getDisplayMatching(bounds).workArea;
    const nextX = Math.max(area.x + 8, Math.min(bounds.x, area.x + area.width - target.width - 8));
    const nextY = Math.max(
      area.y + 8,
      Math.min(bounds.y, area.y + area.height - target.height - 8),
    );
    win.setBounds({ x: Math.round(nextX), y: Math.round(nextY), ...target }, false);
    applyFloatingBehavior(win);
    if (interactiveMode) {
      win.showInactive();
      win.moveTop();
    } else if (win.isFocused()) {
      win.blur();
      restoreFrontmostApp();
    } else if (prevInteractive) {
      restoreFrontmostApp();
    }
    void syncUserAttention();
  }

  async function savePosition() {
    if (!win || win.isDestroyed() || expanded) return;
    const { x, y } = win.getBounds();
    await writeFile(posPath, `${JSON.stringify({ x, y })}\n`, { mode: 0o600 }).catch(() => {});
  }

  async function loadInitialBounds() {
    const primary = screen.getPrimaryDisplay().workArea;
    const fallback = {
      x: Math.round(primary.x + primary.width - collapsedSize.width - 18),
      y: Math.round(primary.y + 12),
      ...collapsedSize,
    };
    try {
      const saved = JSON.parse(await readFile(posPath, 'utf8'));
      if (typeof saved?.x === 'number' && typeof saved?.y === 'number') {
        const display = screen.getDisplayNearestPoint({ x: saved.x, y: saved.y }).workArea;
        return {
          x: Math.max(
            display.x + 8,
            Math.min(Math.round(saved.x), display.x + display.width - collapsedSize.width - 8),
          ),
          y: Math.max(
            display.y + 8,
            Math.min(Math.round(saved.y), display.y + display.height - collapsedSize.height - 8),
          ),
          ...collapsedSize,
        };
      }
    } catch {}
    return fallback;
  }

  async function disconnectAll({ notify = false, reason = 'pausa' } = {}) {
    const current = await readControllerState();
    const prevProfile =
      current.connected && current.activeId
        ? current.profiles.find((item) => item.id === current.activeId)
        : undefined;
    const nowIso = new Date().toISOString();
    const history = [
      ...(Array.isArray(current.history) ? current.history.slice(-49) : []),
      {
        at: nowIso,
        event: 'disconnected',
        fromId: current.activeId ?? null,
        fromName: current.activeName ?? null,
        toId: null,
        toName: null,
        origin: reason === 'nod_cerrado' ? 'app_quit' : 'hud_pause',
      },
    ];
    const next = {
      ...current,
      connected: false,
      standby: true,
      activeId: null,
      activeName: null,
      source: 'none',
      updatedAt: nowIso,
      history,
    };
    await writeControllerState(next);
    const relay = await readRelay();
    await writeRelay({ ...relay, enabled: false });
    await pushState();
    let notified = false;
    if (notify && prevProfile?.recipient) {
      notified = await sendStandbyNotification(prevProfile, reason);
    }
    return { state: next, notified };
  }

  function assertHudSender(event) {
    if (
      !win ||
      win.isDestroyed() ||
      event.sender !== win.webContents ||
      event.senderFrame !== win.webContents.mainFrame
    ) {
      throw new Error('Unauthorized HUD IPC sender.');
    }
  }

  function registerIpc() {
    if (ipcRegistered) return;
    ipcRegistered = true;

    ipcMain.handle('nod:hud:get-state', async (event) => {
      assertHudSender(event);
      const state = await readControllerState();
      return { ...state, ...(startupPicker && !state.connected ? { _forceExpand: true } : {}) };
    });

    ipcMain.handle('nod:hud:set-expanded', (event, next) => {
      assertHudSender(event);
      if (!next) startupPicker = false;
      applyWindowSize(Boolean(next), next ? 'agents' : 'collapsed');
      return { expanded, mode: hudMode };
    });

    ipcMain.handle('nod:hud:set-mode', (event, mode) => {
      assertHudSender(event);
      const clean = mode === 'chat' || mode === 'agents' || mode === 'preview' ? mode : 'collapsed';
      if (clean === 'collapsed') startupPicker = false;
      applyWindowSize(clean !== 'collapsed', clean);
      if (clean === 'collapsed' && announcementReturnHidden) {
        announcementReturnHidden = false;
        hide({ byUser: true });
      }
      return { expanded, mode: hudMode };
    });

    ipcMain.handle('nod:hud:hide', (event) => {
      assertHudSender(event);
      hide({ byUser: true });
      return { ok: true, hidden: true };
    });

    ipcMain.handle('nod:hud:tunnel-health', async (event) => {
      assertHudSender(event);
      if (typeof engineRequest !== 'function') return { ok: false, publicOk: false };
      try {
        const res = await engineRequest('/api/mcp/tunnel-health', {
          signal: AbortSignal.timeout(5500),
        });
        if (!res.ok) return { ok: false, publicOk: false };
        return await res.json();
      } catch {
        return { ok: false, publicOk: false };
      }
    });

    ipcMain.handle('nod:hud:reconnect-tunnel', async (event) => {
      assertHudSender(event);
      if (typeof engineRequest !== 'function') return { ok: false };
      try {
        const res = await engineRequest('/api/mcp/reconnect-tunnel', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
          signal: AbortSignal.timeout(5000),
        });
        return res.ok ? await res.json() : { ok: false };
      } catch {
        return { ok: false };
      }
    });

    ipcMain.handle('nod:hud:get-messages', async (event) => {
      assertHudSender(event);
      const messages = await fetchRecentMessages();
      return { ok: true, messages };
    });

    ipcMain.handle('nod:hud:get-permissions', async (event) => {
      assertHudSender(event);
      if (!permissionsChecker) return { ok: true, needsCheck: false };
      try {
        const result = await permissionsChecker.check({ force: true });
        return { ok: true, ...result };
      } catch {
        return { ok: false, needsCheck: false };
      }
    });

    ipcMain.handle('nod:hud:open-permission', async (event, which) => {
      assertHudSender(event);
      if (!permissionsChecker) return { ok: false };
      const opened = await permissionsChecker.openSettings(which === 'screen' ? 'screen' : 'accessibility');
      return { ok: opened };
    });

    ipcMain.handle('nod:hud:get-status', async (event) => {
      assertHudSender(event);
      if (typeof engineRequest !== 'function') return { ok: false };
      try {
        const res = await engineRequest('/api/mcp/hud-status', {
          signal: AbortSignal.timeout(4000),
        });
        if (!res.ok) return { ok: false };
        return await res.json();
      } catch {
        return { ok: false };
      }
    });

    ipcMain.handle('nod:hud:get-approvals', async (event) => {
      assertHudSender(event);
      const approvals = await fetchPendingApprovals();
      return { ok: true, approvals };
    });

    ipcMain.handle('nod:hud:respond-approval', async (event, input) => {
      assertHudSender(event);
      const id = String(input?.id || '').trim();
      if (!/^[0-9a-f-]{36}$/i.test(id) || typeof engineRequest !== 'function') {
        return { ok: false, error: 'Aprobación no válida.' };
      }
      try {
        const res = await engineRequest(`/api/mcp/control-approvals/${id}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ approved: Boolean(input?.approved) }),
          signal: AbortSignal.timeout(10_000),
        });
        const data = await res.json().catch(() => ({}));
        await refreshAndPushApprovals();
        if (win && !win.isDestroyed() && win.isFocused()) win.blur();
        restoreFrontmostApp();
        return { ok: res.ok && data?.ok !== false, ...data };
      } catch (err) {
        return { ok: false, error: err?.message || 'No se pudo responder la aprobación.' };
      }
    });

    ipcMain.handle('nod:hud:send-message', async (event, input) => {
      assertHudSender(event);
      const text = typeof input === 'string' ? input.trim() : String(input?.text || '').trim();
      const attachmentIds =
        typeof input === 'object' && input && Array.isArray(input.attachmentIds)
          ? input.attachmentIds.filter((id) => typeof id === 'string' && id.trim())
          : [];
      if ((!text && !attachmentIds.length) || typeof engineRequest !== 'function') {
        return { ok: false };
      }
      try {
        await syncUserAttention({ typing: false, window: 'floating_hud' });
        const res = await engineRequest('/api/messages', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-nod-message-origin': 'floating_hud',
          },
          body: JSON.stringify({
            text,
            ...(attachmentIds.length ? { attachmentIds } : {}),
          }),
          signal: AbortSignal.timeout(10_000),
        });
        const messages = await fetchRecentMessages();
        if (res.ok) {
          if (win && !win.isDestroyed() && win.isFocused()) win.blur();
          restoreFrontmostApp();
        }
        return { ok: res.ok, messages };
      } catch (err) {
        return { ok: false, error: err?.message || 'No se pudo enviar.' };
      }
    });

    ipcMain.handle('nod:hud:upload-file', async (event, input) => {
      assertHudSender(event);
      if (typeof engineRequest !== 'function') return { ok: false, error: 'Motor no disponible.' };
      try {
        const name = String(input?.name || 'archivo').slice(0, 140);
        const mimeType = String(input?.mimeType || 'application/octet-stream').slice(0, 120);
        const b64 = String(input?.base64 || '');
        if (!b64) return { ok: false, error: 'Archivo vacío.' };
        const bytes = Buffer.from(b64, 'base64');
        const form = new FormData();
        form.append('file', new Blob([bytes], { type: mimeType }), name);
        const res = await engineRequest('/api/artifacts', {
          method: 'POST',
          body: form,
          signal: AbortSignal.timeout(20_000),
        });
        if (!res.ok) return { ok: false, error: 'No se pudo subir el archivo.' };
        const artifact = await res.json();
        return { ok: true, artifact };
      } catch (err) {
        return { ok: false, error: err?.message || 'Error al subir archivo.' };
      }
    });

    ipcMain.handle('nod:hud:send-audio', async (event, input) => {
      assertHudSender(event);
      if (typeof engineRequest !== 'function') return { ok: false, error: 'Motor no disponible.' };
      try {
        const name = String(input?.name || 'nota-de-voz.webm').slice(0, 140);
        const mimeType = String(input?.mimeType || 'audio/webm').slice(0, 120);
        const b64 = String(input?.base64 || '');
        const text = String(input?.text || '').trim();
        if (!b64) return { ok: false, error: 'Audio vacío.' };
        await syncUserAttention({ typing: false, window: 'floating_hud' });
        const bytes = Buffer.from(b64, 'base64');
        const form = new FormData();
        form.append('audio', new Blob([bytes], { type: mimeType }), name);
        if (text) form.append('text', text);
        const res = await engineRequest('/api/messages/audio', {
          method: 'POST',
          headers: { 'x-nod-message-origin': 'floating_hud' },
          body: form,
          signal: AbortSignal.timeout(20_000),
        });
        const messages = await fetchRecentMessages();
        if (res.ok) {
          if (win && !win.isDestroyed() && win.isFocused()) win.blur();
          restoreFrontmostApp();
        }
        return { ok: res.ok, messages };
      } catch (err) {
        return { ok: false, error: err?.message || 'Error al enviar audio.' };
      }
    });

    ipcMain.handle('nod:hud:attachment-data', async (event, id) => {
      assertHudSender(event);
      const cleanId = String(id || '').trim();
      if (!/^[0-9a-f-]{36}$/i.test(cleanId) || typeof engineRequest !== 'function') {
        return { ok: false };
      }
      try {
        const res = await engineRequest(`/api/artifacts/${cleanId}`, {
          signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) return { ok: false };
        const mimeType = (res.headers.get('content-type') || 'application/octet-stream').split(
          ';',
        )[0];
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length > 6 * 1024 * 1024) return { ok: false };
        return { ok: true, mimeType, dataUrl: `data:${mimeType};base64,${buf.toString('base64')}` };
      } catch {
        return { ok: false };
      }
    });

    ipcMain.handle('nod:hud:typing', async (event, typing) => {
      assertHudSender(event);
      try {
        await syncUserAttention({
          typing: Boolean(typing),
          window: 'floating_hud',
          ttlMs: 2000,
        });
        return { ok: true };
      } catch {
        return { ok: false };
      }
    });

    ipcMain.handle('nod:hud:disconnect', async (event) => {
      assertHudSender(event);
      startupPicker = false;
      const { state, notified } = await disconnectAll({ notify: true, reason: 'pausa' });
      return { ok: true, notified, state };
    });

    ipcMain.handle('nod:hud:connect', async (event, profileId) => {
      assertHudSender(event);
      const current = await readControllerState();
      const profile = current.profiles.find((item) => item.id === profileId);
      if (!profile) throw new Error('Perfil de agente no encontrado.');
      const prevProfile =
        current.connected && current.activeId && current.activeId !== profile.id
          ? current.profiles.find((item) => item.id === current.activeId)
          : undefined;
      startupPicker = false;
      const nowIso = new Date().toISOString();
      const history = [
        ...(Array.isArray(current.history) ? current.history.slice(-49) : []),
        {
          at: nowIso,
          event:
            current.connected && current.activeId && current.activeId !== profile.id
              ? 'switched'
              : 'connected',
          fromId: current.activeId ?? null,
          fromName: current.activeName ?? null,
          toId: profile.id,
          toName: profile.name,
          origin: 'hud_connect',
        },
      ];
      const next = {
        ...current,
        connected: true,
        standby: false,
        activeId: profile.id,
        activeName: profile.name,
        source: 'external_mcp',
        updatedAt: nowIso,
        lastSeenAt: nowIso,
        history,
      };
      await writeControllerState(next);
      await writeRelay({
        enabled: Boolean(profile.recipient),
        channel: profile.channel,
        recipient: profile.recipient,
        preserveChannel: true,
      });
      if (prevProfile?.recipient) {
        void sendStandbyNotification(prevProfile, 'pausa').catch(() => {});
      }
      const notified = await sendConnectedNotification(profile);
      return { ok: true, notified, state: next };
    });

    ipcMain.handle('nod:hud:add-connect', async (event, input) => {
      assertHudSender(event);
      const name = String(input?.name || '')
        .trim()
        .slice(0, 60);
      if (!name) throw new Error('Escribe un nombre para el agente.');
      const recipient = String(input?.recipient || '')
        .trim()
        .slice(0, 200);
      const channel = inferChannel(recipient, input?.channel);
      startupPicker = false;
      const current = await readControllerState();
      const existing = current.profiles.find(
        (item) => item.name.toLowerCase() === name.toLowerCase(),
      );
      const profile = existing
        ? { ...existing, name, recipient: recipient || existing.recipient, channel }
        : { id: slugId(name), name, channel, recipient };
      const prevProfile =
        current.connected && current.activeId && current.activeId !== profile.id
          ? current.profiles.find((item) => item.id === current.activeId)
          : undefined;
      const profiles = existing
        ? current.profiles.map((item) => (item.id === existing.id ? profile : item))
        : [...current.profiles, profile];
      const next = {
        ...current,
        connected: true,
        standby: false,
        activeId: profile.id,
        activeName: profile.name,
        source: 'external_mcp',
        updatedAt: new Date().toISOString(),
        profiles,
      };
      await writeControllerState(next);
      await writeRelay({
        enabled: Boolean(profile.recipient),
        channel: profile.channel,
        recipient: profile.recipient,
        preserveChannel: true,
      });
      if (prevProfile?.recipient) {
        void sendStandbyNotification(prevProfile, 'pausa').catch(() => {});
      }
      const notified = await sendConnectedNotification(profile);
      return { ok: true, notified, state: next };
    });

    ipcMain.handle('nod:hud:remove-profile', async (event, profileId) => {
      assertHudSender(event);
      const current = await readControllerState();
      const profiles = current.profiles.filter((item) => item.id !== profileId);
      const removedActive = current.activeId === profileId;
      const next = {
        ...current,
        ...(removedActive
          ? { connected: false, activeId: null, activeName: null, source: 'none' }
          : {}),
        updatedAt: new Date().toISOString(),
        profiles,
      };
      await writeControllerState(next);
      return { ok: true, state: next };
    });
  }

  function applyFloatingBehavior(target) {
    if (!target || target.isDestroyed()) return;
    target.setFullScreenable(false);
    target.setAlwaysOnTop(true, 'screen-saver', 1);
    target.setVisibleOnAllWorkspaces(true, {
      visibleOnFullScreen: true,
      skipTransformProcessType: true,
    });
  }

  function registerSpaceObserver() {
    if (process.platform !== 'darwin' || spaceSubId !== undefined) return;
    if (typeof systemPreferences?.subscribeWorkspaceNotification !== 'function') return;
    try {
      spaceSubId = systemPreferences.subscribeWorkspaceNotification(
        'NSWorkspaceActiveSpaceDidChangeNotification',
        () => {
          if (disposed || !win || win.isDestroyed()) return;
          applyFloatingBehavior(win);
          if (win.isVisible()) {
            win.showInactive();
            win.moveTop();
          }
        },
      );
    } catch {}
  }

  function isVisible() {
    return Boolean(win && !win.isDestroyed() && win.isVisible());
  }

  function isUserHidden() {
    return userHidden;
  }

  function hide({ byUser = false } = {}) {
    if (byUser) userHidden = true;
    startupPicker = false;
    hudMode = 'collapsed';
    hudFocused = false;
    expanded = false;
    if (win && !win.isDestroyed()) {
      applyWindowSize(false, 'collapsed');
      win.hide();
    }
    void syncUserAttention({
      hudOpen: false,
      hudFocused: false,
      hudMode: 'collapsed',
      typing: false,
    });
    onVisibilityChange?.();
  }

  function onMainWindowFocus() {
    if (hudMode === 'preview' && win && !win.isDestroyed()) {
      applyWindowSize(false, 'collapsed');
      void pushState({ _dismissPreview: true });
    }
  }

  async function toggle() {
    if (isVisible()) {
      hide({ byUser: true });
      return false;
    }
    await show({ force: true });
    return true;
  }

  async function show({ expandOnStart = false, force = false } = {}) {
    if (disposed) return;
    if (force) userHidden = false;
    if (userHidden && !force) return;
    registerIpc();
    registerSpaceObserver();
    const state = await readControllerState();
    waitingForAgent = !state.connected && !force;
    const shouldExpand = Boolean(expandOnStart && !state.connected && !waitingForAgent);
    if (shouldExpand) startupPicker = true;
    if (win && !win.isDestroyed()) {
      if (shouldExpand) applyWindowSize(true);
      applyFloatingBehavior(win);
      win.showInactive();
      applyFloatingBehavior(win);
      win.moveTop();
      await pushState(shouldExpand ? { _forceExpand: true } : {});
      onVisibilityChange?.();
      return;
    }
    const bounds = await loadInitialBounds();
    win = new BrowserWindow({
      ...bounds,
      show: false,
      focusable: false,
      frame: false,
      transparent: true,
      hasShadow: false,
      resizable: false,
      movable: true,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      acceptFirstMouse: true,
      ...(process.platform === 'darwin' ? { type: 'panel' } : {}),
      alwaysOnTop: true,
      webPreferences: {
        partition: 'nod-agent-hud',
        preload: join(desktopRoot, 'preload', 'agent-hud.cjs'),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        spellcheck: false,
      },
    });
    applyFloatingBehavior(win);
    win.on('show', () => applyFloatingBehavior(win));
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (event) => event.preventDefault());
    win.webContents.session.setPermissionRequestHandler((sender, permission, callback) => {
      callback(
        Boolean(win && !win.isDestroyed() && sender === win.webContents && permission === 'media'),
      );
    });
    win.on('moved', () => {
      void savePosition();
    });
    win.on('focus', () => {
      if (hudMode !== 'chat' && hudMode !== 'agents') {
        hudFocused = false;
        return;
      }
      hudFocused = true;
      void syncUserAttention();
    });
    win.on('blur', () => {
      hudFocused = false;
      if (expanded && hudMode === 'agents' && !startupPicker) {
        applyWindowSize(false, 'collapsed');
        void pushState({ _forceCollapse: true });
      }
      void syncUserAttention({ typing: false });
    });
    await win.loadFile(join(desktopRoot, 'main', 'agent-hud.html'));
    if (disposed || !win || win.isDestroyed()) return;
    if (shouldExpand) applyWindowSize(true);
    applyFloatingBehavior(win);
    if (!waitingForAgent) {
      win.showInactive();
      applyFloatingBehavior(win);
      win.moveTop();
    }
    await pushState(shouldExpand ? { _forceExpand: true } : {});
    onVisibilityChange?.();

    ensureHudWs();
    void refreshAndPushApprovals();
    void refreshAndPushHudStatus();
    if (permissionsChecker) {
      void permissionsChecker
        .check()
        .then((perm) => {
          if (!disposed && win && !win.isDestroyed()) {
            win.webContents.send('nod:hud:permissions', perm);
          }
          if (perm?.needsCheck && perm?.updated) {
            announceInHud({});
          }
        })
        .catch(() => {});
    }
    clearInterval(pollTimer);
    pollTimer = setInterval(async () => {
      if (disposed || !win || win.isDestroyed()) return;
      if (waitingForAgent) {
        const st = await readControllerState();
        if (st.connected) {
          waitingForAgent = false;
          await show({ force: false }).catch(() => {});
        }
      }
      ensureHudWs();
      if (hudFocused || hudMode === 'chat') {
        void syncUserAttention();
      }
      const raw = await readFile(controllerPath, 'utf8').catch(() => '');
      if (raw && raw !== lastRaw) {
        lastRaw = raw;
        await pushState();
      }
      await refreshAndPushApprovals();
      await refreshAndPushHudStatus();
      if (!hudWsOpen) {
        await refreshAndPushMessages();
      }
    }, 5000);
  }

  function destroy() {
    disposed = true;
    hudFocused = false;
    hudMode = 'collapsed';
    void syncUserAttention({
      hudOpen: false,
      hudFocused: false,
      hudMode: 'collapsed',
      typing: false,
      window: 'floating_hud',
    });
    closeHudWs();
    clearInterval(pollTimer);
    if (
      spaceSubId !== undefined &&
      typeof systemPreferences?.unsubscribeWorkspaceNotification === 'function'
    ) {
      try {
        systemPreferences.unsubscribeWorkspaceNotification(spaceSubId);
      } catch {}
      spaceSubId = undefined;
    }
    if (win && !win.isDestroyed()) win.destroy();
    win = undefined;
  }

  return {
    show,
    hide,
    toggle,
    isVisible,
    isUserHidden,
    destroy,
    pushState,
    disconnectAll,
    onMainWindowFocus,
  };
}
