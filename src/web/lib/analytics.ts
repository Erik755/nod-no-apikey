import type { AnalyticsConfiguration } from '../../shared/analytics';
import type { AttachmentKind } from '../../shared/attachment-kind';
import type { ModelProvider } from '../../shared/models';
import type {
  OnboardingStep,
  ProfileCompanySize,
  ProfileScope,
  ProfileWhoFor,
} from '../../shared/onboarding';
import type { Presentation } from '../../shared/presentation';

export type ScheduleNoticeKind =
  | 'failed_model'
  | 'failed_usage'
  | 'failed_offline'
  | 'failed_other'
  | 'ran_late'
  | 'ran_after_skips';

export type SleepNoticeSettings = 'off' | 'on' | 'unknown';

type AnalyticsEvents = {
  app_opened: {
    entry: 'native_setup' | 'app_ui';
    server_connection_telemetry_available?: true;
    login_item?: 'registered' | 'not_registered' | 'unknown';
    since_boot?: 'under_5m' | 'under_1h' | 'over_1h';
  };
  login_item_observed: { login_item: 'registered' | 'not_registered' };
  onboarding_step_viewed: {
    step: OnboardingStep;
    direction: 'forward' | 'back';
  };
  onboarding_step_skipped: { step: 'email' | 'notifications' };
  onboarding_profile_answered: {
    scope: ProfileScope | 'skipped';
    role_owner: boolean;
    role_freelance: boolean;
    role_agency: boolean;
    role_engineering: boolean;
    role_product: boolean;
    role_gtm: boolean;
    role_manager: boolean;
    role_student: boolean;
    role_not_working: boolean;
    role_other: boolean;
    who_for: ProfileWhoFor | 'skipped' | 'not_asked';
    company_size: ProfileCompanySize | 'skipped' | 'not_asked';
    job_email: boolean;
    job_calendar: boolean;
    job_meetings: boolean;
    job_errands: boolean;
    job_research: boolean;
    job_routines: boolean;
    job_other: boolean;
  };
  onboarding_community_opened: { channel: 'discord' | 'forum' };
  onboarding_updates_email_submitted: undefined;
  local_setting_changed:
    | { setting: 'theme'; value: 'light' | 'dark' | 'system' }
    | {
        setting: 'launch_at_login' | 'keep_awake' | 'desktop_notifications' | 'notification_sound';
        value: 'enabled' | 'disabled';
      }
    | { setting: 'browser_notifications'; value: 'enabled' | 'disabled' | 'dismissed' };
  notification_opened: { kind: 'reply' };
  app_connection_completed: { entry: 'apps' | 'chat' | 'onboarding' | 'manage' | 'suggestions' };
  app_connection_chat_requested: undefined;
  presentation_viewed: { kind: Presentation['type'] };
  presentation_action: {
    kind: Presentation['type'];
    action: 'open' | 'copy' | 'pass';
    location: 'message' | 'drawer';
  };
  schedule_notice_viewed: { kind: ScheduleNoticeKind };
  schedule_notice_action: {
    kind: ScheduleNoticeKind;
    action: 'run_now' | 'models' | 'usage' | 'server';
  };
  answer_choices_viewed: { multiple: boolean; option_count: number };
  answer_choices_selected: { multiple: boolean; option_count: number; selected_count: number };
  phone_offer_viewed: { path: 'chat' | 'form' };
  phone_offer_answered: { choice: 'telegram' | 'whatsapp' | 'not_now'; path: 'chat' | 'form' };
  sleep_notice_viewed: { settings: SleepNoticeSettings };
  sleep_notice_answered: { settings: SleepNoticeSettings; choice: 'turn_on' | 'not_now' | 'ok' };
  team_bots_card_viewed: { location: 'sidebar' | 'sidebar_popover' | 'mobile_menu' };
  team_bots_notify_clicked: { location: 'sidebar' | 'sidebar_popover' | 'mobile_menu' };
  team_bots_card_dismissed: { location: 'sidebar' | 'sidebar_popover' | 'mobile_menu' };
  bots_intro_answered: { choice: 'create' | 'later' | 'close' };
  artifact_viewed: { kind: AttachmentKind | 'file'; location: 'message' | 'drawer' };
  artifact_action: {
    kind: AttachmentKind | 'file';
    location: 'message' | 'drawer' | 'commands' | 'composer';
    action:
      'copy' | 'download' | 'download_requested' | 'open' | 'print' | 'reveal' | 'reuse_requested';
  };
  settings_viewed: {
    tab:
      | 'general'
      | 'notifications'
      | 'models'
      | 'voice'
      | 'memory'
      | 'skills'
      | 'computer'
      | 'privacy';
  };
  chat_message_sent: {
    has_attachments: boolean;
    is_reply: boolean;
    source:
      | 'composer'
      | 'task_card'
      | 'ask_nod'
      | 'pass'
      | 'task_reply'
      | 'answer_choice'
      | 'approval_card';
    input: 'text' | 'voice';
  };
  chat_stop_requested: undefined;
  task_card_started: {
    kind?: 'immediate' | 'ongoing';
    origin: 'learned' | 'common' | 'fixed' | 'helper';
    position: number;
  };
  setup_link_clicked: { setup: 'app' | 'vault' | 'browser' };
  browser_handoff_action: { action: 'done' | 'back' | 'reload' | 'expand' | 'collapse' };
  message_reaction_changed: {
    operation: 'add' | 'remove' | 'change';
    reaction: 'thumbs_up' | 'heart' | 'joy' | 'party' | 'wow' | 'pray' | 'thumbs_down' | 'other';
    method: 'quick' | 'picker' | 'double_click' | 'menu' | 'pin';
    role: 'assistant' | 'user';
  };
  message_action: {
    action: 'copy' | 'reply';
    role: 'assistant' | 'user';
    method: 'button' | 'context_menu';
  };
  app_connect_clicked: {
    entry: 'apps' | 'chat' | 'onboarding' | 'manage' | 'suggestions';
    result: 'opened' | 'needs_access_setup' | 'channels';
  };
  model_selected: {
    provider: ModelProvider | 'other';
    entry: 'settings' | 'onboarding';
    recommended: boolean;
    source?: 'picker' | 'alternative';
  };
  attachment_added: {
    method: 'picker' | 'drop' | 'paste';
    kind: 'image' | 'pdf' | 'other';
    count: '1' | '2-5' | '6+';
  };
  task_action: {
    action:
      | 'expand'
      | 'stop'
      | 'show_in_chat'
      | 'open_browser'
      | 'show_activity'
      | 'show_commands'
      | 'reply';
  };
  tab_viewed: { page: 'apps'; tab: 'all' | 'connected' };
  ui_error: {
    area: 'application' | 'onboarding' | 'chat' | 'settings' | 'apps' | 'models';
    action: 'load' | 'save' | 'send' | 'connect' | 'disconnect' | 'prepare' | 'stop' | 'render';
  };
};

export type AnalyticsProperties<Event extends keyof AnalyticsEvents> = NonNullable<
  AnalyticsEvents[Event]
>;

export type AnalyticsSurveyQuestion = {
  id: string;
  text: string;
  optional: boolean;
} & ({ kind: 'rating'; scale: 3 | 5 | 7 | 10; low?: string; high?: string } | { kind: 'open' });

export type AnalyticsSurvey = {
  id: string;
  iteration: number | null;
  questions: AnalyticsSurveyQuestion[];
};

export function setAnalyticsClient(_client: unknown) {}

export function configureAnalytics(
  _next: AnalyticsConfiguration | undefined,
  _nextSurface?: 'web' | 'desktop',
) {}

export function captureAnalytics<Event extends keyof AnalyticsEvents>(
  _event: Event,
  ..._args: AnalyticsEvents[Event] extends undefined ? [] : [AnalyticsEvents[Event]]
) {}

export function analyticsForCurrentSession(): typeof captureAnalytics {
  return captureAnalytics;
}

export function watchAnalyticsSurvey(listener: (survey?: AnalyticsSurvey) => void) {
  listener(undefined);
  return () => {};
}

export function surveyKey(survey: AnalyticsSurvey) {
  return survey.iteration ? `${survey.id}_${survey.iteration}` : survey.id;
}

export function captureSurvey(
  _event: 'shown' | 'sent' | 'dismissed',
  _survey: AnalyticsSurvey,
  _response?: {
    submission: string;
    answers?: Record<string, number | string>;
    completed?: boolean;
  },
) {}

export function appConnectionAnalytics(
  _entry: AnalyticsEvents['app_connection_completed']['entry'],
) {
  return {
    complete() {},
    transfer(_id: string) {},
  };
}

export function takeAppConnectionAnalytics(_id: string): (() => void) | undefined {
  return undefined;
}

export function observeAnalyticsView<
  Event extends
    | 'presentation_viewed'
    | 'artifact_viewed'
    | 'answer_choices_viewed'
    | 'phone_offer_viewed'
    | 'schedule_notice_viewed'
    | 'sleep_notice_viewed'
    | 'team_bots_card_viewed',
>(_element: HTMLElement, _key: string, _event: Event, _properties: AnalyticsEvents[Event]) {
  return () => {};
}

export function capturePageview(_path: string) {}
