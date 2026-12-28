class InertWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;

  constructor(url) {
    this.url = String(url ?? '');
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
