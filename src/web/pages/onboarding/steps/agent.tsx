import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Copy } from '../../../components/icons';
import { HandwrittenMcpBadge } from '../../../components/brand';
import { NodGlyph } from '../../../components/motion';
import { Button, Notice } from '../../../components/ui';
import {
  buildAgentInstructions,
  buildHttpGetInstructions,
} from '../../../components/mcp-agent-settings';
import { usePageData } from '../../../hooks/use-page-data';
import { api } from '../../../lib/api';
import { getLocale, setLocale, t, type Locale } from '../../../lib/i18n';
import type { StepProps } from '..';
import { Footer } from '../motion';

type McpInfo = {
  relayEnabled?: boolean;
  relayChannel?: string;
  relayRecipient?: string;
  relayEmailRecipient?: string;
  relayImessageRecipient?: string;
  localEndpoint: string;
  publicUrl: string;
  tunnelUrl: string;
  activeEndpoint: string;
  token?: string;
  tools: string[];
};

type Preset = 'instinct' | 'muse' | 'custom';

const FUNNEL_COMMAND = '/Applications/Tailscale.app/Contents/MacOS/Tailscale funnel --bg 4310';

export function AgentConnect({ onNext, onBack }: StepProps) {
  const { data, error, update } = usePageData<McpInfo>('/api/mcp/info');
  const [preset, setPreset] = useState<Preset>('instinct');
  const [copied, setCopied] = useState(false);
  const [cmdCopied, setCmdCopied] = useState(false);
  const [locale, setLocaleState] = useState<Locale>(getLocale());
  const [publicUrl, setPublicUrl] = useState('');
  const [saving, setSaving] = useState(false);
  const [relayEmail, setRelayEmail] = useState('');
  const [relayBusy, setRelayBusy] = useState(false);
  const [relayMsg, setRelayMsg] = useState('');

  const seeded = useRef(false);
  useEffect(() => {
    if (!data || seeded.current) return;
    seeded.current = true;
    setPublicUrl(data.publicUrl ?? '');
    setRelayEmail(data.relayEmailRecipient ?? '');
  }, [data]);

  const presets: { id: Preset; name: string; text: string }[] = [
    { id: 'instinct', name: 'Instinct', text: t('agent.instinct.text') },
    { id: 'muse', name: 'Muse', text: t('agent.muse.text') },
    { id: 'custom', name: t('agent.custom.name'), text: t('agent.custom.text') },
  ];

  const remote = data?.publicUrl || data?.tunnelUrl || '';
  const endpoint = remote || data?.activeEndpoint || data?.localEndpoint || '';
  const localOnly = !/^https:\/\//.test(endpoint);
  const token = data?.token ?? '';

  const text = useMemo(() => {
    if (!endpoint) return '';
    if (preset === 'instinct') return buildHttpGetInstructions(endpoint, token);
    return buildAgentInstructions(
      endpoint,
      token,
      data?.tools ?? [],
      preset === 'muse' ? 'Muse' : 'My agent',
    );
  }, [preset, endpoint, token, data?.tools]);

  async function saveUrl() {
    setSaving(true);
    try {
      const saved = await api<McpInfo>('/api/mcp/info', {
        method: 'PATCH',
        body: JSON.stringify({ publicUrl: publicUrl.trim() }),
      });
      update(() => saved);
    } catch {
    } finally {
      setSaving(false);
    }
  }

  async function saveRelay() {
    setRelayBusy(true);
    setRelayMsg('');
    try {
      const address = relayEmail.trim();
      const saved = await api<McpInfo>('/api/mcp/info', {
        method: 'PATCH',
        body: JSON.stringify({
          relayEnabled: Boolean(address),
          relayChannel: 'email',
          relayEmailRecipient: address,
        }),
      });
      update(() => saved);
      if (address) {
        setRelayMsg('Guardado. Mandando la prueba…');
        try {
          await api('/api/mcp/relay-test', { method: 'POST', body: JSON.stringify({ channel: 'email' }) });
          setRelayMsg(t('agent.emailOk'));
        } catch {
          setRelayMsg('Guardado, pero la prueba no salió. Revisa que Mail tenga una cuenta configurada.');
        }
      } else {
        setRelayMsg('');
      }
    } catch {
      setRelayMsg('No se pudo guardar el correo.');
    } finally {
      setRelayBusy(false);
    }
  }

  async function testRelay() {
    setRelayBusy(true);
    setRelayMsg('');
    try {
      await api('/api/mcp/relay-test', { method: 'POST', body: JSON.stringify({ channel: 'email' }) });
      setRelayMsg(t('agent.emailOk'));
    } catch {
      setRelayMsg('');
    } finally {
      setRelayBusy(false);
    }
  }

  async function copyCommand() {
    try {
      await navigator.clipboard.writeText(FUNNEL_COMMAND);
      setCmdCopied(true);
      setTimeout(() => setCmdCopied(false), 2000);
    } catch {}
  }

  async function copy() {
    if (!text) return;
    try {
      const saved = await api<McpInfo>('/api/mcp/rotate-token', { method: 'POST', body: '{}' });
      const freshToken = saved?.token || token;
      const fresh =
        preset === 'instinct'
          ? buildHttpGetInstructions(endpoint, freshToken)
          : buildAgentInstructions(
              endpoint,
              freshToken,
              data?.tools ?? [],
              preset === 'muse' ? 'Muse' : 'My agent',
            );
      await navigator.clipboard.writeText(fresh);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {}
  }

  const mono = {
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
    fontSize: 12,
    lineHeight: 1.5,
  } as const;

  return (
    <section className="ob-step">
      <div className="ob-welcome-content">
        <div
          role="group"
          aria-label={t('agent.language')}
          style={{ display: 'flex', gap: 8, justifyContent: 'center', marginBottom: 16 }}
        >
          {([['en', 'English'], ['es', 'Español']] as const).map(([code, label]) => (
            <button
              key={code}
              type="button"
              aria-pressed={locale === code}
              onClick={() => {
                setLocale(code);
                setLocaleState(code);
              }}
              style={{
                cursor: 'pointer',
                padding: '6px 14px',
                borderRadius: 999,
                fontSize: 13,
                background: locale === code ? 'rgba(255,255,255,0.12)' : 'transparent',
                border:
                  locale === code
                    ? '1px solid rgba(255,255,255,0.28)'
                    : '1px solid rgba(255,255,255,0.14)',
              }}
            >
              {label}
            </button>
          ))}
        </div>

        <h1 className="ob-welcome-wordmark" aria-label="Nod +MCP">
          <NodGlyph size={44} mode="bounce" className="ob-welcome-mark" />
          <span aria-hidden="true">Nod</span>
          <HandwrittenMcpBadge />
        </h1>
        <p className="ob-welcome-copy" style={{ fontWeight: 600, marginBottom: 6 }}>
          {t('agent.title')}
        </p>
        <p className="ob-welcome-copy">{t('agent.copy')}</p>

        <div
          style={{
            textAlign: 'left',
            border: '1px solid rgba(255,255,255,0.14)',
            borderRadius: 14,
            padding: '14px 16px',
            margin: '18px 0',
          }}
        >
          <strong style={{ display: 'block', fontSize: 14, marginBottom: 10 }}>
            {t('agent.setupTitle')}
          </strong>
          <ol style={{ margin: 0, paddingLeft: 20, display: 'grid', gap: 12, fontSize: 13 }}>
            <li>
              {t('agent.step1')}{' '}
              <a href="https://tailscale.com/download" target="_blank" rel="noreferrer">
                tailscale.com/download
              </a>
            </li>
            <li>
              {t('agent.stepLogin')}
            </li>
            <li>
              {t('agent.step2')}
              <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 6 }}>
                <code
                  style={{
                    ...mono,
                    background: 'rgba(0,0,0,0.28)',
                    padding: '6px 10px',
                    borderRadius: 8,
                  }}
                >
                  {FUNNEL_COMMAND}
                </code>
                <Button variant="secondary" size="sm" onClick={copyCommand}>
                  {cmdCopied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
                  {cmdCopied ? t('agent.copied') : t('agent.copyCmd')}
                </Button>
              </div>
            </li>
            <li>
              {t('agent.step3')}
              <div style={{ display: 'flex', gap: 8, marginTop: 6 }}>
                <input
                  type="text"
                  value={publicUrl}
                  spellCheck={false}
                  placeholder="https://mi-mac.mi-tailnet.ts.net"
                  onChange={(event) => setPublicUrl(event.target.value)}
                  style={{
                    ...mono,
                    flex: 1,
                    padding: '8px 10px',
                    borderRadius: 8,
                    border: '1px solid rgba(255,255,255,0.18)',
                    background: 'rgba(0,0,0,0.22)',
                    color: 'inherit',
                  }}
                />
                <Button variant="secondary" size="sm" onClick={saveUrl} disabled={saving}>
                  {t('agent.saveUrl')}
                </Button>
              </div>
              <p style={{ margin: '8px 0 0', fontSize: 12, opacity: 0.8 }}>
                {localOnly ? t('agent.urlLocal') : `${t('agent.urlOk')} ${endpoint}`}
              </p>
            </li>
            <li>
              {t('agent.stepEmail')}
              <div style={{ display: 'flex', gap: 8, marginTop: 6 }}>
                <input
                  type="email"
                  value={relayEmail}
                  spellCheck={false}
                  placeholder="tu-agente@ejemplo.com"
                  onChange={(event) => setRelayEmail(event.target.value)}
                  style={{
                    ...mono,
                    flex: 1,
                    padding: '8px 10px',
                    borderRadius: 8,
                    border: '1px solid rgba(255,255,255,0.18)',
                    background: 'rgba(0,0,0,0.22)',
                    color: 'inherit',
                  }}
                />
                <Button variant="secondary" size="sm" onClick={saveRelay} disabled={relayBusy}>
                  {t('agent.saveEmail')}
                </Button>
                <Button variant="ghost" size="sm" onClick={testRelay} disabled={relayBusy || !relayEmail.trim()}>
                  {t('agent.testEmail')}
                </Button>
              </div>
              {relayMsg ? (
                <p style={{ margin: '8px 0 0', fontSize: 12, opacity: 0.8 }}>{relayMsg}</p>
              ) : null}
            </li>
          </ol>
          <p style={{ margin: '12px 0 0', fontSize: 12, opacity: 0.8 }}>{t('agent.firstTime')}</p>
        </div>

        {error ? <Notice>{error}</Notice> : null}

        <ul className="ob-welcome-points" style={{ textAlign: 'left' }}>
          {presets.map((item) => {
            const active = preset === item.id;
            return (
              <li key={item.id} className="ob-welcome-point">
                <button
                  type="button"
                  aria-pressed={active}
                  onClick={() => setPreset(item.id)}
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    alignItems: 'flex-start',
                    gap: 4,
                    width: '100%',
                    textAlign: 'left',
                    cursor: 'pointer',
                    padding: '12px 14px',
                    borderRadius: 12,
                    background: active ? 'rgba(255,255,255,0.08)' : 'transparent',
                    border: active ? '1px solid rgba(255,255,255,0.22)' : '1px solid transparent',
                  }}
                >
                  <strong style={{ display: 'block', fontSize: 14, lineHeight: 1.3 }}>
                    {item.name}
                  </strong>
                  <span style={{ display: 'block', fontSize: 13, lineHeight: 1.4, opacity: 0.72 }}>
                    {item.text}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>

        {!token && text ? <Notice>{t('agent.tokenNote')}</Notice> : null}

        {text ? (
          <>
            <p className="ob-welcome-copy" style={{ marginTop: 18 }}>
              {t('agent.hint')}
            </p>
            <textarea
              readOnly
              value={text}
              rows={12}
              spellCheck={false}
              style={{
                ...mono,
                width: '100%',
                borderRadius: 12,
                padding: 14,
                resize: 'vertical',
                background: 'rgba(0,0,0,0.28)',
                border: '1px solid rgba(255,255,255,0.14)',
                color: 'inherit',
              }}
            />
            <div style={{ marginTop: 10 }}>
              <Button variant="secondary" onClick={copy}>
                {copied ? <Check size={16} aria-hidden="true" /> : <Copy size={16} aria-hidden="true" />}
                {copied ? t('agent.copied') : t('agent.copyButton')}
              </Button>
            </div>
          </>
        ) : null}
      </div>
      <Footer show onBack={onBack} onNext={onNext} nextLabel={t('agent.continue')} />
    </section>
  );
}
