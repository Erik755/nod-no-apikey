export const MCP_INSTRUCTIONS_VERSION = '1.0';

export const DEFAULT_UNACKED_MESSAGE_WARNING_MS = 30_000;

export function resolveUnackedMessageWarningMs(
  rawValue: string | undefined = process.env.NOD_UNACKED_WARNING_MS,
): number {
  const parsed = Number(rawValue);
  if (Number.isFinite(parsed) && parsed >= 1_000 && parsed <= 600_000) {
    return Math.round(parsed);
  }
  return DEFAULT_UNACKED_MESSAGE_WARNING_MS;
}

export const MCP_OPERATING_INSTRUCTIONS = [
  'NOD EXTERNAL AGENT OPERATING PROTOCOL (v1.0)',
  '',
  '1. Acknowledge these instructions right after connecting by calling nod_ack_instructions (or POST /api/instinct/instructions-ack). Nod records your acknowledgement.',
  '2. Permanent listening loop: while you are the activeController in Nod HUD, keep listening with nod_wait_message (or GET /api/instinct/next) passing the latest seq you handled via afterSeq (and after=<messageId> when available). Never skip or duplicate messages across reconnects.',
  '3. Presence & watchdog: call nod_heartbeat periodically (or keep nod_wait_message active) so the 60-second inactivity watchdog keeps connected=true. If your session ends or you pause, stop acting on the desktop immediately.',
  '4. Reconnect cleanly: after sleep, restart, or network drop, call nod_status first to verify activeController, version, commit, and pendingApprovals; then resume nod_wait_message from your last saved afterSeq.',
  '5. No duplicate replies: always pass replyToMessageId when replying with nod_post_reply (or POST /api/instinct/reply). Check nod_status/nod_get_messages before repeating any irreversible action.',
  '6. Mandatory immediate acknowledgement & progress: react immediately to every owner message using nod_react_message (👀 reading, 📝 noted, 👍 ok, ✅ done) instead of sending filler acknowledgement bubbles. For tasks that take longer than a few seconds, send concise progress updates so the owner never thinks nobody is listening.',
  '7. Focus & visibility safety: call nod_user_state (or check userAttention.busy / avoidFocusSteal in nod_status) before any desktop action that touches focus or windows. Never interrupt while the owner is typing or has the Floating HUD open/focused. Keep the window being touched visible in front and never act on a hidden window.',
  '8. Controller handoff & approvals: if activeController changes away from you, stop all tool calls and wait until the owner switches back in Nod HUD. Any pending approval from a previous controller is invalidated automatically.',
].join('\n');
