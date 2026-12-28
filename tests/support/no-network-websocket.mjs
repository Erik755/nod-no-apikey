// jsdom UI tests mount the chat screen, which opens a live WebSocket to the app server.
// Node 24 ships a built-in WebSocket that throws ERR_INVALID_ARG_TYPE from
// WebSocket.dispatchEvent when the connection errors (undici hands dispatchEvent an
// ErrorEvent), which kills the child process before any assertion runs.
// These tests never talk to a real socket, so replace it with an inert client that
// reports itself as closed and emits nothing.
class InertWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;

  constructor(url) {
    this.url = String(url ?? "");
    this.readyState = InertWebSocket.CLOSED;
    this.bufferedAmount = 0;
    this.onopen = null;
    this.onclose = null;
    this.onerror = null;
    this.onmessage = null;
  }

  addEventListener() {}
  removeEventListener() {}
  dispatchEvent() {
    return false;
  }
  send() {}
  close() {
    this.readyState = InertWebSocket.CLOSED;
  }
}

globalThis.WebSocket = InertWebSocket;
