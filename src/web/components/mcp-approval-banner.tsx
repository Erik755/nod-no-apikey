import { useCallback, useEffect, useState } from 'react';
import { api, post } from '../lib/api';
import { Button } from './ui';

type ControlApprovalItem = {
  id: string;
  action: string;
  title: string;
  detail: string;
  controllerName: string;
  status: string;
  createdAt: string;
};

export function McpApprovalBanner() {
  const [items, setItems] = useState<ControlApprovalItem[]>([]);
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await api<{ ok: boolean; approvals: ControlApprovalItem[] }>(
        '/api/mcp/control-approvals',
      );
      if (Array.isArray(res.approvals)) {
        setItems(res.approvals);
      }
    } catch {}
  }, []);

  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), 3000);
    return () => clearInterval(timer);
  }, [load]);

  if (!items.length) return null;

  async function decide(id: string, approved: boolean) {
    setBusyId(id);
    try {
      await post(`/api/mcp/control-approvals/${id}`, { approved });
      await load();
    } catch {
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: '8px',
        marginBottom: '8px',
      }}
      role="region"
      aria-label="Aprobaciones pendientes de agentes"
    >
      {items.map((item) => (
        <div
          key={item.id}
          style={{
            border: '1px solid var(--border, #e5e7eb)',
            borderRadius: '12px',
            padding: '10px 12px',
            background: 'var(--surface, #fff)',
            display: 'flex',
            flexDirection: 'column',
            gap: '6px',
            fontSize: '13px',
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: '8px' }}>
            <strong>{item.title}</strong>
            <span style={{ opacity: 0.7 }}>{item.controllerName}</span>
          </div>
          <div style={{ opacity: 0.85, whiteSpace: 'pre-wrap' }}>{item.detail}</div>
          <div style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end' }}>
            <Button
              type="button"
              variant="secondary"
              disabled={busyId === item.id}
              onClick={() => void decide(item.id, false)}
            >
              Rechazar
            </Button>
            <Button
              type="button"
              disabled={busyId === item.id}
              onClick={() => void decide(item.id, true)}
            >
              Aprobar
            </Button>
          </div>
        </div>
      ))}
    </div>
  );
}
