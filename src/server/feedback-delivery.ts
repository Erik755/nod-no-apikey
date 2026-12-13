import type { FeedbackDelivery } from '../ports/feedback.ts';
import { createN8nFeedback } from '../providers/n8n/feedback.ts';

export function createFeedbackDelivery(
  _env: Record<string, string | undefined> = process.env,
): FeedbackDelivery {
  return createN8nFeedback({ enabled: false });
}
