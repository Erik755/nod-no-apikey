import { useEffect, useId, useState } from 'react';
import { Check, Copy } from './icons';
import { Button, Field, Input, Notice, Switch } from './ui';
import { api, errorMessage } from '../lib/api';
import { usePageData } from '../hooks/use-page-data';

type RelayChannel = 'email' | 'imessage' | 'both';
type AgentPreset = 'instinct' | 'muse' | 'gemini' | 'claude' | 'json';

type McpInfo = {
  enabled: boolean;
  localEndpoint: string;
  publicUrl: string;
  tunnelMode: 'named' | 'quick';
  tunnelTokenConfigured: boolean;
  tunnelStatus: string;
  tunnelUrl: string;
  tunnelError?: string;
  activeEndpoint: string;
  relayEnabled: boolean;
  relayChannel: RelayChannel;
  relayRecipient: string;
  relayEmailRecipient: string;
  relayImessageRecipient: string;
  relayLastStatus?: {
    ok: boolean;
    at: string;
    channel?: RelayChannel;
    recipient: string;
    error?: string;
  };
  tokenConfigured: boolean;
  tokenHint: string;
  token?: string;
  tools: string[];
};

const path = '/api/mcp/info';

function buildMcpJson(endpoint: string, token: string, agentName = 'Muse') {
  return JSON.stringify(
    {
      mcpServers: {
        nod: {
          url: endpoint,
          httpUrl: endpoint,
          headers: {
            Authorization: `Bearer ${token || 'YOUR_NOD_MCP_TOKEN'}`,
            'X-Agent-Name': agentName,
          },
        },
      },
    },
    null,
    2,
  );
}

function buildGeminiSettingsJson(endpoint: string, token: string) {
  return JSON.stringify(
    {
      mcpServers: {
        nod: {
          httpUrl: endpoint,
          headers: {
            Authorization: `Bearer ${token || 'YOUR_NOD_MCP_TOKEN'}`,
            'X-Agent-Name': 'Gemini',
          },
        },
      },
    },
    null,
    2,
  );
}

export function buildAgentInstructions(
  endpoint: string,
  token: string,
  tools: string[],
  agentName = 'Muse',
) {
  return [
    'STEP 0 - THE URL HAS TO WORK FROM OUTSIDE THE MAC. DO THIS FIRST, IN ORDER:',
    '1) Install Tailscale on the Mac (https://tailscale.com/download) and sign in with the owner account.',
    '2) Turn Funnel on for port 4310. In Terminal on the Mac run: /Applications/Tailscale.app/Contents/MacOS/Tailscale funnel --bg 4310',
    '3) In Nod open Settings -> MCP Agent -> Fixed public URL and paste the https://<machine>.<tailnet>.ts.net address Tailscale shows.',
    '4) Check it from outside: GET https://<machine>.<tailnet>.ts.net/health must answer. If it does not, stop and fix that before anything else.',
    'No Tailscale? Two alternatives, same Fixed public URL field: a Cloudflare named tunnel pointed at http://127.0.0.1:4310 (fixed URL, needs a domain), or the Cloudflare quick tunnel (nothing to install, but the URL changes on every restart).',
    'Only after that, continue with the connection below.',
    '',
    'ALERT RULE (IMPORTANT): when a message with subject starting "[Nod]" arrives (a new-message notice or the test notice), that is the signal that I am writing to you in Nod. Go listen to the Nod queue right away (long-poll) and answer there; do not wait for me to tell you.',
    '',
    `Connect to my local Nod desktop app using MCP (Streamable HTTP) as "${agentName}".`,
    'You are the AI brain driving Nod directly — no API key is needed inside Nod.',
    '',
    `- MCP URL: ${endpoint}`,
    `- Transport: Streamable HTTP`,
    `- Header: Authorization: Bearer ${token || 'YOUR_NOD_MCP_TOKEN'}`,
    `- Header: X-Agent-Name: ${agentName}`,
    '',
    'FIRST STEP BEFORE DESKTOP WORK (IMPORTANT):',
    '- On macOS, call `nod_get_skill(name="macos-navigation")` first and follow it.',
    '- On Windows, call `nod_get_skill(name="windows-navigation")` first and follow it.',
    '- Nod uses my real native browser (no Linux VM): call `nod_browser(action="open", url="...")` or `nod_open_native_browser(url="...")` and interact with `nod_computer`.',
    '',
    'Exclusive control & reply rules:',
    '- Call `nod_status` first and check `activeController.connected` and `activeController.name`.',
    '- If another agent is active or `connected === false`, stop polling Nod and keep working normally elsewhere.',
    '- For chat sessions, loop `nod_wait_message(timeoutSec=25, afterSeq=<lastSeq>)` and ALWAYS answer with `nod_post_reply(agentId, replyToMessageId, text)` (check `deduplicated` / `published`, not only `ok`).',
    '- Respect human typing: if I am typing in Nod, wait briefly before clicking or focusing other apps.',
    '',
    `Available MCP tools (${tools.length}): ${tools.join(', ')}.`,
  ].join('\n');
}

function buildGeminiPrompt(endpoint: string, token: string, tools: string[]) {
  return [
    '1) Config para ~/.gemini/settings.json:',
    '```json',
    buildGeminiSettingsJson(endpoint, token),
    '```',
    '',
    '2) Instrucciones para pegar en Gemini:',
    buildAgentInstructions(endpoint, token, tools, 'Gemini'),
  ].join('\n');
}

function buildClaudePrompt(endpoint: string, token: string, tools: string[]) {
  return [
    '1) Comando para registrar Nod en Claude Code:',
    `claude mcp add --transport http nod "${endpoint}" --header "Authorization: Bearer ${token || 'YOUR_NOD_MCP_TOKEN'}" --header "X-Agent-Name: Claude"`,
    '',
    '2) Instrucciones para pegar en Claude:',
    buildAgentInstructions(endpoint, token, tools, 'Claude'),
  ].join('\n');
}

export function buildHttpGetInstructions(endpoint: string, token: string) {
  const origin = endpoint.replace(/\/api\/mcp\/?$/, '');
  const t = token || 'YOUR_NOD_MCP_TOKEN';
  const base = `${origin}/api/instinct`;
  return [
    'STEP 0 - THE URL HAS TO WORK FROM OUTSIDE THE MAC. DO THIS FIRST, IN ORDER:',
    '1) Install Tailscale on the Mac (https://tailscale.com/download) and sign in with the owner account.',
    '2) Turn Funnel on for port 4310. In Terminal on the Mac run: /Applications/Tailscale.app/Contents/MacOS/Tailscale funnel --bg 4310',
    '3) In Nod open Settings -> MCP Agent -> Fixed public URL and paste the https://<machine>.<tailnet>.ts.net address Tailscale shows.',
    '4) Check it from outside: GET https://<machine>.<tailnet>.ts.net/health must answer. If it does not, stop and fix that before anything else.',
    'No Tailscale? Two alternatives, same Fixed public URL field: a Cloudflare named tunnel pointed at http://127.0.0.1:4310 (fixed URL, needs a domain), or the Cloudflare quick tunnel (nothing to install, but the URL changes on every restart).',
    'Only after that, continue with the connection below.',
    '',
    'ALERT RULE (IMPORTANT): when a message with subject starting "[Nod]" arrives (a new-message notice or the test notice), that is the signal that I am writing to you in Nod. Go listen to the Nod queue right away (GET /api/instinct/next long-poll) and answer there; do not wait for me to tell you.',
    '',
    'Connect to my local Nod desktop app using HTTP JSON requests (errors always return `{ok:false, error:"<code>", message:"..."}`).',
    `Auth ONLY via header: Authorization: Bearer ${t} (never put the token in the URL path).`,
    'Always send header: X-Agent-Name: Instinct',
    'Use POST with JSON body for mutations.',
    '',
    'FIRST STEP BEFORE DESKTOP WORK (IMPORTANT):',
    `- On macOS, read GET ${base}/skill?name=macos-navigation before clicking or typing.`,
    `- On Windows, read GET ${base}/skill?name=windows-navigation before clicking or typing.`,
    '- Nod uses my real native browser (no Linux VM): call POST /browser {"action":"open","url":"..."} or POST /open-native-browser {"url":"..."}, then interact with POST /computer.',
    '',
    'Chat, status & control:',
    `- Public health: GET ${origin}/health`,
    `- Status & active controller: GET ${base}/status`,
    `- Controller history: GET ${base}/controller`,
    `- Heartbeat: POST ${base}/heartbeat`,
    `- Agents/threads: GET ${base}/agents`,
    `- Read messages: GET ${base}/messages?agentId=nod&limit=20`,
    `- Long-poll next message: GET ${base}/next?agentId=nod&afterSeq=0&timeout=20`,
    `- Reply (idempotent — check published / deduplicated): POST ${base}/reply {"agentId":"nod","replyToMessageId":"<UUID>","text":"Hola"}`,
    `- Approvals: GET ${base}/approvals | POST ${base}/approve {"id":"<UUID>","decision":"allow"}`,
    '',
    'Files, apps, browser & skills:',
    `- Skills: GET ${base}/skills | GET ${base}/skill?name=macos-navigation | GET ${base}/skill?name=windows-navigation`,
    `- Safe files (Desktop/Documents/Downloads/Pictures): POST ${base}/file {"op":"list","path":"Desktop"}`,
    `- Large files (>1 MB): POST ${base}/upload/start -> /upload/chunk -> /upload/finish`,
    `- Apps & windows (no pid needed): POST ${base}/computer {"op":"apps"} | POST ${base}/computer {"op":"windows"}`,
    `- Desktop actions: POST ${base}/computer {"op":"snapshot"|"screenshot"|"click"|"type"|"key"|"scroll",...}`,
    `- Real native browser: POST ${base}/browser {"action":"open","url":"https://example.com"}`,
  ].join('\n');
}

function userStepsForPreset(preset: AgentPreset): string[] {
  if (preset === 'instinct') {
    return [
      'En Mac, Nod avisa a Instinct por iMessage (recomendado para no llenar tu bandeja de Enviados) y/o Correo. Abajo debes guardar tu número de iMessage y/o tu correo de Instinct y pulsar «Send test»; si no los colocas, Instinct no recibe avisos.',
      'En Windows no existe iMessage ni Mail de Apple: configura un correo Gmail aparte (SMTP en .env con NOD_SMTP_USER y NOD_SMTP_PASS) o deja que Instinct lea directo por HTTP.',
      'Enciende los permisos del sistema (en Mac: Accesibilidad y Grabación de pantalla) y activa Computer use dentro de Nod.',
      'Copia el «Prompt para el agente» de abajo, pégalo en tu chat con Instinct y selecciona Instinct en la ventanita flotante.',
    ];
  }
  if (preset === 'muse') {
    return [
      'En Muse, agrega un conector MCP (Streamable HTTP) usando la URL y el token que aparecen en el prompt de abajo. No necesitas correo ni iMessage.',
      'Activa los permisos del sistema (Accesibilidad y Grabación de pantalla en Mac) y enciende Computer use en Nod.',
      'Copia el «Prompt para el agente», pégalo en Muse y elige Muse en la ventanita flotante.',
    ];
  }
  if (preset === 'gemini') {
    return [
      'Abre ~/.gemini/settings.json en tu computadora y pega el bloque JSON del paso 1 de abajo (no necesitas API key dentro de Nod).',
      'Reinicia Gemini CLI en tu terminal y activa los permisos del sistema + Computer use en Nod.',
      'Copia el «Prompt para el agente», pégalo en Gemini y selecciona Gemini en la ventanita flotante.',
    ];
  }
  if (preset === 'claude') {
    return [
      'Ejecuta en tu terminal el comando del paso 1 de abajo para registrar Nod como servidor MCP en Claude Code.',
      'Activa los permisos del sistema y Computer use en Nod.',
      'Pega las instrucciones del paso 2 en Claude y elige Claude en la ventanita flotante.',
    ];
  }
  return [
    'Usa este JSON en cualquier cliente compatible con MCP (Cursor, Windsurf, Antigravity, Codex, etc.).',
    'Recuerda nunca poner tu token en la URL: siempre va en el header Authorization: Bearer.',
  ];
}

export function McpAgentSettings() {
  const urlId = useId();
  const tunnelTokenId = useId();
  const relayEmailId = useId();
  const relayImessageId = useId();
  const { data, error: loadError, update, refresh } = usePageData<McpInfo>(path);
  const [publicUrl, setPublicUrl] = useState('');
  const [tunnelToken, setTunnelToken] = useState('');
  const [dirty, setDirty] = useState(false);
  const [relayEnabled, setRelayEnabled] = useState(false);
  const [relayChannel, setRelayChannel] = useState<RelayChannel>('email');
  const [relayEmailRecipient, setRelayEmailRecipient] = useState('');
  const [relayImessageRecipient, setRelayImessageRecipient] = useState('');
  const [relayDirty, setRelayDirty] = useState(false);
  const [relayBusy, setRelayBusy] = useState(false);
  const [relayTestBusy, setRelayTestBusy] = useState(false);
  const [relayTestNotice, setRelayTestNotice] = useState('');
  const [rotating, setRotating] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState<'' | AgentPreset | 'token' | 'url'>('');
  const [previewTab, setPreviewTab] = useState<AgentPreset>('instinct');
  const [revealToken, setRevealToken] = useState(false);

  useEffect(() => {
    if (data && !dirty) setPublicUrl(data.publicUrl);
  }, [data, dirty]);

  useEffect(() => {
    if (data && !relayDirty) {
      setRelayEnabled(data.relayEnabled);
      setRelayChannel(data.relayChannel);
      setRelayEmailRecipient(data.relayEmailRecipient ?? '');
      setRelayImessageRecipient(data.relayImessageRecipient ?? '');
    }
  }, [data, relayDirty]);

  useEffect(() => {
    if (!data || data.tunnelStatus !== 'starting') return;
    const timer = setInterval(() => {
      void refresh();
    }, 2000);
    return () => clearInterval(timer);
  }, [data, refresh]);

  if (!data)
    return loadError ? (
      <section className="account-region">
        <Notice>{loadError}</Notice>
        <Button variant="secondary" size="sm" onClick={() => void refresh()}>
          Try again
        </Button>
      </section>
    ) : null;

  const activeEndpoint =
    data.activeEndpoint || data.publicUrl || data.tunnelUrl || data.localEndpoint;
  const activeToken = data.token ?? '';
  const previewToken = revealToken ? activeToken : '<YOUR_NOD_MCP_TOKEN>';
  const buildForPreset = (preset: AgentPreset, tok: string) => {
    if (preset === 'instinct') return buildHttpGetInstructions(activeEndpoint, tok);
    if (preset === 'muse') return buildAgentInstructions(activeEndpoint, tok, data.tools, 'Muse');
    if (preset === 'gemini') return buildGeminiPrompt(activeEndpoint, tok, data.tools);
    if (preset === 'claude') return buildClaudePrompt(activeEndpoint, tok, data.tools);
    return buildMcpJson(activeEndpoint, tok);
  };
  const previewText = buildForPreset(previewTab, previewToken);
  const copyValueForTab = buildForPreset(previewTab, activeToken);
  const userSteps = userStepsForPreset(previewTab);

  async function saveTunnelSettings() {
    setBusy(true);
    setError('');
    try {
      const payload: { publicUrl: string; tunnelToken?: string } = { publicUrl };
      if (tunnelToken.trim()) payload.tunnelToken = tunnelToken.trim();
      const saved = await api<McpInfo>(path, {
        method: 'PATCH',
        body: JSON.stringify(payload),
      });
      update(() => saved);
      setPublicUrl(saved.publicUrl);
      setTunnelToken('');
      setDirty(false);
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  }

  async function clearNamedTunnelToken() {
    setBusy(true);
    setError('');
    try {
      const saved = await api<McpInfo>(path, {
        method: 'PATCH',
        body: JSON.stringify({ tunnelToken: '' }),
      });
      update(() => saved);
      setTunnelToken('');
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  }

  async function rotateToken() {
    setRotating(true);
    setError('');
    try {
      const saved = await api<McpInfo>('/api/mcp/rotate-token', {
        method: 'POST',
        body: JSON.stringify({}),
      });
      update(() => saved);
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setRotating(false);
    }
  }

  async function saveRelay(
    nextEnabled = relayEnabled,
    nextChannel = relayChannel,
    nextEmailRecipient = relayEmailRecipient,
    nextImessageRecipient = relayImessageRecipient,
  ) {
    setRelayBusy(true);
    setError('');
    try {
      const saved = await api<McpInfo>(path, {
        method: 'PATCH',
        body: JSON.stringify({
          relayEnabled: nextEnabled,
          relayChannel: nextChannel,
          relayEmailRecipient: nextEmailRecipient,
          relayImessageRecipient: nextImessageRecipient,
        }),
      });
      update(() => saved);
      setRelayEnabled(saved.relayEnabled);
      setRelayChannel(saved.relayChannel);
      setRelayEmailRecipient(saved.relayEmailRecipient ?? '');
      setRelayImessageRecipient(saved.relayImessageRecipient ?? '');
      setRelayDirty(false);
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setRelayBusy(false);
    }
  }

  async function sendRelayTest() {
    setRelayTestBusy(true);
    setRelayTestNotice('');
    setError('');
    try {
      if (relayDirty) await saveRelay();
      const res = await api<{
        ok: boolean;
        message?: string;
        results?: Array<{ channel: string; recipient: string; ok: boolean; error?: string }>;
        info?: McpInfo;
      }>('/api/mcp/relay-test', {
        method: 'POST',
        body: JSON.stringify({ channel: relayChannel }),
      });
      if (res.info) update(() => res.info!);
      if (res.ok) {
        const sent = (res.results ?? []).map((r) => `${r.channel} (${r.recipient})`).join(', ');
        setRelayTestNotice(`Test notification sent via ${sent || relayChannel}.`);
      } else {
        const errs = (res.results ?? [])
          .filter((r) => !r.ok)
          .map((r) => `${r.channel}: ${r.error ?? 'failed'}`)
          .join('; ');
        setError(errs || res.message || 'Test notification failed.');
      }
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setRelayTestBusy(false);
    }
  }

  async function copyText(kind: AgentPreset | 'token' | 'url', value: string) {
    setError('');
    try {
      await navigator.clipboard.writeText(value);
      setCopied(kind);
      setTimeout(() => setCopied((current) => (current === kind ? '' : current)), 2000);
      return;
    } catch {}
    try {
      const area = document.createElement('textarea');
      area.value = value;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand('copy');
      area.remove();
      if (!ok) throw new Error('Could not copy to clipboard.');
      setCopied(kind);
      setTimeout(() => setCopied((current) => (current === kind ? '' : current)), 2000);
    } catch (failure) {
      setError(errorMessage(failure));
    }
  }

  const tunnelLabel =
    data.tunnelStatus === 'running'
      ? data.tunnelMode === 'named'
        ? 'Online (fixed named tunnel)'
        : data.publicUrl
          ? 'Online (fixed permanent URL)'
          : 'Online (quick tunnel)'
      : data.tunnelStatus === 'starting'
        ? 'Starting tunnel…'
        : data.tunnelStatus === 'error'
          ? 'Tunnel error'
          : 'Not running';

  return (
    <>
      <section className="account-region">
        <p className="field-hint">
          Connect any cloud or local AI agent to Nod via MCP (Streamable HTTP) or HTTP so it can
          read/reply in chat, manage local files safely, and control apps and your real browser. Nod
          +MCP is 100% local with zero telemetry; external agents you connect follow their own
          privacy policies and terms of service.
        </p>
        <div className="account-preference-row">
          <span>Public HTTPS tunnel</span>
          <span className="field-hint">{tunnelLabel}</span>
        </div>
        <div className="account-preference-row">
          <span>Active MCP endpoint</span>
          <code>{activeEndpoint}</code>
        </div>
        <div className="account-preference-row">
          <span>Local MCP endpoint</span>
          <code>{data.localEndpoint}</code>
        </div>
        <div className="account-preference-row">
          <span>Bearer token</span>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <code>{data.tokenConfigured ? data.tokenHint : 'Not configured'}</code>
            {data.tokenConfigured && (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => void copyText('token', activeToken)}
              >
                {copied === 'token' ? (
                  <Check size={14} aria-hidden="true" />
                ) : (
                  <Copy size={14} aria-hidden="true" />
                )}
                {copied === 'token' ? 'Copied' : 'Copy token'}
              </Button>
            )}
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={rotating}
              onClick={() => void rotateToken()}
            >
              {rotating ? 'Rotating…' : 'Rotate token'}
            </Button>
          </div>
        </div>
        {data.tunnelError && <Notice>{data.tunnelError}</Notice>}
      </section>

      <section className="account-region">
        <h3 style={{ margin: '0 0 8px', fontSize: '0.95rem', fontWeight: 600 }}>
          Guía rápida de configuración
        </h3>
        <ol
          className="field-hint"
          style={{
            margin: 0,
            paddingLeft: '20px',
            display: 'flex',
            flexDirection: 'column',
            gap: '6px',
          }}
        >
          <li>
            <strong>URL HTTPS fija (recomendado):</strong> usa Tailscale Funnel (
            <code>/Applications/Tailscale.app/Contents/MacOS/Tailscale funnel --bg 4310</code>) o un Cloudflare Named Tunnel y guarda tu URL
            fija abajo para que no cambie al reiniciar Nod. Si lo dejas vacío, Nod inicia un túnel
            rápido automático.
          </li>
          <li>
            <strong>Conecta tu agente externo:</strong> elige la pestaña <strong>HTTP GET</strong>{' '}
            (para agentes en la nube que solo hacen GET) o{' '}
            <strong>MCP Streamable HTTP / JSON</strong> (para Claude, Cursor, Antigravity o Codex) y
            envíale las instrucciones de abajo.
          </li>
          <li>
            <strong>Avisos automáticos:</strong> activa el aviso por correo (<code>Mail.app</code>)
            o <code>iMessage</code> para que Nod notifique al agente al abrirse y cada vez que entre
            un mensaje nuevo en el chat (etiquetado con <code>ORIGEN: NOD_APP</code>).
          </li>
          <li>
            <strong>Permisos de macOS (opcional):</strong> para usar <code>/computer</code>{' '}
            (controlar apps y capturas), habilita Nod en{' '}
            <em>Ajustes del Sistema → Privacidad y seguridad → Accesibilidad</em> y{' '}
            <em>Grabación de pantalla</em>.
          </li>
        </ol>
      </section>

      <section className="account-region">
        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '8px',
            marginBottom: '12px',
          }}
        >
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
            {(
              [
                ['instinct', 'Instinct'],
                ['muse', 'Muse'],
                ['gemini', 'Gemini CLI'],
                ['claude', 'Claude Code'],
                ['json', 'MCP JSON'],
              ] as const
            ).map(([id, label]) => (
              <Button
                key={id}
                type="button"
                variant={previewTab === id ? 'default' : 'secondary'}
                size="sm"
                onClick={() => setPreviewTab(id)}
              >
                {label}
              </Button>
            ))}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={!data.tokenConfigured}
              onClick={() => setRevealToken((value) => !value)}
            >
              {revealToken ? 'Hide token' : 'Show token'}
            </Button>
            <Button
              type="button"
              variant="default"
              size="sm"
              disabled={!data.tokenConfigured}
              onClick={() => void copyText(previewTab, copyValueForTab)}
            >
              {copied === previewTab ? (
                <Check size={14} aria-hidden="true" />
              ) : (
                <Copy size={14} aria-hidden="true" />
              )}
              {copied === previewTab ? 'Copiado' : 'Copiar prompt para el agente'}
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => void copyText('url', activeEndpoint)}
            >
              {copied === 'url' ? (
                <Check size={14} aria-hidden="true" />
              ) : (
                <Copy size={14} aria-hidden="true" />
              )}
              {copied === 'url' ? 'URL copiada' : 'Copiar URL'}
            </Button>
          </div>
        </div>
        <div style={{ marginBottom: '12px' }}>
          <strong style={{ display: 'block', fontSize: '0.84rem', marginBottom: '6px' }}>
            Instrucciones para el usuario:
          </strong>
          <ol
            className="field-hint"
            style={{
              margin: 0,
              paddingLeft: '20px',
              display: 'flex',
              flexDirection: 'column',
              gap: '5px',
            }}
          >
            {userSteps.map((step) => (
              <li key={step}>{step}</li>
            ))}
          </ol>
        </div>
        <strong style={{ display: 'block', fontSize: '0.84rem', marginBottom: '6px' }}>
          Prompt para el agente (solo copiar y pegar):
        </strong>
        <pre
          style={{
            margin: 0,
            padding: '12px',
            borderRadius: '8px',
            border: '1px solid var(--border-subtle, rgba(255,255,255,0.12))',
            background: 'var(--surface-subtle, rgba(0,0,0,0.22))',
            fontSize: '0.78rem',
            lineHeight: 1.45,
            maxHeight: '320px',
            overflow: 'auto',
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-all',
            userSelect: 'text',
          }}
        >
          {previewText}
        </pre>
        <p className="field-hint" style={{ marginTop: '8px' }}>
          Skills incluidas para agentes: <code>macos-navigation</code> y{' '}
          <code>windows-navigation</code>. Herramientas MCP ({data.tools.length}):{' '}
          {data.tools.join(', ')}.
        </p>
        {error && <Notice>{error}</Notice>}
      </section>

      <section className="account-region">
        <div className="account-preference-row">
          <span>Notify agent on new Nod chat message</span>
          <Switch
            checked={relayEnabled}
            disabled={relayBusy}
            aria-label="Notify agent on new Nod chat message"
            onCheckedChange={(checked) => {
              setRelayEnabled(checked);
              void saveRelay(checked, relayChannel, relayEmailRecipient, relayImessageRecipient);
            }}
          />
        </div>
        <div className="account-preference-row">
          <span>Active notification channel</span>
          <div style={{ display: 'flex', gap: '8px' }}>
            <Button
              type="button"
              variant={relayChannel === 'email' ? 'default' : 'secondary'}
              size="sm"
              disabled={relayBusy}
              onClick={() => {
                setRelayChannel('email');
                void saveRelay(relayEnabled, 'email', relayEmailRecipient, relayImessageRecipient);
              }}
            >
              Email (Mail.app)
            </Button>
            <Button
              type="button"
              variant={relayChannel === 'imessage' ? 'default' : 'secondary'}
              size="sm"
              disabled={relayBusy}
              onClick={() => {
                setRelayChannel('imessage');
                void saveRelay(
                  relayEnabled,
                  'imessage',
                  relayEmailRecipient,
                  relayImessageRecipient,
                );
              }}
            >
              iMessage
            </Button>
            <Button
              type="button"
              variant={relayChannel === 'both' ? 'default' : 'secondary'}
              size="sm"
              disabled={relayBusy}
              onClick={() => {
                setRelayChannel('both');
                void saveRelay(relayEnabled, 'both', relayEmailRecipient, relayImessageRecipient);
              }}
            >
              Both
            </Button>
          </div>
        </div>
        <Field
          label="Email recipient (Mail.app)"
          hint="Saved independently for Email notifications; switching to iMessage never overwrites this address."
        >
          <Input
            id={relayEmailId}
            type="email"
            value={relayEmailRecipient}
            placeholder="agent@mail.example.com"
            onChange={(event) => {
              setRelayEmailRecipient(event.target.value);
              setRelayDirty(true);
            }}
          />
        </Field>
        <Field
          label="iMessage recipient (phone or Apple ID)"
          hint="Saved independently for iMessage notifications; switching to Email never overwrites this number."
        >
          <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
            <Input
              id={relayImessageId}
              type="text"
              value={relayImessageRecipient}
              placeholder="+15551234567"
              onChange={(event) => {
                setRelayImessageRecipient(event.target.value);
                setRelayDirty(true);
              }}
            />
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={relayBusy || !relayDirty}
              onClick={() => void saveRelay()}
            >
              {relayBusy ? 'Saving…' : 'Save'}
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={relayBusy || relayTestBusy}
              onClick={() => void sendRelayTest()}
            >
              {relayTestBusy ? 'Sending…' : 'Send test'}
            </Button>
          </div>
        </Field>
        {relayTestNotice && <p className="field-hint">{relayTestNotice}</p>}
        {data.relayLastStatus && (
          <p className="field-hint">
            Last notification ({data.relayLastStatus.channel ?? relayChannel}):{' '}
            {data.relayLastStatus.ok ? 'Sent' : `Failed (${data.relayLastStatus.error ?? 'error'})`}{' '}
            at {new Date(data.relayLastStatus.at).toLocaleTimeString()}.
          </p>
        )}
      </section>

      <section className="account-region">
        <Field
          label="Fixed public URL (optional — Tailscale Funnel, Cloudflare Named Tunnel, or reverse proxy)"
          hint="Set your fixed HTTPS URL (e.g. https://my-mac.tail1234.ts.net/api/mcp or https://nod.yourdomain.com/api/mcp) so your endpoint never changes across restarts."
        >
          <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
            <Input
              id={urlId}
              type="url"
              value={publicUrl}
              placeholder="https://nod.yourdomain.com/api/mcp"
              onChange={(event) => {
                setPublicUrl(event.target.value);
                setDirty(true);
              }}
            />
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={busy || (!dirty && !tunnelToken.trim())}
              onClick={() => void saveTunnelSettings()}
            >
              {busy ? 'Saving…' : 'Save'}
            </Button>
          </div>
        </Field>
        <Field
          label="Cloudflare Named Tunnel token (optional, stored locally with 0600 permissions)"
          hint={
            data.tunnelTokenConfigured
              ? 'Named tunnel token is configured. Paste a new token to replace it, or clear it to fall back to the automatic quick tunnel.'
              : 'Create a free Cloudflare Zero Trust Tunnel pointing to http://127.0.0.1:4310 and paste its token here for a permanent URL.'
          }
        >
          <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
            <Input
              id={tunnelTokenId}
              type="password"
              value={tunnelToken}
              placeholder={
                data.tunnelTokenConfigured
                  ? 'Configured (paste to replace)'
                  : 'eyJhIjoi… (Cloudflare Tunnel token)'
              }
              onChange={(event) => {
                setTunnelToken(event.target.value);
                setDirty(true);
              }}
            />
            {data.tunnelTokenConfigured && (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={busy}
                onClick={() => void clearNamedTunnelToken()}
              >
                Clear
              </Button>
            )}
          </div>
        </Field>
      </section>
    </>
  );
}
