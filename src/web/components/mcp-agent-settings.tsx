import { useEffect, useId, useState } from 'react';
import { Check, Copy } from './icons';
import { Button, Field, Input, Notice, Switch } from './ui';
import { api, errorMessage } from '../lib/api';
import { usePageData } from '../hooks/use-page-data';

type RelayChannel = 'email' | 'imessage' | 'both';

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

function buildMcpJson(endpoint: string, token: string) {
  return JSON.stringify(
    {
      mcpServers: {
        nod: {
          url: endpoint,
          headers: {
            Authorization: `Bearer ${token || 'YOUR_NOD_MCP_TOKEN'}`,
          },
        },
      },
    },
    null,
    2,
  );
}

function buildAgentInstructions(endpoint: string, token: string, tools: string[]) {
  return [
    'Connect to my local Nod desktop runtime using MCP (Streamable HTTP).',
    'You are the brain/engine driving Nod directly — no separate LLM API key is required inside Nod.',
    '',
    `- MCP URL: ${endpoint}`,
    `- Transport: Streamable HTTP`,
    `- Header: Authorization: Bearer ${token || 'YOUR_NOD_MCP_TOKEN'}`,
    `- Optional header (to identify yourself in Nod HUD): X-Agent-Name: <YourAgentName>`,
    '',
    'MCP client JSON configuration:',
    '```json',
    buildMcpJson(endpoint, token),
    '```',
    '',
    'Available Nod MCP tools:',
    ...tools.map((tool) => `- ${tool}`),
    '',
    'Exclusive control, heartbeat & standby/pause rule (important):',
    '- Nod has a floating HUD where the owner chooses ONE active agent at a time (`activeController`).',
    '- Call `nod_status` first and check `activeController.connected` and `activeController.name`.',
    '- Report activity at least every 60 seconds (via `nod_heartbeat` or any active poll); after 60s of inactivity `connected` automatically becomes `false`.',
    '- If `activeController.connected === false` or `activeController.name` is NOT you, STOP watching Nod immediately and keep working normally in your other channels until reactivated.',
    '- For real-time Nod chat sessions, loop `nod_wait_message(timeoutSec=25, afterSeq=<lastSeq>)` (or `after=<lastMessageId>`): messages are claimed atomically and never delivered twice.',
    '',
    'Multi-agent conversations & direct engine workflow (works even when llmReady is false):',
    '1. List all Nod agent conversations (`Nod` + custom bots, each with its own isolated `threadId`) with `nod_list_agents`.',
    '2. Read messages with `nod_get_messages(agentId=...)` (each message includes `seq`, `status`, `claimedBy`, `agentId`, `agentName`) and ALWAYS reply with `nod_post_reply(agentId, replyToMessageId, text)` for idempotency.',
    '3. Create, list, read, write, or delete Mac files safely (no shell) inside Desktop/Documents/Downloads/Pictures with `nod_local_file`. Deleting or overwriting existing files creates a pending approval in Nod.',
    '4. Control Mac apps directly with `nod_computer`: `permissions`, `apps`, `windows`, `open` (`app` or `bundle`), `activate`, `snapshot`, `screenshot`, `click` (`ref` or `x,y`), `move`, `hover`, `type` (full UTF-8), `key`, `scroll`, `open_native_browser`.',
    '5. Browse the web directly with `nod_browser` (`open`, `snapshot` with `offset`, `click`, `fill`, `type`, `scroll`, `wait`, `screenshot`). Nod browser audio does not play through Mac speakers (`browserAudioToSystemSpeakers: false`): use `nod_open_native_browser(url)` when audio/media should play natively.',
    '6. Read built-in MacBook navigation & desktop skills via `nod_list_skills` and `nod_get_skill(name="macos-navigation")` before complex macOS desktop workflows.',
    '7. Only use `nod_send_instruction` if Nod also has its own internal model configured (`llmReady: true`).',
  ].join('\n');
}

function buildHttpGetInstructions(endpoint: string, token: string) {
  const origin = endpoint.replace(/\/api\/mcp\/?$/, '');
  const t = token || 'YOUR_NOD_MCP_TOKEN';
  const base = `${origin}/api/instinct`;
  return [
    'Connect to my local Nod desktop runtime using HTTP JSON requests (always JSON, structured errors `{ok:false, error:"<code>", message:"..."}`).',
    `Auth ONLY via header: Authorization: Bearer ${t} (path tokens /api/instinct/{token}/* are deprecated and rejected with token_in_path_deprecated).`,
    'Use POST with JSON body for mutations (GET works for legacy compatibility and is flagged deprecated in /log).',
    '',
    'Nod health, chat, multi-agent, heartbeat & diagnostics:',
    `- Public health (no auth): GET ${origin}/health`,
    `- Status (includes activeAgent & browserAudioToSystemSpeakers): GET ${base}/status`,
    `- Controller status & change history: GET ${base}/controller`,
    `- Heartbeat (required within 60s of inactivity): POST ${base}/heartbeat`,
    `- List all Nod agents/conversations (each has isolated threadId): GET ${base}/agents`,
    `- Read messages (isolated per agentId, includes seq & status): GET ${base}/messages?agentId=nod&limit=20`,
    `- Long-poll with monotonic cursor & atomic claim: GET ${base}/next?agentId=nod&afterSeq=0&timeout=20`,
    `- Idempotent reply (deduplicated by replyToMessageId + agentId): POST ${base}/reply {"agentId":"nod","replyToMessageId":"<UUID>","text":"Hola"}`,
    `- Delete a single message: POST ${base}/delete-message {"id":"<UUID>"}`,
    `- Clear/reset conversation: POST ${base}/clear`,
    `- Audit log (export JSON with &download=true, zero tokens): GET ${base}/log?limit=100`,
    `- Poll async job: GET ${base}/job/{jobId}`,
    `- Pending approvals: GET ${base}/approvals`,
    `- Approve/deny: POST ${base}/approve {"id":"<UUID>","decision":"allow"}`,
    `- Stop active turn: POST ${base}/stop {"all":true}`,
    '',
    'Safe Mac files, chunked uploads (>1 MB chunks) & approvals:',
    `- File operations (delete/overwrite require approval): POST ${base}/file {"op":"list","path":"Desktop"}`,
    `- Chunked upload start: POST ${base}/upload/start {"path":"Desktop/file.bin","totalSize":5242880}`,
    `- Chunked upload chunk (up to 2 MB per chunk): POST ${base}/upload/chunk {"sessionId":"<UUID>","index":0,"b64":"<BASE64>"}`,
    `- Chunked upload finish: POST ${base}/upload/finish {"sessionId":"<UUID>"}`,
    `- Restricted /exec (mkdir, mv, cp, rm, ls inside Desktop/Documents/Downloads/Pictures): POST ${base}/exec {"cmd":"ls Desktop"}`,
    '',
    'Direct Mac apps, browser, skills & native audio playback:',
    `- List Nod skills (includes macos-navigation): GET ${base}/skills`,
    `- Read MacBook navigation skill: GET ${base}/skill?name=macos-navigation`,
    `- Computer control: POST ${base}/computer {"op":"apps"}`,
    `- Nod Chromium browser: POST ${base}/browser {"action":"open","url":"https://example.com"}`,
    `- Open URL in Mac native browser (system speakers audio): POST ${base}/open-native-browser {"url":"https://example.com"}`,
  ].join('\n');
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
  const [copied, setCopied] = useState<'' | 'json' | 'prompt' | 'get' | 'token' | 'url'>('');
  const [previewTab, setPreviewTab] = useState<'get' | 'prompt' | 'json'>('get');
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
  const previewText =
    previewTab === 'get'
      ? buildHttpGetInstructions(activeEndpoint, previewToken)
      : previewTab === 'prompt'
        ? buildAgentInstructions(activeEndpoint, previewToken, data.tools)
        : buildMcpJson(activeEndpoint, previewToken);
  const copyValueForTab =
    previewTab === 'get'
      ? buildHttpGetInstructions(activeEndpoint, activeToken)
      : previewTab === 'prompt'
        ? buildAgentInstructions(activeEndpoint, activeToken, data.tools)
        : buildMcpJson(activeEndpoint, activeToken);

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

  async function copyText(kind: 'json' | 'prompt' | 'get' | 'token' | 'url', value: string) {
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
          Connect any cloud or local AI agent to Nod via HTTP GET or MCP (Streamable HTTP) so it can
          read/reply in chat, manage Mac files safely, and control apps and the browser.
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
            <code>tailscale funnel --bg 4310</code>) o un Cloudflare Named Tunnel y guarda tu URL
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
            marginBottom: '8px',
          }}
        >
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
            <Button
              type="button"
              variant={previewTab === 'get' ? 'default' : 'secondary'}
              size="sm"
              onClick={() => setPreviewTab('get')}
            >
              HTTP GET
            </Button>
            <Button
              type="button"
              variant={previewTab === 'prompt' ? 'default' : 'secondary'}
              size="sm"
              onClick={() => setPreviewTab('prompt')}
            >
              MCP Streamable HTTP
            </Button>
            <Button
              type="button"
              variant={previewTab === 'json' ? 'default' : 'secondary'}
              size="sm"
              onClick={() => setPreviewTab('json')}
            >
              MCP JSON
            </Button>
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
              {copied === previewTab ? 'Copied' : 'Copy instructions'}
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
              {copied === 'url' ? 'URL copied' : 'Copy URL'}
            </Button>
          </div>
        </div>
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
          Exposed MCP tools: {data.tools.join(', ')}.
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
