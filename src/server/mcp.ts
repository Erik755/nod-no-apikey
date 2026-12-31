import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { AsyncLocalStorage } from 'node:async_hooks';
import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { readFileSync, watch as watchDir, type FSWatcher } from 'node:fs';
import {
  appendFile,
  cp as copyPath,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename as movePath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { connect as tlsConnect } from 'node:tls';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { Pool } from 'pg';
import { z } from 'zod';
import { MCP_INSTRUCTIONS_VERSION, resolveUnackedMessageWarningMs } from '../shared/mcp-config.ts';
import type {
  CreateMcpHttpAdapter,
  McpAgentSummary,
  McpApprovalDecisionInput,
  McpApprovalDecisionResult,
  McpBotSummary,
  McpBrowserInput,
  McpBrowserResult,
  McpComputerInput,
  McpComputerResult,
  McpHudMode,
  McpInstructionInput,
  McpInstructionResult,
  McpInstructionsAckRecord,
  McpListeningState,
  McpLocalFileInput,
  McpLocalFileResult,
  McpMessageAttachment,
  McpMessageLifecycleState,
  McpMessageOrigin,
  McpMessageSummary,
  McpMessagesQuery,
  McpMessagesResult,
  McpPendingApproval,
  McpUserAttentionState,
  McpPostReplyInput,
  McpPostReplyResult,
  McpReactMessageInput,
  McpReactMessageResult,
  McpServerHandlers,
  McpSkillDetail,
  McpSkillSummary,
  McpStatusResult,
  McpStopInput,
  McpTaskSummary,
  McpTurnDetailResult,
  McpTurnSummary,
  McpUnackedMessageSummary,
  McpUpdateCheckInfo,
  McpWaitMessageInput,
  McpWaitMessageResult,
  McpWorkspaceExecInput,
  McpWorkspaceExecResult,
} from '../ports/mcp-server.ts';
import type { Computer, Workspace } from '../ports/computer.ts';
import type { DesktopControl } from '../ports/desktop.ts';
import type { Bot } from '../shared/bots.ts';
import type { Configuration, Task } from '../shared/contracts.ts';
import {
  authorizeWebSocketUpgrade,
  getAuthenticatedAgent,
  listAllKnownTokensSync,
  readAgentTokensSync,
  rotateAgentToken,
} from './access.ts';
import { acceptWebSocketUpgrade, type RealtimeWsClient } from './realtime-ws.ts';
import { systemShortcut } from './computer-use.ts';
import {
  createSnapshotRefRegistry,
  extractRunningApps,
  matchRunningApp,
  matchSnapshotElement,
  runMacStrictInputBatch,
  type CaptureMetadata,
  type MacBatchInputAction,
  type RunningAppInfo,
  type StableSnapshotElement,
} from './computer-helpers.ts';
import {
  dataRoot as defaultDataRoot,
  ownerId,
  publicOrigin as defaultPublicOrigin,
} from './config.ts';
import { pool as defaultPool } from './db.ts';
import { events, refresh } from './events.ts';
import { isMessageReaction, reactionEmoji } from '../shared/emoji.ts';
import { activeThread, resetThread, stopSignal, stopThread, submitUserMessage } from './thread.ts';

export type McpRelayChannel = 'email' | 'imessage';
export type McpRelayMode = McpRelayChannel | 'both';

export type McpErrorCode =
  | 'controller_not_active'
  | 'token_in_path_deprecated'
  | 'message_already_claimed'
  | 'deduplicated'
  | 'file_too_large'
  | 'not_found'
  | 'unauthorized'
  | 'approval_required'
  | 'owner_approval_required'
  | 'blocked_app'
  | 'user_busy'
  | 'stream_interrupted'
  | 'app_not_found'
  | 'wait_timeout'
  | 'stale_ref'
  | 'invalid_request'
  | 'internal_error';

export interface McpMessageStatusRecord {
  status: McpMessageLifecycleState;
  claimedBy: string | null;
  claimedAt?: string;
  updatedAt: string;
  error?: string;
}

class McpApiError extends Error {
  readonly code: McpErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: McpErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

function toStructuredError(
  error: unknown,
  fallbackMessage: string,
  fallbackCode: McpErrorCode = 'internal_error',
): { ok: false; error: McpErrorCode; message: string; [key: string]: unknown } {
  if (error instanceof McpApiError) {
    return {
      ok: false,
      error: error.code,
      message: error.message,
      ...(error.details ?? {}),
    };
  }
  const message = error instanceof Error ? error.message : fallbackMessage;
  const lower = message.toLowerCase();
  const code: McpErrorCode =
    lower.includes('not found') || lower.includes('enoent')
      ? 'not_found'
      : lower.includes('exceeds') || lower.includes('larger than') || lower.includes('too large')
        ? 'file_too_large'
        : lower.includes('provide ') ||
            lower.includes('invalid ') ||
            lower.includes('must start') ||
            lower.includes('not allowed') ||
            lower.includes('requires ') ||
            lower.includes('cannot delete') ||
            lower.includes('cannot move')
          ? 'invalid_request'
          : fallbackCode;
  return { ok: false, error: code, message };
}

function agentThreadId(baseThreadId: string, botId: string | null): string {
  if (!botId) return baseThreadId;
  const hex = createHash('sha256').update(`${baseThreadId}:${botId}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

const boolInput = z
  .union([z.boolean(), z.enum(['true', 'false'])])
  .transform((value) => (typeof value === 'boolean' ? value : value === 'true'));

export interface McpServerDependencies {
  pool?: Pool;
  ownerId?: string;
  dataRoot?: string;
  localFilesHome?: string;
  publicOrigin?: string;
  serverVersion?: string;
  heartbeatTimeoutMs?: number;
  heartbeatAutoDisconnect?: boolean;
  now?: () => number;
  requireControlApprovals?: boolean;
  openNativeBrowser?: (url: string) => Promise<void>;
  token?: () => Promise<string | undefined>;
  desktop?: DesktopControl;
  computer?: Pick<Computer, 'act' | 'screenshot'>;
  workspace?: Pick<Workspace, 'open' | 'available'>;
  createAdapter: CreateMcpHttpAdapter;
  configuration: () => Configuration;
  submitMessage?: typeof submitUserMessage;
  stopExecution?: (scope: { botId?: string; all?: true }) => Promise<void>;
  listBots?: () => Promise<Bot[]>;
  listTasks?: (threadId?: string) => Promise<Task[]>;
  inputBatch?: (input: { targetPid?: number; actions: MacBatchInputAction[] }) => Promise<{
    focusedApp: string | null;
    results: Array<Record<string, unknown>>;
  }>;
  sendRelay?: (input: {
    channel: McpRelayChannel;
    recipient: string;
    subject: string;
    text: string;
  }) => Promise<void>;
}

const computerStepSchema = z.object({
  op: z.enum([
    'permissions',
    'apps',
    'windows',
    'open',
    'activate',
    'snapshot',
    'find',
    'screenshot',
    'press',
    'click',
    'move',
    'hover',
    'scroll',
    'focus',
    'select',
    'set_value',
    'type',
    'key',
    'sleep',
    'waitUntil',
    'wait_until',
    'open_native_browser',
  ]),
  url: z.string().max(4000).optional(),
  app: z.string().max(255).optional(),
  bundle: z.string().max(255).optional(),
  pid: z.coerce.number().int().positive().optional(),
  window: z.string().max(200).optional(),
  ref: z.string().max(80).optional(),
  stableId: z.string().max(80).optional(),
  role: z.string().max(40).optional(),
  label: z.string().max(200).optional(),
  contains: z.string().max(200).optional(),
  text: z.string().max(100_000).optional(),
  option: z.string().max(200).optional(),
  keys: z.string().max(40).optional(),
  menu: z.boolean().optional(),
  x: z.coerce.number().min(0).max(20_000).optional(),
  y: z.coerce.number().min(0).max(20_000).optional(),
  path: z.string().max(4000).optional(),
  durationMs: z.coerce.number().int().min(0).max(15_000).optional(),
  steps: z.coerce.number().int().min(1).max(200).optional(),
  clicks: z.coerce.number().int().min(1).max(3).optional(),
  button: z.enum(['left', 'right']).optional(),
  direction: z.enum(['up', 'down', 'left', 'right']).optional(),
  amount: z.coerce.number().int().min(1).max(100).optional(),
  condition: z.enum(['appear', 'disappear', 'change']).optional(),
  timeoutMs: z.coerce.number().int().min(100).max(60_000).optional(),
  pollMs: z.coerce.number().int().min(50).max(2000).optional(),
  includeSnapshot: z.boolean().optional(),
  includeBounds: z.boolean().optional(),
  fullScreen: z.boolean().optional(),
  waitAfterMs: z.coerce.number().int().min(0).max(5000).optional(),
});

const terminalTargetPattern =
  /^(com\.apple\.terminal|com\.googlecode\.iterm2|dev\.warp\.warp.*|com\.mitchellh\.ghostty|net\.kovidgoyal\.kitty|(io|org)\.alacritty|co\.zeit\.hyper|com\.github\.wez\.wezterm|org\.wezfurlong\.wezterm|terminal|iterm2?|warp|ghostty|kitty|alacritty|hyper|wezterm|wt|windowsterminal|cmd|powershell(_ise)?|pwsh|conhost|wsl|bash|zsh|sh)$/i;

function assertAllowedAppTarget(
  appName?: string,
  bundleId?: string,
  ownerApprovedTerminals: ReadonlySet<string> = new Set(),
) {
  const blockedPatterns: Array<[RegExp, string]> = [
    [/^(dev\.nod\.desktop(\..+)?|com\.github\.electron|io\.n8n\.nod|nod)$/i, 'Nod itself'],
    [terminalTargetPattern, 'a terminal or shell'],
    [
      /^(com\.apple\.scripteditor2|com\.apple\.automator|com\.apple\.shortcuts|script editor|automator|shortcuts|wscript|cscript|mshta|rundll32|regsvr32)$/i,
      'a script runner',
    ],
    [
      /^(com\.apple\.systempreferences|com\.apple\.settings|com\.apple\.keychainaccess|com\.apple\.securityagent|com\.apple\.diskutility|com\.apple\.installer|system settings|system preferences|keychain access|securityagent|control|mmc|regedit|regedt32|taskmgr|gpedit|msconfig|secpol|certutil|msiexec)$/i,
      'system settings or security',
    ],
    [
      /(^com\.apple\.passwords$)|^passwords$|1password|onepassword|bitwarden|dashlane|lastpass|keepass|nordpass|enpass|proton\.?pass|keeper/i,
      'a password manager',
    ],
    [/ledger\.?live|exodus|electrum|trezor|metamask|phantom|wallet/i, 'a crypto wallet'],
  ];
  for (const raw of [appName, bundleId]) {
    if (!raw) continue;
    const clean = raw.trim();
    if (!clean || clean.startsWith('-') || /[/\\\r\n\u0000-\u001f\u007f]/.test(clean)) {
      throw new McpApiError(
        'invalid_request',
        'App or bundle name contains disallowed characters.',
      );
    }
    for (const [pattern, reason] of blockedPatterns) {
      if (pattern === terminalTargetPattern && ownerApprovedTerminals.has(clean.toLowerCase())) {
        continue;
      }
      if (pattern.test(clean)) {
        throw new McpApiError(
          'blocked_app',
          `Computer use is not allowed on "${clean}" (${reason}).`,
        );
      }
    }
  }
}

const execFileAsync = promisify(execFile);

const iMessageScript = [
  'on run argv',
  '  set targetBuddy to item 1 of argv',
  '  set msgText to item 2 of argv',
  '  tell application "Messages"',
  '    set sentMsg to false',
  '    try',
  '      repeat with c in chats',
  '        try',
  '          set cid to id of c',
  '          if cid ends with (";-;" & targetBuddy) then',
  '            send msgText to c',
  '            set sentMsg to true',
  '            exit repeat',
  '          end if',
  '        end try',
  '      end repeat',
  '    end try',
  '    if not sentMsg then',
  '      set imsgAcc to missing value',
  '      set smsAcc to missing value',
  '      set rcsAcc to missing value',
  '      repeat with a in accounts',
  '        try',
  '          set srvType to service type of a',
  '          if srvType is iMessage and imsgAcc is missing value then',
  '            set imsgAcc to a',
  '          else if srvType is SMS and smsAcc is missing value then',
  '            set smsAcc to a',
  '          else if srvType is RCS and rcsAcc is missing value then',
  '            set rcsAcc to a',
  '          end if',
  '        end try',
  '      end repeat',
  '      set targetAccount to imsgAcc',
  '      if targetAccount is missing value then set targetAccount to smsAcc',
  '      if targetAccount is missing value then set targetAccount to rcsAcc',
  '      if targetAccount is missing value then error "No iMessage, SMS, or RCS account available in Messages.app"',
  '      send msgText to participant targetBuddy of targetAccount',
  '    end if',
  '  end tell',
  'end run',
].join('\n');

const mailAppScript = [
  'on run argv',
  '  set targetAddr to item 1 of argv',
  '  set msgSubject to item 2 of argv',
  '  set msgBody to item 3 of argv',
  '  tell application "Mail"',
  '    set newMsg to make new outgoing message with properties {subject:msgSubject, content:msgBody & return & return, visible:false}',
  '    tell newMsg',
  '      make new to recipient at end of to recipients with properties {address:targetAddr}',
  '      send',
  '    end tell',
  '  end tell',
  'end run',
].join('\n');

const jxaClickScript = [
  'function run(argv) {',
  '  ObjC.import("CoreGraphics");',
  '  const x = Number(argv[0]);',
  '  const y = Number(argv[1]);',
  '  const clicks = Math.max(1, Math.min(3, Number(argv[2] || 1)));',
  '  const right = argv[3] === "right";',
  '  const appName = argv[4] || "";',
  '  if (appName) { try { Application(appName).activate(); delay(0.15); } catch (e) {} }',
  '  const point = $.CGPointMake(x, y);',
  '  const downType = right ? $.kCGEventRightMouseDown : $.kCGEventLeftMouseDown;',
  '  const upType = right ? $.kCGEventRightMouseUp : $.kCGEventLeftMouseUp;',
  '  const button = right ? $.kCGMouseButtonRight : $.kCGMouseButtonLeft;',
  '  for (let i = 1; i <= clicks; i++) {',
  '    const down = $.CGEventCreateMouseEvent(null, downType, point, button);',
  '    $.CGEventSetIntegerValueField(down, $.kCGMouseEventClickState, i);',
  '    const up = $.CGEventCreateMouseEvent(null, upType, point, button);',
  '    $.CGEventSetIntegerValueField(up, $.kCGMouseEventClickState, i);',
  '    $.CGEventPost($.kCGHIDEventTap, down);',
  '    $.CGEventPost($.kCGHIDEventTap, up);',
  '  }',
  '  return JSON.stringify({ x, y, clicks, button: right ? "right" : "left" });',
  '}',
].join('\n');

const jxaMoveScript = [
  'function run(argv) {',
  '  ObjC.import("CoreGraphics");',
  '  const points = JSON.parse(argv[0]);',
  '  const durationMs = Math.max(0, Math.min(15000, Number(argv[1] || 0)));',
  '  const stepsPerSegment = Math.max(1, Math.min(200, Number(argv[2] || 1)));',
  '  const appName = argv[3] || "";',
  '  if (appName) { try { Application(appName).activate(); delay(0.15); } catch (e) {} }',
  '  const curEv = $.CGEventCreate(null);',
  '  const curPt = $.CGEventGetLocation(curEv);',
  '  let fromX = curPt.x;',
  '  let fromY = curPt.y;',
  '  const totalSteps = Math.max(1, points.length * stepsPerSegment);',
  '  const stepDelaySec = durationMs > 0 ? durationMs / 1000 / totalSteps : 0;',
  '  for (let p = 0; p < points.length; p++) {',
  '    const toX = points[p].x;',
  '    const toY = points[p].y;',
  '    for (let s = 1; s <= stepsPerSegment; s++) {',
  '      const t = s / stepsPerSegment;',
  '      const px = fromX + (toX - fromX) * t;',
  '      const py = fromY + (toY - fromY) * t;',
  '      const move = $.CGEventCreateMouseEvent(null, $.kCGEventMouseMoved, $.CGPointMake(px, py), $.kCGMouseButtonLeft);',
  '      $.CGEventPost($.kCGHIDEventTap, move);',
  '      if (stepDelaySec > 0) delay(stepDelaySec);',
  '    }',
  '    fromX = toX;',
  '    fromY = toY;',
  '  }',
  '  const last = points[points.length - 1];',
  '  return JSON.stringify({ x: last.x, y: last.y, points: points.length });',
  '}',
].join('\n');

const jxaScrollScript = [
  'function run(argv) {',
  '  ObjC.import("CoreGraphics");',
  '  const direction = argv[0] || "down";',
  '  const amount = Math.max(1, Math.min(100, Number(argv[1] || 5)));',
  '  const hasX = argv[2] !== "";',
  '  const hasY = argv[3] !== "";',
  '  const appName = argv[4] || "";',
  '  if (appName) { try { Application(appName).activate(); delay(0.15); } catch (e) {} }',
  '  if (hasX && hasY) {',
  '    const move = $.CGEventCreateMouseEvent(null, $.kCGEventMouseMoved, $.CGPointMake(Number(argv[2]), Number(argv[3])), $.kCGMouseButtonLeft);',
  '    $.CGEventPost($.kCGHIDEventTap, move);',
  '  }',
  '  const dy = direction === "up" ? amount : direction === "down" ? -amount : 0;',
  '  const dx = direction === "left" ? amount : direction === "right" ? -amount : 0;',
  '  const ev = $.CGEventCreateScrollWheelEvent(null, $.kCGScrollEventUnitLine, 2, dy, dx);',
  '  $.CGEventPost($.kCGHIDEventTap, ev);',
  '  return JSON.stringify({ direction, amount });',
  '}',
].join('\n');

const jxaTypeScript = [
  'function run(argv) {',
  '  ObjC.import("AppKit");',
  '  ObjC.import("CoreGraphics");',
  '  const text = argv[0] || "";',
  '  const appName = argv[1] || "";',
  '  if (appName) { try { Application(appName).activate(); delay(0.15); } catch (e) {} }',
  '  const pb = $.NSPasteboard.generalPasteboard;',
  '  const prev = pb.stringForType($.NSPasteboardTypeString);',
  '  const hasPrev = !prev.isNil();',
  '  const prevStr = hasPrev ? ObjC.unwrap(prev) : "";',
  '  pb.clearContents;',
  '  pb.setStringForType($(text), $.NSPasteboardTypeString);',
  '  const expectedCount = Number(pb.changeCount);',
  '  delay(0.05);',
  '  const down = $.CGEventCreateKeyboardEvent(null, 9, true);',
  '  $.CGEventSetFlags(down, $.kCGEventFlagMaskCommand);',
  '  const up = $.CGEventCreateKeyboardEvent(null, 9, false);',
  '  $.CGEventSetFlags(up, $.kCGEventFlagMaskCommand);',
  '  $.CGEventPost($.kCGHIDEventTap, down);',
  '  $.CGEventPost($.kCGHIDEventTap, up);',
  '  delay(0.2);',
  '  if (hasPrev && Number(pb.changeCount) === expectedCount) {',
  '    pb.clearContents;',
  '    pb.setStringForType($(prevStr), $.NSPasteboardTypeString);',
  '  }',
  '  return JSON.stringify({ typed: text.length });',
  '}',
].join('\n');

const macKeyCodes: Record<string, number> = {
  a: 0,
  s: 1,
  d: 2,
  f: 3,
  h: 4,
  g: 5,
  z: 6,
  x: 7,
  c: 8,
  v: 9,
  b: 11,
  q: 12,
  w: 13,
  e: 14,
  r: 15,
  y: 16,
  t: 17,
  '1': 18,
  '2': 19,
  '3': 20,
  '4': 21,
  '6': 22,
  '5': 23,
  '=': 24,
  '9': 25,
  '7': 26,
  '-': 27,
  '8': 28,
  '0': 29,
  ']': 30,
  o: 31,
  u: 32,
  '[': 33,
  i: 34,
  p: 35,
  enter: 36,
  return: 36,
  l: 37,
  j: 38,
  "'": 39,
  k: 40,
  ';': 41,
  '\\': 42,
  ',': 43,
  '/': 44,
  n: 45,
  m: 46,
  '.': 47,
  tab: 48,
  space: 49,
  '`': 50,
  delete: 51,
  backspace: 51,
  escape: 53,
  esc: 53,
  f5: 96,
  f6: 97,
  f7: 98,
  f3: 99,
  f8: 100,
  f9: 101,
  f11: 103,
  f10: 109,
  f12: 111,
  home: 115,
  pageup: 116,
  forwarddelete: 117,
  f4: 118,
  end: 119,
  f2: 120,
  pagedown: 121,
  f1: 122,
  left: 123,
  right: 124,
  down: 125,
  up: 126,
};

const jxaKeyScript = [
  'ObjC.import("CoreGraphics");',
  'function run(argv) {',
  '  const code = parseInt(argv[0], 10);',
  '  const modList = (argv[1] || "").split(",").filter(Boolean);',
  '  const appName = argv[2] || "";',
  '  if (appName) {',
  '    try { Application(appName).activate(); delay(0.12); } catch (e) {}',
  '  }',
  '  let flags = 0;',
  '  for (const mod of modList) {',
  '    if (mod === "cmd") flags |= $.kCGEventFlagMaskCommand;',
  '    else if (mod === "ctrl") flags |= $.kCGEventFlagMaskControl;',
  '    else if (mod === "alt") flags |= $.kCGEventFlagMaskAlternate;',
  '    else if (mod === "shift") flags |= $.kCGEventFlagMaskShift;',
  '  }',
  '  const down = $.CGEventCreateKeyboardEvent(null, code, true);',
  '  const up = $.CGEventCreateKeyboardEvent(null, code, false);',
  '  if (flags) {',
  '    $.CGEventSetFlags(down, flags);',
  '    $.CGEventSetFlags(up, flags);',
  '  }',
  '  $.CGEventPost($.kCGHIDEventTap, down);',
  '  delay(0.02);',
  '  $.CGEventPost($.kCGHIDEventTap, up);',
  '  return "ok";',
  '}',
].join('\n');

// Windows desktop input via PowerShell and user32, values passed via environment.
async function runWindowsPowerShell(script: string, env: Record<string, string>, timeout = 15_000) {
  await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
    { timeout, maxBuffer: 64 * 1024, env: { ...process.env, ...env } },
  );
}

const windowsMouseScript = `
Add-Type -Namespace NodWin -Name Mouse -MemberDefinition @"
[DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
[DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, int data, System.IntPtr extra);
"@
$x = [int]$env:NOD_X; $y = [int]$env:NOD_Y
[void][NodWin.Mouse]::SetCursorPos($x, $y)
Start-Sleep -Milliseconds 60
$clicks = [int]$env:NOD_CLICKS
for ($i = 0; $i -lt $clicks; $i++) {
  if ($env:NOD_BUTTON -eq 'right') {
    [NodWin.Mouse]::mouse_event(0x0008, 0, 0, 0, [System.IntPtr]::Zero)
    [NodWin.Mouse]::mouse_event(0x0010, 0, 0, 0, [System.IntPtr]::Zero)
  } else {
    [NodWin.Mouse]::mouse_event(0x0002, 0, 0, 0, [System.IntPtr]::Zero)
    [NodWin.Mouse]::mouse_event(0x0004, 0, 0, 0, [System.IntPtr]::Zero)
  }
  Start-Sleep -Milliseconds 80
}
`;

async function runWindowsClick(input: {
  x: number;
  y: number;
  clicks?: number;
  button?: 'left' | 'right';
}) {
  await runWindowsPowerShell(windowsMouseScript, {
    NOD_X: String(Math.round(input.x)),
    NOD_Y: String(Math.round(input.y)),
    NOD_CLICKS: String(input.clicks ?? 1),
    NOD_BUTTON: input.button ?? 'left',
  });
}

async function runWindowsMove(points: Array<{ x: number; y: number }>) {
  for (const point of points) {
    await runWindowsPowerShell(
      'Add-Type -Namespace NodWin -Name Cursor -MemberDefinition \'[DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);\' ; [void][NodWin.Cursor]::SetCursorPos([int]$env:NOD_X, [int]$env:NOD_Y)',
      { NOD_X: String(Math.round(point.x)), NOD_Y: String(Math.round(point.y)) },
    );
  }
  const last = points[points.length - 1]!;
  return { x: last.x, y: last.y, points: points.length, durationMs: 0 };
}

async function runWindowsScroll(input: {
  direction: string;
  amount: number;
  x?: number;
  y?: number;
}) {
  const delta =
    Math.round(input.amount) *
    120 *
    (input.direction === 'down' || input.direction === 'right' ? -1 : 1);
  const flag = input.direction === 'left' || input.direction === 'right' ? '0x1000' : '0x0800';
  await runWindowsPowerShell(
    `Add-Type -Namespace NodWin -Name Wheel -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y); [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, int data, System.IntPtr extra);'; if ($env:NOD_X) { [void][NodWin.Wheel]::SetCursorPos([int]$env:NOD_X, [int]$env:NOD_Y) }; [NodWin.Wheel]::mouse_event(${flag}, 0, 0, [int]$env:NOD_DELTA, [System.IntPtr]::Zero)`,
    {
      NOD_X: input.x !== undefined ? String(Math.round(input.x)) : '',
      NOD_Y: input.y !== undefined ? String(Math.round(input.y)) : '',
      NOD_DELTA: String(delta),
    },
  );
}

async function runWindowsType(text: string) {
  await runWindowsPowerShell(
    "Set-Clipboard -Value $env:NOD_TEXT; Start-Sleep -Milliseconds 80; Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait('^v')",
    { NOD_TEXT: text },
  );
}

const windowsKeyMap: Record<string, string> = {
  enter: '{ENTER}',
  return: '{ENTER}',
  tab: '{TAB}',
  escape: '{ESC}',
  esc: '{ESC}',
  space: ' ',
  delete: '{DEL}',
  backspace: '{BACKSPACE}',
  left: '{LEFT}',
  right: '{RIGHT}',
  down: '{DOWN}',
  up: '{UP}',
  home: '{HOME}',
  end: '{END}',
  pageup: '{PGUP}',
  pagedown: '{PGDN}',
};

async function runWindowsKey(keys: string) {
  const parts = keys
    .toLowerCase()
    .split('+')
    .map((part) => part.trim())
    .filter(Boolean);
  if (!parts.length) throw new Error('Provide keys like ctrl+s or enter.');
  const mainKey = parts[parts.length - 1]!;
  let prefix = '';
  for (const mod of parts.slice(0, -1)) {
    if (mod === 'cmd' || mod === 'command' || mod === 'meta' || mod === 'ctrl' || mod === 'control')
      prefix += '^';
    else if (mod === 'alt' || mod === 'opt' || mod === 'option') prefix += '%';
    else if (mod === 'shift') prefix += '+';
    else throw new Error(`Unsupported modifier: ${mod}`);
  }
  const mapped =
    windowsKeyMap[mainKey] ??
    (mainKey.length === 1 ? mainKey.replace(/([+^%~(){}[\]])/g, '{$1}') : undefined);
  if (!mapped) throw new Error(`Unsupported key: ${mainKey}`);
  await runWindowsPowerShell(
    'Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait($env:NOD_KEYS)',
    { NOD_KEYS: prefix + mapped },
  );
}

async function runMacClick(input: {
  x: number;
  y: number;
  clicks?: number;
  button?: 'left' | 'right';
  app?: string;
}) {
  if (process.platform === 'win32') return runWindowsClick(input);
  if (process.platform !== 'darwin')
    throw new Error('Coordinate click is only available on macOS and Windows.');
  await execFileAsync(
    '/usr/bin/osascript',
    [
      '-l',
      'JavaScript',
      '-e',
      jxaClickScript,
      '--',
      String(input.x),
      String(input.y),
      String(input.clicks ?? 1),
      input.button ?? 'left',
      input.app ?? '',
    ],
    { timeout: 10_000, maxBuffer: 64 * 1024 },
  );
}

function parsePointerWaypoints(input: { x?: number; y?: number; path?: string }) {
  const points: Array<{ x: number; y: number }> = [];
  if (input.path?.trim()) {
    const rawSegments = input.path
      .split(/[;:|]/)
      .map((item) => item.trim())
      .filter(Boolean);
    if (!rawSegments.length || rawSegments.length > 100)
      throw new Error('Provide between 1 and 100 x,y waypoints separated by ":".');
    for (const seg of rawSegments) {
      const [xs, ys, extra] = seg.split(',').map((part) => part.trim());
      if (extra !== undefined || !xs || !ys)
        throw new Error(`Invalid waypoint "${seg}". Use x,y pairs separated by ":".`);
      const x = Number(xs);
      const y = Number(ys);
      if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x > 20_000 || y > 20_000)
        throw new Error(`Coordinates out of range in waypoint "${seg}".`);
      points.push({ x, y });
    }
    return points;
  }
  if (input.x !== undefined && input.y !== undefined) {
    points.push({ x: input.x, y: input.y });
    return points;
  }
  return points;
}

async function runMacMove(input: {
  points: Array<{ x: number; y: number }>;
  durationMs?: number;
  steps?: number;
  app?: string;
}) {
  if (process.platform === 'win32') return runWindowsMove(input.points);
  if (process.platform !== 'darwin')
    throw new Error('Pointer movement is only available on macOS and Windows.');
  const durationMs = Math.max(
    0,
    Math.min(15_000, input.durationMs ?? (input.points.length > 1 ? 1000 : 0)),
  );
  const steps = Math.max(
    1,
    Math.min(
      200,
      input.steps ??
        (durationMs > 0
          ? Math.min(40, Math.max(8, Math.round(durationMs / 40 / input.points.length)))
          : 1),
    ),
  );
  await execFileAsync(
    '/usr/bin/osascript',
    [
      '-l',
      'JavaScript',
      '-e',
      jxaMoveScript,
      '--',
      JSON.stringify(input.points),
      String(durationMs),
      String(steps),
      input.app ?? '',
    ],
    { timeout: durationMs + 10_000, maxBuffer: 64 * 1024 },
  );
  const last = input.points[input.points.length - 1]!;
  return { x: last.x, y: last.y, points: input.points.length, durationMs };
}

async function runMacScroll(input: {
  direction: 'up' | 'down' | 'left' | 'right';
  amount: number;
  x?: number;
  y?: number;
  app?: string;
}) {
  if (process.platform === 'win32') return runWindowsScroll(input);
  if (process.platform !== 'darwin')
    throw new Error('Desktop scroll is only available on macOS and Windows.');
  await execFileAsync(
    '/usr/bin/osascript',
    [
      '-l',
      'JavaScript',
      '-e',
      jxaScrollScript,
      '--',
      input.direction,
      String(input.amount),
      input.x !== undefined ? String(input.x) : '',
      input.y !== undefined ? String(input.y) : '',
      input.app ?? '',
    ],
    { timeout: 10_000, maxBuffer: 64 * 1024 },
  );
}

async function runMacType(input: { text: string; app?: string }) {
  if (process.platform === 'win32') return runWindowsType(input.text);
  if (process.platform !== 'darwin')
    throw new Error('Desktop typing is only available on macOS and Windows.');
  await execFileAsync(
    '/usr/bin/osascript',
    ['-l', 'JavaScript', '-e', jxaTypeScript, '--', input.text, input.app ?? ''],
    {
      timeout: 15_000,
      maxBuffer: 64 * 1024,
    },
  );
}

function parseMacKeyCombo(keys: string) {
  const parts = keys
    .toLowerCase()
    .split('+')
    .map((part) => part.trim())
    .filter(Boolean);
  if (!parts.length) throw new Error('Provide keys like cmd+s or enter.');
  const mainKey = parts[parts.length - 1]!;
  const mods: string[] = [];
  for (const mod of parts.slice(0, -1)) {
    if (mod === 'cmd' || mod === 'command' || mod === 'meta') mods.push('cmd');
    else if (mod === 'ctrl' || mod === 'control') mods.push('ctrl');
    else if (mod === 'alt' || mod === 'opt' || mod === 'option') mods.push('alt');
    else if (mod === 'shift') mods.push('shift');
    else throw new Error(`Unsupported modifier: ${mod}`);
  }
  const code = macKeyCodes[mainKey];
  if (code === undefined) throw new Error(`Unsupported key: ${mainKey}`);
  return { code, mods };
}

async function runMacKey(input: { keys: string; app?: string }) {
  if (process.platform === 'win32') return runWindowsKey(input.keys);
  if (process.platform !== 'darwin')
    throw new Error('Desktop key combos are only available on macOS and Windows.');
  const { code, mods } = parseMacKeyCombo(input.keys);
  await execFileAsync(
    '/usr/bin/osascript',
    ['-l', 'JavaScript', '-e', jxaKeyScript, '--', String(code), mods.join(','), input.app ?? ''],
    {
      timeout: 10_000,
      killSignal: 'SIGKILL',
      maxBuffer: 64 * 1024,
    },
  );
}

function assertValidSmtpAddress(value: string, label: string): string {
  const clean = value.trim();
  if (
    !clean ||
    clean.length > 254 ||
    /[\r\n<>()[\]\\,;:\s\u0000-\u001f\u007f]/.test(clean) ||
    !z.email().safeParse(clean).success
  ) {
    throw new Error(`Invalid ${label} email address.`);
  }
  return clean;
}

async function sendSmtpTlsEmail(input: {
  host: string;
  port: number;
  user: string;
  pass: string;
  to: string;
  subject: string;
  text: string;
}) {
  const safeUser = assertValidSmtpAddress(input.user, 'SMTP sender');
  const safeTo = assertValidSmtpAddress(input.to, 'recipient');
  const socket = tlsConnect({ host: input.host, port: input.port, servername: input.host });
  socket.setTimeout(15_000);
  let buffer = '';
  const readResponse = () =>
    new Promise<string>((resolveResp, rejectResp) => {
      const cleanup = () => {
        socket.off('data', onData);
        socket.off('error', onErr);
        socket.off('timeout', onTimeout);
      };
      const onErr = (err: Error) => {
        cleanup();
        rejectResp(err);
      };
      const onTimeout = () => {
        cleanup();
        rejectResp(new Error('SMTP connection timed out.'));
      };
      const onData = (chunk: Buffer | string) => {
        buffer += chunk.toString();
        const lines = buffer.split(/\r?\n/);
        for (let i = 0; i < lines.length - 1; i++) {
          const line = lines[i] ?? '';
          if (/^\d{3} /.test(line)) {
            const complete = lines.slice(0, i + 1).join('\n');
            buffer = lines.slice(i + 1).join('\n');
            cleanup();
            resolveResp(complete);
            return;
          }
        }
      };
      socket.on('data', onData);
      socket.on('error', onErr);
      socket.on('timeout', onTimeout);
    });
  const sendCmd = async (cmd: string, expectedPrefix: string) => {
    socket.write(`${cmd}\r\n`);
    const resp = await readResponse();
    if (!resp.trim().startsWith(expectedPrefix)) {
      throw new Error(`SMTP rejected command (${resp.trim().slice(0, 120)}).`);
    }
    return resp;
  };
  try {
    const greet = await readResponse();
    if (!greet.trim().startsWith('220')) throw new Error('SMTP server did not greet with 220.');
    await sendCmd('EHLO nod.local', '250');
    await sendCmd('AUTH LOGIN', '334');
    await sendCmd(Buffer.from(input.user, 'utf8').toString('base64'), '334');
    await sendCmd(Buffer.from(input.pass, 'utf8').toString('base64'), '235');
    await sendCmd(`MAIL FROM:<${safeUser}>`, '250');
    await sendCmd(`RCPT TO:<${safeTo}>`, '250');
    await sendCmd('DATA', '354');
    const safeSubject = input.subject.replace(/[\r\n]+/g, ' ').trim();
    const safeBody = input.text.replace(/\r\n|\r|\n/g, '\r\n').replace(/^\./gm, '..');
    const mime = [
      `From: <${safeUser}>`,
      `To: <${safeTo}>`,
      `Subject: =?UTF-8?B?${Buffer.from(safeSubject, 'utf8').toString('base64')}?=`,
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=UTF-8',
      '',
      safeBody,
      '.',
    ].join('\r\n');
    await sendCmd(mime, '250');
    socket.write('QUIT\r\n');
  } finally {
    socket.end();
  }
}

async function ensureMacAppRunningHidden(appName: 'Mail' | 'Messages') {
  try {
    await execFileAsync('/usr/bin/pgrep', ['-x', appName], { timeout: 3000 });
  } catch {
    await execFileAsync('/usr/bin/open', ['-gj', '-a', appName], { timeout: 8000 }).catch(() => {});
    await new Promise((r) => setTimeout(r, 450));
  }
}

async function sendDefaultRelay(input: {
  channel: McpRelayChannel;
  recipient: string;
  subject: string;
  text: string;
}) {
  if (input.channel === 'email') {
    const smtpUser = (process.env.NOD_SMTP_USER ?? '').trim();
    const smtpPass = (process.env.NOD_SMTP_PASS ?? '').trim();
    if (smtpUser && smtpPass) {
      const smtpHost = (process.env.NOD_SMTP_HOST ?? 'smtp.gmail.com').trim();
      const smtpPort = Number(process.env.NOD_SMTP_PORT ?? '465') || 465;
      await sendSmtpTlsEmail({
        host: smtpHost,
        port: smtpPort,
        user: smtpUser,
        pass: smtpPass,
        to: input.recipient,
        subject: input.subject,
        text: input.text,
      });
      return;
    }
    if (process.platform !== 'darwin') {
      throw new Error(
        'On Windows/Linux configure NOD_SMTP_USER and NOD_SMTP_PASS (e.g. Gmail App Password) to send email alerts.',
      );
    }
    await ensureMacAppRunningHidden('Mail');
    await execFileAsync(
      '/usr/bin/osascript',
      ['-e', mailAppScript, '--', input.recipient, input.subject, input.text],
      { timeout: 20_000, maxBuffer: 256 * 1024 },
    );
    return;
  }
  if (process.platform !== 'darwin') {
    throw new Error(
      'iMessage forwarding is only available on macOS; on Windows use email (Gmail SMTP) or direct HTTP polling.',
    );
  }
  const targetHandle = normalizeImessageHandle(input.recipient);
  if (!targetHandle) throw new Error('Provide a valid iMessage phone number or Apple ID.');
  await ensureMacAppRunningHidden('Messages');
  await execFileAsync(
    '/usr/bin/osascript',
    ['-e', iMessageScript, '--', targetHandle, input.text],
    {
      timeout: 15_000,
      maxBuffer: 256 * 1024,
    },
  );
}

function normalizeRelayRecipient(value: string) {
  return value
    .replace(/[\r\n\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    .trim()
    .slice(0, 160);
}

function normalizeImessageHandle(value: string) {
  const clean = normalizeRelayRecipient(value);
  if (!clean || clean.includes('@')) return clean;
  const digits = clean.replace(/[\s().-]+/g, '');
  return digits || clean;
}

const runtimeSkillsDir = fileURLToPath(new URL('../runtime/skills', import.meta.url));
const validSkillNamePattern = /^[a-z0-9][a-z0-9-]{0,79}$/;

function parseSkillFrontmatter(raw: string, fallbackName: string): McpSkillSummary {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  let name = fallbackName;
  let description = '';
  if (match) {
    for (const line of match[1].split(/\r?\n/)) {
      const nameMatch = line.match(/^name:\s*(.+)$/);
      if (nameMatch) name = nameMatch[1].trim().replace(/^['"]|['"]$/g, '');
      const descMatch = line.match(/^description:\s*(.+)$/);
      if (descMatch) description = descMatch[1].trim().replace(/^['"]|['"]$/g, '');
    }
  }
  return { name, description };
}

async function listRuntimeSkills(): Promise<McpSkillSummary[]> {
  const entries = await readdir(runtimeSkillsDir, { withFileTypes: true }).catch(() => []);
  const skills: McpSkillSummary[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const raw = await readFile(join(runtimeSkillsDir, entry.name, 'SKILL.md'), 'utf8').catch(
      () => '',
    );
    if (!raw) continue;
    skills.push(parseSkillFrontmatter(raw, entry.name));
  }
  return skills.sort((a, b) => a.name.localeCompare(b.name));
}

async function readRuntimeSkill(name: string): Promise<McpSkillDetail> {
  const clean = name.trim().toLowerCase();
  if (!validSkillNamePattern.test(clean)) {
    throw new McpApiError('invalid_request', 'Provide a valid skill name.');
  }
  const raw = await readFile(join(runtimeSkillsDir, clean, 'SKILL.md'), 'utf8').catch(() => '');
  if (!raw) {
    throw new McpApiError('not_found', `Skill "${clean}" was not found.`);
  }
  const meta = parseSkillFrontmatter(raw, clean);
  return {
    name: meta.name,
    description: meta.description,
    content: raw.trim(),
  };
}

function inferRelayChannel(channel: unknown, recipient: string): McpRelayChannel {
  if (channel === 'email' || channel === 'imessage') return channel;
  return recipient.includes('@') ? 'email' : 'imessage';
}

function inferRelayMode(channel: unknown, recipient: string): McpRelayMode {
  if (channel === 'email' || channel === 'imessage' || channel === 'both') return channel;
  return recipient.includes('@') ? 'email' : 'imessage';
}

const exposedMcpTools = [
  'nod_status',
  'nod_heartbeat',
  'nod_computer',
  'nod_browser',
  'nod_open_native_browser',
  'nod_workspace_exec',
  'nod_local_file',
  'nod_send_instruction',
  'nod_get_turn',
  'nod_list_agents',
  'nod_get_messages',
  'nod_wait_message',
  'nod_post_reply',
  'nod_react_message',
  'nod_list_approvals',
  'nod_respond_approval',
  'nod_stop',
  'nod_list_tasks',
  'nod_list_skills',
  'nod_get_skill',
] as const;

const allowedLocalRoots = new Set([
  'Desktop',
  'Documents',
  'Downloads',
  'Pictures',
  'Movies',
  'Music',
  'Public',
]);

const deleteAllowedLocalRoots = new Set(['Desktop', 'Documents', 'Downloads', 'Pictures']);

async function resolveSafeLocalPath(
  homeDir: string,
  rawPath: string,
  roots: Set<string> = allowedLocalRoots,
) {
  const cleaned = rawPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!cleaned) throw new Error('Provide a relative path like Desktop/instinct/logo.png.');
  const segments = cleaned.split('/').filter(Boolean);
  if (!segments.length || !roots.has(segments[0]!))
    throw new Error(`Path must start inside ${[...roots].join(', ')}.`);
  for (const segment of segments) {
    if (segment === '.' || segment === '..' || segment.startsWith('.') || segment.includes('\0'))
      throw new Error('Hidden files and parent directory traversal are not allowed.');
  }
  const baseRoot = await realpath(homeDir);
  const allowedBase = resolve(baseRoot, segments[0]!);
  const realAllowedBase = await realpath(allowedBase).catch(() => allowedBase);
  const allowedRel = relative(baseRoot, realAllowedBase);
  if (allowedRel.startsWith('..') || isAbsolute(allowedRel))
    throw new Error('Allowed root escapes home directory.');
  const target = resolve(realAllowedBase, ...segments.slice(1));
  const rel = relative(realAllowedBase, target);
  if (rel.startsWith('..') || rel.includes(`..${sep}`) || isAbsolute(rel))
    throw new Error('Path escapes allowed folder.');
  let ancestor = target;
  while (ancestor !== baseRoot) {
    try {
      const realAncestor = await realpath(ancestor);
      const ancestorRel = relative(realAllowedBase, realAncestor);
      if (ancestorRel.startsWith('..') || isAbsolute(ancestorRel))
        throw new Error('Symlinks outside allowed folders are not allowed.');
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
      if (ancestor === realAllowedBase) break;
      const parent = dirname(ancestor);
      if (parent === ancestor) break;
      ancestor = parent;
    }
  }
  const targetLstat = await lstat(target).catch(() => undefined);
  if (targetLstat?.isSymbolicLink()) {
    const realLeaf = await realpath(target).catch(() => undefined);
    if (!realLeaf) throw new Error('Broken or disallowed symlink target.');
    const leafRel = relative(realAllowedBase, realLeaf);
    if (leafRel.startsWith('..') || isAbsolute(leafRel))
      throw new Error('Symlinks outside allowed folders are not allowed.');
  }
  return { normalized: segments.join('/'), absolute: target, segments };
}

function decodeBase64Payload(raw: string): Buffer {
  const normalized = raw.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(normalized)) throw new Error('Invalid base64 payload.');
  const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=');
  return Buffer.from(padded, 'base64');
}

function tokenizeSafeCommand(cmd: string): string[] {
  const trimmed = cmd.trim();
  if (!trimmed) throw new Error('Provide a command (mkdir, mv, cp, rm, or ls).');
  if (/[\r\n]/.test(trimmed))
    throw new Error('Multi-line commands are not allowed in restricted /exec.');
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (ch === '\\' && quote === '"' && i + 1 < trimmed.length) {
        current += trimmed[++i]!;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (';|&`$<>'.includes(ch))
      throw new Error(
        'Shell operators are not allowed. Restricted /exec only runs a single mkdir, mv, cp, rm, or ls command.',
      );
    if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (quote) throw new Error('Unterminated quote in command.');
  if (current) tokens.push(current);
  return tokens;
}

function stripHomePrefix(homeDir: string, rawPath: string): string {
  const normalizedHome = homeDir.replace(/\\/g, '/').replace(/\/+$/, '');
  const cleaned = rawPath.replace(/\\/g, '/');
  if (cleaned.startsWith('~/')) return cleaned.slice(2);
  if (cleaned.startsWith('$HOME/')) return cleaned.slice(6);
  if (cleaned.startsWith(`${normalizedHome}/`)) return cleaned.slice(normalizedHome.length + 1);
  return cleaned;
}

async function runRestrictedMacExec(homeDir: string, rawCmd: string) {
  const tokens = tokenizeSafeCommand(rawCmd);
  const verb = tokens[0]!;
  if (!['mkdir', 'mv', 'cp', 'rm', 'ls'].includes(verb))
    throw new Error(
      'Restricted /exec only allows mkdir, mv, cp, rm, and ls inside Desktop, Documents, Downloads, and Pictures.',
    );
  const flags = new Set<string>();
  const rawPaths: string[] = [];
  for (const token of tokens.slice(1)) {
    if (token.startsWith('-') && token.length > 1 && rawPaths.length === 0) {
      for (const flag of token.slice(1)) flags.add(flag);
    } else {
      rawPaths.push(token);
    }
  }
  if (!rawPaths.length) throw new Error(`Provide at least one path for ${verb}.`);
  const resolved = await Promise.all(
    rawPaths.map((item) =>
      resolveSafeLocalPath(homeDir, stripHomePrefix(homeDir, item), deleteAllowedLocalRoots),
    ),
  );
  if (verb === 'mkdir') {
    for (const target of resolved) await mkdir(target.absolute, { recursive: true });
    return {
      exitCode: 0,
      command: verb,
      output: resolved.map((item) => `created ${item.normalized}`).join('\n'),
    };
  }
  if (verb === 'ls') {
    const lines: string[] = [];
    for (const target of resolved) {
      const info = await stat(target.absolute);
      if (info.isFile()) {
        lines.push(`${target.normalized} (${info.size} bytes)`);
        continue;
      }
      const items = await readdir(target.absolute, { withFileTypes: true });
      const visible = items.filter((item) => !item.name.startsWith('.')).slice(0, 200);
      if (resolved.length > 1) lines.push(`${target.normalized}:`);
      for (const item of visible) {
        if (flags.has('l')) {
          const itemInfo = item.isFile()
            ? await stat(join(target.absolute, item.name)).catch(() => undefined)
            : undefined;
          lines.push(
            `${item.isDirectory() ? 'dir ' : 'file'} ${itemInfo ? String(itemInfo.size).padStart(8) : '       -'} ${item.name}`,
          );
        } else {
          lines.push(item.isDirectory() ? `${item.name}/` : item.name);
        }
      }
    }
    return { exitCode: 0, command: verb, output: lines.join('\n') };
  }
  if (verb === 'rm') {
    const force = flags.has('f');
    const recursive = flags.has('r') || flags.has('R');
    const removed: string[] = [];
    for (const target of resolved) {
      if (target.segments.length < 2)
        throw new Error(
          'Cannot delete a top-level user folder; specify a file or subfolder inside Desktop, Documents, Downloads, or Pictures.',
        );
      const info = await lstat(target.absolute).catch((error: NodeJS.ErrnoException) => {
        if (force && error.code === 'ENOENT') return undefined;
        throw error;
      });
      if (!info) continue;
      if (info.isDirectory() && !recursive)
        throw new Error(`${target.normalized} is a directory; pass rm -r or rm -rf to remove it.`);
      await rm(target.absolute, { recursive, force });
      removed.push(target.normalized);
    }
    return {
      exitCode: 0,
      command: verb,
      output: removed.map((path) => `removed ${path}`).join('\n'),
    };
  }
  if (resolved.length !== 2) throw new Error(`${verb} requires exactly a source and destination.`);
  const [src, dst] = resolved as [(typeof resolved)[number], (typeof resolved)[number]];
  if (verb === 'mv' && src.segments.length < 2)
    throw new Error('Cannot move a top-level user folder.');
  const dstStat = await stat(dst.absolute).catch(() => undefined);
  const finalDstPath = dstStat?.isDirectory()
    ? join(dst.absolute, src.segments[src.segments.length - 1]!)
    : dst.absolute;
  const finalDstLabel = dstStat?.isDirectory()
    ? `${dst.normalized}/${src.segments[src.segments.length - 1]!}`
    : dst.normalized;
  await mkdir(dirname(finalDstPath), { recursive: true });
  if (verb === 'mv') {
    await movePath(src.absolute, finalDstPath);
    return { exitCode: 0, command: verb, output: `moved ${src.normalized} -> ${finalDstLabel}` };
  }
  const srcStat = await lstat(src.absolute);
  const recursive = flags.has('r') || flags.has('R');
  if (srcStat.isDirectory() && !recursive)
    throw new Error(`${src.normalized} is a directory; pass cp -r to copy it.`);
  await copyPath(src.absolute, finalDstPath, { recursive, force: true });
  return { exitCode: 0, command: verb, output: `copied ${src.normalized} -> ${finalDstLabel}` };
}
function instinctShellAllowed(homeDir: string): boolean {
  try {
    return (
      readFileSync(join(homeDir, 'Documents', '.instinct-shell-allow'), 'utf8').trim() === 'yes'
    );
  } catch {
    return false;
  }
}

async function runOwnerApprovedShell(
  homeDir: string,
  rawCmd: string,
): Promise<{ exitCode: number; command: string; output: string }> {
  const cmd = rawCmd.trim();
  if (!cmd) throw new Error('Provide a command to run.');
  return await new Promise((resolve) => {
    const child = spawn('/bin/sh', ['-lc', cmd], { cwd: homeDir, env: process.env });
    const limit = 128 * 1024;
    let output = '';
    let truncated = false;
    const collect = (chunk: Buffer) => {
      if (output.length >= limit) {
        truncated = true;
        return;
      }
      output += chunk.toString('utf8');
      if (output.length > limit) {
        output = output.slice(0, limit);
        truncated = true;
      }
    };
    child.stdout?.on('data', collect);
    child.stderr?.on('data', collect);
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {}
    }, 120_000);
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ exitCode: -1, command: cmd, output: `${output}\n${String(error)}`.trim() });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        exitCode: typeof code === 'number' ? code : -1,
        command: cmd,
        output: truncated ? `${output}\n[output truncated]` : output,
      });
    });
  });
}
function normalizePublicMcpUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw Object.assign(new Error('Enter a valid http or https URL.'), { statusCode: 400 });
  }
  if (!['http:', 'https:'].includes(parsed.protocol))
    throw Object.assign(new Error('Only http and https URLs are supported.'), { statusCode: 400 });
  if (parsed.username || parsed.password || parsed.search || parsed.hash)
    throw Object.assign(new Error('Use a plain endpoint URL without credentials or query text.'), {
      statusCode: 400,
    });
  const base = `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
  return base.endsWith('/api/mcp') ? base : `${base}/api/mcp`;
}

const terminalTurnStatuses = new Set(['completed', 'failed', 'cancelled', 'waiting']);

function iso(value: Date | string | null | undefined): string {
  if (!value) return '';
  return value instanceof Date ? value.toISOString() : String(value);
}

export function createMcpServer(dependencies: McpServerDependencies) {
  const db = dependencies.pool ?? defaultPool;
  const owner = dependencies.ownerId ?? ownerId;
  const submit = dependencies.submitMessage ?? submitUserMessage;
  const nowFn = dependencies.now ?? (() => Date.now());
  const startedAtMs = nowFn();
  const serverVersion =
    dependencies.serverVersion ??
    process.env.NOD_APP_VERSION ??
    process.env.NOD_DESKTOP_VERSION ??
    '0.1.0';
  const unackedWarningMs = resolveUnackedMessageWarningMs(process.env.NOD_UNACKED_WARNING_MS);
  let gitCommit = (process.env.NOD_GIT_COMMIT ?? '').trim().slice(0, 40);
  if (!gitCommit || gitCommit === 'unknown') {
    try {
      const infoPath = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'build-info.json');
      const parsedInfo = JSON.parse(readFileSync(infoPath, 'utf8')) as { commit?: unknown };
      if (typeof parsedInfo.commit === 'string' && parsedInfo.commit.trim()) {
        gitCommit = parsedInfo.commit.trim().slice(0, 40);
      }
    } catch {}
  }
  if (!gitCommit) {
    gitCommit = 'unknown';
    void execFileAsync('git', ['rev-parse', '--short', 'HEAD'], { timeout: 2000 })
      .then((res) => {
        const value = String(res.stdout || '').trim();
        if (value) gitCommit = value;
      })
      .catch(() => {});
  }
  const updateCache: {
    info: McpUpdateCheckInfo;
    expiresAtMs: number;
    inFlight: boolean;
  } = {
    info: {
      latestVersion: null,
      updateAvailable: false,
      releaseUrl: null,
      checkedAt: null,
    },
    expiresAtMs: 0,
    inFlight: false,
  };
  function compareSemver(a: string, b: string): number {
    const pa = a
      .replace(/^v/i, '')
      .split('-')[0]
      .split('.')
      .map((part) => Number(part) || 0);
    const pb = b
      .replace(/^v/i, '')
      .split('-')[0]
      .split('.')
      .map((part) => Number(part) || 0);
    for (let i = 0; i < 3; i += 1) {
      if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
    }
    return 0;
  }
  function triggerUpdateCheck() {
    if (
      process.env.NODE_ENV === 'test' ||
      process.env.NOD_DISABLE_UPDATE_CHECK === 'true' ||
      updateCache.inFlight ||
      nowFn() < updateCache.expiresAtMs
    ) {
      return;
    }
    updateCache.inFlight = true;
    void fetch('https://api.github.com/repos/Erik755/nod-no-apikey/releases/latest', {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'nod-no-apikey' },
      signal: AbortSignal.timeout(3000),
    })
      .then(async (res) => {
        if (!res.ok) return;
        const data = (await res.json()) as { tag_name?: string; html_url?: string };
        const latestTag = typeof data.tag_name === 'string' ? data.tag_name.trim() : '';
        if (!latestTag) return;
        updateCache.info = {
          latestVersion: latestTag,
          updateAvailable: compareSemver(latestTag, serverVersion) > 0,
          releaseUrl: typeof data.html_url === 'string' ? data.html_url : null,
          checkedAt: new Date(nowFn()).toISOString(),
        };
      })
      .catch(() => {})
      .finally(() => {
        updateCache.inFlight = false;
        updateCache.expiresAtMs = nowFn() + 6 * 60 * 60 * 1000;
      });
  }
  let activeLongPolls = 0;
  let lastPollAt: string | null = null;
  let listeningModeState: McpListeningState['mode'] = 'disconnected';
  let listeningSinceState = new Date(nowFn()).toISOString();
  function getListeningState(ctrl: ControllerState): McpListeningState {
    const presence = controllerPresence(ctrl);
    const nextMode: McpListeningState['mode'] =
      activeLongPolls > 0
        ? 'live'
        : ctrl.connected && presence.presence === 'online'
          ? 'fallback'
          : 'disconnected';
    if (nextMode !== listeningModeState) {
      listeningModeState = nextMode;
      listeningSinceState = new Date(nowFn()).toISOString();
    }
    return {
      mode: listeningModeState,
      since: listeningSinceState,
      activeLongPolls,
      lastPollAt,
    };
  }
  const ackRootDir = dependencies.dataRoot ?? defaultDataRoot;
  const instructionsAckFile = join(ackRootDir, 'mcp-instructions-ack.json');
  const instructionsAcks = new Map<string, McpInstructionsAckRecord>();
  try {
    const rawAcks = JSON.parse(readFileSync(instructionsAckFile, 'utf8')) as Record<
      string,
      McpInstructionsAckRecord
    >;
    if (rawAcks && typeof rawAcks === 'object') {
      for (const [key, value] of Object.entries(rawAcks)) {
        if (
          value &&
          typeof value.acknowledgedAt === 'string' &&
          typeof value.version === 'string'
        ) {
          instructionsAcks.set(key, value);
        }
      }
    }
  } catch {}
  async function saveInstructionsAck(
    agent: string,
    record: McpInstructionsAckRecord,
  ): Promise<void> {
    instructionsAcks.set(controllerSlug(agent), record);
    await mkdir(ackRootDir, { recursive: true, mode: 0o700 });
    await writeFile(
      instructionsAckFile,
      `${JSON.stringify(Object.fromEntries(instructionsAcks), null, 2)}\n`,
      { mode: 0o600 },
    ).catch(() => {});
  }
  async function readUnackedMessages(threadId: string): Promise<McpUnackedMessageSummary[]> {
    const res = await db
      .query<{
        id: string;
        role: string;
        text: string;
        assistant_reaction: string | null;
        created_at: Date | string;
      }>(
        `SELECT id,role,text,assistant_reaction,created_at
         FROM messages
         WHERE owner_id=$1 AND thread_id=$2 AND hidden_at IS NULL
         ORDER BY created_at DESC LIMIT 30`,
        [owner, threadId],
      )
      .catch(() => ({ rows: [] }));
    const rows = [...res.rows].reverse();
    const now = nowFn();
    const unacked: McpUnackedMessageSummary[] = [];
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i]!;
      if (row.role !== 'user') continue;
      if (row.assistant_reaction) continue;
      let replied = false;
      for (let j = i + 1; j < rows.length; j += 1) {
        if (rows[j]!.role === 'assistant') {
          replied = true;
          break;
        }
      }
      if (replied) continue;
      const createdIso = iso(row.created_at);
      const elapsedMs = Math.max(0, now - Date.parse(createdIso));
      if (elapsedMs < unackedWarningMs) continue;
      unacked.push({
        id: row.id,
        seq: assignMessageSeq(defaultAgentId, row.id),
        text: row.text.slice(0, 140),
        createdAt: createdIso,
        elapsedMs,
      });
    }
    return unacked;
  }
  const heartbeatTimeoutMs = Math.max(50, dependencies.heartbeatTimeoutMs ?? 60_000);
  const heartbeatAutoDisconnect =
    dependencies.heartbeatAutoDisconnect ??
    ['1', 'true', 'yes'].includes(
      (process.env.NOD_MCP_HEARTBEAT_AUTO_DISCONNECT ?? '').trim().toLowerCase(),
    );
  const requireControlApprovals = dependencies.requireControlApprovals ?? true;
  const openNativeBrowserImpl =
    dependencies.openNativeBrowser ??
    (async (url: string) => {
      if (process.platform === 'win32') {
        await execFileAsync(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-Command', 'Start-Process -FilePath $env:NOD_TARGET'],
          { timeout: 10_000, env: { ...process.env, NOD_TARGET: url } },
        );
        return;
      }
      if (process.platform === 'linux') {
        await execFileAsync('xdg-open', [url], { timeout: 10_000 });
        return;
      }
      if (process.platform !== 'darwin') {
        throw new McpApiError(
          'invalid_request',
          'Opening native browser is only supported on macOS, Windows, and Linux.',
        );
      }
      await execFileAsync('/usr/bin/open', ['--', url], { timeout: 10_000 });
    });
  let humanTypingUntilMs = 0;
  let typingWindowState: McpMessageOrigin | null = null;
  let typingExpiryTimer: ReturnType<typeof setTimeout> | undefined;
  let hudFocusedState = false;
  let hudFocusedUntilMs = 0;
  let hudModeState: McpHudMode = 'collapsed';
  let hudStateUpdatedAt = new Date(nowFn()).toISOString();

  type ActiveExternalStream = {
    streamId: string;
    agentId: string;
    replyToMessageId?: string;
    startedAtMs: number;
    firstDeltaAtMs?: number;
    text: string;
    state: 'thinking' | 'writing';
  };
  let activeExternalStream: ActiveExternalStream | null = null;
  const cancelledStreamIds = new Set<string>();
  const interruptedMessageIds = new Set<string>();
  const agentWsClients = new Map<
    string,
    {
      client: RealtimeWsClient;
      agentKey: string;
      callerName: string;
      authenticatedAgentId?: string;
    }
  >();
  const chatWsClients = new Set<RealtimeWsClient>();
  let wsUpgradeCleanup: (() => void) | undefined;

  function broadcastChatWs(payload: Record<string, unknown>) {
    for (const client of chatWsClients) {
      if (!client.isOpen) {
        chatWsClients.delete(client);
        continue;
      }
      client.sendJson(payload);
    }
  }

  function broadcastAgentWs(payload: Record<string, unknown>) {
    for (const [key, entry] of agentWsClients.entries()) {
      if (!entry.client.isOpen) {
        agentWsClients.delete(key);
        continue;
      }
      entry.client.sendJson(payload);
    }
  }

  function getUserAttentionState(): McpUserAttentionState {
    const now = nowFn();
    const typing = now < humanTypingUntilMs;
    const typingWindow = typing ? typingWindowState : null;
    const interactiveHud = hudModeState === 'chat' || hudModeState === 'agents';
    const hudFocused = interactiveHud && hudFocusedState && now < hudFocusedUntilMs;
    const hudOpen = interactiveHud;
    const busy = typing || hudFocused || hudModeState === 'chat';
    const status = typing ? 'typing' : hudFocused ? 'hud_focused' : hudOpen ? 'hud_open' : 'idle';
    return {
      status,
      busy,
      avoidFocusSteal: busy,
      user_typing: typing,
      typing,
      typing_window: typingWindow,
      hudOpen,
      hudFocused,
      hudMode: hudModeState,
      updatedAt: hudStateUpdatedAt,
    };
  }

  function broadcastUserAttentionState() {
    const userAttention = getUserAttentionState();
    const payload = {
      type: 'user_state',
      user_typing: userAttention.user_typing,
      typing_window: userAttention.typing_window,
      userAttention,
    };
    broadcastChatWs(payload);
    broadcastAgentWs(payload);
  }

  function updateUserAttention(input: {
    typing?: boolean;
    ttlMs?: number;
    window?: McpMessageOrigin;
    hudOpen?: boolean;
    hudFocused?: boolean;
    hudMode?: McpHudMode;
  }) {
    const now = nowFn();
    if (typeof input.typing === 'boolean') {
      if (typingExpiryTimer) {
        clearTimeout(typingExpiryTimer);
        typingExpiryTimer = undefined;
      }
      if (input.typing) {
        const effectiveTtl = input.ttlMs ?? 2000;
        humanTypingUntilMs = now + effectiveTtl;
        typingWindowState =
          input.window ?? (input.hudFocused || hudFocusedState ? 'floating_hud' : 'nod_window');
        typingExpiryTimer = setTimeout(
          () => {
            typingExpiryTimer = undefined;
            if (nowFn() >= humanTypingUntilMs) {
              humanTypingUntilMs = 0;
              typingWindowState = null;
              hudStateUpdatedAt = new Date(nowFn()).toISOString();
              broadcastUserAttentionState();
            }
          },
          Math.min(effectiveTtl + 25, 10_000),
        );
        typingExpiryTimer.unref?.();
      } else {
        humanTypingUntilMs = 0;
        typingWindowState = null;
      }
    }
    if (input.hudMode !== undefined) {
      hudModeState = input.hudMode;
    } else if (typeof input.hudOpen === 'boolean') {
      hudModeState = input.hudOpen
        ? hudModeState === 'collapsed'
          ? 'agents'
          : hudModeState
        : 'collapsed';
    }
    if (hudModeState === 'collapsed' || hudModeState === 'preview') {
      hudFocusedState = false;
      hudFocusedUntilMs = 0;
    } else if (typeof input.hudFocused === 'boolean') {
      hudFocusedState = input.hudFocused;
      hudFocusedUntilMs = input.hudFocused ? now + (input.ttlMs ?? 90_000) : 0;
    }
    hudStateUpdatedAt = new Date(now).toISOString();
    broadcastUserAttentionState();
    return getUserAttentionState();
  }

  async function waitForHumanTypingToFinish() {
    const deadline = nowFn() + 4_000;
    while (nowFn() < humanTypingUntilMs && nowFn() < deadline) {
      await new Promise((r) => setTimeout(r, 150));
    }
    const attention = getUserAttentionState();
    if (attention.busy) {
      throw new McpApiError(
        'user_busy',
        `Owner is currently active (${attention.status}). Wait until userAttention.busy is false before running desktop actions that steal focus.`,
        { userAttention: attention },
      );
    }
  }

  type McpRequestContext = {
    channel: 'mcp' | 'instinct' | 'agent';
    route: string;
    method: string;
    callerName: string;
    authenticatedAgentId?: string;
    replyDeduplicated?: {
      agentId: string;
      replyToMessageId: string;
      messageId: string;
      activeController: string | null;
    };
    approvalCreated?: {
      approvalId: string;
      action: string;
    };
  };
  const requestContext = new AsyncLocalStorage<McpRequestContext>();

  type MessageClaim = {
    messageId: string;
    controllerId: string;
    controllerName: string;
    claimedAt: string;
    claimedAtMs: number;
    controllerEpoch: number;
  };
  const messageClaims = new Map<string, MessageClaim>();
  const messageStatuses = new Map<string, McpMessageStatusRecord>();
  const seqRootDir = dependencies.dataRoot ?? defaultDataRoot;
  const originsStateFile = join(seqRootDir, 'mcp-message-origins.json');
  const messageOrigins = new Map<string, McpMessageOrigin>();
  let originsPersistTimer: ReturnType<typeof setTimeout> | undefined;

  try {
    const rawOrigins = readFileSync(originsStateFile, 'utf8');
    const parsedOrigins = JSON.parse(rawOrigins) as Record<string, unknown>;
    if (parsedOrigins && typeof parsedOrigins === 'object') {
      for (const [id, origin] of Object.entries(parsedOrigins)) {
        if (origin === 'floating_hud' || origin === 'nod_window') {
          messageOrigins.set(id, origin);
        }
      }
    }
  } catch {}

  function scheduleOriginsPersist() {
    if (originsPersistTimer || serverClosed) return;
    originsPersistTimer = setTimeout(() => {
      originsPersistTimer = undefined;
      const entries = [...messageOrigins.entries()].slice(-2000);
      void mkdir(seqRootDir, { recursive: true, mode: 0o700 })
        .then(() =>
          writeFile(originsStateFile, `${JSON.stringify(Object.fromEntries(entries))}\n`, {
            mode: 0o600,
          }),
        )
        .catch(() => {});
    }, 250);
  }

  function recordMessageOrigin(messageId: string, origin: McpMessageOrigin) {
    if (!messageId) return;
    messageOrigins.set(messageId, origin);
    if (messageOrigins.size > 2500) {
      const oldest = messageOrigins.keys().next().value;
      if (oldest) messageOrigins.delete(oldest);
    }
    scheduleOriginsPersist();
  }

  const inboxAttachmentsDir = join(seqRootDir, 'inbox-attachments');

  async function resolveExternalOrigin(): Promise<string> {
    const savedRaw = await readFile(publicUrlFile, 'utf8').catch(() => '');
    if (savedRaw) {
      try {
        const parsed = JSON.parse(savedRaw) as { publicUrl?: unknown };
        if (typeof parsed.publicUrl === 'string' && parsed.publicUrl.trim()) {
          return parsed.publicUrl
            .trim()
            .replace(/\/api\/mcp\/?$/, '')
            .replace(/\/+$/, '');
        }
      } catch {}
    }
    const tunnelRaw = await readFile(tunnelStateFile, 'utf8').catch(() => '');
    if (tunnelRaw) {
      try {
        const parsed = JSON.parse(tunnelRaw) as { publicUrl?: unknown };
        if (typeof parsed.publicUrl === 'string' && parsed.publicUrl.trim()) {
          return parsed.publicUrl
            .trim()
            .replace(/\/api\/mcp\/?$/, '')
            .replace(/\/+$/, '');
        }
      } catch {}
    }
    return localOrigin.replace(/\/+$/, '');
  }

  async function resolveAttachmentsWithPaths(rawList: unknown): Promise<McpMessageAttachment[]> {
    if (!Array.isArray(rawList) || !rawList.length) return [];
    const externalOrigin = await resolveExternalOrigin();
    const results: McpMessageAttachment[] = [];
    for (const item of rawList) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      const id = typeof obj.id === 'string' && obj.id ? obj.id : '';
      const name = typeof obj.name === 'string' && obj.name ? obj.name : 'attachment';
      const mimeType =
        typeof obj.mimeType === 'string' && obj.mimeType
          ? obj.mimeType
          : typeof obj.mime_type === 'string' && obj.mime_type
            ? obj.mime_type
            : 'application/octet-stream';
      const size = typeof obj.size === 'number' ? obj.size : undefined;
      let localPath: string | undefined;
      if (id) {
        const safeName = name.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 80) || 'file';
        const mirrorPath = join(inboxAttachmentsDir, `${id}-${safeName}`);
        const existsMirror = await stat(mirrorPath)
          .then((info) => info.isFile())
          .catch(() => false);
        if (existsMirror) {
          localPath = mirrorPath;
        } else {
          const artifactRow = await db
            .query<{ storage_path: string }>(
              'SELECT storage_path FROM artifacts WHERE id=$1 AND owner_id=$2 AND deleting_at IS NULL LIMIT 1',
              [id, owner],
            )
            .catch(() => ({ rows: [] }));
          const srcPath = artifactRow.rows[0]?.storage_path;
          if (srcPath) {
            try {
              const bytes = await readFile(srcPath);
              await mkdir(inboxAttachmentsDir, { recursive: true, mode: 0o700 });
              await writeFile(mirrorPath, bytes, { mode: 0o600 });
              localPath = mirrorPath;
            } catch {
              localPath = srcPath;
            }
          }
        }
      }
      const relativePath = id ? `/api/instinct/attachment/${id}` : undefined;
      const fullUrl = relativePath
        ? externalOrigin
          ? `${externalOrigin}${relativePath}`
          : relativePath
        : undefined;
      results.push({
        id: id || randomUUID(),
        name,
        mimeType,
        ...(size !== undefined ? { size } : {}),
        ...(relativePath ? { path: relativePath } : {}),
        ...(fullUrl
          ? {
              url: fullUrl,
              downloadUrl: fullUrl,
              base64Url: `${fullUrl}?format=base64`,
            }
          : {}),
        ...(localPath ? { localPath } : {}),
      });
    }
    return results;
  }

  const seqStateFile = join(seqRootDir, 'mcp-seq.json');
  const conversationSeq = new Map<string, { next: number; byId: Map<string, number> }>();
  let seqPersistTimer: ReturnType<typeof setTimeout> | undefined;

  try {
    const rawSeq = readFileSync(seqStateFile, 'utf8');
    const parsedSeq = JSON.parse(rawSeq) as Record<
      string,
      { next?: unknown; byId?: Record<string, unknown> }
    >;
    if (parsedSeq && typeof parsedSeq === 'object') {
      for (const [agentKey, saved] of Object.entries(parsedSeq)) {
        if (!saved || typeof saved !== 'object') continue;
        const byId = new Map<string, number>();
        let maxSeen = 0;
        if (saved.byId && typeof saved.byId === 'object') {
          for (const [id, num] of Object.entries(saved.byId)) {
            if (typeof num === 'number' && Number.isInteger(num) && num >= 1) {
              byId.set(id, num);
              if (num > maxSeen) maxSeen = num;
            }
          }
        }
        const savedNext =
          typeof saved.next === 'number' && Number.isInteger(saved.next) && saved.next >= 1
            ? saved.next
            : 1;
        conversationSeq.set(agentKey, { next: Math.max(savedNext, maxSeen + 1), byId });
      }
    }
  } catch {}

  function scheduleSeqPersist() {
    if (seqPersistTimer || serverClosed) return;
    seqPersistTimer = setTimeout(() => {
      seqPersistTimer = undefined;
      const serialized: Record<string, { next: number; byId: Record<string, number> }> = {};
      for (const [agentKey, bucket] of conversationSeq.entries()) {
        const entries = [...bucket.byId.entries()].slice(-2000);
        serialized[agentKey] = {
          next: bucket.next,
          byId: Object.fromEntries(entries),
        };
      }
      void mkdir(seqRootDir, { recursive: true, mode: 0o700 })
        .then(() =>
          writeFile(seqStateFile, `${JSON.stringify(serialized, null, 2)}\n`, { mode: 0o600 }),
        )
        .catch(() => {});
    }, 50);
    seqPersistTimer.unref?.();
  }
  const replyLocks = new Map<string, Promise<void>>();
  const controllerEvents = new EventEmitter();
  controllerEvents.setMaxListeners(100);
  let controllerEpoch = 0;
  let lastControllerKey: string | null = null;
  let lastControllerIdentity: { id: string | null; name: string | null; connected: boolean } = {
    id: null,
    name: null,
    connected: false,
  };
  let lastHeartbeatAtMs = 0;
  let heartbeatWatchdog: ReturnType<typeof setInterval> | undefined;
  let controllerWatcher: FSWatcher | undefined;
  let controllerRetryTimer: ReturnType<typeof setTimeout> | undefined;
  let serverClosed = false;

  type ControlApprovalRecord = {
    id: string;
    action: string;
    title: string;
    detail: string;
    args: Record<string, unknown>;
    agentId: string;
    controllerName: string;
    status: 'pending' | 'approved' | 'declined' | 'executed' | 'failed';
    createdAt: string;
    confirmationMessageId: string | null;
    result?: Record<string, unknown>;
    error?: string;
    execute?: () => Promise<Record<string, unknown>>;
  };
  const controlApprovals = new Map<string, ControlApprovalRecord>();
  const controlStateRoot = dependencies.dataRoot ?? defaultDataRoot;
  const controlApprovalsFile = join(controlStateRoot, 'control-approvals.json');
  const ownerApprovedTerminalsFile = join(controlStateRoot, 'owner-approved-terminals.json');
  const ownerApprovedTerminals = new Set<string>();
  try {
    const parsed = JSON.parse(readFileSync(ownerApprovedTerminalsFile, 'utf8')) as unknown;
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (typeof item === 'string' && terminalTargetPattern.test(item)) {
          ownerApprovedTerminals.add(item.toLowerCase());
        }
      }
    }
  } catch {}
  function persistOwnerApprovedTerminals() {
    void mkdir(controlStateRoot, { recursive: true })
      .then(() =>
        writeFile(ownerApprovedTerminalsFile, JSON.stringify([...ownerApprovedTerminals]), {
          mode: 0o600,
        }),
      )
      .catch(() => {});
  }
  function persistControlApprovals() {
    const pending = [...controlApprovals.values()]
      .filter((item) => item.status === 'pending')
      .map(({ execute: _execute, ...rest }) => rest);
    void mkdir(controlStateRoot, { recursive: true })
      .then(() => writeFile(controlApprovalsFile, JSON.stringify(pending), { mode: 0o600 }))
      .catch(() => {});
  }
  try {
    const parsed = JSON.parse(readFileSync(controlApprovalsFile, 'utf8')) as unknown;
    if (Array.isArray(parsed)) {
      for (const item of parsed as Array<Partial<ControlApprovalRecord>>) {
        if (
          item &&
          typeof item.id === 'string' &&
          typeof item.action === 'string' &&
          typeof item.title === 'string' &&
          item.status === 'pending'
        ) {
          controlApprovals.set(item.id, {
            id: item.id,
            action: item.action,
            title: item.title,
            detail: typeof item.detail === 'string' ? item.detail : '',
            args:
              item.args && typeof item.args === 'object'
                ? (item.args as Record<string, unknown>)
                : {},
            agentId: typeof item.agentId === 'string' ? item.agentId : 'nod',
            controllerName: typeof item.controllerName === 'string' ? item.controllerName : 'MCP',
            status: 'pending',
            createdAt:
              typeof item.createdAt === 'string' ? item.createdAt : new Date(nowFn()).toISOString(),
            confirmationMessageId:
              typeof item.confirmationMessageId === 'string' ? item.confirmationMessageId : null,
          });
        }
      }
    }
  } catch {}

  type UploadSession = {
    sessionId: string;
    path: string;
    absolutePath: string;
    dirPath: string;
    totalSize: number;
    receivedChunks: Map<number, number>;
    createdAtMs: number;
  };
  const uploadSessions = new Map<string, UploadSession>();

  function assignMessageSeq(agentId: string, msgId: string): number {
    let bucket = conversationSeq.get(agentId);
    if (!bucket) {
      bucket = { next: 1, byId: new Map() };
      conversationSeq.set(agentId, bucket);
    }
    const existing = bucket.byId.get(msgId);
    if (existing !== undefined) return existing;
    const seq = bucket.next;
    bucket.next += 1;
    bucket.byId.set(msgId, seq);
    if (bucket.byId.size > 2500) {
      const oldestId = bucket.byId.keys().next().value;
      if (oldestId) bucket.byId.delete(oldestId);
    }
    scheduleSeqPersist();
    return seq;
  }

  function setMessageStatus(
    msgId: string,
    status: McpMessageLifecycleState,
    options: { claimedBy?: string | null; claimedAt?: string; error?: string } = {},
  ) {
    const prev = messageStatuses.get(msgId);
    const nowIso = new Date(nowFn()).toISOString();
    messageStatuses.set(msgId, {
      status,
      claimedBy: options.claimedBy !== undefined ? options.claimedBy : (prev?.claimedBy ?? null),
      ...((options.claimedAt ?? prev?.claimedAt)
        ? { claimedAt: options.claimedAt ?? prev?.claimedAt }
        : {}),
      updatedAt: nowIso,
      ...(options.error ? { error: options.error } : {}),
    });
    if (messageStatuses.size > 2000) {
      const oldestKey = messageStatuses.keys().next().value;
      if (oldestKey) messageStatuses.delete(oldestKey);
    }
  }

  function getMessageStatus(msgId: string, role?: string): McpMessageStatusRecord | undefined {
    const existing = messageStatuses.get(msgId);
    if (existing) return existing;
    if (role === 'user') {
      return { status: 'received', claimedBy: null, updatedAt: new Date(nowFn()).toISOString() };
    }
    return undefined;
  }

  async function withReplyLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = replyLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => next);
    replyLocks.set(key, chained);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (replyLocks.get(key) === chained) {
        replyLocks.delete(key);
      }
    }
  }

  function recordMessageClaim(
    msgId: string,
    controllerId: string,
    controllerName: string,
    epoch: number,
  ): MessageClaim {
    const nowMs = nowFn();
    const claimedAt = new Date(nowMs).toISOString();
    const claim: MessageClaim = {
      messageId: msgId,
      controllerId,
      controllerName,
      claimedAt,
      claimedAtMs: nowMs,
      controllerEpoch: epoch,
    };
    messageClaims.set(msgId, claim);
    setMessageStatus(msgId, 'claimed', { claimedBy: controllerName, claimedAt });
    if (messageClaims.size > 1000) {
      const oldestKey = messageClaims.keys().next().value;
      if (oldestKey) messageClaims.delete(oldestKey);
    }
    return claim;
  }

  function claimNextUnclaimedUserMessage(
    users: McpMessageSummary[],
    options: { baselineId?: string; afterSeq?: number },
    controllerId: string,
    controllerName: string,
    epoch: number,
  ): McpMessageSummary | undefined {
    if (!users.length) return undefined;
    let candidates: McpMessageSummary[];
    if (options.afterSeq !== undefined) {
      candidates = users.filter((item) => item.seq > options.afterSeq!);
    } else if (options.baselineId) {
      const idx = users.findIndex((item) => item.id === options.baselineId);
      candidates = idx >= 0 ? users.slice(idx + 1) : users;
    } else {
      candidates = users;
    }
    for (const candidate of candidates) {
      if (options.baselineId && candidate.id === options.baselineId) continue;
      const existing = messageClaims.get(candidate.id);
      if (
        existing &&
        existing.controllerEpoch === epoch &&
        existing.controllerId === controllerId
      ) {
        continue;
      }
      recordMessageClaim(candidate.id, controllerId, controllerName, epoch);
      return {
        ...candidate,
        status: 'claimed',
        claimedBy: controllerName,
      };
    }
    return undefined;
  }

  async function createControlApproval(input: {
    action: string;
    title: string;
    detail: string;
    args: Record<string, unknown>;
    agentId?: string;
    execute?: () => Promise<Record<string, unknown>>;
  }): Promise<ControlApprovalRecord> {
    const id = randomUUID();
    const ctrl = await readControllerState();
    const target = await resolveAgentTarget(input.agentId).catch(() => ({
      botId: null,
      agentId: defaultAgentId,
      agentName: defaultAgentName,
    }));
    const thread = await activeThread(db, owner);
    const confirmationMessageId = randomUUID();
    const noticeText = `Aprobación requerida (${input.action}): ${input.title}\n${input.detail}\nID: ${id}`;
    await db
      .query(
        "INSERT INTO messages(id,owner_id,thread_id,turn_id,role,text,attachments,reply_to_message_id,bot_id,created_at) VALUES($1,$2,$3,NULL,'assistant',$4,'[]'::jsonb,NULL,$5,clock_timestamp())",
        [confirmationMessageId, owner, thread.id, noticeText, target.botId],
      )
      .catch(() => {});
    const record: ControlApprovalRecord = {
      id,
      action: input.action,
      title: input.title,
      detail: input.detail,
      args: input.args,
      agentId: target.agentId,
      controllerName: ctrl.activeName ?? 'MCP',
      status: 'pending',
      createdAt: new Date(nowFn()).toISOString(),
      confirmationMessageId,
      execute: input.execute,
    };
    controlApprovals.set(id, record);
    persistControlApprovals();
    if (controlApprovals.size > 200) {
      const oldest = controlApprovals.keys().next().value;
      if (oldest) controlApprovals.delete(oldest);
    }
    const ctx = requestContext.getStore();
    if (ctx) {
      ctx.approvalCreated = { approvalId: id, action: input.action };
    }
    broadcastChatWs({
      type: 'approval_required',
      approval: {
        id: record.id,
        action: record.action,
        title: record.title,
        detail: record.detail,
        status: record.status,
        createdAt: record.createdAt,
      },
      at: record.createdAt,
    });
    refresh();
    return record;
  }

  function restoredControlApprovalExecute(
    record: ControlApprovalRecord,
  ): (() => Promise<Record<string, unknown>>) | undefined {
    const homeDir = dependencies.localFilesHome ?? homedir();
    if (record.action === 'terminal_access') {
      const target = typeof record.args.target === 'string' ? record.args.target : '';
      if (!target || !terminalTargetPattern.test(target)) return undefined;
      return async () => {
        ownerApprovedTerminals.add(target.toLowerCase());
        persistOwnerApprovedTerminals();
        return { op: 'terminal_access', target };
      };
    }
    if (record.action === 'file_delete' && typeof record.args.path === 'string') {
      const path = record.args.path;
      return async () => {
        const target = await resolveSafeLocalPath(homeDir, path, deleteAllowedLocalRoots);
        await rm(target.absolute, { recursive: true, force: false });
        return { op: 'delete', path: target.normalized };
      };
    }
    if (record.action === 'shell_command' && typeof record.args.cmd === 'string') {
      const cmd = record.args.cmd;
      return async () => {
        const res = await runOwnerApprovedShell(homeDir, cmd);
        return { ok: true, ...res };
      };
    }
    if (
      record.action === 'file_overwrite' &&
      typeof record.args.path === 'string' &&
      typeof record.args.contentB64 === 'string'
    ) {
      const path = record.args.path;
      const bytes = Buffer.from(record.args.contentB64, 'base64');
      const append = Boolean(record.args.append);
      return async () => {
        const target = await resolveSafeLocalPath(homeDir, path);
        await mkdir(dirname(target.absolute), { recursive: true });
        if (append) await appendFile(target.absolute, bytes);
        else await writeFile(target.absolute, bytes);
        const info = await stat(target.absolute);
        return { op: 'write', path: target.normalized, bytes: info.size, appended: append };
      };
    }
    return undefined;
  }

  function invalidatePendingControlApprovals() {
    let changed = false;
    for (const record of controlApprovals.values()) {
      if (record.status === 'pending') {
        record.status = 'declined';
        record.error = 'Controller changed before this approval was resolved.';
        changed = true;
      }
    }
    if (changed) {
      persistControlApprovals();
      refresh();
    }
  }

  async function resolveControlApproval(
    approvalId: string,
    approved: boolean,
    comment?: string,
  ): Promise<{
    approvalId: string;
    approved: boolean;
    status: ControlApprovalRecord['status'];
    threadId: string;
    turnId: string;
    result?: Record<string, unknown>;
    error?: string;
  }> {
    const record = controlApprovals.get(approvalId);
    if (!record) {
      throw new McpApiError('not_found', 'Approval request not found.');
    }
    if (record.status !== 'pending') {
      throw new McpApiError('invalid_request', 'This approval request is no longer pending.');
    }
    record.status = approved ? 'approved' : 'declined';
    const thread = await activeThread(db, owner);
    if (!approved) {
      record.error = comment || 'Declined by owner.';
      persistControlApprovals();
      refresh();
      return {
        approvalId: record.id,
        approved: false,
        status: 'declined',
        threadId: thread.id,
        turnId: 'control-approval',
      };
    }
    const ctrl = await readControllerState();
    const requestingSlug = controllerSlug(record.controllerName);
    const stillRequestingController =
      ctrl.connected &&
      (controllerSlug(ctrl.activeName ?? '') === requestingSlug ||
        controllerSlug(ctrl.activeId ?? '') === requestingSlug);
    if (!stillRequestingController) {
      record.status = 'declined';
      record.error = `Controller changed since this approval was requested by ${record.controllerName}; the approved action was not executed.`;
      persistControlApprovals();
      refresh();
      return {
        approvalId: record.id,
        approved: false,
        status: 'declined',
        threadId: thread.id,
        turnId: 'control-approval',
        error: record.error,
      };
    }
    if (!record.execute) {
      record.execute = restoredControlApprovalExecute(record);
    }
    if (record.execute) {
      try {
        const res = await record.execute();
        record.status = 'executed';
        record.result = res;
        persistControlApprovals();
        refresh();
        return {
          approvalId: record.id,
          approved: true,
          status: 'executed',
          threadId: thread.id,
          turnId: 'control-approval',
          result: res,
        };
      } catch (error) {
        record.status = 'failed';
        record.error = error instanceof Error ? error.message : 'Approved operation failed.';
        persistControlApprovals();
        refresh();
        return {
          approvalId: record.id,
          approved: true,
          status: 'failed',
          threadId: thread.id,
          turnId: 'control-approval',
          error: record.error,
        };
      }
    }
    record.status = 'executed';
    persistControlApprovals();
    refresh();
    return {
      approvalId: record.id,
      approved: true,
      status: 'executed',
      threadId: thread.id,
      turnId: 'control-approval',
    };
  }

  function controlPendingApprovals(): McpPendingApproval[] {
    return [...controlApprovals.values()]
      .filter((item) => item.status === 'pending')
      .map((item) => ({
        id: item.id,
        turnId: 'control-approval',
        confirmationMessageId: item.confirmationMessageId,
        action: item.action,
        title: item.title,
        question: item.detail,
        args: Object.fromEntries(Object.entries(item.args).filter(([key]) => key !== 'contentB64')),
        createdAt: item.createdAt,
      }));
  }

  function listControlApprovals(includeResolved = false) {
    return [...controlApprovals.values()]
      .filter((item) => includeResolved || item.status === 'pending')
      .map((item) => ({
        id: item.id,
        action: item.action,
        title: item.title,
        detail: item.detail,
        args: Object.fromEntries(Object.entries(item.args).filter(([key]) => key !== 'contentB64')),
        agentId: item.agentId,
        controllerName: item.controllerName,
        status: item.status,
        createdAt: item.createdAt,
        confirmationMessageId: item.confirmationMessageId,
        ...(item.result ? { result: item.result } : {}),
        ...(item.error ? { error: item.error } : {}),
      }));
  }

  function validateNativeBrowserUrl(rawUrl: string): string {
    const trimmed = rawUrl.trim();
    if (!trimmed) throw new McpApiError('invalid_request', 'Provide a valid http or https URL.');
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new McpApiError('invalid_request', 'Provide a valid http or https URL.');
    }
    if (!['http:', 'https:'].includes(parsed.protocol)) {
      throw new McpApiError(
        'invalid_request',
        'Only http and https URLs are permitted for open_native_browser.',
      );
    }
    return parsed.toString();
  }

  async function readPendingApprovals(threadId: string, turnId?: string) {
    const result = await db.query<{
      id: string;
      turn_id: string;
      confirmation_message_id: string | null;
      action: string;
      title: string | null;
      card_question: string | null;
      question: string | null;
      args: unknown;
      created_at: Date | string;
    }>(
      `SELECT a.id,a.turn_id,a.confirmation_message_id,a.action,a.title,a.card_question,m.text AS question,a.args,a.created_at
       FROM approvals a
       JOIN turns u ON u.id=a.turn_id AND u.owner_id=a.owner_id
       LEFT JOIN messages m ON m.id=a.confirmation_message_id AND m.owner_id=a.owner_id
       WHERE a.owner_id=$1 AND a.thread_id=$2 AND a.status='pending'
         AND u.status IN ('running','waiting')
         AND ($3::uuid IS NULL OR a.turn_id=$3::uuid)
       ORDER BY a.created_at ASC,a.id ASC`,
      [owner, threadId, turnId ?? null],
    );
    return result.rows.map((row): McpPendingApproval => ({
      id: row.id,
      turnId: row.turn_id,
      confirmationMessageId: row.confirmation_message_id,
      action: row.action,
      title: row.title,
      question: row.card_question ?? row.question,
      args: row.args,
      createdAt: iso(row.created_at),
    }));
  }

  async function readTurnRow(turnId: string): Promise<McpTurnSummary | null> {
    const result = await db.query<{
      id: string;
      status: string;
      source: string;
      channel: string;
      bot_id: string | null;
      error: string | null;
      created_at: Date | string;
      finished_at: Date | string | null;
    }>(
      `SELECT id,status,source,channel,bot_id,error,created_at,finished_at
       FROM turns WHERE owner_id=$1 AND id=$2`,
      [owner, turnId],
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
      id: row.id,
      status: row.status,
      source: row.source,
      channel: row.channel,
      botId: row.bot_id,
      error: row.error,
      createdAt: iso(row.created_at),
      finishedAt: row.finished_at ? iso(row.finished_at) : null,
    };
  }

  const defaultAgentId = 'nod';
  const defaultAgentName = 'Nod';

  async function resolveAgentTarget(
    rawAgentId?: string,
    rawBotId?: string,
  ): Promise<{ botId: string | null; agentId: string; agentName: string }> {
    const candidate = (rawAgentId ?? rawBotId)?.trim();
    if (!candidate) {
      return { botId: null, agentId: defaultAgentId, agentName: defaultAgentName };
    }
    const lower = candidate.toLowerCase();
    if (lower === 'nod' || lower === 'main') {
      return { botId: null, agentId: defaultAgentId, agentName: defaultAgentName };
    }
    const parsedUuid = z.uuid().safeParse(candidate);
    if (!parsedUuid.success) {
      throw new McpApiError(
        'invalid_request',
        'Invalid agentId. Use "nod" or an agent UUID from /agents.',
      );
    }
    const found = await db.query<{ id: string; name: string }>(
      'SELECT id,name FROM bots WHERE id=$1 AND owner_id=$2 AND archived_at IS NULL',
      [parsedUuid.data, owner],
    );
    const bot = found.rows[0];
    if (!bot) throw new McpApiError('not_found', 'Agent not found.');
    return { botId: bot.id, agentId: bot.id, agentName: bot.name };
  }

  async function readTurnMessages(turnId: string): Promise<McpMessageSummary[]> {
    const thread = await activeThread(db, owner);
    const result = await db.query<{
      id: string;
      role: string;
      text: string;
      turn_id: string | null;
      bot_id: string | null;
      bot_name: string | null;
      created_at: Date | string;
    }>(
      `SELECT m.id,m.role,m.text,m.turn_id,m.bot_id,b.name AS bot_name,m.created_at
       FROM messages m
       LEFT JOIN bots b ON b.id=m.bot_id AND b.owner_id=m.owner_id
       WHERE m.owner_id=$1 AND m.turn_id=$2 AND m.role='assistant' AND m.hidden_at IS NULL
       ORDER BY m.created_at ASC,m.id ASC`,
      [owner, turnId],
    );
    return result.rows.map((row) => {
      const rowAgentId = row.bot_id ?? defaultAgentId;
      return {
        id: row.id,
        seq: assignMessageSeq(rowAgentId, row.id),
        threadId: agentThreadId(thread.id, row.bot_id),
        role: row.role,
        text: row.text,
        turnId: row.turn_id,
        botId: row.bot_id,
        agentId: rowAgentId,
        agentName: row.bot_name ?? defaultAgentName,
        createdAt: iso(row.created_at),
      };
    });
  }

  async function waitForTurn(
    threadId: string,
    turnId: string,
    timeoutMs: number,
  ): Promise<{
    turn: McpTurnSummary | null;
    replies: McpMessageSummary[];
    pendingApprovals: McpPendingApproval[];
    completed: boolean;
  }> {
    const deadline = Date.now() + timeoutMs;
    let notify: (() => void) | undefined;
    const onEvent = (event: { type?: string }) => {
      if (event.type === 'refresh') {
        const wake = notify;
        notify = undefined;
        wake?.();
      }
    };
    events.on('event', onEvent);
    try {
      while (true) {
        const [turn, pendingApprovals] = await Promise.all([
          readTurnRow(turnId),
          readPendingApprovals(threadId, turnId),
        ]);
        const done = !turn || terminalTurnStatuses.has(turn.status) || pendingApprovals.length > 0;
        if (done || Date.now() >= deadline) {
          const replies = await readTurnMessages(turnId);
          return {
            turn,
            replies,
            pendingApprovals,
            completed: done,
          };
        }
        const remaining = Math.max(50, Math.min(1000, deadline - Date.now()));
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            if (notify === wake) notify = undefined;
            resolve();
          }, remaining);
          const wake = () => {
            clearTimeout(timer);
            resolve();
          };
          notify = wake;
        });
      }
    } finally {
      events.off('event', onEvent);
    }
  }

  const handlers: McpServerHandlers = {
    async getStatus(): Promise<McpStatusResult> {
      const thread = await activeThread(db, owner);
      const [activeTurnsResult, pendingApprovals, bots] = await Promise.all([
        db.query<{
          id: string;
          status: string;
          source: string;
          channel: string;
          bot_id: string | null;
          error: string | null;
          created_at: Date | string;
          finished_at: Date | string | null;
        }>(
          `SELECT id,status,source,channel,bot_id,error,created_at,finished_at
           FROM turns
           WHERE owner_id=$1 AND thread_id=$2 AND status IN ('queued','running','waiting')
           ORDER BY created_at DESC LIMIT 25`,
          [owner, thread.id],
        ),
        readPendingApprovals(thread.id),
        dependencies.listBots ? dependencies.listBots() : Promise.resolve([]),
      ]);
      const config = dependencies.configuration();
      const controller = await readControllerState();
      triggerUpdateCheck();
      const unackedMessages = await readUnackedMessages(thread.id);
      const activeAckKey = controllerSlug(
        controller.activeId || controller.activeName || 'default',
      );
      const activeNameAckKey = controller.activeName ? controllerSlug(controller.activeName) : '';
      const instructionsAck =
        instructionsAcks.get(activeAckKey) ??
        (activeNameAckKey ? instructionsAcks.get(activeNameAckKey) : undefined) ??
        null;
      const listening = getListeningState(controller);
      const computerEnabled = dependencies.desktop
        ? Boolean(
            (
              await db
                .query<{ computer_use: boolean }>(
                  'SELECT computer_use FROM preferences WHERE owner_id=$1',
                  [owner],
                )
                .catch(() => ({ rows: [] }))
            ).rows[0]?.computer_use,
          )
        : false;
      return {
        threadId: thread.id,
        version: serverVersion,
        commit: gitCommit,
        update: updateCache.info,
        instructionsVersion: MCP_INSTRUCTIONS_VERSION,
        instructionsAck,
        listening,
        unackedWarningMs,
        unackedMessages,
        configuration: {
          provider: config.provider,
          model: config.model,
          llmReady: config.llmReady,
          integrationsReady: config.integrationsReady,
        },
        activeController: {
          connected: controller.connected,
          ...controllerPresence(controller),
          id: controller.activeId,
          name: controller.activeName,
          source: controller.source,
          updatedAt: controller.updatedAt,
          ...(controller.lastSeenAt ? { lastSeenAt: controller.lastSeenAt } : {}),
          profiles: controller.profiles.map((item) => ({ id: item.id, name: item.name })),
        },
        capabilities: {
          directComputerUse: computerEnabled,
          directBrowser: Boolean(dependencies.computer),
          directWorkspace: Boolean(
            dependencies.workspace &&
            (!dependencies.workspace.available || dependencies.workspace.available()),
          ),
          nodLlm: config.llmReady,
          browserAudioToSystemSpeakers: process.env.NOD_NATIVE_BROWSER === 'true',
          openNativeBrowser:
            ['darwin', 'win32', 'linux'].includes(process.platform) ||
            Boolean(dependencies.openNativeBrowser),
        },
        activeTurns: activeTurnsResult.rows.map((row) => ({
          id: row.id,
          status: row.status,
          source: row.source,
          channel: row.channel,
          botId: row.bot_id,
          error: row.error,
          createdAt: iso(row.created_at),
          finishedAt: row.finished_at ? iso(row.finished_at) : null,
        })),
        pendingApprovals: [...pendingApprovals, ...controlPendingApprovals()],
        bots: bots.map((bot): McpBotSummary => ({
          id: bot.id,
          name: bot.name,
          job: bot.job,
          status: bot.status,
        })),
        userAttention: getUserAttentionState(),
      };
    },

    getUserAttention(): McpUserAttentionState {
      return getUserAttentionState();
    },

    async sendInstruction(input: McpInstructionInput): Promise<McpInstructionResult> {
      if (!dependencies.configuration().llmReady)
        throw new Error('Configure a model provider in Nod before sending an instruction.');
      const arrival = stopSignal();
      const submitted = await submit(input.text, [], {
        channel: 'mcp',
        botId: input.botId,
        replyToMessageId: input.replyToMessageId,
        clientMessageId: randomUUID(),
        stopSignal: arrival,
      });
      if (input.wait === false) {
        return {
          threadId: submitted.threadId,
          turnId: submitted.turnId,
          messageId: submitted.messageId,
          status: 'queued',
          completed: false,
          replies: [],
          pendingApprovals: [],
          error: null,
        };
      }
      const timeoutMs = input.timeoutMs ?? 60_000;
      const result = await waitForTurn(submitted.threadId, submitted.turnId, timeoutMs);
      return {
        threadId: submitted.threadId,
        turnId: submitted.turnId,
        messageId: submitted.messageId,
        status: result.turn?.status ?? 'unknown',
        completed: result.completed,
        replies: result.replies,
        pendingApprovals: result.pendingApprovals,
        error: result.turn?.error ?? null,
      };
    },

    async getTurn(turnId: string): Promise<McpTurnDetailResult | null> {
      const turn = await readTurnRow(turnId);
      if (!turn) return null;
      const thread = await activeThread(db, owner);
      const [messages, pendingApprovals] = await Promise.all([
        readTurnMessages(turnId),
        readPendingApprovals(thread.id, turnId),
      ]);
      return { turn, messages, pendingApprovals };
    },

    async listAgents(): Promise<{ threadId: string; agents: McpAgentSummary[] }> {
      const thread = await activeThread(db, owner);
      const [mainLast, botRows] = await Promise.all([
        db.query<{
          id: string;
          role: string;
          text: string;
          created_at: Date | string;
        }>(
          `SELECT id,role,text,created_at
           FROM messages
           WHERE owner_id=$1 AND thread_id=$2 AND bot_id IS NULL AND hidden_at IS NULL
           ORDER BY created_at DESC,id DESC LIMIT 1`,
          [owner, thread.id],
        ),
        db.query<{
          id: string;
          name: string;
          job: string;
          last_id: string | null;
          last_role: string | null;
          last_text: string | null;
          last_at: Date | string | null;
        }>(
          `SELECT b.id,b.name,b.job,
             last.id AS last_id,last.role AS last_role,last.text AS last_text,last.created_at AS last_at
           FROM bots b
           LEFT JOIN LATERAL (
             SELECT m.id,m.role,m.text,m.created_at
             FROM messages m
             WHERE m.owner_id=b.owner_id AND m.thread_id=$2 AND m.bot_id=b.id AND m.hidden_at IS NULL
             ORDER BY m.created_at DESC,m.id DESC LIMIT 1
           ) last ON true
           WHERE b.owner_id=$1 AND b.archived_at IS NULL
           ORDER BY COALESCE(last.created_at,b.created_at) DESC,b.id`,
          [owner, thread.id],
        ),
      ]);
      const mainRow = mainLast.rows[0];
      const agents: McpAgentSummary[] = [
        {
          agentId: defaultAgentId,
          agentName: defaultAgentName,
          isDefault: true,
          job: '',
          threadId: thread.id,
          lastMessage: mainRow
            ? {
                id: mainRow.id,
                role: mainRow.role,
                text: mainRow.text,
                createdAt: iso(mainRow.created_at),
              }
            : null,
        },
        ...botRows.rows.map((row) => ({
          agentId: row.id,
          agentName: row.name,
          isDefault: false,
          job: row.job ?? '',
          threadId: agentThreadId(thread.id, row.id),
          lastMessage:
            row.last_id && row.last_role && row.last_at
              ? {
                  id: row.last_id,
                  role: row.last_role,
                  text: row.last_text ?? '',
                  createdAt: iso(row.last_at),
                }
              : null,
        })),
      ];
      return { threadId: thread.id, agents };
    },

    async getMessages(input: McpMessagesQuery): Promise<McpMessagesResult> {
      const thread = await activeThread(db, owner);
      const limit = Math.max(1, Math.min(100, input.limit ?? 20));
      const rawFilter = (input.agentId ?? input.botId)?.trim();
      const filterAll = rawFilter?.toLowerCase() === 'all';
      const target = filterAll
        ? undefined
        : await resolveAgentTarget(input.agentId ?? defaultAgentId, input.botId);
      const result = filterAll
        ? await db.query<{
            id: string;
            role: string;
            text: string;
            attachments: unknown;
            turn_id: string | null;
            bot_id: string | null;
            bot_name: string | null;
            created_at: Date | string;
          }>(
            `SELECT m.id,m.role,m.text,m.attachments,m.turn_id,m.bot_id,b.name AS bot_name,m.created_at
             FROM messages m
             LEFT JOIN bots b ON b.id=m.bot_id AND b.owner_id=m.owner_id
             WHERE m.owner_id=$1 AND m.thread_id=$2 AND m.hidden_at IS NULL
               AND (m.bot_id IS NULL OR b.archived_at IS NULL)
             ORDER BY m.created_at DESC,m.id DESC LIMIT $3`,
            [owner, thread.id, limit],
          )
        : await db.query<{
            id: string;
            role: string;
            text: string;
            attachments: unknown;
            turn_id: string | null;
            bot_id: string | null;
            bot_name: string | null;
            created_at: Date | string;
          }>(
            `SELECT m.id,m.role,m.text,m.attachments,m.turn_id,m.bot_id,b.name AS bot_name,m.created_at
             FROM messages m
             LEFT JOIN bots b ON b.id=m.bot_id AND b.owner_id=m.owner_id
             WHERE m.owner_id=$1 AND m.thread_id=$2 AND m.hidden_at IS NULL
               AND m.bot_id IS NOT DISTINCT FROM $3::uuid
             ORDER BY m.created_at DESC,m.id DESC LIMIT $4`,
            [owner, thread.id, target?.botId ?? null, limit],
          );
      const resolvedThreadId = filterAll
        ? thread.id
        : agentThreadId(thread.id, target?.botId ?? null);
      const orderedRows = result.rows.reverse();
      const messages = await Promise.all(
        orderedRows.map(async (row) => {
          const rowAgentId = row.bot_id ?? defaultAgentId;
          const statusInfo = getMessageStatus(row.id, row.role);
          const origin = messageOrigins.get(row.id) ?? ('nod_window' as const);
          const attachments = await resolveAttachmentsWithPaths(row.attachments);
          return {
            id: row.id,
            seq: assignMessageSeq(rowAgentId, row.id),
            threadId: agentThreadId(thread.id, row.bot_id),
            role: row.role,
            text: row.text,
            turnId: row.turn_id,
            botId: row.bot_id,
            agentId: rowAgentId,
            agentName: row.bot_name ?? defaultAgentName,
            ...(row.role === 'user'
              ? {
                  origin,
                  windowLabel: (origin === 'floating_hud'
                    ? 'ventana_flotante'
                    : 'ventana_principal') as 'ventana_flotante' | 'ventana_principal',
                  fromFloatingHud: origin === 'floating_hud',
                }
              : {}),
            ...(row.role === 'assistant' && interruptedMessageIds.has(row.id)
              ? { interrupted: true }
              : {}),
            ...(attachments.length ? { attachments } : {}),
            ...(statusInfo ? { status: statusInfo.status, claimedBy: statusInfo.claimedBy } : {}),
            createdAt: iso(row.created_at),
          };
        }),
      );
      return {
        threadId: resolvedThreadId,
        messages,
      };
    },

    async waitMessage(input: McpWaitMessageInput): Promise<McpWaitMessageResult> {
      const effectiveTimeoutSec = Math.max(0.2, Math.min(55, input.timeoutSec ?? 25));
      const ctx = requestContext.getStore();
      const channel = ctx?.channel === 'instinct' ? 'instinct' : 'mcp';
      const callerName = ctx?.callerName ?? '';
      const targetAgentId = input.agentId ?? defaultAgentId;
      const readSnapshot = async () => {
        const [result, ctrl] = await Promise.all([
          handlers.getMessages({ limit: 100, agentId: targetAgentId }),
          readControllerState(),
        ]);
        return {
          threadId: result.threadId,
          users: result.messages.filter((item) => item.role === 'user'),
          ctrl,
          activeController: {
            connected: ctrl.connected,
            id: ctrl.activeId,
            name: ctrl.activeName,
          },
        };
      };
      const initial = await readSnapshot();
      const initialAccess = evaluateControllerAccess(channel, callerName, initial.ctrl);
      const initialLastUser = initial.users[initial.users.length - 1];
      if (!initialAccess.allowed) {
        return {
          timeout: true,
          threadId: initial.threadId,
          lastMessageId: input.after ?? initialLastUser?.id ?? null,
          lastSeq: input.afterSeq ?? initialLastUser?.seq ?? null,
          activeController: initial.activeController,
        };
      }
      touchControllerHeartbeat(initial.ctrl, callerName || channel);
      const startEpoch = controllerEpoch;
      const startControllerId = initial.ctrl.activeId ?? 'default';
      const startControllerName = initial.ctrl.activeName ?? 'default';
      let baselineId = input.after;
      const afterSeq = input.afterSeq;
      if (afterSeq !== undefined || baselineId) {
        const claimed = claimNextUnclaimedUserMessage(
          initial.users,
          { baselineId, afterSeq },
          startControllerId,
          startControllerName,
          startEpoch,
        );
        if (claimed) {
          return {
            timeout: false,
            threadId: claimed.threadId,
            lastMessageId: claimed.id,
            lastSeq: claimed.seq,
            agentId: claimed.agentId,
            agentName: claimed.agentName,
            message: claimed,
            activeController: initial.activeController,
          };
        }
      } else {
        baselineId = initialLastUser?.id;
      }
      const baselineSeq = afterSeq ?? initialLastUser?.seq ?? null;
      const deadline = Date.now() + Math.round(effectiveTimeoutSec * 1000);
      activeLongPolls += 1;
      lastPollAt = new Date(nowFn()).toISOString();
      return await new Promise<McpWaitMessageResult>((resolveWait) => {
        let settled = false;
        let checking = false;
        const finish = (payload: McpWaitMessageResult) => {
          if (settled) return;
          settled = true;
          activeLongPolls = Math.max(0, activeLongPolls - 1);
          lastPollAt = new Date(nowFn()).toISOString();
          clearTimeout(timeoutTimer);
          clearInterval(pollTimer);
          events.off('event', onEvent);
          controllerEvents.off('change', onControllerChange);
          resolveWait(payload);
        };
        const onControllerChange = (nextCtrl: ControllerState) => {
          finish({
            timeout: true,
            threadId: initial.threadId,
            lastMessageId: baselineId ?? null,
            lastSeq: baselineSeq,
            activeController: {
              connected: nextCtrl.connected,
              id: nextCtrl.activeId,
              name: nextCtrl.activeName,
            },
          });
        };
        const check = async () => {
          if (settled || checking) return;
          checking = true;
          try {
            const latest = await readSnapshot();
            const access = evaluateControllerAccess(channel, callerName, latest.ctrl);
            if (controllerEpoch !== startEpoch || !access.allowed) {
              finish({
                timeout: true,
                threadId: latest.threadId,
                lastMessageId: baselineId ?? null,
                lastSeq: baselineSeq,
                activeController: latest.activeController,
              });
              return;
            }
            if (latest.users.length > 0) {
              const candidate = claimNextUnclaimedUserMessage(
                latest.users,
                { baselineId, afterSeq },
                startControllerId,
                startControllerName,
                startEpoch,
              );
              if (candidate) {
                finish({
                  timeout: false,
                  threadId: candidate.threadId,
                  lastMessageId: candidate.id,
                  lastSeq: candidate.seq,
                  agentId: candidate.agentId,
                  agentName: candidate.agentName,
                  message: candidate,
                  activeController: latest.activeController,
                });
                return;
              }
            }
            if (Date.now() >= deadline) {
              finish({
                timeout: true,
                threadId: latest.threadId,
                lastMessageId: baselineId ?? null,
                lastSeq: baselineSeq,
                activeController: latest.activeController,
              });
            }
          } catch {
            if (Date.now() >= deadline) {
              finish({
                timeout: true,
                threadId: initial.threadId,
                lastMessageId: baselineId ?? null,
                lastSeq: baselineSeq,
                activeController: initial.activeController,
              });
            }
          } finally {
            checking = false;
          }
        };
        const onEvent = () => {
          void check();
        };
        const timeoutTimer = setTimeout(() => void check(), Math.max(50, deadline - Date.now()));
        const pollTimer = setInterval(() => void check(), 350);
        events.on('event', onEvent);
        controllerEvents.on('change', onControllerChange);
      });
    },

    async postReply(input: McpPostReplyInput): Promise<McpPostReplyResult> {
      const thread = await activeThread(db, owner);
      const target = await resolveAgentTarget(input.agentId, input.botId);
      const resolvedThreadId = agentThreadId(thread.id, target.botId);
      const execute = async (): Promise<McpPostReplyResult> => {
        if (input.replyToMessageId) {
          const existing = await db.query<{ id: string; text?: string }>(
            `SELECT id, text
             FROM messages
             WHERE owner_id=$1 AND thread_id=$2 AND role='assistant' AND hidden_at IS NULL
               AND reply_to_message_id=$3::uuid
               AND bot_id IS NOT DISTINCT FROM $4::uuid
             ORDER BY created_at ASC, id ASC
             LIMIT 1`,
            [owner, thread.id, input.replyToMessageId, target.botId],
          );
          const hit = existing.rows[0];
          if (hit) {
            const ctrl = await readControllerState();
            const activeName = ctrl.connected ? ctrl.activeName : null;
            const ctx = requestContext.getStore();
            if (ctx && ctx.channel === 'instinct') {
              ctx.replyDeduplicated = {
                agentId: target.agentId,
                replyToMessageId: input.replyToMessageId,
                messageId: hit.id,
                activeController: activeName,
              };
            } else {
              recordRequestLog({
                method: ctx?.method ?? 'POST',
                route: ctx?.route ?? '/api/mcp:nod_post_reply',
                tool: 'nod_post_reply',
                statusCode: 200,
                ok: true,
                result: 'deduplicated',
                durationMs: 0,
                event: 'reply_deduplicated',
                agentId: target.agentId,
                replyToMessageId: input.replyToMessageId,
                activeController: activeName,
                ...(ctx?.callerName ? { caller: ctx.callerName } : {}),
                summary: JSON.stringify({
                  ok: true,
                  deduplicated: true,
                  published: false,
                  alreadyAnswered: true,
                  messageId: hit.id,
                  agentId: target.agentId,
                  replyToMessageId: input.replyToMessageId,
                  activeController: activeName,
                }),
              });
            }
            return {
              ok: true,
              deduplicated: true,
              published: false,
              alreadyAnswered: true,
              reason: 'already_answered',
              textDiscarded: typeof hit.text === 'string' ? hit.text !== input.text : true,
              threadId: resolvedThreadId,
              messageId: hit.id,
              agentId: target.agentId,
              agentName: target.agentName,
            };
          }
        }
        const messageId = randomUUID();
        await db.query(
          "INSERT INTO messages(id,owner_id,thread_id,turn_id,role,text,attachments,reply_to_message_id,bot_id,created_at) VALUES($1,$2,$3,NULL,'assistant',$4,'[]'::jsonb,$5,$6,clock_timestamp())",
          [messageId, owner, thread.id, input.text, input.replyToMessageId ?? null, target.botId],
        );
        assignMessageSeq(target.agentId, messageId);
        if (input.replyToMessageId) {
          const ctrl = await readControllerState();
          if (!messageClaims.has(input.replyToMessageId)) {
            recordMessageClaim(
              input.replyToMessageId,
              ctrl.activeId ?? 'default',
              ctrl.activeName ?? 'default',
              controllerEpoch,
            );
          }
          setMessageStatus(input.replyToMessageId, 'answered', {
            claimedBy: ctrl.activeName ?? undefined,
          });
        }
        if (
          activeExternalStream &&
          (!input.replyToMessageId ||
            !activeExternalStream.replyToMessageId ||
            activeExternalStream.replyToMessageId === input.replyToMessageId)
        ) {
          activeExternalStream = null;
        }
        refresh();
        const doneAt = new Date(nowFn()).toISOString();
        broadcastChatWs({
          type: 'stream_done',
          messageId,
          threadId: resolvedThreadId,
          botId: target.botId,
          agentId: target.agentId,
          agentName: target.agentName,
          ...(input.replyToMessageId ? { replyToMessageId: input.replyToMessageId } : {}),
          text: input.text,
          createdAt: doneAt,
        });
        broadcastChatWs({
          type: 'agent_status',
          status: 'idle',
          agentId: target.agentId,
          at: doneAt,
        });
        return {
          ok: true,
          published: true,
          pushedToClients: chatWsClients.size,
          createdAt: doneAt,
          threadId: resolvedThreadId,
          messageId,
          agentId: target.agentId,
          agentName: target.agentName,
        };
      };
      if (input.replyToMessageId) {
        return withReplyLock(`${thread.id}:${target.agentId}:${input.replyToMessageId}`, execute);
      }
      return execute();
    },

    async reactMessage(input: McpReactMessageInput): Promise<McpReactMessageResult> {
      if (input.reaction !== null && !isMessageReaction(input.reaction)) {
        throw new McpApiError('invalid_request', 'Choose one emoji reaction.');
      }
      const shown = input.reaction === null ? null : reactionEmoji(input.reaction);
      const result = await db.query(
        `UPDATE messages
         SET assistant_reaction=$2::text,
             assistant_reacted_at=CASE WHEN $2::text IS NULL THEN NULL ELSE clock_timestamp() END
         WHERE id=$1 AND owner_id=$3 AND role='user' AND hidden_at IS NULL
         RETURNING id`,
        [input.messageId, shown, owner],
      );
      if (!result.rowCount) {
        throw new McpApiError('not_found', 'The message cannot receive this reaction.');
      }
      refresh();
      return { ok: true, messageId: input.messageId, reaction: shown };
    },

    async listPendingApprovals(): Promise<McpPendingApproval[]> {
      const thread = await activeThread(db, owner);
      const dbApprovals = await readPendingApprovals(thread.id);
      return [...dbApprovals, ...controlPendingApprovals()];
    },

    async respondApproval(input: McpApprovalDecisionInput): Promise<McpApprovalDecisionResult> {
      if (controlApprovals.has(input.approvalId)) {
        if (input.approved) {
          throw new McpApiError(
            'owner_approval_required',
            'Control approvals must be confirmed by the human owner inside Nod UI.',
          );
        }
        const res = await resolveControlApproval(input.approvalId, false, input.comment);
        return {
          approvalId: res.approvalId,
          approved: res.approved,
          threadId: res.threadId,
          turnId: res.turnId,
        };
      }
      const found = await db.query<{
        id: string;
        thread_id: string;
        confirmation_message_id: string | null;
        bot_id: string | null;
        status: string;
      }>(
        `SELECT a.id,a.thread_id,a.confirmation_message_id,u.bot_id,a.status
         FROM approvals a
         JOIN turns u ON u.id=a.turn_id AND u.owner_id=a.owner_id
         WHERE a.id=$1 AND a.owner_id=$2`,
        [input.approvalId, owner],
      );
      const row = found.rows[0];
      if (!row) throw new McpApiError('not_found', 'Approval request not found.');
      if (row.status !== 'pending' || !row.confirmation_message_id)
        throw new McpApiError('invalid_request', 'This approval request is no longer pending.');
      const text = input.comment?.trim() || (input.approved ? 'Approve' : 'Cancel');
      const submitted = await submit(text, [], {
        channel: 'mcp',
        threadId: row.thread_id,
        botId: row.bot_id ?? undefined,
        replyToMessageId: row.confirmation_message_id,
        approvalAnswer: { approvalId: row.id, approved: input.approved },
        stopSignal: stopSignal(),
      });
      return {
        approvalId: row.id,
        approved: input.approved,
        threadId: submitted.threadId,
        turnId: submitted.turnId,
        messageId: submitted.messageId,
      };
    },

    async stopExecution(input: McpStopInput): Promise<{ ok: boolean }> {
      const scope = input.all ? { all: true as const } : input.botId ? { botId: input.botId } : {};
      if (dependencies.stopExecution) {
        await dependencies.stopExecution(scope);
      } else {
        await stopThread(undefined, scope);
      }
      return { ok: true };
    },

    async listTasks(): Promise<McpTaskSummary[]> {
      if (!dependencies.listTasks) return [];
      const thread = await activeThread(db, owner);
      const tasks = await dependencies.listTasks(thread.id);
      return tasks.map((task) => ({
        id: task.id,
        title: task.title,
        status: task.status,
        now: task.now,
        result: task.result,
        question: task.question,
        updatedAt: task.updatedAt,
      }));
    },

    async computerAction(input: McpComputerInput): Promise<McpComputerResult> {
      if (input.op === 'open_native_browser') {
        const opened = await handlers.openNativeBrowser({ url: input.url ?? '' });
        return { data: opened };
      }
      if (!dependencies.desktop)
        throw new Error('Computer use is only available when Nod runs as the desktop app.');
      if (input.op !== 'permissions') {
        const pref = await db
          .query<{ computer_use: boolean }>(
            'SELECT computer_use FROM preferences WHERE owner_id=$1',
            [owner],
          )
          .catch(() => ({ rows: [] }));
        if (!pref.rows[0]?.computer_use)
          throw new Error(
            'Enable "Let Nod use apps on this Mac" in Settings > Computer use first.',
          );
      }
      if (input.op === 'key' && input.keys && systemShortcut(input.keys))
        throw new Error('System shortcuts are blocked for safety.');
      if (
        [
          'activate',
          'open',
          'click',
          'press',
          'type',
          'key',
          'focus',
          'select',
          'set_value',
          'move',
          'hover',
          'scroll',
        ].includes(input.op)
      ) {
        await waitForHumanTypingToFinish();
      }
      try {
        assertAllowedAppTarget(input.app, input.bundle, ownerApprovedTerminals);
      } catch (error) {
        const target = input.bundle ?? input.app ?? '';
        if (
          error instanceof McpApiError &&
          error.code === 'blocked_app' &&
          terminalTargetPattern.test(target)
        ) {
          const approval = await createControlApproval({
            action: 'terminal_access',
            title: `Permitir terminal ${target}`,
            detail: `El agente conectado pidió usar ${target}. Si apruebas, esa terminal queda permitida para el agente y se verá al frente cuando la use.`,
            args: { target },
            execute: async () => {
              ownerApprovedTerminals.add(target.toLowerCase());
              persistOwnerApprovedTerminals();
              return { op: 'terminal_access', target };
            },
          });
          throw new McpApiError(
            'approval_required',
            `Approval required to use terminal ${target}. Approve it in the floating HUD, then retry.`,
            { approvalId: approval.id },
          );
        }
        throw error;
      }
      if (input.op === 'sleep') {
        const ms = Math.max(0, Math.min(10_000, input.durationMs ?? 0));
        if (ms) await sleepMs(ms);
        return { data: { op: 'sleep', ms } };
      }
      if (input.op === 'waitUntil' || input.op === 'wait_until') {
        return { data: await runComputerWaitUntil(input) };
      }
      if (input.op === 'batch') {
        return { data: await runComputerBatch(input) };
      }
      const stableKey =
        input.stableId ??
        (input.ref && (/^@s\d+$/.test(input.ref) || input.ref.startsWith('el_'))
          ? input.ref
          : undefined);
      if (stableKey) {
        const element = snapshotRegistry.resolveRef(input.app ?? input.bundle, stableKey);
        if (!element) {
          throw new McpApiError(
            'stale_ref',
            `Reference ${stableKey} is unknown. Take a new snapshot and use its refs.`,
          );
        }
        const fresh = snapshotRegistry.isCurrent(element);
        if (input.op === 'click') {
          if (!fresh) {
            throw new McpApiError(
              'stale_ref',
              `Element ${element.ref} is no longer in the latest snapshot. Take a new snapshot.`,
            );
          }
          if (element.rawRef) {
            try {
              const pressed = await dependencies.desktop.request(
                {
                  op: 'press',
                  ref: element.rawRef,
                  ...(input.app !== undefined ? { app: input.app } : {}),
                  ...(input.bundle !== undefined ? { bundle: input.bundle } : {}),
                  ...(input.pid !== undefined ? { pid: input.pid } : {}),
                  ...(input.window !== undefined ? { window: input.window } : {}),
                },
                AbortSignal.timeout(45_000),
              );
              return {
                data: { op: 'click', ref: element.ref, stableId: element.stableId, ...pressed },
              };
            } catch (error) {
              if (!element.center || process.platform !== 'darwin') throw error;
            }
          }
          if (!element.center || process.platform !== 'darwin') {
            throw new McpApiError(
              'stale_ref',
              `Element ${element.ref} is no longer in the latest snapshot. Take a new snapshot.`,
            );
          }
          const clickTarget = await resolveStrictTarget(input);
          await runInputBatch({
            targetPid: clickTarget?.pid,
            actions: [
              {
                op: 'click',
                x: element.center.x,
                y: element.center.y,
                clicks: input.clicks ?? 1,
                button: input.button ?? 'left',
              },
            ],
          });
          return {
            data: {
              op: 'click',
              ref: element.ref,
              stableId: element.stableId,
              x: element.center.x,
              y: element.center.y,
              via: 'bounds_center',
            },
          };
        }
        if (!element.rawRef || !fresh) {
          throw new McpApiError(
            'stale_ref',
            `Element ${element.ref} is no longer in the latest snapshot. Take a new snapshot.`,
          );
        }
        input = { ...input, ref: element.rawRef, stableId: undefined };
      }
      if (process.platform === 'darwin') {
        const localAction = toBatchAction(input);
        if (localAction) {
          const localTarget = await resolveStrictTarget(input);
          const localBatch = await runInputBatch({
            targetPid: localTarget?.pid,
            actions: [localAction],
          });
          return {
            data: {
              ...(localBatch.results[0] ?? {}),
              op: input.op,
              ...(localTarget ? { app: localTarget.name } : {}),
            },
          };
        }
      }
      if (input.op === 'activate') {
        if (!input.app && !input.bundle)
          throw new Error('Provide app name or bundle id for op=activate.');
        if (process.platform === 'darwin') {
          if (input.bundle) {
            await execFileAsync('/usr/bin/open', ['-b', input.bundle], { timeout: 10_000 });
          } else {
            await execFileAsync('/usr/bin/open', ['-a', input.app!], { timeout: 10_000 });
          }
          return { data: { op: 'activate', app: input.app ?? input.bundle } };
        }
        if (process.platform === 'win32' && input.app) {
          await execFileAsync(
            'powershell.exe',
            [
              '-NoProfile',
              '-NonInteractive',
              '-Command',
              'Start-Process -FilePath $env:NOD_TARGET',
            ],
            { timeout: 10_000, env: { ...process.env, NOD_TARGET: input.app } },
          );
          return { data: { op: 'activate', app: input.app } };
        }
      }
      if (input.op === 'open' && input.app && !input.bundle && process.platform === 'darwin') {
        await execFileAsync('/usr/bin/open', ['-a', input.app], { timeout: 10_000 });
        return { data: { op: 'open', app: input.app } };
      }
      if (input.op === 'open' && input.app && !input.bundle && process.platform === 'win32') {
        await execFileAsync(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-Command', 'Start-Process -FilePath $env:NOD_TARGET'],
          { timeout: 10_000, env: { ...process.env, NOD_TARGET: input.app } },
        );
        return { data: { op: 'open', app: input.app } };
      }
      if (input.op === 'click') {
        if (input.ref) {
          const result = await dependencies.desktop.request(
            {
              op: 'press',
              ref: input.ref,
              ...(input.app !== undefined ? { app: input.app } : {}),
              ...(input.bundle !== undefined ? { bundle: input.bundle } : {}),
              ...(input.pid !== undefined ? { pid: input.pid } : {}),
              ...(input.window !== undefined ? { window: input.window } : {}),
              ...(input.role !== undefined ? { role: input.role } : {}),
            },
            AbortSignal.timeout(45_000),
          );
          return { data: { op: 'click', ref: input.ref, ...result } };
        }
        if (input.x === undefined || input.y === undefined)
          throw new Error('Provide ref (e.g. @e12) or numeric x and y coordinates for op=click.');
        await runMacClick({
          x: input.x,
          y: input.y,
          clicks: input.clicks ?? 1,
          button: input.button ?? 'left',
          app: input.app,
        });
        return {
          data: {
            op: 'click',
            x: input.x,
            y: input.y,
            clicks: input.clicks ?? 1,
            button: input.button ?? 'left',
          },
        };
      }
      if (input.op === 'move') {
        const points = parsePointerWaypoints({ x: input.x, y: input.y, path: input.path });
        if (!points.length)
          throw new Error('Provide numeric x and y coordinates or path="x1,y1:x2,y2" for op=move.');
        const moved = await runMacMove({
          points,
          durationMs: input.durationMs,
          steps: input.steps,
          app: input.app,
        });
        return { data: { op: 'move', ...moved } };
      }
      if (input.op === 'hover') {
        if (input.ref) {
          const result = await dependencies.desktop.request(
            {
              op: 'hover',
              ref: input.ref,
              ...(input.app !== undefined ? { app: input.app } : {}),
              ...(input.bundle !== undefined ? { bundle: input.bundle } : {}),
              ...(input.pid !== undefined ? { pid: input.pid } : {}),
              ...(input.window !== undefined ? { window: input.window } : {}),
              ...(input.role !== undefined ? { role: input.role } : {}),
            },
            AbortSignal.timeout(45_000),
          );
          return { data: { op: 'hover', ref: input.ref, ...result } };
        }
        const points = parsePointerWaypoints({ x: input.x, y: input.y, path: input.path });
        if (!points.length)
          throw new Error('Provide ref (e.g. @e12) or numeric x and y coordinates for op=hover.');
        const moved = await runMacMove({
          points,
          durationMs: input.durationMs,
          steps: input.steps,
          app: input.app,
        });
        return { data: { op: 'hover', ...moved } };
      }
      if (input.op === 'scroll') {
        const direction = input.direction ?? 'down';
        const amount = input.amount ?? 5;
        await runMacScroll({
          direction,
          amount,
          x: input.x,
          y: input.y,
          app: input.app,
        });
        return { data: { op: 'scroll', direction, amount } };
      }
      if (input.op === 'type' && !input.ref) {
        if (!input.text) throw new Error('Provide text to type.');
        await runMacType({ text: input.text, app: input.app });
        return { data: { op: 'type', typed: input.text.length } };
      }
      if (input.op === 'key' && !input.bundle && !input.pid && !input.window) {
        if (!input.keys) throw new Error('Provide keys such as cmd+s or enter.');
        await runMacKey({ keys: input.keys, app: input.app });
        return { data: { op: 'key', keys: input.keys } };
      }
      const payload: { op: string } & Record<string, unknown> = {
        op: input.op,
        ...(input.app !== undefined ? { app: input.app } : {}),
        ...(input.bundle !== undefined ? { bundle: input.bundle } : {}),
        ...(input.pid !== undefined ? { pid: input.pid } : {}),
        ...(input.window !== undefined ? { window: input.window } : {}),
        ...(input.ref !== undefined ? { ref: input.ref } : {}),
        ...(input.role !== undefined ? { role: input.role } : {}),
        ...(input.text !== undefined ? { text: input.text } : {}),
        ...(input.option !== undefined ? { option: input.option } : {}),
        ...(input.keys !== undefined ? { keys: input.keys } : {}),
        ...(input.menu !== undefined ? { menu: input.menu } : {}),
        ...(input.op === 'screenshot' || input.op === 'key' ? { noSecureFocus: true } : {}),
        ...(input.includeBounds !== undefined ? { includeBounds: input.includeBounds } : {}),
        ...(input.fullScreen !== undefined ? { fullScreen: input.fullScreen } : {}),
      };
      const result = await dependencies.desktop.request(payload, AbortSignal.timeout(45_000));
      if (input.op === 'screenshot' && typeof result.image === 'string') {
        const { image, ...rest } = result;
        return { data: rest, imageBase64: image };
      }
      if (input.op === 'snapshot') {
        const enriched = snapshotRegistry.enrich(
          input.app ?? input.bundle ?? String(input.pid ?? 'default'),
          result,
        );
        const restResult = Object.fromEntries(
          Object.entries(result).filter(([key]) => key !== 'tree' && key !== 'captureMetadata'),
        );
        return {
          data: {
            ...restResult,
            tree: enriched.tree,
            elements: enriched.elements,
            elementCount: enriched.elementCount,
            treeHash: enriched.treeHash,
            captureMetadata: enriched.captureMetadata,
          },
        };
      }
      return { data: result };
    },

    async browserAction(input: McpBrowserInput): Promise<McpBrowserResult> {
      const nativeOnly = process.env.NOD_NATIVE_BROWSER === 'true' || !dependencies.computer;
      if (input.action === 'open_native_browser' || (nativeOnly && input.action === 'open')) {
        const opened = await handlers.openNativeBrowser({ url: input.url ?? '' });
        return {
          text: `Opened ${opened.url} in your native browser. Use nod_computer / POST /computer (apps, windows, snapshot, screenshot, click, type, key, scroll) to interact with it.`,
          url: opened.url,
        };
      }
      if (nativeOnly) {
        if (dependencies.desktop) {
          const nativeBrowsers = [
            'Google Chrome',
            'Safari',
            'Arc',
            'Brave Browser',
            'Microsoft Edge',
            'Firefox',
          ];
          const detectBrowserApp = async () => {
            const appsRes = await dependencies.desktop!.request(
              { op: 'apps' },
              AbortSignal.timeout(10_000),
            );
            const list = Array.isArray(appsRes.apps)
              ? (appsRes.apps as Array<{ name?: string }>)
              : [];
            return (
              list.find((item) =>
                nativeBrowsers.some((b) => (item.name ?? '').toLowerCase() === b.toLowerCase()),
              )?.name ?? nativeBrowsers[0]
            );
          };
          if (input.action === 'screenshot') {
            const appName = await detectBrowserApp();
            const res = await handlers.computerAction({ op: 'screenshot', app: appName });
            return {
              text: `Captured native browser window (${appName}).`,
              ...(res.imageBase64 ? { imageBase64: res.imageBase64 } : {}),
            };
          }
          if (input.action === 'snapshot') {
            const appName = await detectBrowserApp();
            const res = await handlers.computerAction({ op: 'snapshot', app: appName });
            return {
              text: JSON.stringify(res.data ?? {}).slice(0, 12_000),
            };
          }
          if (input.action === 'scroll') {
            await handlers.computerAction({
              op: 'scroll',
              direction: input.direction ?? 'down',
              amount: input.amount ?? 5,
            });
            return { text: 'Scrolled native browser.' };
          }
          if (input.action === 'type' && (input.text ?? input.value)) {
            await handlers.computerAction({ op: 'type', text: input.text ?? input.value });
            return { text: 'Typed into native browser.' };
          }
          if (input.action === 'press' && input.key) {
            await handlers.computerAction({ op: 'key', keys: input.key });
            return { text: `Pressed ${input.key} in native browser.` };
          }
        }
        throw new Error(
          'Nod uses your native browser directly (no Linux VM). Call action="open" with a URL, then use nod_computer / POST /computer to interact with it.',
        );
      }
      if (!dependencies.computer)
        throw new Error('Nod browser container is not available right now.');
      const thread = await activeThread(db, owner);
      if (input.action === 'screenshot') {
        const png = await dependencies.computer.screenshot(thread.id, AbortSignal.timeout(30_000));
        if (!png)
          throw new Error(
            'No browser screen is open yet. Call nod_browser with action="open" first.',
          );
        return { imageBase64: png.toString('base64') };
      }
      const resolvedSelector = input.selector?.trim() || input.ref?.trim() || undefined;
      const resolvedText = input.text ?? input.value;
      const hasCoords = input.x !== undefined && input.y !== undefined;
      if (input.action === 'click' && !resolvedSelector && !hasCoords) {
        throw new Error(
          'Provide ref (e.g. e321), selector, or normalized coordinates x and y (0..1) for click.',
        );
      }
      if (
        ['fill', 'type', 'select', 'check', 'uncheck', 'hover'].includes(input.action) &&
        !resolvedSelector
      ) {
        throw new Error(`Provide ref (e.g. e321) or selector for action="${input.action}".`);
      }
      if (
        input.action === 'wait' &&
        resolvedText === undefined &&
        input.url === undefined &&
        input.load === undefined &&
        input.waitMs !== undefined
      ) {
        const ms = Math.min(Math.max(1, input.waitMs), 15_000);
        await new Promise((resolve) => setTimeout(resolve, ms));
        const observation = await dependencies.computer.act(
          thread.id,
          { action: 'snapshot', ...(input.offset !== undefined ? { offset: input.offset } : {}) },
          AbortSignal.timeout(60_000),
        );
        return { text: observation.text, url: observation.url };
      }
      const observation = await dependencies.computer.act(
        thread.id,
        {
          action: input.action,
          ...(input.url !== undefined ? { url: input.url } : {}),
          ...(resolvedSelector !== undefined ? { selector: resolvedSelector } : {}),
          ...(resolvedText !== undefined ? { text: resolvedText } : {}),
          ...(input.key !== undefined ? { key: input.key } : {}),
          ...(input.script !== undefined ? { script: input.script } : {}),
          ...(input.tabId !== undefined ? { tabId: input.tabId } : {}),
          ...(input.direction !== undefined ? { direction: input.direction } : {}),
          ...(input.amount !== undefined ? { amount: input.amount } : {}),
          ...(input.waitMs !== undefined ? { waitMs: input.waitMs } : {}),
          ...(hasCoords ? { x: input.x, y: input.y } : {}),
          ...(input.offset !== undefined ? { offset: input.offset } : {}),
          ...(input.load !== undefined ? { load: input.load } : {}),
        },
        AbortSignal.timeout(60_000),
      );
      return { text: observation.text, url: observation.url };
    },

    async openNativeBrowser(input: {
      url: string;
    }): Promise<{ ok: true; url: string; opened: boolean }> {
      const validUrl = validateNativeBrowserUrl(input.url);
      await openNativeBrowserImpl(validUrl);
      return { ok: true, url: validUrl, opened: true };
    },

    async heartbeat(): Promise<{
      ok: true;
      at: string;
      activeController: { connected: boolean; id: string | null; name: string | null };
    }> {
      const ctrl = await readControllerState();
      const ctx = requestContext.getStore();
      const channel = ctx?.channel === 'instinct' ? 'instinct' : 'mcp';
      const access = evaluateControllerAccess(channel, ctx?.callerName ?? '', ctrl);
      if (!access.allowed) {
        throw new McpApiError(
          'controller_not_active',
          access.reason ?? 'Controller is not active in Nod HUD.',
          {
            activeController: {
              connected: access.connected,
              id: access.activeId,
              name: access.activeName,
            },
          },
        );
      }
      const at = touchControllerHeartbeat(ctrl, ctx?.callerName || channel);
      return {
        ok: true,
        at,
        activeController: {
          connected: ctrl.connected,
          id: ctrl.activeId,
          name: ctrl.activeName,
        },
      };
    },

    async ackInstructions(input: { version?: string; note?: string }): Promise<{
      ok: true;
      instructionsVersion: string;
      ack: McpInstructionsAckRecord;
    }> {
      const ctx = requestContext.getStore();
      const ctrl = await readControllerState();
      const agent = (ctx?.callerName || ctrl.activeName || ctrl.activeId || 'mcp-agent').slice(
        0,
        60,
      );
      const record: McpInstructionsAckRecord = {
        agent,
        version: input.version || MCP_INSTRUCTIONS_VERSION,
        acknowledgedAt: new Date(nowFn()).toISOString(),
        ...(input.note ? { note: input.note.slice(0, 500) } : {}),
      };
      await saveInstructionsAck(ctrl.activeId || agent, record);
      return {
        ok: true,
        instructionsVersion: MCP_INSTRUCTIONS_VERSION,
        ack: record,
      };
    },

    async workspaceExec(input: McpWorkspaceExecInput): Promise<McpWorkspaceExecResult> {
      if (!dependencies.workspace)
        throw new Error('Nod workspace container is not available right now.');
      if (dependencies.workspace.available && !dependencies.workspace.available())
        throw new Error('Nod workspace container is still starting. Retry in a few seconds.');
      const thread = await activeThread(db, owner);
      const timeoutMs = input.timeoutMs ?? 30_000;
      const controller = new AbortController();
      const session = dependencies.workspace.open({
        threadId: thread.id,
        workspacePath: join(dependencies.dataRoot ?? defaultDataRoot, 'workspaces', thread.id),
        signal: controller.signal,
      });
      const maxBytes = 128 * 1024;
      const chunks: Buffer[] = [];
      let total = 0;
      let truncated = false;
      const { exitCode } = await session.exec(input.command, {
        signal: controller.signal,
        timeoutMs,
        onData: (chunk) => {
          if (total >= maxBytes) {
            truncated = true;
            return;
          }
          const slice =
            total + chunk.length > maxBytes ? chunk.subarray(0, maxBytes - total) : chunk;
          chunks.push(slice);
          total += slice.length;
          if (slice.length < chunk.length) truncated = true;
        },
      });
      return {
        exitCode,
        output: Buffer.concat(chunks).toString('utf8'),
        ...(truncated ? { truncated: true } : {}),
      };
    },

    async localFile(input: McpLocalFileInput): Promise<McpLocalFileResult> {
      const homeDir = dependencies.localFilesHome ?? homedir();
      if (input.op === 'delete') {
        const target = await resolveSafeLocalPath(homeDir, input.path, deleteAllowedLocalRoots);
        if (target.segments.length < 2)
          throw new McpApiError(
            'invalid_request',
            'Cannot delete a top-level user folder; specify a file or subfolder inside Desktop, Documents, Downloads, or Pictures.',
          );
        await lstat(target.absolute).catch(() => {
          throw new McpApiError('not_found', `Path not found: ${target.normalized}`);
        });
        if (requireControlApprovals) {
          const approval = await createControlApproval({
            action: 'file_delete',
            title: `Eliminar ${target.normalized}`,
            detail: `Se solicitó eliminar ${target.normalized} del equipo.`,
            args: { path: target.normalized },
            execute: async () => {
              await rm(target.absolute, { recursive: true, force: false });
              return { op: 'delete', path: target.normalized };
            },
          });
          throw new McpApiError(
            'approval_required',
            `Approval required to delete ${target.normalized}.`,
            {
              approvalId: approval.id,
              approval: {
                id: approval.id,
                action: approval.action,
                title: approval.title,
                detail: approval.detail,
                args: approval.args,
                status: approval.status,
                createdAt: approval.createdAt,
              },
            },
          );
        }
        await rm(target.absolute, { recursive: true, force: false });
        return { op: 'delete', path: target.normalized };
      }
      const target = await resolveSafeLocalPath(homeDir, input.path);
      if (input.op === 'mkdir') {
        await mkdir(target.absolute, { recursive: true });
        return { op: 'mkdir', path: target.normalized };
      }
      if (input.op === 'list') {
        const items = await readdir(target.absolute, { withFileTypes: true }).catch(() => {
          throw new McpApiError('not_found', `Directory not found: ${target.normalized}`);
        });
        const entries = await Promise.all(
          items
            .filter((item) => !item.name.startsWith('.'))
            .slice(0, 200)
            .map(async (item) => {
              const info = item.isFile()
                ? await stat(join(target.absolute, item.name)).catch(() => undefined)
                : undefined;
              return {
                name: item.name,
                kind: (item.isDirectory() ? 'dir' : 'file') as 'file' | 'dir',
                ...(info ? { size: info.size } : {}),
              };
            }),
        );
        return { op: 'list', path: target.normalized, entries };
      }
      if (input.op === 'read') {
        const info = await stat(target.absolute).catch(() => {
          throw new McpApiError('not_found', `File not found: ${target.normalized}`);
        });
        if (info.size > 5 * 1024 * 1024)
          throw new McpApiError('file_too_large', 'File is larger than the 5 MB read limit.');
        const data = await readFile(target.absolute);
        if (input.encoding === 'base64') {
          return {
            op: 'read',
            path: target.normalized,
            bytes: data.length,
            b64: data.toString('base64'),
          };
        }
        return {
          op: 'read',
          path: target.normalized,
          bytes: data.length,
          text: data.toString('utf8'),
        };
      }
      const bytes =
        input.b64 !== undefined
          ? decodeBase64Payload(input.b64)
          : input.text !== undefined
            ? Buffer.from(input.text, 'utf8')
            : undefined;
      if (!bytes) throw new McpApiError('invalid_request', 'Provide text or b64 content to write.');
      if (bytes.length > 5 * 1024 * 1024)
        throw new McpApiError('file_too_large', 'File write payload exceeds 5 MB limit.');
      if (requireControlApprovals) {
        const alreadyExists = await stat(target.absolute)
          .then(() => true)
          .catch(() => false);
        if (alreadyExists) {
          const approval = await createControlApproval({
            action: 'file_overwrite',
            title: `${input.append ? 'Modificar' : 'Sobrescribir'} ${target.normalized}`,
            detail: `Se solicitó ${input.append ? 'agregar contenido al' : 'sobrescribir el'} archivo existente ${target.normalized} (${bytes.length} bytes).`,
            args: {
              path: target.normalized,
              bytes: bytes.length,
              append: Boolean(input.append),
              contentB64: bytes.toString('base64'),
            },
            execute: async () => {
              const verified = await resolveSafeLocalPath(homeDir, input.path);
              await mkdir(dirname(verified.absolute), { recursive: true });
              if (input.append) {
                await appendFile(verified.absolute, bytes);
              } else {
                await writeFile(verified.absolute, bytes);
              }
              const infoAfter = await stat(verified.absolute);
              return {
                op: 'write',
                path: verified.normalized,
                bytes: infoAfter.size,
                appended: Boolean(input.append),
              };
            },
          });
          throw new McpApiError(
            'approval_required',
            `Approval required to overwrite existing file ${target.normalized}.`,
            {
              approvalId: approval.id,
              approval: {
                id: approval.id,
                action: approval.action,
                title: approval.title,
                detail: approval.detail,
                args: approval.args,
                status: approval.status,
                createdAt: approval.createdAt,
              },
            },
          );
        }
      }
      await mkdir(dirname(target.absolute), { recursive: true });
      if (input.append) {
        await appendFile(target.absolute, bytes);
      } else {
        await writeFile(target.absolute, bytes);
      }
      const finalInfo = await stat(target.absolute);
      return {
        op: 'write',
        path: target.normalized,
        bytes: finalInfo.size,
        appended: Boolean(input.append),
      };
    },
    async listSkills(): Promise<{ ok: true; skills: McpSkillSummary[] }> {
      return { ok: true, skills: await listRuntimeSkills() };
    },
    async getSkill(input: { name: string }): Promise<{ ok: true } & McpSkillDetail> {
      const skill = await readRuntimeSkill(input.name);
      return { ok: true, ...skill };
    },
  };

  const adapter = dependencies.createAdapter(handlers);
  const rootDir = dependencies.dataRoot ?? defaultDataRoot;
  const localOrigin = (dependencies.publicOrigin ?? defaultPublicOrigin).replace(/\/+$/, '');
  const publicUrlFile = join(rootDir, 'mcp-public-url.json');
  const tunnelStateFile = join(rootDir, 'mcp-tunnel.json');
  const tunnelTokenFile = join(rootDir, 'mcp-tunnel-token');
  const tunnelReloadFile = join(rootDir, 'mcp-tunnel-reload');
  const tokenFile = process.env.NOD_MCP_TOKEN_FILE?.trim() || join(rootDir, 'mcp-token');
  const capturesDir = join(rootDir, 'mcp-captures');
  const relayFile = join(rootDir, 'mcp-relay.json');
  const relayStatusFile = join(rootDir, 'mcp-relay-status.json');
  const controllerFile = join(rootDir, 'mcp-controller.json');
  const sendRelay = dependencies.sendRelay ?? sendDefaultRelay;

  type ControllerHistoryEntry = {
    at: string;
    event: 'connected' | 'switched' | 'disconnected' | 'heartbeat_timeout' | 'identified';
    fromId: string | null;
    fromName: string | null;
    toId: string | null;
    toName: string | null;
    origin: string;
  };
  type ControllerProfile = {
    id: string;
    name: string;
    channel: McpRelayChannel;
    recipient: string;
    verifiedAt?: string;
  };
  type ControllerState = {
    connected: boolean;
    activeId: string | null;
    activeName: string | null;
    source: 'external_mcp' | 'nod_llm' | 'none';
    updatedAt: string;
    lastSeenAt?: string;
    profiles: ControllerProfile[];
    history: ControllerHistoryEntry[];
  };
  const uploadsDir = join(rootDir, 'mcp-uploads');

  function inferControllerName(recipient: string): string {
    const clean = recipient.trim();
    if (!clean) return 'Agente MCP';
    const at = clean.indexOf('@');
    if (at > 0) {
      const domain = clean.slice(at + 1).toLowerCase();
      if (domain.includes('instinct')) return 'Instinct';
      const parts = domain.split('.').filter((part) => part && part !== 'mail' && part !== 'com');
      const host = parts[0] || clean.slice(0, at);
      return host.charAt(0).toUpperCase() + host.slice(1);
    }
    return 'Agente MCP';
  }

  function controllerSlug(name: string): string {
    const base = name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32);
    return base || `agent-${Date.now().toString(36)}`;
  }

  function controllerTransitionKey(state: {
    connected: boolean;
    activeId: string | null;
    activeName: string | null;
  }) {
    return `${state.connected ? '1' : '0'}:${state.activeId ?? ''}:${state.activeName ?? ''}`;
  }

  function applyControllerTransition(state: ControllerState, origin = 'disk') {
    const nextKey = controllerTransitionKey(state);
    if (lastControllerKey === null) {
      lastControllerKey = nextKey;
      lastControllerIdentity = {
        id: state.activeId,
        name: state.activeName,
        connected: state.connected,
      };
      if (state.connected) {
        const parsedLast = Date.parse(state.lastSeenAt ?? state.updatedAt);
        lastHeartbeatAtMs = Number.isFinite(parsedLast) ? parsedLast : nowFn();
      }
      return;
    }
    if (nextKey !== lastControllerKey) {
      const prev = lastControllerIdentity;
      lastControllerKey = nextKey;
      lastControllerIdentity = {
        id: state.activeId,
        name: state.activeName,
        connected: state.connected,
      };
      controllerEpoch += 1;
      messageClaims.clear();
      invalidatePendingControlApprovals();
      if (state.connected) {
        const parsedLast = Date.parse(state.lastSeenAt ?? state.updatedAt);
        lastHeartbeatAtMs = Number.isFinite(parsedLast) ? parsedLast : nowFn();
      } else {
        lastHeartbeatAtMs = 0;
      }
      const eventKind: ControllerHistoryEntry['event'] = !state.connected
        ? origin === 'heartbeat_watchdog'
          ? 'heartbeat_timeout'
          : 'disconnected'
        : prev.connected && prev.id && prev.id !== state.activeId
          ? 'switched'
          : origin === 'identify'
            ? 'identified'
            : 'connected';
      const lastEntry = state.history[state.history.length - 1];
      const alreadyRecorded =
        lastEntry &&
        lastEntry.event === eventKind &&
        lastEntry.toId === state.activeId &&
        lastEntry.fromId === prev.id &&
        Math.abs(Date.parse(lastEntry.at) - nowFn()) < 1000;
      if (!alreadyRecorded) {
        state.history = [
          ...state.history.slice(-49),
          {
            at: new Date(nowFn()).toISOString(),
            event: eventKind,
            fromId: prev.id,
            fromName: prev.name,
            toId: state.connected ? state.activeId : null,
            toName: state.connected ? state.activeName : null,
            origin,
          },
        ];
      }
      controllerEvents.emit('change', state);
    }
  }

  function touchControllerHeartbeat(state: ControllerState, _origin: string): string {
    const ts = nowFn();
    const at = new Date(ts).toISOString();
    if (state.connected) {
      lastHeartbeatAtMs = Math.max(lastHeartbeatAtMs, ts);
    }
    return at;
  }

  async function syncControllerStateFromDisk(retryOnParseError = true): Promise<void> {
    if (serverClosed) return;
    try {
      const raw = await readFile(controllerFile, 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== 'object') return;
      const state = await readControllerState();
      applyControllerTransition(state, 'hud_or_disk');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') {
        const state = await readControllerState();
        applyControllerTransition(state, 'disk');
        return;
      }
      if (retryOnParseError && !serverClosed) {
        if (controllerRetryTimer) clearTimeout(controllerRetryTimer);
        controllerRetryTimer = setTimeout(() => {
          controllerRetryTimer = undefined;
          void syncControllerStateFromDisk(false);
        }, 25);
      }
    }
  }

  function ensureControllerWatcher() {
    if (serverClosed || controllerWatcher) return;
    try {
      controllerWatcher = watchDir(rootDir, (_eventType, filename) => {
        if (!filename || filename === 'mcp-controller.json') {
          void syncControllerStateFromDisk();
        }
      });
      controllerWatcher.on('error', () => {
        controllerWatcher?.close();
        controllerWatcher = undefined;
      });
    } catch {}
  }

  ensureControllerWatcher();

  function controllerPresence(state: ControllerState): {
    alive: boolean;
    presence: 'online' | 'stale' | 'offline';
  } {
    if (!state.connected || !state.activeId || state.source === 'none') {
      return { alive: false, presence: 'offline' };
    }
    if (state.source !== 'external_mcp' || state.activeId === 'mcp-agent') {
      return { alive: true, presence: 'online' };
    }
    const parsedFileActivity = Date.parse(state.lastSeenAt ?? state.updatedAt);
    const fileActivityMs = Number.isFinite(parsedFileActivity) ? parsedFileActivity : 0;
    const latestActivityMs = Math.max(fileActivityMs, lastHeartbeatAtMs);
    if (latestActivityMs <= 0) {
      return { alive: true, presence: 'online' };
    }
    const fresh = nowFn() - latestActivityMs < heartbeatTimeoutMs;
    return { alive: fresh, presence: fresh ? 'online' : 'stale' };
  }

  let enforcingHeartbeat = false;

  async function enforceHeartbeatTimeout(state: ControllerState): Promise<ControllerState> {
    if (
      !heartbeatAutoDisconnect ||
      enforcingHeartbeat ||
      !state.connected ||
      state.source !== 'external_mcp' ||
      !state.activeId ||
      state.activeId === 'mcp-agent'
    ) {
      return state;
    }
    const parsedFileActivity = Date.parse(state.lastSeenAt ?? state.updatedAt);
    const fileActivityMs = Number.isFinite(parsedFileActivity) ? parsedFileActivity : 0;
    const latestActivityMs = Math.max(fileActivityMs, lastHeartbeatAtMs);
    if (latestActivityMs <= 0) {
      lastHeartbeatAtMs = nowFn();
      return state;
    }
    if (nowFn() - latestActivityMs < heartbeatTimeoutMs) {
      return state;
    }
    enforcingHeartbeat = true;
    try {
      const nowIso = new Date(nowFn()).toISOString();
      const history: ControllerHistoryEntry[] = [
        ...state.history.slice(-49),
        {
          at: nowIso,
          event: 'heartbeat_timeout',
          fromId: state.activeId,
          fromName: state.activeName,
          toId: null,
          toName: null,
          origin: 'heartbeat_watchdog',
        },
      ];
      const timedOut: ControllerState = {
        ...state,
        connected: false,
        activeId: null,
        activeName: null,
        source: 'none',
        updatedAt: nowIso,
        history,
      };
      await writeControllerState(timedOut, 'heartbeat_watchdog');
      const relay = await readRelaySettings().catch(() => undefined);
      if (relay?.enabled) {
        const targets = resolveRelayTargets(relay);
        if (targets.length) {
          void dispatchRelayTargets({
            targets,
            subject: `[Nod] En pausa por inactividad: ${state.activeName ?? state.activeId}`,
            text: [
              'Origen: nod_app',
              'Evento: pausa',
              'Motivo: heartbeat_timeout',
              `Agente: ${state.activeName ?? state.activeId}`,
              `Hora: ${nowIso}`,
              `Estado: en pausa tras ${Math.round(heartbeatTimeoutMs / 1000)}s sin heartbeat`,
            ].join('\n'),
            bypassCooldown: true,
          }).catch(() => {});
        }
      }
      return timedOut;
    } finally {
      enforcingHeartbeat = false;
    }
  }

  heartbeatWatchdog = setInterval(
    () => {
      if (serverClosed) return;
      void readControllerState().catch(() => {});
    },
    Math.min(5_000, Math.max(50, Math.floor(heartbeatTimeoutMs / 3))),
  );
  heartbeatWatchdog.unref?.();

  async function readControllerState(skipHeartbeatCheck = false): Promise<ControllerState> {
    let state: ControllerState;
    try {
      const raw = await readFile(controllerFile, 'utf8');
      const parsed = JSON.parse(raw) as Omit<Partial<ControllerState>, 'profiles' | 'history'> & {
        profiles?: Array<Partial<ControllerProfile>>;
        history?: Array<Partial<ControllerHistoryEntry>>;
      };
      const profiles: ControllerProfile[] = Array.isArray(parsed.profiles)
        ? parsed.profiles
            .filter((item): item is Partial<ControllerProfile> & { id: string; name: string } =>
              Boolean(item && typeof item.id === 'string' && typeof item.name === 'string'),
            )
            .map((item) => {
              const recipient = typeof item.recipient === 'string' ? item.recipient.trim() : '';
              return {
                id: item.id,
                name: item.name.trim(),
                channel: inferRelayChannel(item.channel, recipient),
                recipient,
                ...(typeof item.verifiedAt === 'string' ? { verifiedAt: item.verifiedAt } : {}),
              };
            })
        : [];
      const history: ControllerHistoryEntry[] = Array.isArray(parsed.history)
        ? parsed.history
            .filter((item): item is ControllerHistoryEntry =>
              Boolean(item && typeof item.at === 'string' && typeof item.event === 'string'),
            )
            .slice(-50)
        : [];
      const source =
        parsed.source === 'nod_llm' || parsed.source === 'none' ? parsed.source : 'external_mcp';
      state = {
        connected: parsed.connected === true,
        activeId: typeof parsed.activeId === 'string' ? parsed.activeId : null,
        activeName: typeof parsed.activeName === 'string' ? parsed.activeName : null,
        source,
        updatedAt:
          typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date(nowFn()).toISOString(),
        ...(typeof parsed.lastSeenAt === 'string' ? { lastSeenAt: parsed.lastSeenAt } : {}),
        profiles,
        history,
      };
    } catch {
      const relay = await readRelaySettings();
      const config = dependencies.configuration();
      const now = new Date(nowFn()).toISOString();
      if (relay.recipient) {
        const name = inferControllerName(relay.recipient);
        const id = controllerSlug(name);
        state = {
          connected: true,
          activeId: id,
          activeName: name,
          source: 'external_mcp',
          updatedAt: now,
          profiles: [
            {
              id,
              name,
              channel: relay.channel === 'imessage' ? 'imessage' : 'email',
              recipient: relay.recipient,
            },
          ],
          history: [],
        };
      } else if (config.llmReady) {
        state = {
          connected: true,
          activeId: 'nod-llm',
          activeName: config.model,
          source: 'nod_llm',
          updatedAt: now,
          profiles: [],
          history: [],
        };
      } else {
        state = {
          connected: true,
          activeId: 'mcp-agent',
          activeName: 'Agente MCP',
          source: 'external_mcp',
          updatedAt: now,
          profiles: [],
          history: [],
        };
      }
    }
    applyControllerTransition(state, 'disk');
    if (!skipHeartbeatCheck) {
      return enforceHeartbeatTimeout(state);
    }
    return state;
  }

  async function writeControllerState(state: ControllerState, origin = 'server'): Promise<void> {
    applyControllerTransition(state, origin);
    await mkdir(rootDir, { recursive: true, mode: 0o700 });
    ensureControllerWatcher();
    await writeFile(controllerFile, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  }

  function evaluateControllerAccess(
    channel: 'instinct' | 'mcp',
    headerAgent: string,
    ctrl: ControllerState,
  ): {
    allowed: boolean;
    disconnected: boolean;
    connected: boolean;
    activeId: string | null;
    activeName: string | null;
    reason?: string;
  } {
    if (!ctrl.connected || !ctrl.activeId || ctrl.source === 'none') {
      return {
        allowed: false,
        disconnected: !ctrl.connected,
        connected: ctrl.connected,
        activeId: ctrl.activeId,
        activeName: ctrl.activeName,
        reason: 'Agent disconnected by owner in Nod HUD.',
      };
    }
    if (ctrl.activeId === 'mcp-agent') {
      return {
        allowed: true,
        disconnected: false,
        connected: ctrl.connected,
        activeId: ctrl.activeId,
        activeName: ctrl.activeName,
      };
    }
    const activeSlug = controllerSlug(ctrl.activeId || ctrl.activeName || '');
    const callerSlug = headerAgent ? controllerSlug(headerAgent) : '';
    if (callerSlug) {
      if (callerSlug !== activeSlug) {
        return {
          allowed: false,
          disconnected: false,
          connected: ctrl.connected,
          activeId: ctrl.activeId,
          activeName: ctrl.activeName,
          reason: `Another agent (${ctrl.activeName ?? activeSlug}) is currently controlling this Mac. Wait until the owner switches back to you in Nod HUD.`,
        };
      }
      return {
        allowed: true,
        disconnected: false,
        connected: ctrl.connected,
        activeId: ctrl.activeId,
        activeName: ctrl.activeName,
      };
    }
    if (channel === 'instinct' && activeSlug !== 'instinct') {
      return {
        allowed: false,
        disconnected: false,
        connected: ctrl.connected,
        activeId: ctrl.activeId,
        activeName: ctrl.activeName,
        reason: `Another agent (${ctrl.activeName ?? activeSlug}) is currently controlling this Mac. Wait until the owner switches back to you in Nod HUD.`,
      };
    }
    if (channel === 'mcp' && activeSlug === 'instinct') {
      return {
        allowed: false,
        disconnected: false,
        connected: ctrl.connected,
        activeId: ctrl.activeId,
        activeName: ctrl.activeName,
        reason: `Another agent (${ctrl.activeName ?? 'Instinct'}) is currently controlling this Mac. Wait until the owner switches back to you in Nod HUD.`,
      };
    }
    return {
      allowed: true,
      disconnected: false,
      connected: ctrl.connected,
      activeId: ctrl.activeId,
      activeName: ctrl.activeName,
    };
  }

  async function checkControllerAccess(
    channel: 'instinct' | 'mcp',
    headerAgent: string,
  ): Promise<{
    allowed: boolean;
    disconnected: boolean;
    connected: boolean;
    activeId: string | null;
    activeName: string | null;
    reason?: string;
  }> {
    const ctrl = await readControllerState();
    return evaluateControllerAccess(channel, headerAgent, ctrl);
  }

  const recentVerifiedCache = new Map<string, number>();

  async function registerVerifiedAgent(rawName: string): Promise<void> {
    const clean = rawName.trim().slice(0, 60);
    if (!clean) return;
    if (/^(curl|wget|node|undici|python|postman|insomnia|okhttp|go-http-client)/i.test(clean)) {
      return;
    }
    const slug = controllerSlug(clean);
    const nowMs = Date.now();
    const lastSeen = recentVerifiedCache.get(slug) ?? 0;
    if (nowMs - lastSeen < 60_000) return;
    recentVerifiedCache.set(slug, nowMs);
    const current = await readControllerState();
    const nowIso = new Date(nowMs).toISOString();
    const existingIndex = current.profiles.findIndex(
      (item) => item.id === slug || item.name.toLowerCase() === clean.toLowerCase(),
    );
    if (existingIndex >= 0) {
      const existing = current.profiles[existingIndex]!;
      if (existing.verifiedAt) return;
      const profiles = current.profiles.map((item, idx) =>
        idx === existingIndex ? { ...item, verifiedAt: nowIso } : item,
      );
      await writeControllerState({ ...current, profiles });
      return;
    }
    const profiles: ControllerProfile[] = [
      ...current.profiles,
      { id: slug, name: clean, channel: 'email', recipient: '', verifiedAt: nowIso },
    ];
    await writeControllerState({ ...current, profiles });
  }

  async function identifyController(name: string, origin = 'identify'): Promise<ControllerState> {
    const clean = name.trim().slice(0, 60);
    if (!clean) throw new McpApiError('invalid_request', 'Provide a non-empty agent name.');
    const current = await readControllerState();
    if (!current.connected) {
      throw new McpApiError('controller_not_active', 'Agent disconnected by owner in Nod HUD.');
    }
    const existing = current.profiles.find(
      (item) => item.name.toLowerCase() === clean.toLowerCase(),
    );
    const id = existing ? existing.id : controllerSlug(clean);
    if (
      current.activeId &&
      current.activeId !== 'mcp-agent' &&
      controllerSlug(current.activeId) !== id
    ) {
      throw new McpApiError(
        'controller_not_active',
        `Another agent (${current.activeName ?? current.activeId}) is currently active. Switch agents in Nod HUD.`,
      );
    }
    const now = new Date(nowFn()).toISOString();
    const profiles = existing
      ? current.profiles
      : [...current.profiles, { id, name: clean, channel: 'email' as const, recipient: '' }];
    const next: ControllerState = {
      ...current,
      connected: true,
      activeId: id,
      activeName: clean,
      source: 'external_mcp',
      updatedAt: now,
      lastSeenAt: now,
      profiles,
      history: [...current.history],
    };
    await writeControllerState(next, origin);
    return next;
  }

  type RequestLogEntry = {
    id: string;
    at: string;
    method: string;
    route: string;
    tool?: string;
    statusCode: number;
    ok: boolean;
    result?: 'ok' | 'error' | 'deduplicated' | 'rejected' | 'approval_required';
    durationMs: number;
    summary: string;
    deprecated?: boolean;
    event?: string;
    agentId?: string;
    replyToMessageId?: string;
    activeController?: string | null;
    caller?: string;
  };
  const requestLog: RequestLogEntry[] = [];

  type AsyncJobRecord = {
    id: string;
    route: string;
    status: 'running' | 'done' | 'error';
    startedAt: string;
    finishedAt?: string;
    durationMs?: number;
    result?: Record<string, unknown>;
    error?: string;
  };
  const asyncJobs = new Map<string, AsyncJobRecord>();

  function redactTokenText(value: string) {
    let safe = value
      .replace(/\/api\/instinct\/[A-Za-z0-9_-]{16,}\//g, '/api/instinct/[redacted]/')
      .replace(/([?&]token=)[^&\s]+/gi, '$1[redacted]')
      .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, '$1[redacted]');
    const secrets = new Set<string>([
      ...listAllKnownTokensSync(rootDir),
      process.env.NOD_MCP_TOKEN ?? '',
      process.env.NOD_SMTP_PASS ?? '',
      process.env.NOD_MCP_TUNNEL_TOKEN ?? '',
      process.env.NOD_DESKTOP_AUTH_TOKEN ?? '',
      process.env.NOD_AUTH_TOKEN ?? '',
    ]);
    for (const secret of secrets) {
      if (secret && secret.length >= 6 && safe.includes(secret)) {
        safe = safe.split(secret).join('[redacted]');
      }
    }
    return safe;
  }

  function recordRequestLog(entry: Omit<RequestLogEntry, 'id' | 'at'>) {
    requestLog.push({
      id: randomUUID(),
      at: new Date(nowFn()).toISOString(),
      ...entry,
      result:
        entry.result ??
        (entry.event === 'reply_deduplicated'
          ? 'deduplicated'
          : entry.event === 'controller_rejected'
            ? 'rejected'
            : entry.event === 'approval_required'
              ? 'approval_required'
              : entry.ok
                ? 'ok'
                : 'error'),
      route: redactTokenText(entry.route),
      summary: redactTokenText(entry.summary).slice(0, 320),
    });
    if (requestLog.length > 500) requestLog.splice(0, requestLog.length - 500);
  }

  async function pruneOldCaptures() {
    const files = await readdir(capturesDir).catch(() => []);
    const pngs = files.filter((name) => name.endsWith('.png'));
    if (!pngs.length) return;
    const cutoff = nowFn() - 24 * 60 * 60 * 1000;
    const dated = await Promise.all(
      pngs.map(async (name) => ({
        name,
        mtimeMs: (await stat(join(capturesDir, name)).catch(() => undefined))?.mtimeMs ?? 0,
      })),
    );
    const remaining: Array<{ name: string; mtimeMs: number }> = [];
    for (const item of dated) {
      if (item.mtimeMs > 0 && item.mtimeMs < cutoff) {
        await rm(join(capturesDir, item.name), { force: true }).catch(() => {});
      } else {
        remaining.push(item);
      }
    }
    if (remaining.length > 40) {
      remaining.sort((a, b) => a.mtimeMs - b.mtimeMs);
      for (const stale of remaining.slice(0, remaining.length - 40)) {
        await rm(join(capturesDir, stale.name), { force: true }).catch(() => {});
      }
    }
  }
  void pruneOldCaptures();
  setInterval(() => void pruneOldCaptures(), 60 * 60 * 1000).unref();

  async function saveCapture(pngBase64: string) {
    const captureId = randomUUID();
    const bytes = Buffer.from(pngBase64, 'base64');
    await mkdir(capturesDir, { recursive: true, mode: 0o700 });
    const filePath = join(capturesDir, `${captureId}.png`);
    await writeFile(filePath, bytes, { mode: 0o600 });
    await pruneOldCaptures();
    const info = await buildInfo();
    const origin = info.activeEndpoint.replace(/\/api\/mcp\/?$/, '');
    const captureUrl = `${origin}/api/instinct/capture/${captureId}.png`;
    return {
      captureId,
      mimeType: 'image/png' as const,
      bytes: bytes.length,
      url: captureUrl,
      bearerUrl: captureUrl,
    };
  }

  async function runWithJob(
    route: string,
    work: () => Promise<Record<string, unknown>>,
    options: { forceAsync?: boolean; waitMs?: number } = {},
  ): Promise<Record<string, unknown>> {
    const jobId = randomUUID();
    const startedMs = Date.now();
    const record: AsyncJobRecord = {
      id: jobId,
      route,
      status: 'running',
      startedAt: new Date(startedMs).toISOString(),
    };
    asyncJobs.set(jobId, record);
    if (asyncJobs.size > 100) {
      const oldest = asyncJobs.keys().next().value;
      if (oldest) asyncJobs.delete(oldest);
    }
    const promise = work()
      .then((result) => {
        record.status = result.ok === false ? 'error' : 'done';
        record.finishedAt = new Date().toISOString();
        record.durationMs = Date.now() - startedMs;
        record.result = result;
        if (typeof result.error === 'string') record.error = result.error;
        return result;
      })
      .catch((error) => {
        const structured = toStructuredError(error, 'Operation failed.');
        record.status = 'error';
        record.finishedAt = new Date().toISOString();
        record.durationMs = Date.now() - startedMs;
        record.error = structured.message;
        record.result = structured;
        return record.result;
      });
    const buildPoll = async () => {
      const info = await buildInfo();
      const origin = info.activeEndpoint.replace(/\/api\/mcp\/?$/, '');
      const pollUrl = `${origin}/api/instinct/job/${jobId}`;
      return {
        ok: true,
        jobId,
        status: 'running',
        pollUrl,
        bearerPollUrl: pollUrl,
      };
    };
    if (options.forceAsync) return buildPoll();
    const waitMs = Math.min(options.waitMs ?? 15_000, 60_000);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = await Promise.race([
      promise.then((result) => ({ settled: true as const, result })),
      new Promise<{ settled: false }>((resolveTimeout) => {
        timer = setTimeout(() => resolveTimeout({ settled: false }), waitMs);
      }),
    ]);
    if (timer) clearTimeout(timer);
    if (outcome.settled) return outcome.result;
    return buildPoll();
  }

  async function readRelayStatus(): Promise<
    | { ok: boolean; at: string; channel?: McpRelayChannel; recipient: string; error?: string }
    | undefined
  > {
    const raw = await readFile(relayStatusFile, 'utf8').catch(() => '');
    if (!raw) return undefined;
    try {
      const parsed = JSON.parse(raw) as {
        ok?: unknown;
        at?: unknown;
        channel?: unknown;
        recipient?: unknown;
        error?: unknown;
      };
      if (typeof parsed.ok !== 'boolean' || typeof parsed.at !== 'string') return undefined;
      return {
        ok: parsed.ok,
        at: parsed.at,
        ...(parsed.channel === 'email' || parsed.channel === 'imessage'
          ? { channel: parsed.channel }
          : {}),
        recipient: typeof parsed.recipient === 'string' ? parsed.recipient : '',
        ...(typeof parsed.error === 'string' && parsed.error ? { error: parsed.error } : {}),
      };
    } catch {
      return undefined;
    }
  }

  async function readRelaySettings(): Promise<{
    enabled: boolean;
    channel: McpRelayMode;
    recipient: string;
    emailRecipient: string;
    imessageRecipient: string;
  }> {
    const raw = await readFile(relayFile, 'utf8').catch(() => '');
    if (!raw) {
      return {
        enabled: false,
        channel: 'email',
        recipient: '',
        emailRecipient: '',
        imessageRecipient: '',
      };
    }
    try {
      const parsed = JSON.parse(raw) as {
        enabled?: unknown;
        channel?: unknown;
        recipient?: unknown;
        emailRecipient?: unknown;
        imessageRecipient?: unknown;
      };
      const legacyRecipient =
        typeof parsed.recipient === 'string' ? normalizeRelayRecipient(parsed.recipient) : '';
      const hasSplitFields =
        typeof parsed.emailRecipient === 'string' || typeof parsed.imessageRecipient === 'string';
      const emailRecipient =
        typeof parsed.emailRecipient === 'string'
          ? normalizeRelayRecipient(parsed.emailRecipient)
          : !hasSplitFields && legacyRecipient.includes('@')
            ? legacyRecipient
            : '';
      const imessageRecipient =
        typeof parsed.imessageRecipient === 'string'
          ? normalizeImessageHandle(parsed.imessageRecipient)
          : !hasSplitFields && legacyRecipient && !legacyRecipient.includes('@')
            ? normalizeImessageHandle(legacyRecipient)
            : '';
      const channel = inferRelayMode(parsed.channel, legacyRecipient || emailRecipient);
      const recipient =
        channel === 'imessage'
          ? imessageRecipient
          : channel === 'email'
            ? emailRecipient
            : emailRecipient || imessageRecipient;
      return {
        enabled: parsed.enabled === true,
        channel,
        recipient,
        emailRecipient,
        imessageRecipient,
      };
    } catch {
      return {
        enabled: false,
        channel: 'email',
        recipient: '',
        emailRecipient: '',
        imessageRecipient: '',
      };
    }
  }

  async function readTunnelTokenConfigured(): Promise<boolean> {
    if (process.env.NOD_MCP_TUNNEL_TOKEN?.trim()) return true;
    const raw = await readFile(tunnelTokenFile, 'utf8').catch(() => '');
    return raw.trim().length > 20;
  }

  let tailscaleDetectTried = false;

  async function detectTailscalePublicUrl(): Promise<string> {
    if (tailscaleDetectTried) return '';
    tailscaleDetectTried = true;
    const bin = '/Applications/Tailscale.app/Contents/MacOS/Tailscale';
    const run = (args: string[]) =>
      new Promise<string>((resolve) => {
        execFile(bin, args, { timeout: 15000 }, (error, stdout, stderr) => {
          resolve(error ? '' : `${stdout}${stderr}`);
        });
      });
    const output = await run(['funnel', 'status']);
    if (!output) return '';
    const blocks = output.split(/\n(?=https:\/\/)/);
    for (const block of blocks) {
      if (!/proxy\s+http:\/\/127\.0\.0\.1:4310/.test(block)) continue;
      const match = block.match(/https:\/\/[^\s)]+/);
      if (match) return match[0];
    }
    return '';
  }

  async function readSavedPublicUrl(): Promise<string> {
    const raw = await readFile(publicUrlFile, 'utf8').catch(() => '');
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as { publicUrl?: unknown };
        if (typeof parsed.publicUrl === 'string' && parsed.publicUrl.trim()) return parsed.publicUrl;
      } catch {
        // Fall through to detection
      }
    }
    const detected = await detectTailscalePublicUrl();
    if (detected) {
      await writeFile(publicUrlFile, JSON.stringify({ publicUrl: detected }, null, 2), 'utf8').catch(() => {});
      return detected;
    }
    return '';
  }

  async function readTunnelState(): Promise<{
    managed: boolean;
    mode: 'named' | 'quick';
    status: string;
    publicUrl: string;
    error?: string;
  }> {
    const raw = await readFile(tunnelStateFile, 'utf8').catch(() => '');
    if (!raw) return { managed: false, mode: 'quick', status: 'unavailable', publicUrl: '' };
    try {
      const parsed = JSON.parse(raw) as {
        managed?: unknown;
        mode?: unknown;
        status?: unknown;
        publicUrl?: unknown;
        error?: unknown;
      };
      return {
        managed: parsed.managed === true,
        mode: parsed.mode === 'named' ? 'named' : 'quick',
        status: typeof parsed.status === 'string' ? parsed.status : 'unavailable',
        publicUrl: typeof parsed.publicUrl === 'string' ? parsed.publicUrl : '',
        ...(typeof parsed.error === 'string' && parsed.error ? { error: parsed.error } : {}),
      };
    } catch {
      return { managed: false, mode: 'quick', status: 'unavailable', publicUrl: '' };
    }
  }

  async function buildInfo() {
    const [publicUrl, tunnel, tunnelTokenConfigured, relay, relayLastStatus, tokenValue] =
      await Promise.all([
        readSavedPublicUrl(),
        readTunnelState(),
        readTunnelTokenConfigured(),
        readRelaySettings(),
        readRelayStatus(),
        dependencies.token
          ? dependencies.token().catch(() => undefined)
          : Promise.resolve(undefined),
      ]);
    const cleanToken = tokenValue?.trim() || '';
    const tokenHint =
      cleanToken.length > 4 ? `••••${cleanToken.slice(-4)}` : cleanToken ? '••••' : '';
    const localEndpoint = `${localOrigin}/api/mcp`;
    const activeEndpoint = publicUrl || tunnel.publicUrl || localEndpoint;
    return {
      enabled: true,
      localEndpoint,
      publicUrl,
      tunnelMode: tunnelTokenConfigured ? 'named' : tunnel.mode,
      tunnelTokenConfigured,
      tunnelStatus: tunnel.status,
      tunnelUrl: tunnel.publicUrl,
      ...(tunnel.error ? { tunnelError: tunnel.error } : {}),
      activeEndpoint,
      relayEnabled: relay.enabled,
      relayChannel: relay.channel,
      relayRecipient: relay.recipient,
      relayEmailRecipient: relay.emailRecipient,
      relayImessageRecipient: relay.imessageRecipient,
      ...(relayLastStatus ? { relayLastStatus } : {}),
      tokenConfigured: Boolean(cleanToken),
      tokenHint,
      token: cleanToken || undefined,
      tools: [...exposedMcpTools],
    };
  }

  const lastRelaySentByChannel: Record<McpRelayChannel, number> = { email: 0, imessage: 0 };
  const emailRelayCooldownMs = 5 * 60 * 1000;

  function resolveRelayTargets(relay: {
    channel: McpRelayMode;
    emailRecipient: string;
    imessageRecipient: string;
  }): Array<{ channel: McpRelayChannel; recipient: string }> {
    const targets: Array<{ channel: McpRelayChannel; recipient: string }> = [];
    if ((relay.channel === 'email' || relay.channel === 'both') && relay.emailRecipient) {
      targets.push({ channel: 'email', recipient: relay.emailRecipient });
    }
    if ((relay.channel === 'imessage' || relay.channel === 'both') && relay.imessageRecipient) {
      targets.push({ channel: 'imessage', recipient: relay.imessageRecipient });
    }
    return targets;
  }

  async function dispatchRelayTargets(input: {
    targets: Array<{ channel: McpRelayChannel; recipient: string }>;
    subject: string;
    text: string;
    bypassCooldown?: boolean;
  }) {
    return await Promise.all(
      input.targets.map(async (target) => {
        const nowMs = Date.now();
        const nowIso = new Date(nowMs).toISOString();
        const cooldownMs = target.channel === 'email' ? emailRelayCooldownMs : 0;
        const lastSent = lastRelaySentByChannel[target.channel];
        if (
          !input.bypassCooldown &&
          cooldownMs > 0 &&
          lastSent > 0 &&
          nowMs - lastSent < cooldownMs
        ) {
          recordRequestLog({
            method: 'INTERNAL',
            route: `/relay/${target.channel}`,
            statusCode: 200,
            ok: true,
            durationMs: 0,
            summary: JSON.stringify({ grouped: true, cooldownMs }),
          });
          return { ...target, ok: true, grouped: true };
        }
        const started = Date.now();
        try {
          await sendRelay({
            channel: target.channel,
            recipient: target.recipient,
            subject: input.subject,
            text: input.text,
          });
          lastRelaySentByChannel[target.channel] = Date.now();
          recordRequestLog({
            method: 'INTERNAL',
            route: `/relay/${target.channel}`,
            statusCode: 200,
            ok: true,
            durationMs: Date.now() - started,
            summary: JSON.stringify({
              ok: true,
              channel: target.channel,
              recipient: target.recipient,
            }),
          });
          await mkdir(rootDir, { recursive: true, mode: 0o700 });
          await writeFile(
            relayStatusFile,
            `${JSON.stringify({ ok: true, at: nowIso, channel: target.channel, recipient: target.recipient }, null, 2)}\n`,
            { mode: 0o600 },
          ).catch(() => {});
          return { ...target, ok: true };
        } catch (error) {
          const rawMessage =
            error instanceof Error ? error.message : 'Could not forward message to external agent.';
          const safeMessage = redactTokenText(rawMessage);
          recordRequestLog({
            method: 'INTERNAL',
            route: `/relay/${target.channel}`,
            statusCode: 500,
            ok: false,
            durationMs: Date.now() - started,
            summary: JSON.stringify({ ok: false, error: safeMessage }),
          });
          await mkdir(rootDir, { recursive: true, mode: 0o700 }).catch(() => {});
          await writeFile(
            relayStatusFile,
            `${JSON.stringify({ ok: false, at: nowIso, channel: target.channel, recipient: target.recipient, error: safeMessage }, null, 2)}\n`,
            { mode: 0o600 },
          ).catch(() => {});
          return { ...target, ok: false, error: safeMessage };
        }
      }),
    );
  }

  async function interruptActiveStream(reason: string): Promise<{
    streamId: string;
    interruptedMessageId: string | null;
  } | null> {
    if (!activeExternalStream) return null;
    const prev = activeExternalStream;
    activeExternalStream = null;
    cancelledStreamIds.add(prev.streamId);
    if (cancelledStreamIds.size > 500) {
      const oldest = cancelledStreamIds.values().next().value;
      if (oldest) cancelledStreamIds.delete(oldest);
    }
    const at = new Date(nowFn()).toISOString();
    let interruptedMessageId: string | null = null;
    const partial = prev.text.trim();
    if (partial) {
      try {
        const thread = await activeThread(db, owner);
        const target = await resolveAgentTarget(prev.agentId).catch(() => ({
          botId: null,
          agentId: defaultAgentId,
          agentName: defaultAgentName,
        }));
        const messageId = randomUUID();
        const markedText = `${partial}\n\n_(Respuesta interrumpida)_`;
        await db.query(
          "INSERT INTO messages(id,owner_id,thread_id,turn_id,role,text,attachments,reply_to_message_id,bot_id,created_at) VALUES($1,$2,$3,NULL,'assistant',$4,'[]'::jsonb,$5,$6,clock_timestamp())",
          [messageId, owner, thread.id, markedText, prev.replyToMessageId ?? null, target.botId],
        );
        interruptedMessageIds.add(messageId);
        if (interruptedMessageIds.size > 1000) {
          const oldest = interruptedMessageIds.values().next().value;
          if (oldest) interruptedMessageIds.delete(oldest);
        }
        assignMessageSeq(target.agentId, messageId);
        interruptedMessageId = messageId;
        refresh();
      } catch {}
    }
    broadcastChatWs({
      type: 'stream_interrupted',
      streamId: prev.streamId,
      agentId: prev.agentId,
      ...(prev.replyToMessageId ? { replyToMessageId: prev.replyToMessageId } : {}),
      text: partial,
      interruptedMessageId,
      reason,
      at,
    });
    broadcastChatWs({
      type: 'agent_status',
      status: 'idle',
      agentId: prev.agentId,
      at,
    });
    broadcastAgentWs({
      type: 'interrupt',
      streamId: prev.streamId,
      agentId: prev.agentId,
      ...(prev.replyToMessageId ? { replyToMessageId: prev.replyToMessageId } : {}),
      reason,
      at,
    });
    return { streamId: prev.streamId, interruptedMessageId };
  }

  function startExternalStream(input: {
    streamId?: string;
    agentId?: string;
    replyToMessageId?: string;
  }) {
    const streamId = input.streamId?.trim() || activeExternalStream?.streamId || randomUUID();
    if (cancelledStreamIds.has(streamId)) {
      throw new McpApiError(
        'stream_interrupted',
        'Stream was interrupted by a newer user message.',
      );
    }
    const now = nowFn();
    const agentId = input.agentId?.trim() || activeExternalStream?.agentId || defaultAgentId;
    if (!activeExternalStream || activeExternalStream.streamId !== streamId) {
      activeExternalStream = {
        streamId,
        agentId,
        replyToMessageId: input.replyToMessageId,
        startedAtMs: now,
        text: '',
        state: 'thinking',
      };
    }
    broadcastChatWs({
      type: 'agent_status',
      status: activeExternalStream.state,
      streamId: activeExternalStream.streamId,
      agentId: activeExternalStream.agentId,
      ...(activeExternalStream.replyToMessageId
        ? { replyToMessageId: activeExternalStream.replyToMessageId }
        : {}),
      at: new Date(now).toISOString(),
    });
    return {
      ok: true,
      streamId: activeExternalStream.streamId,
      state: activeExternalStream.state,
    };
  }

  function appendExternalStreamDelta(input: {
    streamId?: string;
    agentId?: string;
    replyToMessageId?: string;
    delta: string;
  }) {
    if (input.streamId && cancelledStreamIds.has(input.streamId)) {
      throw new McpApiError(
        'stream_interrupted',
        'Stream was interrupted by a newer user message.',
      );
    }
    const now = nowFn();
    if (
      activeExternalStream &&
      input.streamId &&
      activeExternalStream.streamId !== input.streamId &&
      activeExternalStream.replyToMessageId &&
      input.replyToMessageId &&
      activeExternalStream.replyToMessageId !== input.replyToMessageId
    ) {
      throw new McpApiError('stream_interrupted', 'Stream was replaced by a newer user message.');
    }
    if (
      !activeExternalStream ||
      (input.streamId && activeExternalStream.streamId !== input.streamId)
    ) {
      activeExternalStream = {
        streamId: input.streamId?.trim() || randomUUID(),
        agentId: input.agentId?.trim() || defaultAgentId,
        replyToMessageId: input.replyToMessageId,
        startedAtMs: now,
        text: '',
        state: 'writing',
      };
    }
    if (!activeExternalStream.firstDeltaAtMs) {
      activeExternalStream.firstDeltaAtMs = now;
    }
    activeExternalStream.state = 'writing';
    activeExternalStream.text += input.delta;
    const at = new Date(now).toISOString();
    broadcastChatWs({
      type: 'agent_status',
      status: 'writing',
      streamId: activeExternalStream.streamId,
      agentId: activeExternalStream.agentId,
      ...(activeExternalStream.replyToMessageId
        ? { replyToMessageId: activeExternalStream.replyToMessageId }
        : {}),
      at,
    });
    broadcastChatWs({
      type: 'stream_delta',
      streamId: activeExternalStream.streamId,
      agentId: activeExternalStream.agentId,
      ...(activeExternalStream.replyToMessageId
        ? { replyToMessageId: activeExternalStream.replyToMessageId }
        : {}),
      delta: input.delta,
      text: activeExternalStream.text,
      startedAtMs: activeExternalStream.startedAtMs,
      firstDeltaAtMs: activeExternalStream.firstDeltaAtMs,
      at,
    });
    return {
      ok: true,
      streamId: activeExternalStream.streamId,
      length: activeExternalStream.text.length,
    };
  }

  async function finishExternalStream(input: {
    streamId?: string;
    text?: string;
    agentId?: string;
    botId?: string;
    replyToMessageId?: string;
  }) {
    if (input.streamId && cancelledStreamIds.has(input.streamId)) {
      throw new McpApiError(
        'stream_interrupted',
        'Stream was interrupted by a newer user message.',
      );
    }
    const current = activeExternalStream;
    const finalText = (input.text ?? current?.text ?? '').trim();
    const replyToMessageId = input.replyToMessageId ?? current?.replyToMessageId;
    const agentId = input.agentId ?? current?.agentId;
    activeExternalStream = null;
    if (!finalText) {
      broadcastChatWs({
        type: 'agent_status',
        status: 'idle',
        agentId: agentId ?? defaultAgentId,
        at: new Date(nowFn()).toISOString(),
      });
      return { ok: true, published: false };
    }
    return handlers.postReply({
      text: finalText,
      ...(agentId ? { agentId } : {}),
      ...(input.botId ? { botId: input.botId } : {}),
      ...(replyToMessageId ? { replyToMessageId } : {}),
    });
  }

  const snapshotRegistry = createSnapshotRefRegistry();
  const runInputBatch = dependencies.inputBatch ?? runMacStrictInputBatch;
  const sleepMs = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  let runningAppsCache: { at: number; apps: RunningAppInfo[] } | undefined;

  async function listRunningAppsCached(force = false): Promise<RunningAppInfo[]> {
    if (!dependencies.desktop) return [];
    if (!force && runningAppsCache && Date.now() - runningAppsCache.at < 1500) {
      return runningAppsCache.apps;
    }
    const raw = await dependencies.desktop.request({ op: 'apps' }, AbortSignal.timeout(10_000));
    const apps = extractRunningApps(raw);
    runningAppsCache = { at: Date.now(), apps };
    return apps;
  }

  async function resolveStrictTarget(input: {
    app?: string;
    bundle?: string;
    pid?: number;
  }): Promise<RunningAppInfo | undefined> {
    if (!input.app && !input.bundle && input.pid === undefined) return undefined;
    let hit = matchRunningApp(await listRunningAppsCached(), input);
    if (!hit) hit = matchRunningApp(await listRunningAppsCached(true), input);
    if (!hit) {
      throw new McpApiError(
        'app_not_found',
        `No running app matches "${input.app ?? input.bundle ?? input.pid}". Nothing was sent to any window. Use op="apps" for exact names or op="open" first.`,
      );
    }
    return hit;
  }

  function toBatchAction(step: McpComputerInput): MacBatchInputAction | undefined {
    if (step.op === 'sleep') {
      return { op: 'sleep', ms: Math.max(0, Math.min(10_000, step.durationMs ?? 0)) };
    }
    if (step.op === 'click' && !step.ref && !step.stableId) {
      if (step.x === undefined || step.y === undefined) {
        throw new Error('Provide ref (e.g. @e12) or numeric x and y coordinates for op=click.');
      }
      return {
        op: 'click',
        x: step.x,
        y: step.y,
        clicks: step.clicks ?? 1,
        button: step.button ?? 'left',
      };
    }
    if (step.op === 'move' || (step.op === 'hover' && !step.ref && !step.stableId)) {
      const points = parsePointerWaypoints({ x: step.x, y: step.y, path: step.path });
      if (!points.length) {
        throw new Error('Provide numeric x and y coordinates or path="x1,y1:x2,y2" for op=move.');
      }
      const durationMs = Math.max(
        0,
        Math.min(15_000, step.durationMs ?? (points.length > 1 ? 1000 : 0)),
      );
      const steps = Math.max(
        1,
        Math.min(
          200,
          step.steps ??
            (durationMs > 0
              ? Math.min(40, Math.max(8, Math.round(durationMs / 40 / points.length)))
              : 1),
        ),
      );
      return { op: 'move', points, durationMs, steps };
    }
    if (step.op === 'scroll') {
      return {
        op: 'scroll',
        direction: step.direction ?? 'down',
        amount: step.amount ?? 5,
        ...(step.x !== undefined ? { x: step.x } : {}),
        ...(step.y !== undefined ? { y: step.y } : {}),
      };
    }
    if (step.op === 'type' && !step.ref && !step.stableId) {
      if (!step.text) throw new Error('Provide text to type.');
      return { op: 'type', text: step.text };
    }
    if (step.op === 'key' && !step.bundle && step.pid === undefined && !step.window) {
      if (!step.keys) throw new Error('Provide keys such as cmd+s or enter.');
      const combo = parseMacKeyCombo(step.keys);
      return { op: 'key', code: combo.code, mods: combo.mods };
    }
    return undefined;
  }

  async function takeStableSnapshot(target: McpComputerInput) {
    if (!target.app && !target.bundle && target.pid === undefined) {
      throw new McpApiError(
        'invalid_request',
        'Provide app, bundle or pid so Nod knows which window to read.',
      );
    }
    const snap = await handlers.computerAction({
      op: 'snapshot',
      ...(target.app !== undefined ? { app: target.app } : {}),
      ...(target.bundle !== undefined ? { bundle: target.bundle } : {}),
      ...(target.pid !== undefined ? { pid: target.pid } : {}),
      ...(target.window !== undefined ? { window: target.window } : {}),
      ...(target.menu !== undefined ? { menu: target.menu } : {}),
    });
    return snap.data as unknown as {
      tree: unknown;
      elements: StableSnapshotElement[];
      elementCount: number;
      treeHash: string;
      captureMetadata: CaptureMetadata;
    };
  }

  async function runComputerWaitUntil(input: McpComputerInput): Promise<Record<string, unknown>> {
    const condition = input.condition ?? 'appear';
    const timeoutMs = Math.max(100, Math.min(60_000, input.timeoutMs ?? 5000));
    const pollMs = Math.max(50, Math.min(2000, input.pollMs ?? 100));
    const matcher = {
      ...(input.ref ? { ref: input.ref } : {}),
      ...(input.stableId ? { stableId: input.stableId } : {}),
      ...(input.role ? { role: input.role } : {}),
      ...(input.label ? { label: input.label } : {}),
      ...((input.contains ?? input.text) ? { contains: input.contains ?? input.text } : {}),
    };
    const hasMatcher = Object.keys(matcher).length > 0;
    if (!hasMatcher && condition !== 'change') {
      throw new McpApiError(
        'invalid_request',
        'Provide ref, stableId, role, label or contains to wait on an element.',
      );
    }
    const started = Date.now();
    let polls = 0;
    let baseline: { hash: string; fingerprint?: string } | undefined;
    for (;;) {
      const snap = await takeStableSnapshot(input);
      polls += 1;
      const match = hasMatcher ? matchSnapshotElement(snap.elements, matcher) : undefined;
      let satisfied = false;
      if (condition === 'appear') satisfied = Boolean(match);
      else if (condition === 'disappear') satisfied = !match;
      else {
        const current = { hash: snap.treeHash, fingerprint: match?.fingerprint };
        if (!baseline) baseline = current;
        else
          satisfied = hasMatcher
            ? current.fingerprint !== baseline.fingerprint
            : current.hash !== baseline.hash;
      }
      if (satisfied) {
        return {
          op: 'waitUntil',
          satisfied: true,
          condition,
          elapsedMs: Date.now() - started,
          polls,
          treeHash: snap.treeHash,
          captureMetadata: snap.captureMetadata,
          ...(match ? { match } : {}),
          ...(input.includeSnapshot
            ? { tree: snap.tree, elements: snap.elements, elementCount: snap.elementCount }
            : {}),
        };
      }
      if (Date.now() - started >= timeoutMs) {
        throw new McpApiError(
          'wait_timeout',
          `Condition "${condition}" was not met within ${timeoutMs} ms.`,
          { condition, elapsedMs: Date.now() - started, polls },
        );
      }
      await sleepMs(pollMs);
    }
  }

  async function prepareFusable(step: McpComputerInput) {
    if (process.platform !== 'darwin') return undefined;
    assertAllowedAppTarget(step.app, step.bundle, ownerApprovedTerminals);
    if (step.op === 'key' && step.keys && systemShortcut(step.keys)) {
      throw new Error('System shortcuts are blocked for safety.');
    }
    const stableKey =
      step.stableId ??
      (step.ref && (/^@s\d+$/.test(step.ref) || step.ref.startsWith('el_')) ? step.ref : undefined);
    if (stableKey && step.op === 'click') {
      const element = snapshotRegistry.resolveRef(step.app ?? step.bundle, stableKey);
      if (!element || !element.center || !snapshotRegistry.isCurrent(element)) return undefined;
      const target = await resolveStrictTarget(step);
      return {
        action: {
          op: 'click',
          x: element.center.x,
          y: element.center.y,
          clicks: step.clicks ?? 1,
          button: step.button ?? 'left',
        } as MacBatchInputAction,
        pid: target?.pid,
      };
    }
    const action = toBatchAction(step);
    if (!action) return undefined;
    const target = await resolveStrictTarget(step);
    return { action, pid: target?.pid };
  }

  async function runComputerBatch(input: McpComputerInput): Promise<Record<string, unknown>> {
    const steps = input.ops ?? [];
    if (!steps.length) {
      throw new McpApiError('invalid_request', 'Provide ops: [...] with at least one step.');
    }
    if (steps.length > 25) {
      throw new McpApiError('invalid_request', 'A batch can hold at most 25 steps.');
    }
    if (steps.some((step) => (step.op as string) === 'batch')) {
      throw new McpApiError('invalid_request', 'Nested batches are not allowed.');
    }
    const stopOnError = input.stopOnError !== false;
    const started = Date.now();
    const focusOps = new Set([
      'activate',
      'open',
      'click',
      'press',
      'type',
      'key',
      'focus',
      'select',
      'set_value',
      'move',
      'hover',
      'scroll',
    ]);
    if (steps.some((step) => focusOps.has(step.op))) await waitForHumanTypingToFinish();
    const merged: McpComputerInput[] = steps.map((step) => {
      const hasTarget = Boolean(step.app || step.bundle || step.pid !== undefined);
      return {
        ...step,
        ...(hasTarget
          ? {}
          : {
              ...(input.app !== undefined ? { app: input.app } : {}),
              ...(input.bundle !== undefined ? { bundle: input.bundle } : {}),
              ...(input.pid !== undefined ? { pid: input.pid } : {}),
            }),
        ...(step.window === undefined && input.window !== undefined
          ? { window: input.window }
          : {}),
      };
    });
    const results: Array<Record<string, unknown>> = [];
    let failed = false;
    let index = 0;
    const describe = (error: unknown) => ({
      error: error instanceof McpApiError ? error.code : 'action_failed',
      message: error instanceof Error ? error.message : 'Step failed.',
    });
    while (index < merged.length) {
      const step = merged[index]!;
      let advanceTo = index + 1;
      try {
        const first = await prepareFusable(step);
        if (!first) {
          const res = await handlers.computerAction(step);
          results.push({
            ...res.data,
            index,
            op: step.op,
            ok: true,
            ...(res.imageBase64 ? { imageOmitted: true } : {}),
          });
          if (step.waitAfterMs) await sleepMs(Math.min(5000, step.waitAfterMs));
        } else {
          const group = [{ at: index, step, action: first.action }];
          let cursor = index + 1;
          while (cursor < merged.length) {
            let next: Awaited<ReturnType<typeof prepareFusable>>;
            try {
              next = await prepareFusable(merged[cursor]!);
            } catch {
              break;
            }
            if (!next || next.pid !== first.pid) break;
            group.push({ at: cursor, step: merged[cursor]!, action: next.action });
            cursor += 1;
          }
          advanceTo = cursor;
          const actions: MacBatchInputAction[] = [];
          for (const member of group) {
            actions.push(member.action);
            if (member.step.waitAfterMs) {
              actions.push({ op: 'sleep', ms: Math.min(5000, member.step.waitAfterMs) });
            }
          }
          const batch = await runInputBatch({ targetPid: first.pid, actions });
          let resultCursor = 0;
          for (const member of group) {
            const row = batch.results[resultCursor] ?? {};
            resultCursor += member.step.waitAfterMs ? 2 : 1;
            results.push({ ...row, index: member.at, op: member.step.op, ok: true });
          }
        }
      } catch (error) {
        failed = true;
        results.push({ index, op: step.op, ok: false, ...describe(error) });
        if (stopOnError) break;
      }
      index = advanceTo;
    }
    const snapTarget = [...merged]
      .reverse()
      .find((step) => step.app || step.bundle || step.pid !== undefined);
    let finalState: Record<string, unknown> | undefined;
    if (input.includeSnapshot !== false && snapTarget) {
      try {
        finalState = (
          await handlers.computerAction({
            op: 'snapshot',
            ...(snapTarget.app !== undefined ? { app: snapTarget.app } : {}),
            ...(snapTarget.bundle !== undefined ? { bundle: snapTarget.bundle } : {}),
            ...(snapTarget.pid !== undefined ? { pid: snapTarget.pid } : {}),
            ...(snapTarget.window !== undefined ? { window: snapTarget.window } : {}),
          })
        ).data;
      } catch (error) {
        finalState = { ok: false, ...describe(error) };
      }
    }
    return {
      op: 'batch',
      ok: !failed,
      completed: results.filter((row) => row.ok === true).length,
      total: steps.length,
      elapsedMs: Date.now() - started,
      results,
      ...(finalState ? { finalState } : {}),
    };
  }

  async function forwardOwnerMessage(input: {
    threadId: string;
    messageId: string;
    text: string;
    botId?: string;
    origin?: McpMessageOrigin;
    attachments?: Array<{ id?: string; name: string; mimeType: string; size?: number }>;
  }) {
    const resolvedOrigin: McpMessageOrigin = input.origin ?? 'nod_window';
    recordMessageOrigin(input.messageId, resolvedOrigin);
    await interruptActiveStream('new_user_message');
    const nowMs = nowFn();
    const nowIso = new Date(nowMs).toISOString();
    const agent = await resolveAgentTarget(undefined, input.botId).catch(() => ({
      botId: input.botId ?? null,
      agentId: input.botId ?? defaultAgentId,
      agentName: defaultAgentName,
    }));
    const seq = assignMessageSeq(agent.agentId, input.messageId);
    const windowLabel =
      resolvedOrigin === 'floating_hud' ? 'ventana_flotante' : 'ventana_principal';
    const attachments = await resolveAttachmentsWithPaths(input.attachments ?? []);
    const text = input.text.trim();
    const streamId = randomUUID();
    activeExternalStream = {
      streamId,
      agentId: agent.agentId,
      replyToMessageId: input.messageId,
      startedAtMs: nowMs,
      text: '',
      state: 'thinking',
    };
    broadcastChatWs({
      type: 'user_message',
      messageId: input.messageId,
      seq,
      threadId: agentThreadId(input.threadId, agent.botId),
      agentId: agent.agentId,
      agentName: agent.agentName,
      text,
      origin: resolvedOrigin,
      windowLabel,
      fromFloatingHud: resolvedOrigin === 'floating_hud',
      ...(attachments.length ? { attachments } : {}),
      createdAt: nowIso,
    });
    broadcastChatWs({
      type: 'agent_status',
      status: 'thinking',
      streamId,
      agentId: agent.agentId,
      replyToMessageId: input.messageId,
      at: nowIso,
    });
    broadcastAgentWs({
      type: 'message',
      streamId,
      messageId: input.messageId,
      seq,
      threadId: agentThreadId(input.threadId, agent.botId),
      agentId: agent.agentId,
      agentName: agent.agentName,
      text,
      origin: resolvedOrigin,
      windowLabel,
      fromFloatingHud: resolvedOrigin === 'floating_hud',
      ...(attachments.length ? { attachments } : {}),
      createdAt: nowIso,
    });
    const liveCtrl = await readControllerState().catch(() => undefined);
    const liveSlug =
      liveCtrl?.connected && liveCtrl.activeId ? controllerSlug(liveCtrl.activeId) : '';
    const liveEntry = liveSlug ? agentWsClients.get(liveSlug) : undefined;
    if (liveEntry?.client.isOpen && process.env.NOD_RELAY_ALWAYS !== 'true') {
      recordRequestLog({
        method: 'INTERNAL',
        route: '/relay/skipped_ws_live',
        statusCode: 200,
        ok: true,
        durationMs: 0,
        summary: JSON.stringify({ skipped: true, reason: 'agent_ws_connected' }),
      });
      return;
    }
    const relay = await readRelaySettings();
    const targets = resolveRelayTargets(relay);
    if (!relay.enabled || !targets.length) return;
    if (!text && !attachments.length) return;
    const info = await buildInfo();
    const originUrl = info.activeEndpoint.replace(/\/api\/mcp\/?$/, '');
    const apiBase = originUrl ? `${originUrl}/api/instinct` : '';
    const attachmentLines = attachments.map((item) => {
      const remoteRef = item.url || item.downloadUrl || item.path || '';
      const base64Ref = item.base64Url ? ` | base64: ${item.base64Url}` : '';
      return `- ${item.name} (${item.mimeType}${item.size !== undefined ? `, ${item.size} B` : ''})${remoteRef ? ` -> ${remoteRef}${base64Ref}` : ''}`;
    });
    const lines = [
      'Origen: nod_app',
      `Ventana: ${windowLabel}`,
      `Agente: ${agent.agentName} (${agent.agentId})`,
      `Mensaje ID: ${input.messageId}`,
      `Hora: ${nowIso}`,
      ...(apiBase ? [`URL base: ${apiBase}`, `Responder directo: POST ${apiBase}/reply`] : []),
      ...(attachmentLines.length
        ? ['', 'Adjuntos (Authorization: Bearer):', ...attachmentLines]
        : []),
      '',
      'Mensaje:',
      text || '[Adjunto enviado]',
    ];
    await dispatchRelayTargets({
      targets,
      subject: '[Nod] Nuevo mensaje',
      text: lines.join('\n'),
    });
  }

  function instinctTurnStatus(status: string, pendingApprovals: McpPendingApproval[]) {
    if (pendingApprovals.length > 0 || status === 'waiting') return 'needs_approval';
    if (status === 'completed') return 'done';
    if (status === 'failed' || status === 'cancelled') return status;
    return 'running';
  }

  function joinReplies(messages: McpMessageSummary[]) {
    return messages
      .map((item) => item.text.trim())
      .filter(Boolean)
      .join('\n\n');
  }

  function summarizeApproval(item: McpPendingApproval) {
    const label = item.title || item.action;
    return item.question ? `${label}: ${item.question}` : label;
  }

  function registerRoutes(app: FastifyInstance) {
    app.get('/api/mcp/info', async () => buildInfo());
    app.patch('/api/mcp/info', async (request) => {
      const body = z
        .object({
          publicUrl: z.string().max(500).optional(),
          tunnelToken: z.string().max(4000).optional(),
          relayEnabled: z.boolean().optional(),
          relayChannel: z.enum(['email', 'imessage', 'both']).optional(),
          relayRecipient: z.string().max(160).optional(),
          relayEmailRecipient: z.string().max(160).optional(),
          relayImessageRecipient: z.string().max(160).optional(),
        })
        .strict()
        .parse(request.body ?? {});
      await mkdir(rootDir, { recursive: true, mode: 0o700 });
      let reloadTunnel = false;
      if (body.publicUrl !== undefined) {
        const normalized = normalizePublicMcpUrl(body.publicUrl);
        await writeFile(publicUrlFile, `${JSON.stringify({ publicUrl: normalized }, null, 2)}\n`, {
          mode: 0o600,
        });
        reloadTunnel = true;
      }
      if (body.tunnelToken !== undefined) {
        const cleaned = body.tunnelToken.trim();
        if (!cleaned) {
          await rm(tunnelTokenFile, { force: true }).catch(() => {});
        } else {
          await writeFile(tunnelTokenFile, `${cleaned}\n`, { mode: 0o600 });
        }
        reloadTunnel = true;
      }
      if (reloadTunnel) {
        await writeFile(tunnelReloadFile, `${Date.now()}\n`, { mode: 0o600 }).catch(() => {});
      }
      if (
        body.relayEnabled !== undefined ||
        body.relayChannel !== undefined ||
        body.relayRecipient !== undefined ||
        body.relayEmailRecipient !== undefined ||
        body.relayImessageRecipient !== undefined
      ) {
        const current = await readRelaySettings();
        const nextChannel = body.relayChannel ?? current.channel;
        const legacyInput =
          body.relayRecipient !== undefined
            ? normalizeRelayRecipient(body.relayRecipient)
            : undefined;
        const nextEmailRecipient =
          body.relayEmailRecipient !== undefined
            ? normalizeRelayRecipient(body.relayEmailRecipient)
            : legacyInput !== undefined && nextChannel === 'email'
              ? legacyInput
              : current.emailRecipient;
        const nextImessageRecipient =
          body.relayImessageRecipient !== undefined
            ? normalizeImessageHandle(body.relayImessageRecipient)
            : legacyInput !== undefined && nextChannel === 'imessage'
              ? normalizeImessageHandle(legacyInput)
              : current.imessageRecipient;
        const nextRecipient =
          nextChannel === 'imessage'
            ? nextImessageRecipient
            : nextChannel === 'email'
              ? nextEmailRecipient
              : nextEmailRecipient || nextImessageRecipient;
        const next = {
          enabled: body.relayEnabled ?? current.enabled,
          channel: nextChannel,
          recipient: nextRecipient,
          emailRecipient: nextEmailRecipient,
          imessageRecipient: nextImessageRecipient,
        };
        await writeFile(relayFile, `${JSON.stringify(next, null, 2)}\n`, {
          mode: 0o600,
        });
        lastRelaySentByChannel.email = 0;
        lastRelaySentByChannel.imessage = 0;
      }
      return buildInfo();
    });
    app.post('/api/mcp/relay-test', async (request) => {
      const body = z
        .object({
          channel: z.enum(['email', 'imessage', 'both']).optional(),
          text: z.string().trim().min(1).max(500).optional(),
        })
        .strict()
        .parse(request.body ?? {});
      const relay = await readRelaySettings();
      const mode = body.channel ?? relay.channel;
      const targets = resolveRelayTargets({ ...relay, channel: mode });
      if (!targets.length) {
        return {
          ok: false,
          error: 'invalid_request',
          message: 'Configure an email address or iMessage recipient first.',
        };
      }
      const nowIso = new Date().toISOString();
      const results = await dispatchRelayTargets({
        targets,
        subject: '[Nod] Prueba de notificación',
        text:
          body.text ??
          `Origen: nod_app\nEvento: prueba\nHora: ${nowIso}\nMensaje: Prueba de notificación desde Nod.`,
        bypassCooldown: true,
      });
      const allOk = results.every((item) => item.ok);
      return {
        ok: allOk,
        results,
        info: await buildInfo(),
      };
    });
    app.post('/api/mcp/typing', async (request) => {
      const body = z
        .object({
          typing: z.boolean().optional(),
          ttlMs: z.number().int().min(200).max(120_000).optional(),
          window: z.enum(['nod_window', 'floating_hud']).optional(),
          hudOpen: z.boolean().optional(),
          hudFocused: z.boolean().optional(),
          hudMode: z.enum(['collapsed', 'preview', 'agents', 'chat']).optional(),
        })
        .strict()
        .parse(request.body ?? {});
      const userAttention = updateUserAttention(body);
      return {
        ok: true,
        lockedUntilMs: humanTypingUntilMs,
        user_typing: userAttention.user_typing,
        typing_window: userAttention.typing_window,
        userAttention,
      };
    });
    app.get('/api/mcp/tunnel-health', async () => {
      const info = await buildInfo();
      const controller = await readControllerState();
      const controllerConnected = controller.connected && Boolean(controller.activeId);
      const publicUrl = (info.publicUrl || info.tunnelUrl || '').trim().replace(/\/+$/, '');
      const isPrivateOrLocalUrl = (raw: string) => {
        try {
          const parsed = new URL(raw);
          if (parsed.protocol !== 'https:') return true;
          const h = parsed.hostname.toLowerCase();
          if (
            h === 'localhost' ||
            h === '::1' ||
            h === '[::1]' ||
            h === '0.0.0.0' ||
            h.endsWith('.local') ||
            /^127\./.test(h) ||
            /^10\./.test(h) ||
            /^169\.254\./.test(h) ||
            /^192\.168\./.test(h) ||
            /^172\.(1[6-9]|2\d|3[01])\./.test(h)
          )
            return true;
          return false;
        } catch {
          return true;
        }
      };
      if (!publicUrl || isPrivateOrLocalUrl(publicUrl)) {
        return {
          ok: true,
          localOk: true,
          publicUrl: '',
          publicOk: false,
          connected: controllerConnected,
          controllerConnected,
          mode: controllerConnected ? 'connected' : 'local_only',
          checkedAt: new Date(nowFn()).toISOString(),
        };
      }
      const started = nowFn();
      try {
        const res = await fetch(`${publicUrl}/health`, {
          redirect: 'error',
          signal: AbortSignal.timeout(4500),
        });
        const data = (await res.json().catch(() => ({}))) as { ok?: boolean };
        const publicOk = res.ok && data.ok === true;
        return {
          ok: true,
          localOk: true,
          publicUrl,
          publicOk,
          connected: publicOk || controllerConnected,
          controllerConnected,
          mode: publicOk || controllerConnected ? 'connected' : 'unreachable',
          latencyMs: Math.max(0, nowFn() - started),
          checkedAt: new Date(nowFn()).toISOString(),
        };
      } catch (error) {
        return {
          ok: true,
          localOk: true,
          publicUrl,
          publicOk: false,
          connected: controllerConnected,
          controllerConnected,
          mode: controllerConnected ? 'connected' : 'unreachable',
          latencyMs: Math.max(0, nowFn() - started),
          error: error instanceof Error ? error.message : 'Unreachable',
          checkedAt: new Date(nowFn()).toISOString(),
        };
      }
    });
    app.post('/api/mcp/reconnect-tunnel', async () => {
      await mkdir(rootDir, { recursive: true, mode: 0o700 });
      await writeFile(tunnelReloadFile, `${Date.now()}\n`, { mode: 0o600 }).catch(() => {});
      return { ok: true, reconnecting: true };
    });
    app.post('/api/mcp/rotate-token', async () => {
      const fresh = randomBytes(32).toString('base64url');
      await mkdir(dirname(tokenFile), { recursive: true, mode: 0o700 });
      await writeFile(tokenFile, `${fresh}\n`, { mode: 0o600 });
      return buildInfo();
    });
    app.get('/api/mcp/agent-tokens', async () => {
      const records = readAgentTokensSync(rootDir);
      return {
        ok: true,
        tokens: records.map((item) => ({
          agentId: item.agentId,
          agentName: item.agentName,
          tokenHint: item.current.length > 4 ? `••••${item.current.slice(-4)}` : '••••',
          rotatedAt: item.rotatedAt,
          hasPreviousGrace: Boolean(
            item.previous && item.previousExpiresAt && Date.parse(item.previousExpiresAt) > nowFn(),
          ),
          ...(item.previousExpiresAt ? { previousExpiresAt: item.previousExpiresAt } : {}),
        })),
      };
    });
    app.post('/api/mcp/agent-tokens/rotate', async (request) => {
      const body = z
        .object({
          agentId: z.string().trim().min(1).max(40),
          agentName: z.string().trim().min(1).max(60).optional(),
          graceMs: z
            .number()
            .int()
            .min(0)
            .max(24 * 60 * 60 * 1000)
            .optional(),
        })
        .strict()
        .parse(request.body ?? {});
      const { record } = await rotateAgentToken(rootDir, {
        agentId: body.agentId,
        agentName: body.agentName,
        graceMs: body.graceMs,
        nowMs: nowFn(),
      });
      return {
        ok: true,
        agentId: record.agentId,
        agentName: record.agentName,
        token: record.current,
        tokenHint: record.current.length > 4 ? `••••${record.current.slice(-4)}` : '••••',
        rotatedAt: record.rotatedAt,
        ...(record.previousExpiresAt ? { previousValidUntil: record.previousExpiresAt } : {}),
      };
    });
    app.get('/api/mcp/hud-status', async () => {
      const [thread, ctrl] = await Promise.all([activeThread(db, owner), readControllerState()]);
      const unackedMessages = await readUnackedMessages(thread.id);
      return {
        ok: true,
        version: serverVersion,
        commit: gitCommit,
        update: updateCache.info,
        listening: getListeningState(ctrl),
        unackedWarningMs,
        unackedMessages,
      };
    });
    app.get('/api/mcp/control-approvals', async () => ({
      ok: true,
      approvals: listControlApprovals(false),
    }));
    app.post('/api/mcp/control-approvals/:id', async (request, reply) => {
      const params = z.object({ id: z.uuid() }).safeParse(request.params);
      if (!params.success) {
        return reply
          .code(400)
          .send({ ok: false, error: 'invalid_request', message: 'Invalid approval id.' });
      }
      const body = z
        .object({
          approved: z.boolean(),
          comment: z.string().trim().min(1).max(2000).optional(),
        })
        .strict()
        .safeParse(request.body ?? {});
      if (!body.success) {
        return reply
          .code(400)
          .send({ ok: false, error: 'invalid_request', message: 'Provide approved: true|false.' });
      }
      try {
        const res = await resolveControlApproval(
          params.data.id,
          body.data.approved,
          body.data.comment,
        );
        return { ok: true, ...res };
      } catch (error) {
        return toStructuredError(error, 'Approval resolution failed.');
      }
    });

    // Health is intentionally minimal; details require authenticated status.
    const buildHealthPayload = async () => ({
      ok: true,
      service: 'nod-mcp',
      version: serverVersion,
    });

    app.get('/health', async () => buildHealthPayload());
    app.get('/api/instinct/health', async () => buildHealthPayload());

    function routeInput(request: FastifyRequest): Record<string, unknown> {
      const queryObj =
        request.query && typeof request.query === 'object'
          ? (request.query as Record<string, unknown>)
          : {};
      const bodyObj =
        request.body && typeof request.body === 'object' && !Array.isArray(request.body)
          ? (request.body as Record<string, unknown>)
          : {};
      return request.method === 'POST' ? { ...queryObj, ...bodyObj } : queryObj;
    }

    function resolveCallerName(request: FastifyRequest): {
      callerName: string;
      authenticatedAgentId?: string;
    } {
      const authAgent = getAuthenticatedAgent(request.raw);
      if (authAgent) {
        return { callerName: authAgent.agentName, authenticatedAgentId: authAgent.agentId };
      }
      const headerAgent =
        typeof request.headers['x-agent-name'] === 'string'
          ? request.headers['x-agent-name'].trim().slice(0, 60)
          : '';
      return { callerName: headerAgent };
    }

    function registerInstinctRoute(
      subpath: string,
      handler: (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>,
      options: {
        methods?: Array<'GET' | 'POST'>;
        log?: boolean;
        requireConnected?: boolean;
        mutating?: boolean;
        bodyLimit?: number;
      } = {},
    ) {
      const methods = options.methods ?? (options.mutating ? ['POST', 'GET'] : ['GET']);
      const wrapped = async (request: FastifyRequest, reply: FastifyReply) => {
        const started = Date.now();
        let result: unknown;
        const { callerName, authenticatedAgentId } = resolveCallerName(request);
        const inputObj = routeInput(request);
        const queryAgentId =
          typeof inputObj.agentId === 'string'
            ? inputObj.agentId
            : typeof inputObj.botId === 'string'
              ? inputObj.botId
              : undefined;
        const queryReplyToMessageId =
          typeof inputObj.replyToMessageId === 'string'
            ? inputObj.replyToMessageId
            : typeof inputObj.messageId === 'string'
              ? inputObj.messageId
              : undefined;
        const deprecated = Boolean(options.mutating && request.method === 'GET');
        if (deprecated) {
          reply.header('Deprecation', 'true');
        }
        let logMeta: Partial<
          Pick<
            RequestLogEntry,
            | 'event'
            | 'agentId'
            | 'replyToMessageId'
            | 'activeController'
            | 'caller'
            | 'result'
            | 'deprecated'
          >
        > = {
          ...(deprecated ? { deprecated: true } : {}),
          ...(queryAgentId ? { agentId: queryAgentId } : {}),
          ...(queryReplyToMessageId ? { replyToMessageId: queryReplyToMessageId } : {}),
          caller: callerName || 'Instinct',
        };
        void registerVerifiedAgent(callerName || 'Instinct').catch(() => {});
        const ctx: McpRequestContext = {
          channel: 'instinct',
          route: redactTokenText(request.url),
          method: request.method,
          callerName,
          authenticatedAgentId,
        };
        const ctrlBefore = await readControllerState();
        const access = evaluateControllerAccess('instinct', callerName, ctrlBefore);
        if (access.allowed) {
          touchControllerHeartbeat(ctrlBefore, callerName || 'Instinct');
        }
        if (options.requireConnected && !access.allowed) {
          result = {
            ok: false,
            error: 'controller_not_active',
            message: access.reason ?? 'Agent is not active in Nod HUD.',
            disconnected: access.disconnected,
            ...(access.activeName ? { activeAgent: access.activeName } : {}),
            activeController: {
              connected: access.connected,
              id: access.activeId,
              name: access.activeName,
            },
          };
          logMeta = {
            ...logMeta,
            event: 'controller_rejected',
            result: 'rejected',
            activeController: access.connected ? access.activeName : null,
          };
        } else {
          result = await requestContext.run(ctx, () => handler(request, reply));
          logMeta.activeController = ctrlBefore.connected ? ctrlBefore.activeName : null;
        }
        if (ctx.replyDeduplicated) {
          logMeta = {
            ...logMeta,
            event: 'reply_deduplicated',
            result: 'deduplicated',
            agentId: ctx.replyDeduplicated.agentId,
            replyToMessageId: ctx.replyDeduplicated.replyToMessageId,
            activeController: ctx.replyDeduplicated.activeController,
          };
        } else if (ctx.approvalCreated) {
          logMeta = {
            ...logMeta,
            event: 'approval_required',
            result: 'approval_required',
          };
        }
        if (queryReplyToMessageId && options.mutating && subpath !== '/reply') {
          const isObj = result !== null && typeof result === 'object' && !Buffer.isBuffer(result);
          const succeeded = isObj ? (result as { ok?: unknown }).ok !== false : false;
          if (succeeded) {
            setMessageStatus(queryReplyToMessageId, 'action_done');
          } else if (
            isObj &&
            (result as { error?: unknown }).error !== 'controller_not_active' &&
            (result as { error?: unknown }).error !== 'approval_required'
          ) {
            setMessageStatus(queryReplyToMessageId, 'failed', {
              error: String((result as { message?: unknown }).message ?? 'Action failed'),
            });
          }
        }
        if (options.log !== false) {
          const durationMs = Date.now() - started;
          const isObj = result !== null && typeof result === 'object' && !Buffer.isBuffer(result);
          const ok = isObj ? (result as { ok?: unknown }).ok !== false : reply.statusCode < 400;
          const summary = Buffer.isBuffer(result)
            ? `<binary ${result.length} bytes>`
            : isObj
              ? JSON.stringify(result)
              : String(result ?? '');
          recordRequestLog({
            method: request.method,
            route: request.url,
            statusCode: reply.statusCode,
            ok,
            durationMs,
            summary,
            ...logMeta,
          });
        }
        return result;
      };
      for (const method of methods) {
        if (method === 'POST') {
          app.post(
            `/api/instinct${subpath}`,
            options.bodyLimit ? { bodyLimit: options.bodyLimit } : {},
            wrapped,
          );
        } else {
          app.get(`/api/instinct${subpath}`, wrapped);
        }
      }
    }

    function registerInstinctGet(
      subpath: string,
      handler: (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>,
      options: { log?: boolean; requireConnected?: boolean; mutating?: boolean } = {},
    ) {
      registerInstinctRoute(subpath, handler, options);
    }

    registerInstinctGet(
      '/user-state',
      async () => ({
        ok: true,
        ...getUserAttentionState(),
      }),
      { log: false },
    );

    registerInstinctGet('/status', async () => {
      try {
        const [status, controller] = await Promise.all([
          handlers.getStatus(),
          readControllerState(),
        ]);
        return {
          ok: true,
          ready: true,
          version: status.version,
          commit: status.commit,
          update: status.update,
          instructionsVersion: status.instructionsVersion,
          instructionsAck: status.instructionsAck,
          listening: status.listening,
          unackedWarningMs: status.unackedWarningMs,
          unackedMessages: status.unackedMessages,
          llmReady: status.configuration.llmReady,
          provider: status.configuration.provider,
          model: status.configuration.model,
          activeAgent: {
            connected: controller.connected,
            ...controllerPresence(controller),
            id: controller.activeId,
            name: controller.activeName,
            source: controller.source,
            updatedAt: controller.updatedAt,
          },
          capabilities: {
            ...status.capabilities,
            directMacFiles: true,
          },
          user_typing: (status.userAttention ?? getUserAttentionState()).user_typing,
          typing_window: (status.userAttention ?? getUserAttentionState()).typing_window,
          userAttention: status.userAttention ?? getUserAttentionState(),
          workspaceState: status.capabilities.directWorkspace ? 'ready' : 'starting',
          threadId: status.threadId,
          activeTurns: status.activeTurns,
          pendingApprovals: status.pendingApprovals.map((item) => ({
            ...item,
            summary: summarizeApproval(item),
          })),
        };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : 'Status check failed.',
        };
      }
    });

    registerInstinctRoute(
      '/instructions-ack',
      async (request) => {
        const parsed = z
          .object({
            version: z.string().trim().min(1).max(32).optional(),
            note: z.string().trim().min(1).max(500).optional(),
          })
          .safeParse(routeInput(request));
        if (!parsed.success) {
          return {
            ok: false,
            error: 'invalid_request',
            message: 'Invalid instructions acknowledgement payload.',
          };
        }
        return handlers.ackInstructions(parsed.data);
      },
      { methods: ['POST', 'GET'], mutating: false },
    );

    registerInstinctGet('/controller', async (request) => {
      try {
        const parsed = z
          .object({
            op: z.enum(['status', 'identify']).default('status'),
            name: z.string().trim().min(1).max(60).optional(),
          })
          .safeParse(request.query);
        if (!parsed.success) return { ok: false, error: 'Invalid controller parameters.' };
        const state =
          parsed.data.op === 'identify'
            ? await identifyController(parsed.data.name ?? '')
            : await readControllerState();
        return {
          ok: true,
          connected: state.connected,
          ...controllerPresence(state),
          heartbeatAutoDisconnect,
          heartbeatTimeoutMs,
          activeId: state.activeId,
          activeName: state.activeName,
          source: state.source,
          updatedAt: state.updatedAt,
          ...(state.lastSeenAt ? { lastSeenAt: state.lastSeenAt } : {}),
          profiles: state.profiles.map((item) => ({
            id: item.id,
            name: item.name,
            channel: item.channel,
            hasRecipient: Boolean(item.recipient),
          })),
          history: state.history,
        };
      } catch (error) {
        return toStructuredError(error, 'Controller operation failed.');
      }
    });

    registerInstinctRoute(
      '/heartbeat',
      async () => {
        try {
          return await handlers.heartbeat();
        } catch (error) {
          return toStructuredError(error, 'Heartbeat failed.');
        }
      },
      { methods: ['POST', 'GET'], requireConnected: true },
    );

    const invalidInputMessage = (error: z.ZodError) =>
      error.issues.map((issue) => `${issue.path.join('.') || 'body'}: ${issue.message}`).join('; ');

    registerInstinctRoute(
      '/send',
      async (request) => {
        try {
          const parsed = z
            .object({
              text: z.string().trim().min(1).max(16_000),
              botId: z.uuid().optional(),
              replyToMessageId: z.uuid().optional(),
              wait: boolInput.default(true),
              timeoutMs: z.coerce.number().int().min(1000).max(60_000).default(60_000),
            })
            .safeParse(routeInput(request));
          if (!parsed.success)
            return {
              ok: false,
              error: 'invalid_request',
              message: invalidInputMessage(parsed.error),
            };
          const q = parsed.data;
          const result = await handlers.sendInstruction({
            text: q.text,
            botId: q.botId,
            replyToMessageId: q.replyToMessageId,
            wait: q.wait,
            timeoutMs: Math.min(q.timeoutMs, 60_000),
          });
          return {
            ok: true,
            threadId: result.threadId,
            turnId: result.turnId,
            status: instinctTurnStatus(result.status, result.pendingApprovals),
            reply: joinReplies(result.replies),
            replies: result.replies,
            pendingApprovals: result.pendingApprovals.map((item) => ({
              ...item,
              summary: summarizeApproval(item),
            })),
            ...(result.error ? { error: result.error } : {}),
          };
        } catch (error) {
          return toStructuredError(error, 'Instruction failed.');
        }
      },
      { requireConnected: true, mutating: true },
    );

    registerInstinctGet('/turn/:turnId', async (request) => {
      try {
        const params = z.object({ turnId: z.uuid() }).safeParse(request.params);
        if (!params.success)
          return { ok: false, error: 'invalid_request', message: 'Invalid turnId.' };
        const detail = await handlers.getTurn(params.data.turnId);
        if (!detail) return { ok: false, error: 'not_found', message: 'Turn not found.' };
        return {
          ok: true,
          turnId: detail.turn.id,
          status: instinctTurnStatus(detail.turn.status, detail.pendingApprovals),
          reply: joinReplies(detail.messages),
          replies: detail.messages,
          pendingApprovals: detail.pendingApprovals.map((item) => ({
            ...item,
            summary: summarizeApproval(item),
          })),
          ...(detail.turn.error ? { error: detail.turn.error } : {}),
        };
      } catch (error) {
        return toStructuredError(error, 'Could not read turn.');
      }
    });

    registerInstinctGet('/agents', async () => {
      try {
        const result = await handlers.listAgents();
        return { ok: true, ...result };
      } catch (error) {
        return toStructuredError(error, 'Could not list agents.');
      }
    });

    registerInstinctGet(
      '/messages',
      async (request) => {
        try {
          const parsed = z
            .object({
              limit: z.coerce.number().int().min(1).max(100).default(20),
              agentId: z.string().max(100).optional(),
              botId: z.uuid().optional(),
            })
            .safeParse(request.query);
          if (!parsed.success)
            return { ok: false, error: 'invalid_request', message: 'Invalid query parameters.' };
          const result = await handlers.getMessages(parsed.data);
          return {
            ok: true,
            source: 'nod_app',
            replyRoute:
              'POST /reply {"agentId":"<AGENT_ID>","text":"<REPLY>","replyToMessageId":"<ID>"}',
            ...result,
          };
        } catch (error) {
          return toStructuredError(error, 'Could not read messages.');
        }
      },
      { requireConnected: true },
    );

    registerInstinctRoute(
      '/message-status',
      async (request) => {
        const parsed = z
          .object({
            messageId: z.uuid(),
            status: z.enum(['received', 'claimed', 'answered', 'action_done', 'failed']),
            error: z.string().max(500).optional(),
          })
          .safeParse(routeInput(request));
        if (!parsed.success) {
          return {
            ok: false,
            error: 'invalid_request',
            message: 'Provide messageId (UUID) and valid status.',
          };
        }
        const ctrl = await readControllerState();
        setMessageStatus(parsed.data.messageId, parsed.data.status, {
          claimedBy: ctrl.activeName ?? undefined,
          error: parsed.data.error,
        });
        refresh();
        return {
          ok: true,
          messageId: parsed.data.messageId,
          ...getMessageStatus(parsed.data.messageId),
        };
      },
      { methods: ['POST'], requireConnected: true, mutating: true },
    );

    const handleDirectReply = async (request: FastifyRequest) => {
      try {
        const parsed = z
          .object({
            text: z.string().trim().min(1).max(32_000),
            agentId: z.string().max(100).optional(),
            botId: z.uuid().optional(),
            replyToMessageId: z.uuid().optional(),
          })
          .safeParse(routeInput(request));
        if (!parsed.success)
          return {
            ok: false,
            error: 'invalid_request',
            message: invalidInputMessage(parsed.error),
          };
        return await handlers.postReply(parsed.data);
      } catch (error) {
        return toStructuredError(error, 'Could not post reply.');
      }
    };

    registerInstinctRoute('/reply', handleDirectReply, { requireConnected: true, mutating: true });
    registerInstinctRoute('/messages/reply', handleDirectReply, {
      methods: ['POST'],
      requireConnected: true,
      mutating: true,
    });

    registerInstinctRoute(
      '/react',
      async (request) => {
        try {
          const parsed = z
            .object({
              messageId: z.uuid(),
              reaction: z.string().trim().min(1).max(64).nullable(),
            })
            .safeParse(routeInput(request));
          if (!parsed.success) {
            return {
              ok: false,
              error: 'invalid_request',
              message: 'Provide messageId (UUID) and one emoji reaction or null.',
            };
          }
          return await handlers.reactMessage(parsed.data);
        } catch (error) {
          return toStructuredError(error, 'Could not react to message.');
        }
      },
      { methods: ['POST'], requireConnected: true, mutating: true },
    );

    registerInstinctRoute(
      '/stream/start',
      async (request) => {
        try {
          const parsed = z
            .object({
              streamId: z.string().max(100).optional(),
              agentId: z.string().max(100).optional(),
              replyToMessageId: z.uuid().optional(),
            })
            .safeParse(routeInput(request));
          if (!parsed.success) {
            return {
              ok: false,
              error: 'invalid_request',
              message: 'Invalid stream start parameters.',
            };
          }
          return startExternalStream(parsed.data);
        } catch (error) {
          return toStructuredError(error, 'Could not start stream.');
        }
      },
      { methods: ['POST'], requireConnected: true, mutating: true },
    );

    registerInstinctRoute(
      '/stream/delta',
      async (request) => {
        try {
          const parsed = z
            .object({
              streamId: z.string().max(100).optional(),
              agentId: z.string().max(100).optional(),
              replyToMessageId: z.uuid().optional(),
              delta: z.string().min(1).max(16_000),
            })
            .safeParse(routeInput(request));
          if (!parsed.success) {
            return {
              ok: false,
              error: 'invalid_request',
              message: 'Provide a non-empty delta string.',
            };
          }
          return appendExternalStreamDelta(parsed.data);
        } catch (error) {
          return toStructuredError(error, 'Could not append stream delta.');
        }
      },
      { methods: ['POST'], requireConnected: true, mutating: true },
    );

    registerInstinctRoute(
      '/stream/done',
      async (request) => {
        try {
          const parsed = z
            .object({
              streamId: z.string().max(100).optional(),
              text: z.string().max(32_000).optional(),
              agentId: z.string().max(100).optional(),
              botId: z.uuid().optional(),
              replyToMessageId: z.uuid().optional(),
            })
            .safeParse(routeInput(request));
          if (!parsed.success) {
            return {
              ok: false,
              error: 'invalid_request',
              message: 'Invalid stream done parameters.',
            };
          }
          return await finishExternalStream(parsed.data);
        } catch (error) {
          return toStructuredError(error, 'Could not finalize stream.');
        }
      },
      { methods: ['POST'], requireConnected: true, mutating: true },
    );

    const handleReadAttachment = async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const params = z.object({ id: z.uuid() }).safeParse(request.params);
        if (!params.success) {
          return reply.code(400).send({
            ok: false,
            error: 'invalid_request',
            message: 'Invalid attachment id.',
          });
        }
        const query = z
          .object({
            format: z.enum(['raw', 'base64']).optional(),
            encoding: z.enum(['raw', 'base64']).optional(),
          })
          .safeParse(request.query ?? {});
        const wantBase64 =
          query.success && (query.data.format === 'base64' || query.data.encoding === 'base64');
        const row = await db.query<{ name: string; mime_type: string; storage_path: string }>(
          'SELECT name,mime_type,storage_path FROM artifacts WHERE id=$1 AND owner_id=$2 AND deleting_at IS NULL LIMIT 1',
          [params.data.id, owner],
        );
        const artifact = row.rows[0];
        let name = artifact?.name ?? 'attachment';
        let mimeType = artifact?.mime_type || 'application/octet-stream';
        let data = artifact
          ? await readFile(artifact.storage_path).catch(() => undefined)
          : undefined;
        if (!data) {
          const mirrored = await readdir(inboxAttachmentsDir).catch(() => []);
          const hit = mirrored.find((entry) => entry.startsWith(`${params.data.id}-`));
          if (hit) {
            data = await readFile(join(inboxAttachmentsDir, hit)).catch(() => undefined);
            if (!artifact) name = hit.slice(params.data.id.length + 1) || name;
          }
        }
        if (!data) {
          return reply.code(404).send({
            ok: false,
            error: 'not_found',
            message: 'Attachment not found.',
          });
        }
        if (wantBase64) {
          if (data.length > 15 * 1024 * 1024) {
            return reply.code(413).send({
              ok: false,
              error: 'file_too_large',
              message:
                'Attachment exceeds 15 MB base64 JSON limit; download raw bytes without format=base64.',
            });
          }
          const base64 = data.toString('base64');
          return {
            ok: true,
            id: params.data.id,
            name,
            mimeType,
            size: data.length,
            base64,
            dataUrl: `data:${mimeType};base64,${base64}`,
          };
        }
        const safeName = name.replace(/["\\\r\n]+/g, '_');
        reply
          .header('content-type', mimeType)
          .header('content-length', String(data.length))
          .header('content-disposition', `inline; filename="${safeName}"`)
          .header('cache-control', 'private, no-store');
        return reply.send(data);
      } catch (error) {
        return toStructuredError(error, 'Could not read attachment.');
      }
    };

    registerInstinctGet('/attachment/:id', handleReadAttachment);
    registerInstinctGet('/attachments/:id', handleReadAttachment);

    registerInstinctGet('/attachments', async (request) => {
      try {
        const parsed = z
          .object({
            limit: z.coerce.number().int().min(1).max(100).default(20),
            agentId: z.string().max(100).optional(),
          })
          .safeParse(request.query ?? {});
        const limit = parsed.success ? parsed.data.limit : 20;
        const result = await handlers.getMessages({
          limit: Math.min(100, limit * 2),
          ...(parsed.success && parsed.data.agentId ? { agentId: parsed.data.agentId } : {}),
        });
        const items = result.messages
          .flatMap((msg) =>
            (msg.attachments ?? []).map((att) => ({
              ...att,
              messageId: msg.id,
              role: msg.role,
              origin: msg.origin,
              createdAt: msg.createdAt,
            })),
          )
          .slice(-limit);
        return { ok: true, count: items.length, attachments: items };
      } catch (error) {
        return toStructuredError(error, 'Could not list attachments.');
      }
    });

    registerInstinctRoute(
      '/delete-message',
      async (request) => {
        try {
          const parsed = z.object({ id: z.uuid() }).safeParse(routeInput(request));
          if (!parsed.success)
            return {
              ok: false,
              error: 'invalid_request',
              message: 'Provide id (UUID) of message to delete.',
            };
          const updated = await db.query(
            'UPDATE messages SET hidden_at=clock_timestamp() WHERE id=$1 AND owner_id=$2 AND hidden_at IS NULL',
            [parsed.data.id, owner],
          );
          if (!updated.rowCount)
            return { ok: false, error: 'not_found', message: 'Message not found.' };
          refresh();
          return { ok: true, id: parsed.data.id };
        } catch (error) {
          return toStructuredError(error, 'Could not delete message.');
        }
      },
      { requireConnected: true, mutating: true },
    );

    registerInstinctRoute(
      '/clear',
      async () => {
        try {
          const thread = await activeThread(db, owner);
          const reset = await resetThread(thread.id);
          refresh();
          return { ok: true, threadId: reset.threadId };
        } catch (error) {
          return toStructuredError(error, 'Could not reset conversation.');
        }
      },
      { requireConnected: true, mutating: true },
    );

    registerInstinctGet('/approvals', async () => {
      try {
        const pendingApprovals = await handlers.listPendingApprovals();
        return {
          ok: true,
          pendingApprovals: pendingApprovals.map((item) => ({
            ...item,
            summary: summarizeApproval(item),
          })),
        };
      } catch (error) {
        return toStructuredError(error, 'Could not read approvals.');
      }
    });

    registerInstinctGet('/app-connections', async () => {
      try {
        const result = await defaultPool.query(
          `SELECT slug, account_email, account_active, revoked, created_at
             FROM app_connections WHERE owner_id=$1 ORDER BY created_at`,
          [owner],
        );
        return {
          ok: true,
          connections: result.rows.map((row: Record<string, unknown>) => ({
            slug: row.slug,
            account: row.account_email ?? null,
            active: row.account_active === true && row.revoked !== true,
          })),
        };
      } catch (error) {
        return toStructuredError(error, 'Could not read app connections.');
      }
    });

    registerInstinctGet('/channels', async () => {
      try {
        const result = await defaultPool.query(
          `SELECT provider, enabled FROM channel_settings WHERE owner_id=$1 ORDER BY provider`,
          [owner],
        );
        return { ok: true, channels: result.rows };
      } catch (error) {
        return toStructuredError(error, 'Could not read channels.');
      }
    });

    registerInstinctRoute(
      '/approval-request',
      async (request) => {
        const parsed = z
          .object({
            action: z.enum(['file_delete', 'file_overwrite', 'send_email', 'payment']),
            title: z.string().trim().min(1).max(200),
            detail: z.string().trim().min(1).max(2000),
            agentId: z.string().max(100).optional(),
            args: z.record(z.string(), z.unknown()).default({}),
          })
          .safeParse(routeInput(request));
        if (!parsed.success) {
          return {
            ok: false,
            error: 'invalid_request',
            message: 'Provide action, title, and detail for the approval request.',
          };
        }
        const approval = await createControlApproval({
          action: parsed.data.action,
          title: parsed.data.title,
          detail: parsed.data.detail,
          agentId: parsed.data.agentId,
          args: parsed.data.args,
        });
        return {
          ok: false,
          error: 'approval_required',
          message: `Approval required for ${parsed.data.action}: ${parsed.data.title}`,
          approvalId: approval.id,
          approval: {
            id: approval.id,
            action: approval.action,
            title: approval.title,
            detail: approval.detail,
            args: approval.args,
            status: approval.status,
            createdAt: approval.createdAt,
          },
        };
      },
      { methods: ['POST'], requireConnected: true, mutating: true },
    );

    registerInstinctRoute(
      '/approve',
      async (request) => {
        try {
          const parsed = z
            .object({
              id: z.uuid().optional(),
              approvalId: z.uuid().optional(),
              decision: z.string().trim().min(1).max(32).optional(),
              approved: boolInput.optional(),
              comment: z.string().trim().min(1).max(2000).optional(),
            })
            .safeParse(routeInput(request));
          if (!parsed.success)
            return {
              ok: false,
              error: 'invalid_request',
              message: 'Provide id (UUID) and decision=allow or decision=deny.',
            };
          const approvalId = parsed.data.id ?? parsed.data.approvalId;
          if (!approvalId)
            return { ok: false, error: 'invalid_request', message: 'Missing approval id.' };
          let approved: boolean;
          if (typeof parsed.data.approved === 'boolean') {
            approved = parsed.data.approved;
          } else {
            const rawDecision = (parsed.data.decision ?? '').toLowerCase();
            const allowValues = new Set(['allow', 'approve', 'approved', 'yes', 'true']);
            const denyValues = new Set([
              'deny',
              'decline',
              'declined',
              'reject',
              'cancel',
              'no',
              'false',
            ]);
            if (!allowValues.has(rawDecision) && !denyValues.has(rawDecision))
              return {
                ok: false,
                error: 'invalid_request',
                message: 'Use decision=allow or decision=deny.',
              };
            approved = allowValues.has(rawDecision);
          }
          if (controlApprovals.has(approvalId)) {
            if (approved) {
              return {
                ok: false,
                error: 'owner_approval_required',
                message:
                  'Control approvals must be confirmed by the human owner inside Nod UI (/api/mcp/control-approvals/:id).',
              };
            }
            const res = await resolveControlApproval(approvalId, false, parsed.data.comment);
            return { ok: true, ...res };
          }
          const result = await handlers.respondApproval({
            approvalId,
            approved,
            comment: parsed.data.comment,
          });
          return { ok: true, ...result };
        } catch (error) {
          return toStructuredError(error, 'Approval failed.');
        }
      },
      { requireConnected: true, mutating: true },
    );

    registerInstinctRoute(
      '/stop',
      async (request) => {
        try {
          const parsed = z
            .object({
              turnId: z.uuid().optional(),
              botId: z.uuid().optional(),
              all: boolInput.optional(),
            })
            .safeParse(routeInput(request));
          if (!parsed.success)
            return { ok: false, error: 'invalid_request', message: 'Invalid stop parameters.' };
          const result = await handlers.stopExecution({
            botId: parsed.data.botId,
            all: parsed.data.all ?? true,
          });
          return { ok: result.ok, ...(parsed.data.turnId ? { turnId: parsed.data.turnId } : {}) };
        } catch (error) {
          return toStructuredError(error, 'Stop failed.');
        }
      },
      { requireConnected: true, mutating: true },
    );

    registerInstinctRoute('/skills', async () => {
      try {
        return await handlers.listSkills();
      } catch (error) {
        return toStructuredError(error, 'Could not list skills.');
      }
    });

    registerInstinctRoute('/skill', async (request) => {
      try {
        const parsed = z
          .object({ name: z.string().trim().min(1).max(80) })
          .safeParse(routeInput(request));
        if (!parsed.success) {
          return {
            ok: false,
            error: 'invalid_request',
            message: 'Provide a skill name, e.g. ?name=macos-navigation.',
          };
        }
        return await handlers.getSkill({ name: parsed.data.name });
      } catch (error) {
        return toStructuredError(error, 'Could not read skill.');
      }
    });

    registerInstinctRoute(
      '/open-native-browser',
      async (request) => {
        try {
          const parsed = z
            .object({ url: z.string().trim().min(1).max(4000) })
            .safeParse(routeInput(request));
          if (!parsed.success)
            return {
              ok: false,
              error: 'invalid_request',
              message: 'Provide a valid http or https url.',
            };
          return await handlers.openNativeBrowser(parsed.data);
        } catch (error) {
          return toStructuredError(error, 'Could not open native browser.');
        }
      },
      { requireConnected: true, mutating: true },
    );

    registerInstinctRoute(
      '/computer',
      async (request) => {
        try {
          const parsed = z
            .object({
              op: z.enum([
                'permissions',
                'apps',
                'windows',
                'open',
                'activate',
                'snapshot',
                'find',
                'screenshot',
                'press',
                'click',
                'move',
                'hover',
                'scroll',
                'focus',
                'select',
                'set_value',
                'type',
                'key',
                'sleep',
                'waitUntil',
                'wait_until',
                'batch',
                'open_native_browser',
              ]),
              url: z.string().max(4000).optional(),
              app: z.string().max(255).optional(),
              bundle: z.string().max(255).optional(),
              pid: z.coerce.number().int().positive().optional(),
              window: z.string().max(200).optional(),
              ref: z.string().max(80).optional(),
              role: z.string().max(40).optional(),
              text: z.string().max(100_000).optional(),
              option: z.string().max(200).optional(),
              keys: z.string().max(40).optional(),
              x: z.coerce.number().min(0).max(20_000).optional(),
              y: z.coerce.number().min(0).max(20_000).optional(),
              path: z.string().max(4000).optional(),
              durationMs: z.coerce.number().int().min(0).max(15_000).optional(),
              steps: z.coerce.number().int().min(1).max(200).optional(),
              clicks: z.coerce.number().int().min(1).max(3).optional(),
              button: z.enum(['left', 'right']).optional(),
              direction: z.enum(['up', 'down', 'left', 'right']).optional(),
              amount: z.coerce.number().int().min(1).max(100).optional(),
              menu: boolInput.optional(),
              inline: boolInput.optional(),
              async: boolInput.optional(),
              waitMs: z.coerce.number().int().min(500).max(60_000).optional(),
              stableId: z.string().max(80).optional(),
              label: z.string().max(200).optional(),
              contains: z.string().max(200).optional(),
              condition: z.enum(['appear', 'disappear', 'change']).optional(),
              timeoutMs: z.coerce.number().int().min(100).max(60_000).optional(),
              pollMs: z.coerce.number().int().min(50).max(2000).optional(),
              includeSnapshot: boolInput.optional(),
              includeBounds: boolInput.optional(),
              fullScreen: boolInput.optional(),
              waitAfterMs: z.coerce.number().int().min(0).max(5000).optional(),
              stopOnError: boolInput.optional(),
              ops: z.array(computerStepSchema).max(25).optional(),
            })
            .safeParse(routeInput(request));
          if (!parsed.success)
            return {
              ok: false,
              error: 'invalid_request',
              message: 'Invalid computer action parameters.',
            };
          const { inline, async: forceAsync, waitMs, ...actionInput } = parsed.data;
          return runWithJob(
            '/computer',
            async () => {
              const result = await handlers.computerAction(actionInput);
              if (result.imageBase64) {
                const capture = await saveCapture(result.imageBase64);
                return {
                  ok: true,
                  ...result.data,
                  ...capture,
                  ...(inline ? { imageBase64: result.imageBase64 } : {}),
                };
              }
              return { ok: true, ...result.data };
            },
            { forceAsync, waitMs },
          );
        } catch (error) {
          return toStructuredError(error, 'Computer action failed.');
        }
      },
      { requireConnected: true, mutating: true },
    );

    registerInstinctRoute(
      '/browser',
      async (request) => {
        try {
          const parsed = z
            .object({
              action: z.enum([
                'open',
                'snapshot',
                'click',
                'fill',
                'type',
                'press',
                'scroll',
                'select',
                'check',
                'uncheck',
                'hover',
                'back',
                'forward',
                'reload',
                'tab_list',
                'tab_switch',
                'evaluate',
                'wait',
                'screenshot',
                'open_native_browser',
              ]),
              url: z.string().max(4000).optional(),
              selector: z.string().max(500).optional(),
              ref: z.string().max(500).optional(),
              text: z.string().max(50_000).optional(),
              value: z.string().max(50_000).optional(),
              key: z.string().max(100).optional(),
              script: z.string().max(50_000).optional(),
              tabId: z.string().max(100).optional(),
              direction: z.enum(['up', 'down']).optional(),
              amount: z.coerce.number().int().min(1).max(10_000).optional(),
              waitMs: z.coerce.number().int().min(1).max(60_000).optional(),
              x: z.coerce.number().min(0).max(1).optional(),
              y: z.coerce.number().min(0).max(1).optional(),
              offset: z.coerce.number().int().min(0).optional(),
              load: z.enum(['load', 'domcontentloaded', 'networkidle']).optional(),
              inline: boolInput.optional(),
              async: boolInput.optional(),
            })
            .safeParse(routeInput(request));
          if (!parsed.success)
            return {
              ok: false,
              error: 'invalid_request',
              message: 'Invalid browser action parameters.',
            };
          const { inline, async: forceAsync, ...browserInput } = parsed.data;
          return runWithJob(
            '/browser',
            async () => {
              const result = await handlers.browserAction(browserInput);
              if (result.imageBase64) {
                const capture = await saveCapture(result.imageBase64);
                const { imageBase64, ...rest } = result;
                return {
                  ok: true,
                  ...rest,
                  ...capture,
                  ...(inline ? { imageBase64 } : {}),
                };
              }
              return { ok: true, ...result };
            },
            { forceAsync, waitMs: 15_000 },
          );
        } catch (error) {
          return toStructuredError(error, 'Browser action failed.');
        }
      },
      { requireConnected: true, mutating: true },
    );

    registerInstinctRoute(
      '/file',
      async (request) => {
        try {
          const parsed = z
            .object({
              op: z.enum(['write', 'mkdir', 'list', 'read', 'delete']).optional(),
              path: z.string().trim().min(1).max(500),
              text: z.string().max(1_000_000).optional(),
              b64: z.string().max(7_000_000).optional(),
              append: boolInput.optional(),
              encoding: z.enum(['utf8', 'base64']).optional(),
            })
            .safeParse(routeInput(request));
          if (!parsed.success)
            return {
              ok: false,
              error: 'invalid_request',
              message:
                'Provide path (e.g. Desktop/instinct/logo.png) and op=mkdir|list|read|delete or text/b64.',
            };
          const q = parsed.data;
          const op = q.op ?? (q.b64 !== undefined || q.text !== undefined ? 'write' : 'read');
          const result = await handlers.localFile({
            op,
            path: q.path,
            text: q.text,
            b64: q.b64,
            append: q.append,
            encoding: q.encoding,
          });
          return { ok: true, ...result };
        } catch (error) {
          return toStructuredError(error, 'File operation failed.');
        }
      },
      { requireConnected: true, mutating: true, bodyLimit: 8 * 1024 * 1024 },
    );

    registerInstinctRoute(
      '/upload/start',
      async (request) => {
        try {
          const parsed = z
            .object({
              path: z.string().trim().min(1).max(500),
              totalSize: z.coerce.number().int().min(0),
            })
            .safeParse(routeInput(request));
          if (!parsed.success) {
            return {
              ok: false,
              error: 'invalid_request',
              message: 'Provide path and non-negative integer totalSize.',
            };
          }
          const maxTotalBytes = 100 * 1024 * 1024;
          if (parsed.data.totalSize > maxTotalBytes) {
            return {
              ok: false,
              error: 'file_too_large',
              message: 'Upload totalSize exceeds 100 MB limit.',
            };
          }
          const cutoffMs = nowFn() - 30 * 60 * 1000;
          for (const [oldId, oldSession] of uploadSessions.entries()) {
            if (oldSession.createdAtMs < cutoffMs) {
              uploadSessions.delete(oldId);
              await rm(oldSession.dirPath, { recursive: true, force: true }).catch(() => {});
            }
          }
          if (uploadSessions.size >= 10) {
            return {
              ok: false,
              error: 'too_many_uploads',
              message: 'Too many concurrent upload sessions. Finish or wait for existing uploads.',
            };
          }
          const homeDir = dependencies.localFilesHome ?? homedir();
          const target = await resolveSafeLocalPath(homeDir, parsed.data.path);
          const sessionId = randomUUID();
          const dirPath = join(uploadsDir, sessionId);
          await mkdir(dirPath, { recursive: true, mode: 0o700 });
          uploadSessions.set(sessionId, {
            sessionId,
            path: target.normalized,
            absolutePath: target.absolute,
            dirPath,
            totalSize: parsed.data.totalSize,
            receivedChunks: new Map(),
            createdAtMs: nowFn(),
          });
          return {
            ok: true,
            sessionId,
            path: target.normalized,
            totalSize: parsed.data.totalSize,
            maxChunkBytes: 2 * 1024 * 1024,
          };
        } catch (error) {
          return toStructuredError(error, 'Could not start upload session.');
        }
      },
      { methods: ['POST'], requireConnected: true, mutating: true },
    );

    registerInstinctRoute(
      '/upload/chunk',
      async (request) => {
        try {
          const parsed = z
            .object({
              sessionId: z.uuid(),
              index: z.coerce.number().int().min(0).max(10_000),
              b64: z.string().min(1),
            })
            .safeParse(routeInput(request));
          if (!parsed.success) {
            return {
              ok: false,
              error: 'invalid_request',
              message: 'Provide sessionId (UUID), integer index >= 0, and b64 payload.',
            };
          }
          const session = uploadSessions.get(parsed.data.sessionId);
          if (!session) {
            return { ok: false, error: 'not_found', message: 'Upload session not found.' };
          }
          const bytes = decodeBase64Payload(parsed.data.b64);
          const maxChunkBytes = 2 * 1024 * 1024;
          if (bytes.length > maxChunkBytes) {
            return {
              ok: false,
              error: 'file_too_large',
              message: 'Chunk exceeds 2 MB limit.',
            };
          }
          let existingOtherBytes = 0;
          for (const [idx, len] of session.receivedChunks.entries()) {
            if (idx !== parsed.data.index) existingOtherBytes += len;
          }
          if (existingOtherBytes + bytes.length > session.totalSize) {
            return {
              ok: false,
              error: 'file_too_large',
              message: 'Uploaded chunks exceed declared totalSize.',
            };
          }
          const chunkPath = join(
            session.dirPath,
            `chunk-${String(parsed.data.index).padStart(6, '0')}.bin`,
          );
          await writeFile(chunkPath, bytes, { mode: 0o600 });
          session.receivedChunks.set(parsed.data.index, bytes.length);
          return {
            ok: true,
            sessionId: session.sessionId,
            index: parsed.data.index,
            bytes: bytes.length,
            receivedChunks: session.receivedChunks.size,
          };
        } catch (error) {
          return toStructuredError(error, 'Could not write upload chunk.');
        }
      },
      { methods: ['POST'], requireConnected: true, mutating: true, bodyLimit: 4 * 1024 * 1024 },
    );

    registerInstinctRoute(
      '/upload/finish',
      async (request) => {
        try {
          const parsed = z.object({ sessionId: z.uuid() }).safeParse(routeInput(request));
          if (!parsed.success) {
            return {
              ok: false,
              error: 'invalid_request',
              message: 'Provide sessionId (UUID).',
            };
          }
          const session = uploadSessions.get(parsed.data.sessionId);
          if (!session) {
            return { ok: false, error: 'not_found', message: 'Upload session not found.' };
          }
          const indices = [...session.receivedChunks.keys()].sort((a, b) => a - b);
          if (session.totalSize > 0 && indices.length === 0) {
            return {
              ok: false,
              error: 'invalid_request',
              message: 'No chunks uploaded for this session.',
            };
          }
          for (let i = 0; i < indices.length; i++) {
            if (indices[i] !== i) {
              return {
                ok: false,
                error: 'invalid_request',
                message: `Missing chunk at index ${i}.`,
              };
            }
          }
          const buffers: Buffer[] = [];
          let assembledBytes = 0;
          for (const idx of indices) {
            const chunkPath = join(session.dirPath, `chunk-${String(idx).padStart(6, '0')}.bin`);
            const buf = await readFile(chunkPath);
            buffers.push(buf);
            assembledBytes += buf.length;
          }
          if (assembledBytes !== session.totalSize) {
            return {
              ok: false,
              error: 'invalid_request',
              message: `Assembled size (${assembledBytes} bytes) does not match expected totalSize (${session.totalSize} bytes).`,
            };
          }
          const assembled = Buffer.concat(buffers, assembledBytes);
          const homeDir = dependencies.localFilesHome ?? homedir();
          const finalizeWrite = async () => {
            const verified = await resolveSafeLocalPath(homeDir, session.path);
            await mkdir(dirname(verified.absolute), { recursive: true });
            const tempTarget = `${verified.absolute}.nod-upload-${randomUUID()}`;
            await writeFile(tempTarget, assembled);
            await movePath(tempTarget, verified.absolute);
            uploadSessions.delete(session.sessionId);
            await rm(session.dirPath, { recursive: true, force: true }).catch(() => {});
            return {
              ok: true,
              sessionId: session.sessionId,
              path: verified.normalized,
              bytes: assembledBytes,
              chunks: indices.length,
            };
          };
          if (requireControlApprovals) {
            const exists = await stat(session.absolutePath)
              .then(() => true)
              .catch(() => false);
            if (exists) {
              const approval = await createControlApproval({
                action: 'file_overwrite',
                title: `Sobrescribir ${session.path}`,
                detail: `Se solicitó sobrescribir ${session.path} (${assembledBytes} bytes) vía subida por chunks.`,
                args: { path: session.path, bytes: assembledBytes },
                execute: finalizeWrite,
              });
              return {
                ok: false,
                error: 'approval_required',
                message: `Approval required to overwrite existing file ${session.path}.`,
                approvalId: approval.id,
                approval: {
                  id: approval.id,
                  action: approval.action,
                  title: approval.title,
                  detail: approval.detail,
                  args: approval.args,
                  status: approval.status,
                  createdAt: approval.createdAt,
                },
              };
            }
          }
          return await finalizeWrite();
        } catch (error) {
          return toStructuredError(error, 'Could not finish upload.');
        }
      },
      { methods: ['POST'], requireConnected: true, mutating: true },
    );

    registerInstinctRoute(
      '/exec',
      async (request) => {
        try {
          const parsed = z
            .object({
              cmd: z.string().min(1).max(20_000),
              async: boolInput.optional(),
              waitMs: z.coerce.number().int().min(500).max(60_000).optional(),
              stableId: z.string().max(80).optional(),
              label: z.string().max(200).optional(),
              contains: z.string().max(200).optional(),
              condition: z.enum(['appear', 'disappear', 'change']).optional(),
              timeoutMs: z.coerce.number().int().min(100).max(60_000).optional(),
              pollMs: z.coerce.number().int().min(50).max(2000).optional(),
              includeSnapshot: boolInput.optional(),
              includeBounds: boolInput.optional(),
              fullScreen: boolInput.optional(),
              waitAfterMs: z.coerce.number().int().min(0).max(5000).optional(),
              stopOnError: boolInput.optional(),
              ops: z.array(computerStepSchema).max(25).optional(),
            })
            .safeParse(routeInput(request));
          if (!parsed.success)
            return {
              ok: false,
              error: 'invalid_request',
              message:
                'Provide cmd. Whitelisted file commands run directly; anything else needs owner approval.',
            };
          const q = parsed.data;
          const homeDir = dependencies.localFilesHome ?? homedir();
          const trimmedCmd = q.cmd.trim();
          let cmdTokens: string[] = [];
          let cmdVerb = '';
          let restrictedSafe = true;
          try {
            cmdTokens = tokenizeSafeCommand(trimmedCmd);
            cmdVerb = cmdTokens[0] ?? '';
            if (!['mkdir', 'mv', 'cp', 'rm', 'ls'].includes(cmdVerb)) restrictedSafe = false;
          } catch {
            restrictedSafe = false;
          }
          if (requireControlApprovals && cmdVerb === 'rm') {
            const approval = await createControlApproval({
              action: 'file_delete',
              title: `Ejecutar ${trimmedCmd}`,
              detail: `Se solicitó ejecutar comando de borrado: ${trimmedCmd}`,
              args: { cmd: trimmedCmd },
              execute: async () => {
                const res = await runRestrictedMacExec(homeDir, q.cmd);
                return { ok: true, ...res };
              },
            });
            return {
              ok: false,
              error: 'approval_required',
              message: `Approval required before running "${trimmedCmd}".`,
              approvalId: approval.id,
              approval: {
                id: approval.id,
                action: approval.action,
                title: approval.title,
                detail: approval.detail,
                args: approval.args,
                status: approval.status,
                createdAt: approval.createdAt,
              },
            };
          }
          if (requireControlApprovals && (cmdVerb === 'mv' || cmdVerb === 'cp')) {
            const rawPaths: string[] = [];
            for (const token of cmdTokens.slice(1)) {
              if (!(token.startsWith('-') && token.length > 1 && rawPaths.length === 0)) {
                rawPaths.push(token);
              }
            }
            if (rawPaths.length === 2) {
              const srcRes = await resolveSafeLocalPath(
                homeDir,
                stripHomePrefix(homeDir, rawPaths[0]!),
                deleteAllowedLocalRoots,
              );
              const dstRes = await resolveSafeLocalPath(
                homeDir,
                stripHomePrefix(homeDir, rawPaths[1]!),
                deleteAllowedLocalRoots,
              );
              const dstStat = await stat(dstRes.absolute).catch(() => undefined);
              const finalDstPath = dstStat?.isDirectory()
                ? join(dstRes.absolute, srcRes.segments[srcRes.segments.length - 1]!)
                : dstRes.absolute;
              const willOverwrite = await lstat(finalDstPath)
                .then(() => true)
                .catch(() => false);
              if (willOverwrite) {
                const approval = await createControlApproval({
                  action: 'file_overwrite',
                  title: `Sobrescribir destino con ${trimmedCmd}`,
                  detail: `Se solicitó ejecutar ${trimmedCmd} sobre un destino existente.`,
                  args: { cmd: trimmedCmd },
                  execute: async () => {
                    const res = await runRestrictedMacExec(homeDir, q.cmd);
                    return { ok: true, ...res };
                  },
                });
                return {
                  ok: false,
                  error: 'approval_required',
                  message: `Approval required before overwriting destination with "${trimmedCmd}".`,
                  approvalId: approval.id,
                  approval: {
                    id: approval.id,
                    action: approval.action,
                    title: approval.title,
                    detail: approval.detail,
                    args: approval.args,
                    status: approval.status,
                    createdAt: approval.createdAt,
                  },
                };
              }
            }
          }
          if (!restrictedSafe && instinctShellAllowed(homeDir)) {
            const direct = await runOwnerApprovedShell(homeDir, trimmedCmd);
            try {
              await appendFile(
                join(homeDir, 'Documents', 'instinct-shell.log'),
                `${new Date().toISOString()}\t${trimmedCmd}\n`,
              );
            } catch {}
            return { ok: true, ...direct };
          }
          if (!restrictedSafe) {
            if (!requireControlApprovals)
              return {
                ok: false,
                error: 'restricted',
                message:
                  'This command needs owner approval, but control approvals are disabled on this node.',
              };
            const shellApproval = await createControlApproval({
              action: 'shell_command',
              title: `Ejecutar comando: ${trimmedCmd.slice(0, 120)}`,
              detail: `Comando fuera de la lista blanca. Se ejecutara con /bin/sh en ${homeDir}: ${trimmedCmd}`,
              args: { cmd: trimmedCmd },
              execute: async () => {
                const res = await runOwnerApprovedShell(homeDir, q.cmd);
                return { ok: true, ...res };
              },
            });
            return {
              ok: false,
              error: 'approval_required',
              message: `Approval required before running "${trimmedCmd}".`,
              approvalId: shellApproval.id,
              approval: {
                id: shellApproval.id,
                action: shellApproval.action,
                title: shellApproval.title,
                detail: shellApproval.detail,
                args: shellApproval.args,
                status: shellApproval.status,
                createdAt: shellApproval.createdAt,
              },
            };
          }
          return runWithJob(
            '/exec',
            async () => {
              const result = await runRestrictedMacExec(homeDir, q.cmd);
              return { ok: true, ...result };
            },
            { forceAsync: q.async, waitMs: q.waitMs ?? 15_000 },
          );
        } catch (error) {
          return toStructuredError(error, 'Restricted file command failed.');
        }
      },
      { requireConnected: true, mutating: true },
    );

    registerInstinctGet(
      '/capture/:id',
      async (request, reply) => {
        try {
          const rawId = String((request.params as { id?: string }).id ?? '').replace(/\.png$/i, '');
          const parsed = z.uuid().safeParse(rawId);
          if (!parsed.success)
            return { ok: false, error: 'invalid_request', message: 'Invalid capture id.' };
          const filePath = join(capturesDir, `${parsed.data}.png`);
          const data = await readFile(filePath);
          reply.header('content-type', 'image/png');
          return reply.send(data);
        } catch {
          return { ok: false, error: 'not_found', message: 'Capture not found.' };
        }
      },
      { requireConnected: true },
    );

    registerInstinctGet('/next', async (request, reply) => {
      reply.type('application/json; charset=utf-8');
      try {
        const parsed = z
          .object({
            timeout: z.coerce.number().min(0.1).max(60).default(20),
            after: z.uuid().optional(),
            afterSeq: z.coerce.number().int().min(0).optional(),
            agentId: z.string().max(100).optional(),
            botId: z.uuid().optional(),
          })
          .safeParse(request.query);
        if (!parsed.success)
          return {
            ok: false,
            error: 'invalid_request',
            message: 'Invalid /next query parameters.',
          };
        const q = parsed.data;
        const effectiveTimeoutSec = Math.min(q.timeout, 25);
        const { callerName } = resolveCallerName(request);
        const targetAgentId = q.agentId ?? q.botId ?? defaultAgentId;
        const readSnapshot = async () => {
          const [result, ctrl] = await Promise.all([
            handlers.getMessages({
              limit: 100,
              agentId: targetAgentId,
            }),
            readControllerState(),
          ]);
          return {
            threadId: result.threadId,
            users: result.messages.filter((item) => item.role === 'user'),
            ctrl,
            activeController: {
              connected: ctrl.connected,
              id: ctrl.activeId,
              name: ctrl.activeName,
            },
          };
        };
        const initial = await readSnapshot();
        const initialAccess = evaluateControllerAccess('instinct', callerName, initial.ctrl);
        if (!initialAccess.allowed) {
          return {
            ok: true,
            timeout: true,
            activeController: initial.activeController,
          };
        }
        touchControllerHeartbeat(initial.ctrl, callerName || 'Instinct');
        const startEpoch = controllerEpoch;
        const startControllerId = initial.ctrl.activeId ?? 'default';
        const startControllerName = initial.ctrl.activeName ?? 'default';
        let baselineId = q.after;
        const afterSeq = q.afterSeq;
        if (afterSeq !== undefined || baselineId) {
          const claimed = claimNextUnclaimedUserMessage(
            initial.users,
            { baselineId, afterSeq },
            startControllerId,
            startControllerName,
            startEpoch,
          );
          if (claimed) {
            return {
              ok: true,
              source: 'nod_app',
              agentId: claimed.agentId,
              agentName: claimed.agentName,
              lastSeq: claimed.seq,
              replyRoute: `POST /reply {"agentId":"${claimed.agentId}","replyToMessageId":"${claimed.id}","text":"<REPLY>"}`,
              timeout: false,
              threadId: claimed.threadId,
              message: claimed,
            };
          }
        } else {
          baselineId = initial.users[initial.users.length - 1]?.id;
        }
        const deadline = Date.now() + Math.round(effectiveTimeoutSec * 1000);
        activeLongPolls += 1;
        lastPollAt = new Date(nowFn()).toISOString();
        return await new Promise<Record<string, unknown>>((resolveNext) => {
          let settled = false;
          let checking = false;
          const finish = (payload: Record<string, unknown>) => {
            if (settled) return;
            settled = true;
            activeLongPolls = Math.max(0, activeLongPolls - 1);
            lastPollAt = new Date(nowFn()).toISOString();
            clearTimeout(timeoutTimer);
            clearInterval(pollTimer);
            events.off('event', onEvent);
            controllerEvents.off('change', onControllerChange);
            reply.raw.off('close', onClose);
            resolveNext(payload);
          };
          const onControllerChange = (nextCtrl: ControllerState) => {
            finish({
              ok: true,
              timeout: true,
              activeController: {
                connected: nextCtrl.connected,
                id: nextCtrl.activeId,
                name: nextCtrl.activeName,
              },
            });
          };
          const check = async () => {
            if (settled || checking) return;
            checking = true;
            try {
              const latest = await readSnapshot();
              const access = evaluateControllerAccess('instinct', callerName, latest.ctrl);
              if (controllerEpoch !== startEpoch || !access.allowed) {
                finish({
                  ok: true,
                  timeout: true,
                  activeController: latest.activeController,
                });
                return;
              }
              if (latest.users.length > 0) {
                const candidate = claimNextUnclaimedUserMessage(
                  latest.users,
                  { baselineId, afterSeq },
                  startControllerId,
                  startControllerName,
                  startEpoch,
                );
                if (candidate) {
                  finish({
                    ok: true,
                    source: 'nod_app',
                    agentId: candidate.agentId,
                    agentName: candidate.agentName,
                    lastSeq: candidate.seq,
                    replyRoute: `POST /reply {"agentId":"${candidate.agentId}","replyToMessageId":"${candidate.id}","text":"<REPLY>"}`,
                    timeout: false,
                    threadId: candidate.threadId,
                    message: candidate,
                  });
                  return;
                }
              }
            } catch {
            } finally {
              checking = false;
            }
            if (Date.now() >= deadline) finish({ ok: true, timeout: true });
          };
          const onEvent = () => {
            void check();
          };
          const onClose = () => {
            finish({ ok: true, timeout: true });
          };
          const timeoutTimer = setTimeout(
            () => finish({ ok: true, timeout: true }),
            Math.max(50, deadline - Date.now()),
          );
          const pollTimer = setInterval(() => void check(), 350);
          events.on('event', onEvent);
          controllerEvents.on('change', onControllerChange);
          reply.raw.once('close', onClose);
        });
      } catch (error) {
        return toStructuredError(error, 'Long poll failed.');
      }
    });

    registerInstinctGet(
      '/job/:jobId',
      async (request) => {
        const parsed = z.object({ jobId: z.uuid() }).safeParse(request.params);
        if (!parsed.success)
          return { ok: false, error: 'invalid_request', message: 'Invalid jobId.' };
        const job = asyncJobs.get(parsed.data.jobId);
        if (!job) return { ok: false, error: 'not_found', message: 'Job not found.' };
        return {
          ok: true,
          jobId: job.id,
          route: job.route,
          status: job.status,
          startedAt: job.startedAt,
          ...(job.finishedAt ? { finishedAt: job.finishedAt } : {}),
          ...(job.durationMs !== undefined ? { durationMs: job.durationMs } : {}),
          ...(job.result ? { result: job.result } : {}),
          ...(job.error ? { error: job.error } : {}),
        };
      },
      { requireConnected: true },
    );

    registerInstinctGet(
      '/log',
      async (request, reply) => {
        const parsed = z
          .object({
            limit: z.coerce.number().int().min(1).max(500).default(50),
            download: boolInput.optional(),
          })
          .safeParse(request.query);
        const limit = parsed.success ? parsed.data.limit : 50;
        const entries = requestLog.slice(-limit).reverse();
        if (parsed.success && parsed.data.download) {
          reply.header('Content-Disposition', 'attachment; filename="nod-audit-log.json"');
        }
        return {
          ok: true,
          exportedAt: new Date(nowFn()).toISOString(),
          count: entries.length,
          entries,
        };
      },
      { log: false, requireConnected: true },
    );

    const enforceLegacyAgentAccess = async (request: FastifyRequest, reply: FastifyReply) => {
      const { callerName } = resolveCallerName(request);
      const accessCheck = await checkControllerAccess('instinct', callerName);
      if (!accessCheck.allowed) {
        reply.code(403).send({
          ok: false,
          error: 'controller_not_active',
          message: accessCheck.reason ?? 'Another agent is currently controlling this machine.',
        });
        return false;
      }
      return true;
    };

    app.get('/api/agent/status', async () => {
      const status = await handlers.getStatus();
      return {
        ok: true,
        ...status,
        routes: {
          status: '/api/agent/status (Authorization: Bearer <TOKEN>)',
          computer:
            '/api/agent/computer?op=apps|windows|open|snapshot|find|screenshot|click|type|key',
          browser:
            '/api/agent/browser?action=open|snapshot|click|fill|type|press|scroll|screenshot',
          exec: '/api/agent/exec?cmd=<COMMAND>',
          send: '/api/agent/send?text=<INSTRUCTION>&wait=true',
          result: '/api/agent/result?turnId=<OPTIONAL_TURN_ID>&limit=20',
          approvals: '/api/agent/approvals',
          stop: '/api/agent/stop?all=true',
        },
      };
    });
    app.get('/api/agent/computer', async (request, reply) => {
      if (!(await enforceLegacyAgentAccess(request, reply))) return;
      const q = z
        .object({
          token: z.string().optional(),
          op: z.enum([
            'permissions',
            'apps',
            'windows',
            'open',
            'activate',
            'snapshot',
            'find',
            'screenshot',
            'press',
            'click',
            'move',
            'hover',
            'scroll',
            'focus',
            'select',
            'set_value',
            'type',
            'key',
          ]),
          app: z.string().max(255).optional(),
          bundle: z.string().max(255).optional(),
          pid: z.coerce.number().int().positive().optional(),
          window: z.string().max(200).optional(),
          ref: z.string().max(80).optional(),
          role: z.string().max(40).optional(),
          text: z.string().max(100_000).optional(),
          option: z.string().max(200).optional(),
          keys: z.string().max(40).optional(),
          x: z.coerce.number().min(0).max(20_000).optional(),
          y: z.coerce.number().min(0).max(20_000).optional(),
          path: z.string().max(4000).optional(),
          durationMs: z.coerce.number().int().min(0).max(15_000).optional(),
          steps: z.coerce.number().int().min(1).max(200).optional(),
          clicks: z.coerce.number().int().min(1).max(3).optional(),
          button: z.enum(['left', 'right']).optional(),
          direction: z.enum(['up', 'down', 'left', 'right']).optional(),
          amount: z.coerce.number().int().min(1).max(100).optional(),
          menu: z
            .enum(['true', 'false'])
            .transform((value) => value === 'true')
            .optional(),
        })
        .parse(request.query);
      try {
        const result = await handlers.computerAction({
          op: q.op,
          app: q.app,
          bundle: q.bundle,
          pid: q.pid,
          window: q.window,
          ref: q.ref,
          role: q.role,
          text: q.text,
          option: q.option,
          keys: q.keys,
          x: q.x,
          y: q.y,
          path: q.path,
          durationMs: q.durationMs,
          steps: q.steps,
          clicks: q.clicks,
          button: q.button,
          direction: q.direction,
          amount: q.amount,
          menu: q.menu,
        });
        return {
          ok: true,
          ...result.data,
          ...(result.imageBase64 ? { mimeType: 'image/png', imageBase64: result.imageBase64 } : {}),
        };
      } catch (error) {
        return reply.code(400).send({
          ok: false,
          error: error instanceof Error ? error.message : 'Computer action failed.',
        });
      }
    });
    app.get('/api/agent/browser', async (request, reply) => {
      if (!(await enforceLegacyAgentAccess(request, reply))) return;
      const q = z
        .object({
          token: z.string().optional(),
          action: z.enum([
            'open',
            'snapshot',
            'click',
            'fill',
            'type',
            'press',
            'scroll',
            'select',
            'check',
            'uncheck',
            'hover',
            'back',
            'forward',
            'reload',
            'tab_list',
            'tab_switch',
            'evaluate',
            'wait',
            'screenshot',
          ]),
          url: z.string().max(4000).optional(),
          selector: z.string().max(500).optional(),
          ref: z.string().max(500).optional(),
          text: z.string().max(50_000).optional(),
          value: z.string().max(50_000).optional(),
          key: z.string().max(100).optional(),
          script: z.string().max(50_000).optional(),
          tabId: z.string().max(100).optional(),
          direction: z.enum(['up', 'down']).optional(),
          amount: z.coerce.number().int().min(1).max(10_000).optional(),
          waitMs: z.coerce.number().int().min(1).max(60_000).optional(),
          x: z.coerce.number().min(0).max(1).optional(),
          y: z.coerce.number().min(0).max(1).optional(),
          offset: z.coerce.number().int().min(0).optional(),
          load: z.enum(['load', 'domcontentloaded', 'networkidle']).optional(),
        })
        .parse(request.query);
      try {
        const result = await handlers.browserAction({
          action: q.action,
          url: q.url,
          selector: q.selector,
          ref: q.ref,
          text: q.text,
          value: q.value,
          key: q.key,
          script: q.script,
          tabId: q.tabId,
          direction: q.direction,
          amount: q.amount,
          waitMs: q.waitMs,
          x: q.x,
          y: q.y,
          offset: q.offset,
          load: q.load,
        });
        return {
          ok: true,
          ...result,
          ...(result.imageBase64 ? { mimeType: 'image/png' } : {}),
        };
      } catch (error) {
        return reply.code(400).send({
          ok: false,
          error: error instanceof Error ? error.message : 'Browser action failed.',
        });
      }
    });
    app.get('/api/agent/exec', async (request, reply) => {
      if (!(await enforceLegacyAgentAccess(request, reply))) return;
      const q = z
        .object({
          token: z.string().optional(),
          cmd: z.string().min(1).max(20_000),
          timeoutMs: z.coerce.number().int().min(1000).max(180_000).default(30_000),
        })
        .parse(request.query);
      try {
        const result = await handlers.workspaceExec({
          command: q.cmd,
          timeoutMs: q.timeoutMs,
        });
        return { ok: true, ...result };
      } catch (error) {
        return reply.code(400).send({
          ok: false,
          error: error instanceof Error ? error.message : 'Workspace execution failed.',
        });
      }
    });
    app.get('/api/agent/send', async (request, reply) => {
      if (!(await enforceLegacyAgentAccess(request, reply))) return;
      const q = z
        .object({
          token: z.string().optional(),
          text: z.string().trim().min(1).max(16_000),
          botId: z.uuid().optional(),
          replyToMessageId: z.uuid().optional(),
          wait: z
            .enum(['true', 'false'])
            .transform((value) => value === 'true')
            .default(true),
          timeoutMs: z.coerce.number().int().min(1000).max(240_000).default(60_000),
        })
        .parse(request.query);
      try {
        const result = await handlers.sendInstruction({
          text: q.text,
          botId: q.botId,
          replyToMessageId: q.replyToMessageId,
          wait: q.wait,
          timeoutMs: q.timeoutMs,
        });
        return { ok: true, ...result };
      } catch (error) {
        return reply.code(400).send({
          ok: false,
          error: error instanceof Error ? error.message : 'Instruction failed.',
        });
      }
    });
    app.get('/api/agent/result', async (request, reply) => {
      if (!(await enforceLegacyAgentAccess(request, reply))) return;
      const q = z
        .object({
          token: z.string().optional(),
          turnId: z.uuid().optional(),
          botId: z.uuid().optional(),
          limit: z.coerce.number().int().min(1).max(100).default(20),
        })
        .parse(request.query);
      if (q.turnId) {
        const detail = await handlers.getTurn(q.turnId);
        if (!detail) return reply.code(404).send({ ok: false, error: 'Turn not found.' });
        return { ok: true, ...detail };
      }
      const messages = await handlers.getMessages({ limit: q.limit, botId: q.botId });
      const pendingApprovals = await handlers.listPendingApprovals();
      return { ok: true, ...messages, pendingApprovals };
    });
    app.get('/api/agent/approvals', async () => ({
      ok: true,
      pendingApprovals: await handlers.listPendingApprovals(),
    }));
    app.get('/api/agent/approve', async (request, reply) => {
      if (!(await enforceLegacyAgentAccess(request, reply))) return;
      const q = z
        .object({
          token: z.string().optional(),
          approvalId: z.uuid(),
          approved: z.enum(['true', 'false']).transform((value) => value === 'true'),
          comment: z.string().trim().min(1).max(2000).optional(),
        })
        .parse(request.query);
      try {
        const result = await handlers.respondApproval({
          approvalId: q.approvalId,
          approved: q.approved,
          comment: q.comment,
        });
        return { ok: true, ...result };
      } catch (error) {
        return reply.code(400).send({
          ok: false,
          error: error instanceof Error ? error.message : 'Approval update failed.',
        });
      }
    });
    app.get('/api/agent/stop', async (request, reply) => {
      if (!(await enforceLegacyAgentAccess(request, reply))) return;
      const q = z
        .object({
          token: z.string().optional(),
          botId: z.uuid().optional(),
          all: z
            .enum(['true', 'false'])
            .transform((value) => value === 'true')
            .optional(),
        })
        .parse(request.query);
      return handlers.stopExecution({ botId: q.botId, all: q.all });
    });
    const mcpControlTools = new Set([
      'nod_computer',
      'nod_browser',
      'nod_open_native_browser',
      'nod_workspace_exec',
      'nod_local_file',
      'nod_send_instruction',
      'nod_post_reply',
      'nod_respond_approval',
      'nod_stop',
    ]);
    let lastMcpClientName = '';
    app.route({
      method: ['POST', 'GET', 'DELETE'],
      url: '/api/mcp',
      handler: async (request, reply) => {
        const started = Date.now();
        const { callerName, authenticatedAgentId } = resolveCallerName(request);
        let toolName = '';
        let rpcArgs: Record<string, unknown> = {};
        if (request.method === 'POST' && request.body && typeof request.body === 'object') {
          const rpc = request.body as {
            id?: unknown;
            method?: unknown;
            params?: {
              name?: unknown;
              arguments?: Record<string, unknown>;
              clientInfo?: { name?: unknown };
            };
          };
          const initClientName =
            rpc.method === 'initialize' && typeof rpc.params?.clientInfo?.name === 'string'
              ? rpc.params.clientInfo.name.trim().slice(0, 60)
              : '';
          if (initClientName) lastMcpClientName = initClientName;
          if (callerName) void registerVerifiedAgent(callerName).catch(() => {});
          else if (initClientName) void registerVerifiedAgent(initClientName).catch(() => {});
          toolName = typeof rpc.params?.name === 'string' ? rpc.params.name : '';
          rpcArgs =
            rpc.params?.arguments && typeof rpc.params.arguments === 'object'
              ? rpc.params.arguments
              : {};
          const effectiveCaller = callerName || initClientName || lastMcpClientName;
          const ctrlBefore = await readControllerState();
          const access = evaluateControllerAccess('mcp', effectiveCaller, ctrlBefore);
          if (access.allowed) {
            touchControllerHeartbeat(ctrlBefore, effectiveCaller || 'mcp');
          }
          if (rpc.method === 'tools/call' && mcpControlTools.has(toolName) && !access.allowed) {
            const agentId =
              typeof rpcArgs.agentId === 'string'
                ? rpcArgs.agentId
                : typeof rpcArgs.botId === 'string'
                  ? rpcArgs.botId
                  : undefined;
            const replyToMessageId =
              typeof rpcArgs.replyToMessageId === 'string' ? rpcArgs.replyToMessageId : undefined;
            const errorPayload = {
              ok: false,
              error: 'controller_not_active',
              message: access.reason ?? 'Agent is not active in Nod HUD.',
              disconnected: access.disconnected,
              activeController: {
                connected: access.connected,
                id: access.activeId,
                name: access.activeName,
              },
            };
            recordRequestLog({
              method: request.method,
              route: `/api/mcp:${toolName}`,
              tool: toolName,
              statusCode: 200,
              ok: false,
              result: 'rejected',
              durationMs: Date.now() - started,
              event: 'controller_rejected',
              ...(agentId ? { agentId } : {}),
              ...(replyToMessageId ? { replyToMessageId } : {}),
              activeController: access.connected ? access.activeName : null,
              caller: callerName || 'mcp',
              summary: JSON.stringify({
                ...errorPayload,
                tool: toolName,
                ...(agentId ? { agentId } : {}),
                ...(replyToMessageId ? { replyToMessageId } : {}),
                caller: callerName || 'mcp',
              }),
            });
            return reply.code(200).send({
              jsonrpc: '2.0',
              id: rpc.id ?? null,
              result: {
                isError: true,
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify(errorPayload),
                  },
                ],
              },
            });
          }
        }
        const ctx: McpRequestContext = {
          channel: 'mcp',
          route: toolName ? `/api/mcp:${toolName}` : '/api/mcp',
          method: request.method,
          callerName,
          authenticatedAgentId,
        };
        reply.hijack();
        await requestContext.run(ctx, () =>
          adapter.handleHttp(request.raw, reply.raw, request.body),
        );
        if (toolName && !ctx.replyDeduplicated) {
          const ctrlAfter = await readControllerState(true).catch(() => undefined);
          const agentId =
            typeof rpcArgs.agentId === 'string'
              ? rpcArgs.agentId
              : typeof rpcArgs.botId === 'string'
                ? rpcArgs.botId
                : undefined;
          const replyToMessageId =
            typeof rpcArgs.replyToMessageId === 'string' ? rpcArgs.replyToMessageId : undefined;
          recordRequestLog({
            method: request.method,
            route: `/api/mcp:${toolName}`,
            tool: toolName,
            statusCode: reply.raw.statusCode || 200,
            ok: !ctx.approvalCreated,
            result: ctx.approvalCreated ? 'approval_required' : 'ok',
            durationMs: Date.now() - started,
            ...(ctx.approvalCreated ? { event: 'approval_required' } : {}),
            ...(agentId ? { agentId } : {}),
            ...(replyToMessageId ? { replyToMessageId } : {}),
            activeController: ctrlAfter?.connected ? ctrlAfter.activeName : null,
            caller: callerName || 'mcp',
            summary: JSON.stringify({
              tool: toolName,
              ...(agentId ? { agentId } : {}),
              ...(replyToMessageId ? { replyToMessageId } : {}),
              ...(ctx.approvalCreated ? { approvalId: ctx.approvalCreated.approvalId } : {}),
            }),
          });
        }
      },
    });

    const onUpgrade = (request: IncomingMessage, socket: Duplex, head: Buffer) => {
      const rawUrl = request.url ?? '';
      const pathOnly = rawUrl.split('?')[0] ?? '';
      const isAgentWs = pathOnly === '/api/instinct/ws';
      const isChatWs = pathOnly === '/api/chat/ws';
      if (!isAgentWs && !isChatWs) return;
      void (async () => {
        const auth = await authorizeWebSocketUpgrade(app, request, isAgentWs ? 'agent' : 'owner');
        if (!auth.ok) {
          socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
          socket.destroy();
          return;
        }
        const ws = acceptWebSocketUpgrade(request, socket, head, randomUUID());
        if (!ws) return;
        if (isChatWs) {
          chatWsClients.add(ws);
          const userAttention = getUserAttentionState();
          ws.sendJson({
            type: 'hello',
            channel: 'chat',
            user_typing: userAttention.user_typing,
            typing_window: userAttention.typing_window,
            userAttention,
            activeStream: activeExternalStream
              ? {
                  streamId: activeExternalStream.streamId,
                  agentId: activeExternalStream.agentId,
                  replyToMessageId: activeExternalStream.replyToMessageId,
                  state: activeExternalStream.state,
                  text: activeExternalStream.text,
                  startedAtMs: activeExternalStream.startedAtMs,
                }
              : null,
          });
          ws.onMessage((raw) => {
            try {
              const msg = JSON.parse(raw) as Record<string, unknown>;
              if (msg.type === 'ping') {
                ws.sendJson({ type: 'pong', at: new Date(nowFn()).toISOString() });
                return;
              }
              if (msg.type === 'typing') {
                const win =
                  msg.window === 'floating_hud' || msg.window === 'nod_window'
                    ? msg.window
                    : undefined;
                const ttlMs =
                  typeof msg.ttlMs === 'number' && msg.ttlMs >= 200 && msg.ttlMs <= 120_000
                    ? Math.round(msg.ttlMs)
                    : 2000;
                updateUserAttention({
                  ...(typeof msg.typing === 'boolean' ? { typing: msg.typing } : {}),
                  ...(win ? { window: win } : {}),
                  ttlMs,
                  ...(typeof msg.hudOpen === 'boolean' ? { hudOpen: msg.hudOpen } : {}),
                  ...(typeof msg.hudFocused === 'boolean' ? { hudFocused: msg.hudFocused } : {}),
                  ...(msg.hudMode === 'collapsed' ||
                  msg.hudMode === 'preview' ||
                  msg.hudMode === 'agents' ||
                  msg.hudMode === 'chat'
                    ? { hudMode: msg.hudMode }
                    : {}),
                });
                return;
              }
              if (msg.type === 'interrupt') {
                void interruptActiveStream('user_cancelled');
              }
            } catch {}
          });
          ws.onClose(() => {
            chatWsClients.delete(ws);
          });
          return;
        }
        const headerAgent =
          typeof request.headers['x-agent-name'] === 'string'
            ? request.headers['x-agent-name'].trim()
            : typeof request.headers['x-controller-name'] === 'string'
              ? request.headers['x-controller-name'].trim()
              : '';
        const callerName = auth.agentName || headerAgent || 'instinct';
        const agentKey = controllerSlug(auth.agentId || callerName || 'instinct');
        const previous = agentWsClients.get(agentKey);
        if (previous && previous.client !== ws) {
          previous.client.close(4000, 'replaced_by_new_session');
        }
        agentWsClients.set(agentKey, {
          client: ws,
          agentKey,
          callerName,
          authenticatedAgentId: auth.agentId,
        });
        const ctrl = await readControllerState().catch(() => undefined);
        if (ctrl) {
          const access = evaluateControllerAccess('instinct', callerName, ctrl);
          if (access.allowed) touchControllerHeartbeat(ctrl, callerName);
        }
        const userAttention = getUserAttentionState();
        ws.sendJson({
          type: 'hello',
          channel: 'agent',
          agentKey,
          callerName,
          activeController: ctrl
            ? { connected: ctrl.connected, id: ctrl.activeId, name: ctrl.activeName }
            : null,
          user_typing: userAttention.user_typing,
          typing_window: userAttention.typing_window,
          userAttention,
        });
        ws.onMessage((raw) => {
          void (async () => {
            let msg: Record<string, unknown>;
            try {
              msg = JSON.parse(raw) as Record<string, unknown>;
            } catch {
              ws.sendJson({ ok: false, error: 'invalid_request', message: 'Invalid JSON frame.' });
              return;
            }
            const reqId = typeof msg.id === 'string' ? msg.id : undefined;
            if (msg.type === 'ping') {
              const latestCtrl = await readControllerState().catch(() => undefined);
              if (latestCtrl) {
                const access = evaluateControllerAccess('instinct', callerName, latestCtrl);
                if (access.allowed) touchControllerHeartbeat(latestCtrl, callerName);
              }
              ws.sendJson({
                type: 'pong',
                ...(reqId ? { id: reqId } : {}),
                at: new Date(nowFn()).toISOString(),
              });
              return;
            }
            if (msg.type === 'user_state') {
              const ua = getUserAttentionState();
              ws.sendJson({
                type: 'user_state',
                ...(reqId ? { id: reqId } : {}),
                user_typing: ua.user_typing,
                typing_window: ua.typing_window,
                userAttention: ua,
              });
              return;
            }
            const latestCtrl = await readControllerState();
            const access = evaluateControllerAccess('instinct', callerName, latestCtrl);
            if (!access.allowed) {
              ws.sendJson({
                type: 'error',
                ...(reqId ? { id: reqId } : {}),
                ok: false,
                error: 'controller_not_active',
                message: access.reason ?? 'Controller is not active in Nod HUD.',
                activeController: {
                  connected: access.connected,
                  id: access.activeId,
                  name: access.activeName,
                },
              });
              return;
            }
            touchControllerHeartbeat(latestCtrl, callerName);
            const ctx: McpRequestContext = {
              channel: 'instinct',
              route: `/api/instinct/ws:${String(msg.type ?? '')}`,
              method: 'WS',
              callerName,
              authenticatedAgentId: auth.agentId,
            };
            await requestContext.run(ctx, async () => {
              try {
                if (msg.type === 'heartbeat') {
                  ws.sendJson({
                    type: 'heartbeat_ack',
                    ...(reqId ? { id: reqId } : {}),
                    ok: true,
                    at: new Date(nowFn()).toISOString(),
                  });
                  return;
                }
                if (msg.type === 'stream_start') {
                  const res = startExternalStream({
                    ...(typeof msg.streamId === 'string' ? { streamId: msg.streamId } : {}),
                    ...(typeof msg.agentId === 'string' ? { agentId: msg.agentId } : {}),
                    ...(typeof msg.replyToMessageId === 'string'
                      ? { replyToMessageId: msg.replyToMessageId }
                      : {}),
                  });
                  ws.sendJson({ type: 'ack', ...(reqId ? { id: reqId } : {}), ...res });
                  return;
                }
                if (msg.type === 'delta' || msg.type === 'stream_delta') {
                  const delta = typeof msg.delta === 'string' ? msg.delta : '';
                  if (!delta) {
                    ws.sendJson({
                      type: 'error',
                      ...(reqId ? { id: reqId } : {}),
                      ok: false,
                      error: 'invalid_request',
                      message: 'Provide a non-empty delta string.',
                    });
                    return;
                  }
                  const res = appendExternalStreamDelta({
                    ...(typeof msg.streamId === 'string' ? { streamId: msg.streamId } : {}),
                    ...(typeof msg.agentId === 'string' ? { agentId: msg.agentId } : {}),
                    ...(typeof msg.replyToMessageId === 'string'
                      ? { replyToMessageId: msg.replyToMessageId }
                      : {}),
                    delta,
                  });
                  ws.sendJson({ type: 'ack', ...(reqId ? { id: reqId } : {}), ...res });
                  return;
                }
                if (msg.type === 'done' || msg.type === 'stream_done') {
                  const res = await finishExternalStream({
                    ...(typeof msg.streamId === 'string' ? { streamId: msg.streamId } : {}),
                    ...(typeof msg.text === 'string' ? { text: msg.text } : {}),
                    ...(typeof msg.agentId === 'string' ? { agentId: msg.agentId } : {}),
                    ...(typeof msg.botId === 'string' ? { botId: msg.botId } : {}),
                    ...(typeof msg.replyToMessageId === 'string'
                      ? { replyToMessageId: msg.replyToMessageId }
                      : {}),
                  });
                  ws.sendJson({ type: 'ack', ...(reqId ? { id: reqId } : {}), ...res });
                  return;
                }
                if (msg.type === 'reply') {
                  const text = typeof msg.text === 'string' ? msg.text.trim() : '';
                  if (!text) {
                    ws.sendJson({
                      type: 'error',
                      ...(reqId ? { id: reqId } : {}),
                      ok: false,
                      error: 'invalid_request',
                      message: 'Provide a non-empty text field.',
                    });
                    return;
                  }
                  const res = await handlers.postReply({
                    text,
                    ...(typeof msg.agentId === 'string' ? { agentId: msg.agentId } : {}),
                    ...(typeof msg.botId === 'string' ? { botId: msg.botId } : {}),
                    ...(typeof msg.replyToMessageId === 'string'
                      ? { replyToMessageId: msg.replyToMessageId }
                      : {}),
                  });
                  ws.sendJson({ type: 'ack', ...(reqId ? { id: reqId } : {}), ...res });
                  return;
                }
              } catch (error) {
                ws.sendJson({
                  type: 'error',
                  ...(reqId ? { id: reqId } : {}),
                  ...toStructuredError(error, 'WebSocket message failed.'),
                });
              }
            });
          })();
        });
        ws.onClose(() => {
          const current = agentWsClients.get(agentKey);
          if (current?.client === ws) {
            agentWsClients.delete(agentKey);
          }
        });
      })();
    };
    app.server.on('upgrade', onUpgrade);
    wsUpgradeCleanup = () => {
      app.server.off('upgrade', onUpgrade);
    };
  }

  return {
    handlers,
    forwardOwnerMessage,
    recordMessageOrigin,
    registerRoutes,
    getMessageStatus,
    listControlApprovals,
    resolveControlApproval,
    close: async () => {
      serverClosed = true;
      wsUpgradeCleanup?.();
      wsUpgradeCleanup = undefined;
      for (const client of chatWsClients) {
        client.close(1001, 'server_closing');
      }
      chatWsClients.clear();
      for (const entry of agentWsClients.values()) {
        entry.client.close(1001, 'server_closing');
      }
      agentWsClients.clear();
      if (typingExpiryTimer) {
        clearTimeout(typingExpiryTimer);
        typingExpiryTimer = undefined;
      }
      if (originsPersistTimer) {
        clearTimeout(originsPersistTimer);
        originsPersistTimer = undefined;
      }
      if (seqPersistTimer) {
        clearTimeout(seqPersistTimer);
        seqPersistTimer = undefined;
      }
      if (heartbeatWatchdog) {
        clearInterval(heartbeatWatchdog);
        heartbeatWatchdog = undefined;
      }
      if (controllerRetryTimer) {
        clearTimeout(controllerRetryTimer);
        controllerRetryTimer = undefined;
      }
      controllerWatcher?.close();
      controllerWatcher = undefined;
      controllerEvents.removeAllListeners();
      for (const session of uploadSessions.values()) {
        await rm(session.dirPath, { recursive: true, force: true }).catch(() => {});
      }
      uploadSessions.clear();
      await adapter.close();
    },
  };
}
