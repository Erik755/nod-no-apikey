import { useMemo, useState } from 'react';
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
  localEndpoint: string;
  publicUrl: string;
  tunnelUrl: string;
  activeEndpoint: string;
  token?: string;
  tools: string[];
};

type Preset = 'instinct' | 'muse' | 'custom';



export function AgentConnect({ onNext, onBack }: StepProps) {
  const { data, error } = usePageData<McpInfo>('/api/mcp/info');
  const [preset, setPreset] = useState<Preset>('instinct');
  const [copied, setCopied] = useState(false);
  const [locale, setLocaleState] = useState<Locale>(getLocale());

  const presets: { id: Preset; name: string; text: string }[] = [
    { id: 'instinct', name: 'Instinct', text: t('agent.instinct.text') },
    { id: 'muse', name: 'Muse', text: t('agent.muse.text') },
    { id: 'custom', name: t('agent.custom.name'), text: t('agent.custom.text') },
  ];
  const endpoint =
    data?.activeEndpoint || data?.publicUrl || data?.tunnelUrl || data?.localEndpoint || '';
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
        <p className="ob-welcome-copy">
          {t('agent.copy')}
        </p>
        <ul className="ob-welcome-points">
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
        {error ? <Notice>{error}</Notice> : null}
        {!token && text ? (
          <Notice>
            {t('agent.tokenNote')}
          </Notice>
        ) : null}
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
                width: '100%',
                fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                fontSize: 12,
                lineHeight: 1.5,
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
                {copied ? (
                  <Check size={16} aria-hidden="true" />
                ) : (
                  <Copy size={16} aria-hidden="true" />
                )}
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
