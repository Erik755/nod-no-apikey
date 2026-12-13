export function BrandMark({ small = false }: { small?: boolean }) {
  return (
    <span className={`brand-glyph ${small ? 'brand-glyph-small' : ''}`} aria-hidden="true">
      <svg viewBox="0 0 32 32" fill="none">
        <circle cx="16" cy="16" r="10" stroke="currentColor" strokeWidth="4" />
        <circle cx="25" cy="6" r="4" fill="var(--brand-pink)" />
      </svg>
    </span>
  );
}

export function HandwrittenMcpBadge({ compact = false }: { compact?: boolean }) {
  return (
    <span
      className={`handwritten-mcp ${compact ? 'handwritten-mcp-compact' : ''}`}
      aria-label="+MCP"
      title="Nod +MCP (External Agents, No API Key)"
    >
      <svg viewBox="0 0 116 44" fill="none" aria-hidden="true">
        <path
          d="M11 22.5 C15 21.8 20.5 21.1 25.5 20.8 M18.2 13.5 C18.5 18.2 17.8 24.5 18.4 30.2"
          stroke="currentColor"
          strokeWidth="2.9"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <path
          d="M32.5 31.2 C33.4 24.5 34.4 16.8 35.8 11.4 C38.5 16.4 41.2 21.8 43.2 25.5 C45.8 20.5 49.4 14.8 52.5 10.6 C52.2 17.8 51.6 24.5 52.4 30.8"
          stroke="currentColor"
          strokeWidth="2.8"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <path
          d="M76.5 14.5 C71.5 10.8 63.4 12.6 60.8 19.6 C58.6 25.8 62.6 31.8 70.5 30.8 C74.2 30.3 76.8 28.4 79.2 26.2"
          stroke="currentColor"
          strokeWidth="2.8"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <path
          d="M86.2 31.4 C86.9 23.6 87.6 16.5 88.4 10.8 C94.2 9.8 102.6 10.4 103.5 15.6 C104.2 19.8 98.4 22.5 88.2 22.2"
          stroke="currentColor"
          strokeWidth="2.8"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <path
          d="M15 36.8 C42 33.4 74 32.8 105 34.2"
          stroke="currentColor"
          strokeWidth="1.9"
          strokeLinecap="round"
          opacity="0.72"
        />
      </svg>
    </span>
  );
}
