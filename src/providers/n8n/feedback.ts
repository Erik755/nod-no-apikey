import type { FeedbackDelivery, FeedbackEnvelope } from '../../ports/feedback.ts';
import type { FeedbackReceipt } from '../../shared/feedback.ts';

export function createN8nFeedback(_options: {
  enabled?: boolean;
  url?: string;
  token?: string;
  receiptUrlPrefix?: string;
  recipient?: string;
  request?: typeof fetch;
}): FeedbackDelivery {
  const reject = async (
    input: FeedbackEnvelope | { action: 'status'; submissionId: string; payloadHash: string },
  ): Promise<FeedbackReceipt> => ({
    submissionId: input.submissionId,
    status: 'rejected',
  });
  return {
    configured: false,
    recipient: null,
    submit: reject,
    status: (submissionId, payloadHash) => reject({ action: 'status', submissionId, payloadHash }),
  };
}
