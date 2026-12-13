import type { ModelTraceDelivery } from '../../ports/traces.ts';

export function createN8nTraces(_options: {
  url?: string;
  token?: string;
  request?: typeof fetch;
}): ModelTraceDelivery | undefined {
  return undefined;
}
