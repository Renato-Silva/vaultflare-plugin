import { type ChangedMessage, normalizeServerUrl, toBase64Url, utf8, WS_PROTOCOL } from "./core/index.ts";

const PING_MS = 30_000;
const RECONNECT_MIN_MS = 2_000;
const RECONNECT_MAX_MS = 2 * 60_000;

/** Keeps a WebSocket open that says when another device has changed the vault. */
export class LiveUpdates {
  private socket: WebSocket | null = null;
  private reconnect: ReturnType<typeof setTimeout> | null = null;
  private ping: ReturnType<typeof setInterval> | null = null;
  private answered = true;
  private failures = 0;
  private stopped = true;
  private readonly url: string;

  constructor(
    serverUrl: string,
    vaultId: string,
    private readonly token: string,
    private readonly deviceId: string,
    private readonly onRemoteChange: () => void,
    private readonly createSocket = (url: string, protocols: string[]): WebSocket => new WebSocket(url, protocols),
  ) {
    this.url = `${normalizeServerUrl(serverUrl).replace(/^http/, "ws")}/v1/vaults/${vaultId}/ws`;
  }

  start(): void {
    this.stopped = false;
    this.connect();
  }

  /** Reconnects without waiting if the connection is down. Does nothing while stopped. */
  connect(): void {
    if (this.stopped || this.socket) return;
    if (this.reconnect !== null) clearTimeout(this.reconnect);
    this.reconnect = null;
    const socket = this.createSocket(this.url, [WS_PROTOCOL, toBase64Url(utf8(this.token))]);
    this.socket = socket;
    socket.onopen = () => {
      this.failures = 0;
      this.answered = true;
      this.ping = setInterval(() => this.checkAlive(), PING_MS);
      this.onRemoteChange(); // Something may have changed while disconnected.
    };
    socket.onmessage = (event) => {
      this.answered = true;
      if (typeof event.data !== "string" || event.data === "pong") return;
      try {
        const message = JSON.parse(event.data) as ChangedMessage;
        if (message.type === "changed" && message.deviceId !== this.deviceId) this.onRemoteChange();
      } catch {
        // Ignore messages this version does not understand.
      }
    };
    socket.onclose = () => this.dropped(socket);
  }

  stop(): void {
    this.stopped = true;
    if (this.reconnect !== null) clearTimeout(this.reconnect);
    const socket = this.socket;
    this.cleanUp();
    socket?.close();
  }

  private checkAlive(): void {
    const socket = this.socket;
    if (!socket) return;
    if (!this.answered) {
      // A dead connection may take minutes to report its close, so do not wait for that.
      socket.close();
      this.dropped(socket);
      return;
    }
    this.answered = false;
    socket.send("ping");
  }

  private dropped(socket: WebSocket): void {
    if (this.socket !== socket) return;
    this.cleanUp();
    if (this.stopped) return;
    const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_MIN_MS * 2 ** this.failures++);
    this.reconnect = setTimeout(() => this.connect(), delay * (0.5 + Math.random() / 2));
  }

  private cleanUp(): void {
    if (this.ping !== null) clearInterval(this.ping);
    this.ping = null;
    this.socket = null;
  }
}
