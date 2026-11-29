/**
 * The lasting connection to one phone's camera (xrcam protocol v2,
 * PROTOCOL.md in node-openxr-android-camera-server): connects, keeps what the
 * phone said (capabilities, CONFIG, STATE), asks for the stream and passes the
 * frames on. No Babylon, no decoding: it runs in the feed's worker
 * (video-source-node/feed-worker.ts).
 *
 * Keeps trying. A dropped or refused connection is retried with backoff (1 s
 * doubling to 10 s). A wrong key, another protocol version or another client
 * taking the phone (4409) is retried every 30 s, with the reason in the
 * status, so the pane can say why it waits. A stream that goes quiet (no FRAME
 * for 3 s while the phone says it streams) counts as a lost connection.
 *
 * The stream asked for is a StreamWish, fitted to the phone's capabilities by
 * chooseStart when they arrive (each connection): pause() sends STOP and
 * keeps the connection, resume() sends START again.
 */
import {
  MSG_CAPABILITIES,
  MSG_CONFIG,
  MSG_FRAME,
  MSG_STATE,
  encodeRequestKeyframe,
  encodeStart,
  encodeStats,
  encodeStop,
  type Capabilities,
  type Payload,
  type ServerState,
  type StartRequest,
  type StreamConfig,
  type VideoPacket,
} from "./protocol.js";
import { chooseStart, type StreamWish } from "./stream-choice.js";
import { XrcamSocket, type CloseInfo } from "./xrcam-socket.js";

export type { StreamWish } from "./stream-choice.js";

const RETRY_MIN_MS = 1000;
const RETRY_MAX_MS = 10_000;
/** After a wrong key, another protocol version, or another client taking the phone. */
const RETRY_REFUSED_MS = 30_000;
const KEYFRAME_REQUEST_GAP_MS = 500;
const STALL_MS = 3000;

/**
 * connecting: no connection yet (or retrying); waiting: connected, no stream
 * (asked for, refused, or the camera is busy); streaming: frames come;
 * paused: connected and stopped on purpose.
 */
export type FeedLink = "connecting" | "waiting" | "streaming" | "paused";

export interface FeedStatus {
  link: FeedLink;
  /** For people: what is happening, or what went wrong. */
  message: string;
}

/** One stream size the phone offers, with the rates it can send at it. */
export interface VideoMode {
  width: number;
  height: number;
  /** The camera makes this size itself (otherwise the phone scales it down on its GPU). */
  native: boolean;
  fps: { min: number; max: number };
}

export interface VideoPanelAPIEvents {
  onStatus?(status: FeedStatus): void;
  onCapabilities?(capabilities: Capabilities): void;
  /** The stream's parameters; when the size or profile changed, the next frame is a keyframe. */
  onConfig?(config: StreamConfig): void;
  /** One access unit; [packet.data] is a view into the decrypted record, valid during the call. */
  onFrame?(packet: VideoPacket): void;
  /** chooseStart changed something about the wish (not offered, out of range). */
  onWarning?(message: string): void;
}

export class VideoPanelAPI {
  private socket: XrcamSocket | null = null;
  private wanted = false;
  private paused: boolean;
  private retryMs = RETRY_MIN_MS;
  private retryTimer: NodeJS.Timeout | null = null;
  private stallTimer: NodeJS.Timeout | null = null;
  private lastFrameAt = 0;
  private lastKeyframeRequest = 0;
  private caps: Capabilities | null = null;
  private config: StreamConfig | null = null;
  private state: ServerState | null = null;
  private current: FeedStatus = { link: "connecting", message: "not connected" };

  /**
   * [url]: ws://<phone>:8787/xrcam; [key]: the shared key from the phone's
   * settings; [wish]: the stream to ask for; [paused]: connect without starting it.
   */
  constructor(
    readonly url: string,
    private readonly key: string,
    private wish: StreamWish,
    private readonly events: VideoPanelAPIEvents = {},
    paused = false,
  ) {
    this.paused = paused;
  }

  get status(): FeedStatus {
    return this.current;
  }

  get capabilities(): Capabilities | null {
    return this.caps;
  }

  get streamConfig(): StreamConfig | null {
    return this.config;
  }

  /** The sizes the phone offers, largest first, from its last CAPABILITIES (empty before the first). */
  supportedModes(): VideoMode[] {
    return (this.caps?.modes ?? []).map((m) => ({ width: m.width, height: m.height, native: m.native, fps: { ...m.fps } }));
  }

  connect(): void {
    this.wanted = true;
    if (this.socket !== null || this.retryTimer !== null) return;
    this.open();
  }

  /** Disconnects for good (until connect()). */
  close(): void {
    this.wanted = false;
    this.clearTimers();
    const s = this.socket;
    this.socket = null;
    s?.close("client closed");
    this.setStatus("connecting", "closed");
  }

  /** Stops the stream; the connection stays, and the phone keeps its camera pipeline briefly for a quick resume. */
  pause(): void {
    this.paused = true;
    this.socket?.send(encodeStop());
    if (this.socket?.ready === true) this.setStatus("paused", "paused");
  }

  /** Asks for the stream again ([wish] replaces the one given so far). */
  resume(wish?: StreamWish): void {
    if (wish !== undefined) this.wish = wish;
    this.paused = false;
    this.sendStart();
  }

  /** Asks the phone for an IDR now (at most one request per 500 ms). */
  requestKeyframe(): void {
    const now = Date.now();
    if (now - this.lastKeyframeRequest < KEYFRAME_REQUEST_GAP_MS) return;
    if (this.socket?.send(encodeRequestKeyframe()) === true) this.lastKeyframeRequest = now;
  }

  /** The decoder's numbers, shown in the phone's UI (send every ~2 s). */
  sendStats(stats: { decodedFps: number; droppedFrames: number; decoder: string }): void {
    this.socket?.send(encodeStats(stats));
  }

  private open(): void {
    this.retryTimer = null;
    this.setStatus("connecting", `connecting to ${this.url}`);
    const socket = new XrcamSocket(this.url, this.key, {
      onReady: () => {
        this.retryMs = RETRY_MIN_MS;
        // The phone sends CAPABILITIES right after auth-ok; START follows them.
        this.setStatus(this.paused ? "paused" : "waiting", this.paused ? "paused" : "connected, waiting for the phone's capabilities");
      },
      onPayload: (payload) => this.onPayload(payload),
      onClose: (info) => this.onClose(socket, info),
    });
    this.socket = socket;
  }

  private onPayload(payload: Payload): void {
    if (payload.type === MSG_FRAME) {
      this.lastFrameAt = Date.now();
      if (this.current.link !== "streaming" && !this.paused) this.setStatus("streaming", this.describeStream());
      this.events.onFrame?.(payload.packet);
      return;
    }
    if (payload.type === MSG_CAPABILITIES) {
      const first = this.caps === null || this.current.link === "waiting";
      this.caps = payload.capabilities;
      this.events.onCapabilities?.(payload.capabilities);
      // Each connection starts the stream once its capabilities are in.
      if (first && !this.paused && this.state?.streaming !== true) this.sendStart();
      return;
    }
    if (payload.type === MSG_CONFIG) {
      this.config = payload.config;
      this.events.onConfig?.(payload.config);
      return;
    }
    if (payload.type === MSG_STATE) {
      this.state = payload.state;
      if (payload.state.streaming) {
        this.lastFrameAt = Date.now();
        this.armStallTimer();
      } else {
        this.clearStallTimer();
        if (this.paused) this.setStatus("paused", "paused");
        else this.setStatus("waiting", payload.state.error ?? "the phone is not streaming");
      }
    }
  }

  private onClose(socket: XrcamSocket, info: CloseInfo): void {
    if (this.socket !== socket) return;
    this.socket = null;
    this.state = null;
    this.clearStallTimer();
    if (!this.wanted) return;
    const refused = info.kind === "auth-failed" || info.kind === "replaced" || info.kind === "version";
    const delay = refused ? RETRY_REFUSED_MS : this.retryMs;
    if (!refused) this.retryMs = Math.min(RETRY_MAX_MS, this.retryMs * 2);
    this.setStatus("connecting", `${info.message}; retrying in ${Math.round(delay / 1000)} s`);
    this.retryTimer = setTimeout(() => this.open(), delay);
  }

  private sendStart(): void {
    if (this.socket?.ready !== true) return;
    if (this.caps === null) return; // started when the capabilities arrive
    if (this.caps.video.enabled === false) {
      this.setStatus("waiting", `the phone's video is off (${this.caps.video.reason ?? "settings"})`);
      return;
    }
    const choice = chooseStart(this.caps, this.wish);
    if (choice === null) {
      this.setStatus("waiting", "the phone offers no video mode");
      return;
    }
    for (const warning of choice.warnings) this.events.onWarning?.(warning);
    this.socket.send(encodeStart(choice.request));
    this.setStatus("waiting", `asked for ${describeRequest(choice.request)}`);
  }

  private armStallTimer(): void {
    this.clearStallTimer();
    this.stallTimer = setInterval(() => {
      if (this.paused || this.state?.streaming !== true) return;
      if (Date.now() - this.lastFrameAt < STALL_MS) return;
      // TCP can hang for minutes on a vanished phone; treat silence as a lost connection.
      this.socket?.close(`no video for ${STALL_MS / 1000} s`);
    }, 500);
    this.stallTimer.unref();
  }

  private clearStallTimer(): void {
    if (this.stallTimer !== null) clearInterval(this.stallTimer);
    this.stallTimer = null;
  }

  private clearTimers(): void {
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.clearStallTimer();
  }

  private describeStream(): string {
    const c = this.config;
    return c === null ? "streaming" : `${c.width}x${c.height} @${c.fps} fps`;
  }

  private setStatus(link: FeedLink, message: string): void {
    if (this.current.link === link && this.current.message === message) return;
    this.current = { link, message };
    this.events.onStatus?.(this.current);
  }
}

function describeRequest(r: StartRequest): string {
  return `${r.width}x${r.height} @${r.fps} fps, ${(r.bitrateBps / 1e6).toFixed(1)} Mbps ${r.profile}`;
}
