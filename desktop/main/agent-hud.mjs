import { execFile } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { BrowserWindow, ipcMain, screen, systemPreferences } from 'electron';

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
  onVisibilityChange,
  isMainWindowFocused,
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
  let pollTimer;
  let lastRaw = '';
  let lastMessagesKey = '';
  let ipcRegistered = false;
  let disposed = false;
  let spaceSubId;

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
          createdAt: typeof item.createdAt === 'string' ? item.createdAt : '',
        }))
        .filter((item) => item.text.length > 0);
    } catch {
      return [];
    }
  }

  async function syncUserAttention(extra = {}) {
    if (typeof engineRequest !== 'function') return;
    try {
      await engineRequest('/api/mcp/typing', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          hudOpen: hudMode === 'chat' || hudMode === 'agents',
          hudFocused,
          hudMode,
          ttlMs: 90_000,
          ...extra,
        }),
        signal: AbortSignal.timeout(2500),
      });
    } catch {}
  }

  function applyWindowSize(nextExpanded, nextMode) {
    if (!win || win.isDestroyed()) return;
    hudMode = nextMode || (nextExpanded ? 'agents' : 'collapsed');
    expanded = hudMode !== 'collapsed';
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

    ipcMain.handle('nod:hud:send-message', async (event, text) => {
      assertHudSender(event);
      const clean = String(text || '').trim();
      if (!clean || typeof engineRequest !== 'function') return { ok: false };
      try {
        await syncUserAttention({ typing: false });
        const res = await engineRequest('/api/messages', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-nod-message-origin': 'floating_hud',
          },
          body: JSON.stringify({ text: clean }),
          signal: AbortSignal.timeout(10_000),
        });
        const messages = await fetchRecentMessages();
        return { ok: res.ok, messages };
      } catch (err) {
        return { ok: false, error: err?.message || 'No se pudo enviar.' };
      }
    });

    ipcMain.handle('nod:hud:typing', async (event, typing) => {
      assertHudSender(event);
      if (typeof engineRequest !== 'function') return { ok: false };
      try {
        await syncUserAttention({ typing: Boolean(typing), ttlMs: 4500 });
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
    const shouldExpand = Boolean(expandOnStart && !state.connected);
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
    win.on('moved', () => {
      void savePosition();
    });
    win.on('focus', () => {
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
    win.showInactive();
    applyFloatingBehavior(win);
    win.moveTop();
    await pushState(shouldExpand ? { _forceExpand: true } : {});
    onVisibilityChange?.();

    clearInterval(pollTimer);
    pollTimer = setInterval(async () => {
      if (disposed || !win || win.isDestroyed()) return;
      if (hudFocused || hudMode === 'chat') {
        void syncUserAttention();
      }
      const raw = await readFile(controllerPath, 'utf8').catch(() => '');
      if (raw && raw !== lastRaw) {
        lastRaw = raw;
        await pushState();
      }
      const messages = await fetchRecentMessages();
      const key = messages.map((m) => `${m.id}:${m.text.length}`).join('|');
      if (key !== lastMessagesKey) {
        lastMessagesKey = key;
        if (!disposed && win && !win.isDestroyed()) {
          win.webContents.send('nod:hud:messages', {
            messages,
            mainFocused: Boolean(isMainWindowFocused?.()),
          });
        }
      }
    }, 2500);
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
    });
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
