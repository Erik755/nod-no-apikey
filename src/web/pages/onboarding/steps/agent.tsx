import { useMemo, useState } from 'react';
import { Check, Copy } from '../../../components/icons';
import { Button, Notice } from '../../../components/ui';
import {
  buildAgentInstructions,
  buildHttpGetInstructions,
} from '../../../components/mcp-agent-settings';
import { usePageData } from '../../../hooks/use-page-data';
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

const presets: { id: Preset; name: string; text: string }[] = [
  {
    id: 'instinct',
    name: 'Instinct',
    text: 'Paste the block into your conversation with Instinct. It connects over HTTP JSON.',
  },
  {
    id: 'muse',
    name: 'Muse',
    text: 'Add Nod as an MCP connector (Streamable HTTP) and paste the block into Muse.',
  },
  {
    id: 'custom',
    name: 'Custom agent',
    text: 'Any MCP client: Cursor, Claude Code, Gemini, Codex, or your own.',
  },
];

export function AgentConnect({ onNext, onBack }: StepProps) {
  const { data, error } = usePageData<McpInfo>('/api/mcp/info');
  const [preset, setPreset] = useState<Preset>('instinct');
  const [copied, setCopied] = useState(false);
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
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {}
  }

  return (
    <section className="ob-step ob-welcome">
      <div className="ob-welcome-content">
        <h1 className="ob-welcome-wordmark" aria-label="Connect your agent">
          <span aria-hidden="true">Connect your agent</span>
        </h1>
        <p className="ob-welcome-copy">
          Nod has no brain of its own. Your agent does the thinking; Nod hands it your computer.
        </p>
        <ul className="ob-welcome-points">
          {presets.map((item) => (
            <li key={item.id} className="ob-welcome-point">
              <button
                type="button"
                aria-pressed={preset === item.id}
                onClick={() => setPreset(item.id)}
                style={{ textAlign: 'left', width: '100%', background: 'none', border: 0, padding: 0, cursor: 'pointer' }}
              >
                <strong>{item.name}</strong>
                <span>{item.text}</span>
              </button>
            </li>
          ))}
        </ul>
        {error ? <Notice>{error}</Notice> : null}
        {!token && text ? (
          <Notice>
            Your token is not unlocked yet. You can copy it later from Settings → MCP Agent.
          </Notice>
        ) : null}
        {text ? (
          <>
            <p className="ob-welcome-copy">
              Copy this block and paste it into your conversation with the agent. That is the whole
              connection.
            </p>
            <textarea
              readOnly
              value={text}
              rows={10}
              spellCheck={false}
              style={{
                width: '100%',
                fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                fontSize: 12,
                lineHeight: 1.45,
                borderRadius: 12,
                padding: 12,
                resize: 'vertical',
              }}
            />
            <Button variant="secondary" onClick={copy}>
              {copied ? <Check size={16} aria-hidden="true" /> : <Copy size={16} aria-hidden="true" />}
              {copied ? 'Copied' : 'Copy instructions'}
            </Button>
          </>
        ) : null}
      </div>
      <Footer show onBack={onBack} onNext={onNext} nextLabel="Continue" />
    </section>
  );
}
