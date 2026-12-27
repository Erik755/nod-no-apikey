import type { IncomingMessage, ServerResponse } from 'node:http';

export type McpMessageLifecycleState =
  'received' | 'claimed' | 'answered' | 'action_done' | 'failed';

export type McpMessageOrigin = 'floating_hud' | 'nod_window';

export type McpHudMode = 'collapsed' | 'preview' | 'agents' | 'chat';

export interface McpMessageAttachment {
  id: string;
  name: string;
  mimeType: string;
  size?: number;
  path?: string;
  url?: string;
  downloadUrl?: string;
  base64Url?: string;
  localPath?: string;
}

export interface McpUserAttentionState {
  status: 'idle' | 'typing' | 'hud_focused' | 'hud_open';
  busy: boolean;
  avoidFocusSteal: boolean;
  user_typing: boolean;
  typing: boolean;
  typing_window: McpMessageOrigin | null;
  hudOpen: boolean;
  hudFocused: boolean;
  hudMode: McpHudMode;
  updatedAt: string;
}

export interface McpMessageSummary {
  id: string;
  seq: number;
  threadId: string;
  role: string;
  text: string;
  turnId: string | null;
  botId: string | null;
  agentId: string;
  agentName: string;
  origin?: McpMessageOrigin;
  windowLabel?: 'ventana_flotante' | 'ventana_principal';
  fromFloatingHud?: boolean;
  interrupted?: boolean;
  attachments?: McpMessageAttachment[];
  status?: McpMessageLifecycleState;
  reaction?: string | null;
  claimedBy?: string | null;
  createdAt: string;
}

export interface McpAgentSummary {
  agentId: string;
  agentName: string;
  isDefault: boolean;
  job: string;
  threadId: string;
  lastMessage: {
    id: string;
    role: string;
    text: string;
    createdAt: string;
  } | null;
}

export interface McpTurnSummary {
  id: string;
  status: string;
  source: string;
  channel: string;
  botId: string | null;
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
}

export interface McpPendingApproval {
  id: string;
  turnId: string;
  confirmationMessageId: string | null;
  action: string;
  title: string | null;
  question: string | null;
  args: unknown;
  createdAt: string;
}

export interface McpBotSummary {
  id: string;
  name: string;
  job: string;
  status: string;
}

export interface McpTaskSummary {
  id: string;
  title: string;
  status: string;
  now: string;
  result: string;
  question: string | null;
  updatedAt: string;
}

export interface McpListeningState {
  mode: 'live' | 'fallback' | 'disconnected';
  since: string;
  activeLongPolls: number;
  lastPollAt: string | null;
}

export interface McpInstructionsAckRecord {
  agent: string;
  version: string;
  acknowledgedAt: string;
  note?: string;
}

export interface McpUpdateCheckInfo {
  latestVersion: string | null;
  updateAvailable: boolean;
  releaseUrl: string | null;
  checkedAt: string | null;
}

export interface McpUnackedMessageSummary {
  id: string;
  seq: number;
  text: string;
  createdAt: string;
  elapsedMs: number;
}

export interface McpStatusResult {
  threadId: string;
  version?: string;
  commit?: string;
  update?: McpUpdateCheckInfo;
  instructionsVersion?: string;
  instructionsAck?: McpInstructionsAckRecord | null;
  listening?: McpListeningState;
  unackedWarningMs?: number;
  unackedMessages?: McpUnackedMessageSummary[];
  configuration: {
    provider: string;
    model: string;
    llmReady: boolean;
    integrationsReady: boolean;
  };
  activeController?: {
    connected: boolean;
    alive?: boolean;
    presence?: 'online' | 'stale' | 'offline';
    id: string | null;
    name: string | null;
    source: 'external_mcp' | 'nod_llm' | 'none';
    updatedAt: string;
    lastSeenAt?: string;
    profiles: Array<{ id: string; name: string }>;
  };
  capabilities: {
    directComputerUse: boolean;
    directBrowser: boolean;
    directWorkspace: boolean;
    nodLlm: boolean;
    browserAudioToSystemSpeakers: boolean;
    openNativeBrowser: boolean;
  };
  activeTurns: McpTurnSummary[];
  pendingApprovals: McpPendingApproval[];
  bots: McpBotSummary[];
  userAttention?: McpUserAttentionState;
}

export interface McpInstructionInput {
  text: string;
  botId?: string;
  replyToMessageId?: string;
  wait?: boolean;
  timeoutMs?: number;
}

export interface McpInstructionResult {
  threadId: string;
  turnId: string;
  messageId?: string;
  status: string;
  completed: boolean;
  replies: McpMessageSummary[];
  pendingApprovals: McpPendingApproval[];
  error: string | null;
}

export interface McpTurnDetailResult {
  turn: McpTurnSummary;
  messages: McpMessageSummary[];
  pendingApprovals: McpPendingApproval[];
}

export interface McpMessagesQuery {
  limit?: number;
  botId?: string;
  agentId?: string;
}

export interface McpMessagesResult {
  threadId: string;
  messages: McpMessageSummary[];
}

export interface McpWaitMessageInput {
  timeoutSec?: number;
  after?: string;
  afterSeq?: number;
  agentId?: string;
}

export interface McpWaitMessageResult {
  timeout: boolean;
  threadId: string;
  lastMessageId: string | null;
  lastSeq: number | null;
  agentId?: string;
  agentName?: string;
  message?: McpMessageSummary;
  activeController: {
    connected: boolean;
    id: string | null;
    name: string | null;
  };
}

export interface McpReactMessageInput {
  messageId: string;
  reaction: string | null;
}

export interface McpReactMessageResult {
  ok: true;
  messageId: string;
  reaction: string | null;
}

export interface McpApprovalDecisionInput {
  approvalId: string;
  approved: boolean;
  comment?: string;
}

export interface McpApprovalDecisionResult {
  approvalId: string;
  approved: boolean;
  threadId: string;
  turnId: string;
  messageId?: string;
}

export interface McpStopInput {
  botId?: string;
  all?: boolean;
}

export type McpComputerOp =
  | 'permissions'
  | 'apps'
  | 'windows'
  | 'open'
  | 'activate'
  | 'snapshot'
  | 'find'
  | 'screenshot'
  | 'press'
  | 'click'
  | 'move'
  | 'hover'
  | 'scroll'
  | 'focus'
  | 'select'
  | 'set_value'
  | 'type'
  | 'key'
  | 'waitUntil'
  | 'wait_until'
  | 'batch'
  | 'sleep'
  | 'open_native_browser';

export type McpComputerCondition = 'appear' | 'disappear' | 'change';

export interface McpComputerInput {
  op: McpComputerOp;
  url?: string;
  app?: string;
  bundle?: string;
  pid?: number;
  window?: string;
  ref?: string;
  stableId?: string;
  role?: string;
  label?: string;
  contains?: string;
  text?: string;
  option?: string;
  keys?: string;
  menu?: boolean;
  x?: number;
  y?: number;
  path?: string;
  durationMs?: number;
  steps?: number;
  clicks?: number;
  button?: 'left' | 'right';
  direction?: 'up' | 'down' | 'left' | 'right';
  amount?: number;
  condition?: McpComputerCondition;
  timeoutMs?: number;
  pollMs?: number;
  includeSnapshot?: boolean;
  includeBounds?: boolean;
  fullScreen?: boolean;
  waitAfterMs?: number;
  stopOnError?: boolean;
  ops?: McpComputerInput[];
}

export interface McpComputerResult {
  data: Record<string, unknown>;
  imageBase64?: string;
}

export type McpBrowserOp =
  | 'open'
  | 'snapshot'
  | 'click'
  | 'fill'
  | 'type'
  | 'press'
  | 'scroll'
  | 'select'
  | 'check'
  | 'uncheck'
  | 'hover'
  | 'back'
  | 'forward'
  | 'reload'
  | 'tab_list'
  | 'tab_switch'
  | 'evaluate'
  | 'wait'
  | 'screenshot'
  | 'open_native_browser';

export interface McpBrowserInput {
  action: McpBrowserOp;
  url?: string;
  selector?: string;
  ref?: string;
  text?: string;
  value?: string;
  key?: string;
  script?: string;
  tabId?: string;
  direction?: 'up' | 'down';
  amount?: number;
  waitMs?: number;
  x?: number;
  y?: number;
  offset?: number;
  load?: 'load' | 'domcontentloaded' | 'networkidle';
}

export interface McpBrowserResult {
  text?: string;
  url?: string;
  imageBase64?: string;
}

export interface McpWorkspaceExecInput {
  command: string;
  timeoutMs?: number;
}

export interface McpWorkspaceExecResult {
  exitCode: number;
  output: string;
  truncated?: boolean;
}

export interface McpPostReplyInput {
  text: string;
  botId?: string;
  agentId?: string;
  replyToMessageId?: string;
}

export interface McpPostReplyResult {
  ok: true;
  threadId: string;
  messageId: string;
  agentId: string;
  agentName: string;
  deduplicated?: boolean;
  published?: boolean;
  alreadyAnswered?: boolean;
  reason?: 'already_answered';
  textDiscarded?: boolean;
  pushedToClients?: number;
  createdAt?: string;
}

export type McpLocalFileOp = 'write' | 'mkdir' | 'list' | 'read' | 'delete';

export interface McpLocalFileInput {
  op: McpLocalFileOp;
  path: string;
  text?: string;
  b64?: string;
  append?: boolean;
  encoding?: 'utf8' | 'base64';
}

export interface McpLocalFileResult {
  op: McpLocalFileOp;
  path: string;
  bytes?: number;
  appended?: boolean;
  text?: string;
  b64?: string;
  entries?: Array<{ name: string; kind: 'file' | 'dir'; size?: number }>;
}

export interface McpSkillSummary {
  name: string;
  description: string;
}

export interface McpSkillDetail extends McpSkillSummary {
  content: string;
}

export interface McpServerHandlers {
  getStatus(): Promise<McpStatusResult>;
  getUserAttention(): McpUserAttentionState;
  sendInstruction(input: McpInstructionInput): Promise<McpInstructionResult>;
  getTurn(turnId: string): Promise<McpTurnDetailResult | null>;
  getMessages(input: McpMessagesQuery): Promise<McpMessagesResult>;
  waitMessage(input: McpWaitMessageInput): Promise<McpWaitMessageResult>;
  listAgents(): Promise<{ threadId: string; agents: McpAgentSummary[] }>;
  postReply(input: McpPostReplyInput): Promise<McpPostReplyResult>;
  reactMessage(input: McpReactMessageInput): Promise<McpReactMessageResult>;
  listPendingApprovals(): Promise<McpPendingApproval[]>;
  respondApproval(input: McpApprovalDecisionInput): Promise<McpApprovalDecisionResult>;
  stopExecution(input: McpStopInput): Promise<{ ok: boolean }>;
  listTasks(): Promise<McpTaskSummary[]>;
  listSkills(): Promise<{ ok: true; skills: McpSkillSummary[] }>;
  getSkill(input: { name: string }): Promise<{ ok: true } & McpSkillDetail>;
  computerAction(input: McpComputerInput): Promise<McpComputerResult>;
  browserAction(input: McpBrowserInput): Promise<McpBrowserResult>;
  openNativeBrowser(input: { url: string }): Promise<{ ok: true; url: string; opened: boolean }>;
  heartbeat(): Promise<{
    ok: true;
    at: string;
    activeController: { connected: boolean; id: string | null; name: string | null };
  }>;
  ackInstructions(input: {
    version?: string;
    note?: string;
  }): Promise<{
    ok: true;
    instructionsVersion: string;
    ack: McpInstructionsAckRecord;
  }>;
  workspaceExec(input: McpWorkspaceExecInput): Promise<McpWorkspaceExecResult>;
  localFile(input: McpLocalFileInput): Promise<McpLocalFileResult>;
}

export interface McpHttpAdapter {
  handleHttp(
    request: IncomingMessage,
    response: ServerResponse,
    parsedBody?: unknown,
  ): Promise<void>;
  close(): Promise<void>;
}

export type CreateMcpHttpAdapter = (handlers: McpServerHandlers) => McpHttpAdapter;
