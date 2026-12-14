export type ChatWsEvent =
  | {
      type: 'hello';
      channel: 'chat';
      user_typing: boolean;
      typing_window: 'nod_window' | 'floating_hud' | null;
      activeStream: {
        streamId: string;
        agentId: string;
        replyToMessageId?: string;
        state: 'thinking' | 'writing';
        text: string;
        startedAtMs: number;
      } | null;
    }
  | {
      type: 'agent_status';
      status: 'thinking' | 'writing' | 'idle';
      streamId?: string;
      agentId?: string;
      replyToMessageId?: string;
      at?: string;
    }
  | {
      type: 'stream_delta';
      streamId: string;
      agentId: string;
      replyToMessageId?: string;
      delta: string;
      text: string;
      startedAtMs?: number;
      firstDeltaAtMs?: number;
      at?: string;
    }
  | {
      type: 'stream_done';
      messageId: string;
      threadId?: string;
      botId?: string | null;
      agentId?: string;
      replyToMessageId?: string;
      text: string;
      createdAt?: string;
    }
  | {
      type: 'stream_interrupted';
      streamId: string;
      agentId?: string;
      replyToMessageId?: string;
      text: string;
      interruptedMessageId: string | null;
      reason?: string;
      at?: string;
    }
  | {
      type: 'user_state';
      user_typing: boolean;
      typing_window: 'nod_window' | 'floating_hud' | null;
    }
  | {
      type: 'user_message';
      messageId: string;
      agentId?: string;
      text: string;
    }
  | {
      type: 'pong';
      at?: string;
    };

type Listener = (event: ChatWsEvent) => void;

const listeners = new Set<Listener>();
let socket: WebSocket | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
let reconnectAttempt = 0;
let lastTrafficMs = 0;
let started = false;

function wsUrl() {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${window.location.host}/api/chat/ws`;
}

function clearTimers() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}

function scheduleReconnect() {
  if (!started || listeners.size === 0 || reconnectTimer) return;
  const delay = Math.min(10_000, 500 * 2 ** Math.min(reconnectAttempt, 5));
  reconnectAttempt += 1;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, delay);
}

function connect() {
  if (!started || listeners.size === 0) return;
  if (
    socket &&
    (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)
  )
    return;
  try {
    const ws = new WebSocket(wsUrl());
    socket = ws;
    lastTrafficMs = Date.now();
    ws.addEventListener('open', () => {
      reconnectAttempt = 0;
      lastTrafficMs = Date.now();
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      heartbeatTimer = setInterval(() => {
        if (!socket || socket.readyState !== WebSocket.OPEN) return;
        if (Date.now() - lastTrafficMs > 45_000) {
          socket.close();
          return;
        }
        try {
          socket.send(JSON.stringify({ type: 'ping' }));
        } catch {}
      }, 20_000);
    });
    ws.addEventListener('message', (event) => {
      lastTrafficMs = Date.now();
      if (typeof event.data !== 'string') return;
      try {
        const parsed = JSON.parse(event.data) as ChatWsEvent;
        for (const listener of listeners) listener(parsed);
      } catch {}
    });
    ws.addEventListener('close', () => {
      if (socket === ws) socket = null;
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      scheduleReconnect();
    });
    ws.addEventListener('error', () => {
      try {
        ws.close();
      } catch {}
    });
  } catch {
    scheduleReconnect();
  }
}

export function subscribeChatWs(listener: Listener): () => void {
  listeners.add(listener);
  started = true;
  connect();
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      started = false;
      clearTimers();
      const active = socket;
      socket = null;
      active?.close();
    }
  };
}

export function sendChatWs(payload: Record<string, unknown>): boolean {
  if (!socket || socket.readyState !== WebSocket.OPEN) return false;
  try {
    socket.send(JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}
