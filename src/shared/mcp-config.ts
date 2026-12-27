export const MCP_INSTRUCTIONS_VERSION = '1.0';

export const DEFAULT_UNACKED_MESSAGE_WARNING_MS = 30_000;

export function resolveUnackedMessageWarningMs(rawValue?: string): number {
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
  '6. Mandatory immediate reaction rule: Al recibir un mensaje de Erik en Nod, reacciona de inmediato con un emoji en su mensaje antes de cualquier texto: 👀 leyendo, 📝 anotando, 👍 ok, ✅ hecho. Nada de burbujas de "Recibido". Texto solo para estado sustantivo, pregunta o resultado, con aviso al menos cada 5 minutos si estás trabajando. Si no puedes reaccionar, dilo en una línea.',
  '7. Core safety rules: Solo actúa el controlador activo conectado. Preguntar a Erik antes de borrar o sobrescribir archivos, mandar correos o hacer pagos. Mantener solo la ventana en uso al frente y nunca actuar sobre una ventana oculta. Verificar en pantalla antes de afirmar que algo quedó. Nada de secretos en URLs, logs ni archivos. Call nod_user_state (or check userAttention.busy / avoidFocusSteal in nod_status) before any desktop action that touches focus or windows; never interrupt while the owner is typing or has the Floating HUD open/focused.',
  '8. Controller handoff & approvals: if activeController changes away from you, stop all tool calls and wait until the owner switches back in Nod HUD. Any pending approval from a previous controller is invalidated automatically.',
].join('\n');
