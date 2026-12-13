import type { ProductAnalytics } from '../../ports/analytics.ts';

export function createPostHogAnalytics(): ProductAnalytics {
  return {
    capture() {},
    async setPersonProperties() {
      return false;
    },
    async shutdown() {},
  };
}
