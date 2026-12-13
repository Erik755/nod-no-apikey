import type { UsageTelemetry } from '../../ports/provider-usage.ts';

export function createOtlpTelemetry(_endpoint?: string): UsageTelemetry | undefined {
  return undefined;
}
