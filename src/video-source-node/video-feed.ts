/**
 * One video feed, as the main thread sees it: starts the feed's worker
 * (feed-worker.ts), passes it pause/resume, and hands the renderer the newest
 * decoded picture without waiting (latestFrame, from the shared frame slots).
 * Status, capabilities and stats arrive as worker messages, at most once per
 * frame turn (the XR frame loop gives the event loop one turn per frame);
 * pictures do not depend on those turns.
 *
 * The worker file is the .js next to this one in dist/, or the .ts under tsx
 * (workers inherit tsx through execArgv).
 */
import { extname } from "node:path";
import { Worker } from "node:worker_threads";
import type { DecoderKind } from "./video-pane-config.js";
import type { StreamConfig } from "../video-source-api/protocol.js";
import type { FeedStatus, StreamWish, VideoMode } from "../video-source-api/video-panel-api.js";
import type { FeedCommand, FeedEvent, FeedStats, FeedWorkerData } from "./feed-worker.js";
import { FrameSlots, type FrameView } from "./frame-slots.js";

export type { FeedStatus, StreamWish, VideoMode } from "../video-source-api/video-panel-api.js";
export type { FeedStats } from "./feed-worker.js";
export type { FrameView } from "./frame-slots.js";

export interface VideoFeedOptions {
  id: string;
  url: string;
  key: string;
  wish: StreamWish;
  paused?: boolean;
  decoder: DecoderKind;
  vaapiDevice: string;
}

export interface VideoFeedEvents {
  onStatus?(status: FeedStatus): void;
  /** The phone's name and modes (each connection, and when they change). */
  onCapabilities?(name: string, modes: VideoMode[]): void;
  onConfig?(config: StreamConfig): void;
  onStats?(stats: FeedStats): void;
}

const WORKER_URL = new URL(`./feed-worker${extname(import.meta.url)}`, import.meta.url);

export class VideoFeed {
  readonly id: string;
  private readonly worker: Worker;
  private slots: FrameSlots | null = null;
  private modes: VideoMode[] = [];
  private phoneName = "";
  private current: FeedStatus = { link: "connecting", message: "starting" };
  private paused: boolean;
  private lastStats: FeedStats | null = null;
  private config: StreamConfig | null = null;
  private closed = false;
  readonly events: VideoFeedEvents = {};

  constructor(options: VideoFeedOptions) {
    this.id = options.id;
    this.paused = options.paused === true;
    const workerData: FeedWorkerData = {
      id: options.id,
      url: options.url,
      key: options.key,
      wish: options.wish,
      paused: this.paused,
      decoder: options.decoder,
      vaapiDevice: options.vaapiDevice,
    };
    this.worker = new Worker(WORKER_URL, { workerData, name: `feed ${options.id}` });
    this.worker.on("message", (event: FeedEvent) => this.onEvent(event));
    this.worker.on("error", (err) => {
      console.error(`[feed ${this.id}] worker failed:`, err);
      this.setStatus({ link: "connecting", message: `the feed's worker failed: ${err.message}` });
    });
  }

  get status(): FeedStatus {
    return this.current;
  }

  get isPaused(): boolean {
    return this.paused;
  }

  /** The phone's name from its capabilities ("" until they arrive). */
  get name(): string {
    return this.phoneName;
  }

  get stats(): FeedStats | null {
    return this.lastStats;
  }

  get streamConfig(): StreamConfig | null {
    return this.config;
  }

  /** The sizes the phone offers, largest first (empty until its capabilities arrive). */
  supportedModes(): VideoMode[] {
    return this.modes;
  }

  /** The newest picture decoded since the last call, or null (never waits). The view is valid until the next call. */
  latestFrame(): FrameView | null {
    return this.slots?.takeLatest() ?? null;
  }

  pause(): void {
    this.paused = true;
    this.send({ cmd: "pause" });
  }

  /** Streams again; [wish] (a mode from supportedModes(), an fps) replaces the stream asked for so far. */
  resume(wish?: StreamWish): void {
    this.paused = false;
    this.send({ cmd: "resume", wish });
  }

  /** Stops the worker (closes the connection and the decoder). */
  async dispose(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const exited = new Promise<void>((resolve) => this.worker.once("exit", () => resolve()));
    this.worker.postMessage({ cmd: "close" } satisfies FeedCommand);
    const timeout = new Promise<void>((resolve) => setTimeout(resolve, 1000).unref());
    await Promise.race([exited, timeout]);
    await this.worker.terminate();
  }

  private send(command: FeedCommand): void {
    if (!this.closed) this.worker.postMessage(command);
  }

  private onEvent(event: FeedEvent): void {
    switch (event.type) {
      case "status":
        this.setStatus(event.status);
        break;
      case "capabilities":
        this.phoneName = event.name;
        this.modes = event.modes;
        this.events.onCapabilities?.(event.name, event.modes);
        break;
      case "config":
        this.config = event.config;
        this.events.onConfig?.(event.config);
        break;
      case "slots":
        this.slots = FrameSlots.attach(event.buffer);
        break;
      case "stats":
        this.lastStats = event.stats;
        this.events.onStats?.(event.stats);
        break;
      case "log":
        (event.level === "warn" ? console.warn : console.log)(`[feed ${this.id}] ${event.message}`);
        break;
      case "closed":
        break;
    }
  }

  private setStatus(status: FeedStatus): void {
    this.current = status;
    console.log(`[feed ${this.id}] ${status.link}: ${status.message}`);
    this.events.onStatus?.(status);
  }
}
