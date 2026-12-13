import type { OnboardingEmailDelivery } from '../../ports/onboarding-email.ts';

export function createN8nOnboardingEmail(_options: {
  url?: string;
  request?: typeof fetch;
}): OnboardingEmailDelivery {
  return {
    configured: false,
    async submit() {
      return false;
    },
  };
}
