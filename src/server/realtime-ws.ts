import { createHash } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';

const wsMagicGuid = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const maxFramePayloadBytes = 2 * 1024 * 1024;

export interface RealtimeWsClient {
  readonly id: string;
  readonly isOpen: boolean;
  sendJson(payload: Record<string, unknown>): boolean;
  ping(): void;
  close(code?: number, reason?: string): void;
  onMessage(handler: (text: string) => void): void;
  onClose(handler: () => void): void;
}

function encodeFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

export function acceptWebSocketUpgrade(
  request: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  id: string,
  options: { heartbeatMs?: number } = {},
): RealtimeWsClient | null {
  const upgrade = String(request.headers.upgrade ?? '').toLowerCase();
  const key = request.headers['sec-websocket-key'];
  if (upgrade !== 'websocket' || typeof key !== 'string' || !key.trim()) {
    socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return null;
  }
  const accept = createHash('sha1').update(`${key.trim()}${wsMagicGuid}`).digest('base64');
  socket.write(
    [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '',
      '',
    ].join('\r\n'),
  );

  let closed = false;
  let alive = true;
  let buffer: Buffer = head.length ? Buffer.from(head) : Buffer.alloc(0);
  let fragmentedOpcode = 0;
  let fragmentedChunks: Buffer[] = [];
  const messageHandlers = new Set<(text: string) => void>();
  const closeHandlers = new Set<() => void>();

  const finishClose = () => {
    if (closed) return;
    closed = true;
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = undefined;
    }
    for (const handler of closeHandlers) {
      try {
        handler();
      } catch {}
    }
    closeHandlers.clear();
    messageHandlers.clear();
  };

  const writeRaw = (frame: Buffer): boolean => {
    if (closed || socket.destroyed || !socket.writable) return false;
    try {
      socket.write(frame);
      return true;
    } catch {
      return false;
    }
  };

  const close = (code = 1000, reason = '') => {
    if (closed) return;
    const reasonBuf = Buffer.from(reason, 'utf8').subarray(0, 120);
    const payload = Buffer.alloc(2 + reasonBuf.length);
    payload.writeUInt16BE(code, 0);
    reasonBuf.copy(payload, 2);
    writeRaw(encodeFrame(0x8, payload));
    finishClose();
    socket.end();
    socket.destroy();
  };

  const processBuffer = () => {
    while (!closed && buffer.length >= 2) {
      const byte0 = buffer[0]!;
      const byte1 = buffer[1]!;
      const fin = (byte0 & 0x80) !== 0;
      const opcode = byte0 & 0x0f;
      const masked = (byte1 & 0x80) !== 0;
      let payloadLen = byte1 & 0x7f;
      let offset = 2;
      if (payloadLen === 126) {
        if (buffer.length < 4) return;
        payloadLen = buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (buffer.length < 10) return;
        const bigLen = buffer.readBigUInt64BE(2);
        if (bigLen > BigInt(maxFramePayloadBytes)) {
          close(1009, 'Message too big');
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }
      if (payloadLen > maxFramePayloadBytes) {
        close(1009, 'Message too big');
        return;
      }
      const maskBytes = masked ? 4 : 0;
      const totalLen = offset + maskBytes + payloadLen;
      if (buffer.length < totalLen) return;
      const mask = masked ? buffer.subarray(offset, offset + 4) : null;
      const rawPayload = Buffer.from(
        buffer.subarray(offset + maskBytes, offset + maskBytes + payloadLen),
      );
      buffer = buffer.subarray(totalLen);
      if (mask) {
        for (let i = 0; i < rawPayload.length; i++) {
          rawPayload[i] = rawPayload[i]! ^ mask[i % 4]!;
        }
      }
      alive = true;
      if (opcode === 0x8) {
        close(1000);
        return;
      }
      if (opcode === 0x9) {
        writeRaw(encodeFrame(0xa, rawPayload));
        continue;
      }
      if (opcode === 0xa) {
        continue;
      }
      if (opcode === 0x0) {
        if (!fragmentedOpcode) continue;
        fragmentedChunks.push(rawPayload);
        if (fin) {
          const joined = Buffer.concat(fragmentedChunks);
          const text = joined.toString('utf8');
          fragmentedOpcode = 0;
          fragmentedChunks = [];
          for (const handler of messageHandlers) {
            try {
              handler(text);
            } catch {}
          }
        }
        continue;
      }
      if (opcode === 0x1 || opcode === 0x2) {
        if (!fin) {
          fragmentedOpcode = opcode;
          fragmentedChunks = [rawPayload];
          continue;
        }
        const text = rawPayload.toString('utf8');
        for (const handler of messageHandlers) {
          try {
            handler(text);
          } catch {}
        }
      }
    }
  };

  socket.on('data', (chunk: Buffer) => {
    if (closed) return;
    buffer = buffer.length ? Buffer.concat([buffer, chunk]) : Buffer.from(chunk);
    processBuffer();
  });
  socket.on('error', () => {
    finishClose();
    socket.destroy();
  });
  socket.on('close', finishClose);
  socket.on('end', finishClose);

  const heartbeatMs = options.heartbeatMs ?? 20_000;
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined = setInterval(() => {
    if (closed) return;
    if (!alive) {
      finishClose();
      socket.destroy();
      return;
    }
    alive = false;
    writeRaw(encodeFrame(0x9, Buffer.alloc(0)));
  }, heartbeatMs);
  heartbeatTimer.unref?.();

  if (buffer.length) processBuffer();

  return {
    id,
    get isOpen() {
      return !closed && !socket.destroyed && socket.writable;
    },
    sendJson(payload: Record<string, unknown>) {
      return writeRaw(encodeFrame(0x1, Buffer.from(JSON.stringify(payload), 'utf8')));
    },
    ping() {
      writeRaw(encodeFrame(0x9, Buffer.alloc(0)));
    },
    close,
    onMessage(handler) {
      messageHandlers.add(handler);
    },
    onClose(handler) {
      closeHandlers.add(handler);
    },
  };
}
