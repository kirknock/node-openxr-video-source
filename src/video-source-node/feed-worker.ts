/**
 * One video feed's worker thread: the connection to the phone
 * (VideoPanelAPI), the queue of access units, the H.264 decoder and the
 * frame slots the renderer reads (frame-slots.ts). Started by VideoFeed
 * (video-feed.ts) with a FeedWorkerData; nothing here waits for the
 * renderer, and the main thread never waits for this.
 *
 * Decoding runs one access unit per macrotask, so the socket is read between
 * pictures. When the decoder falls behind (the oldest waiting access unit is
 * more than 100 ms old, or 30 wait) everything up to the next keyframe is
 * dropped, the decoder flushed and a keyframe asked for (PROTOCOL.md section
 * 7): the picture skips ahead instead of lagging. Age, not count: frames
 * arrive in bursts. The same happens after a decoding error, and the decoder
 * starts over when the stream's size or profile changes.
 *
 * Every ~2 s the decoder's numbers go to the phone (STATS, shown in its UI)
 * and to the main thread.
 */
import { parentPort, workerData } from "node:worker_threads";
import type { DecoderKind } from "./video-pane-config.js";
import type { StreamConfig, VideoPacket } from "../video-source-api/protocol.js";
import { VideoPanelAPI, type FeedStatus, type StreamWish, type VideoMode } from "../video-source-api/video-panel-api.js";
import { FrameSlots } from "./frame-slots.js";
import { H264Decoder } from "./h264-decoder.js";

export interface FeedWorkerData {
  id: string;
  url: string;
  key: string;
  wish: StreamWish;
  paused: boolean;
  decoder: DecoderKind;
  vaapiDevice: string;
}

export interface FeedStats {
  decodedFps: number;
  droppedFrames: number;
  decoder: string;
}

/** Main thread → worker. */
export type FeedCommand = { cmd: "pause" } | { cmd: "resume"; wish?: StreamWish } | { cmd: "close" };

/** Worker → main thread. */
export type FeedEvent =
  | { type: "status"; status: FeedStatus }
  | { type: "capabilities"; name: string; modes: VideoMode[] }
  | { type: "config"; config: StreamConfig }
  | { type: "slots"; buffer: SharedArrayBuffer }
  | { type: "stats"; stats: FeedStats }
  | { type: "log"; level: "info" | "warn"; message: string }
  | { type: "closed" };

const MAX_AGE_MS = 100;
const MAX_WAITING = 30;
const STATS_MS = 2000;

interface Waiting {
  packet: VideoPacket;
  at: number;
}

const port = parentPort!;
const data = workerData as FeedWorkerData;
const post = (event: FeedEvent): void => port.postMessage(event);
const log = (message: string, level: "info" | "warn" = "info"): void => post({ type: "log", level, message });

let decoder: H264Decoder | null = null;
try {
  decoder = H264Decoder.open({ kind: data.decoder, vaapiDevice: data.vaapiDevice, log: (m) => log(m) });
} catch (err) {
  log(`${err instanceof Error ? err.message : String(err)}: this feed cannot show video`, "warn");
}

let slots: FrameSlots | null = null;
let rotation = 0;
let streamKey = "";
const queue: Waiting[] = [];
let waitForKeyframe = true;
let pumping = false;
let decoded = 0;
let dropped = 0;
let closing = false;

const api = new VideoPanelAPI(
  data.url,
  data.key,
  data.wish,
  {
    onStatus: (status) => {
      if (status.link !== "streaming") {
        dropped += queue.length;
        queue.length = 0;
        waitForKeyframe = true;
      }
      post({ type: "status", status });
    },
    onCapabilities: (caps) => post({ type: "capabilities", name: caps.name, modes: api.supportedModes() }),
    onConfig: (config) => {
      rotation = config.rotation;
      const key = `${config.width}x${config.height} ${config.profile}`;
      if (key !== streamKey) {
        // A new size or profile: the next frame is a keyframe, and the decoder starts over there.
        streamKey = key;
        waitForKeyframe = true;
        dropped += queue.length;
        queue.length = 0;
        decoder?.reset();
      }
      post({ type: "config", config });
    },
    onFrame: (packet) => {
      if (decoder === null) return;
      // The packet's bytes are a view into the record, which nothing else holds: keeping it is safe.
      queue.push({ packet, at: performance.now() });
      if (!pumping) {
        pumping = true;
        setImmediate(pump);
      }
    },
    onWarning: (message) => log(message, "warn"),
  },
  data.paused,
);

/** Drops everything waiting before the newest keyframe (all of it when there is none). */
function dropToKeyframe(why: string): void {
  let keyAt = -1;
  for (let i = queue.length - 1; i >= 0; i--) {
    if (queue[i].packet.keyframe) {
      keyAt = i;
      break;
    }
  }
  const n = keyAt < 0 ? queue.length : keyAt;
  queue.splice(0, n);
  dropped += n;
  waitForKeyframe = keyAt < 0;
  decoder?.flush();
  api.requestKeyframe();
  if (n > 0) log(`dropped ${n} frames (${why})`);
}

function pump(): void {
  if (closing || decoder === null) {
    pumping = false;
    return;
  }
  const oldest = queue[0];
  if (oldest === undefined) {
    pumping = false;
    return;
  }
  if (performance.now() - oldest.at > MAX_AGE_MS || queue.length > MAX_WAITING) dropToKeyframe("decoder behind");
  const next = queue.shift();
  if (next !== undefined) decodeOne(next.packet);
  setImmediate(pump);
}

function decodeOne(packet: VideoPacket): void {
  if (waitForKeyframe && !packet.keyframe) {
    dropped++;
    return;
  }
  waitForKeyframe = false;
  try {
    let size: { width: number; height: number } | null = null;
    const written = decoder!.decode(packet.data, packet.keyframe, (width, height) => {
      let target = slots?.writeTarget(width, height) ?? null;
      if (target === null) {
        slots = FrameSlots.create(width, height);
        post({ type: "slots", buffer: slots.buffer });
        target = slots.writeTarget(width, height);
      }
      size = { width, height };
      return target;
    });
    // No B-frames: one access unit completes at most one picture, written into the slot; publish it.
    if (written > 0 && size !== null && slots !== null) {
      const { width, height } = size;
      slots.publish(width, height, rotation, packet.ptsUs);
      decoded++;
    }
  } catch (err) {
    dropped++;
    waitForKeyframe = true;
    decoder!.flush();
    api.requestKeyframe();
    log(`decoding: ${err instanceof Error ? err.message : String(err)}`, "warn");
  }
}

let lastStats = performance.now();
const statsTimer = setInterval(() => {
  const now = performance.now();
  const stats: FeedStats = {
    decodedFps: Math.round((decoded * 10000) / (now - lastStats)) / 10,
    droppedFrames: dropped,
    decoder: decoder?.active ?? "none",
  };
  decoded = 0;
  lastStats = now;
  if (api.status.link === "streaming") api.sendStats(stats);
  post({ type: "stats", stats });
}, STATS_MS);

port.on("message", (command: FeedCommand) => {
  if (command.cmd === "pause") {
    api.pause();
    dropped += queue.length;
    queue.length = 0;
    waitForKeyframe = true;
  } else if (command.cmd === "resume") {
    api.resume(command.wish);
  } else if (command.cmd === "close") {
    closing = true;
    clearInterval(statsTimer);
    api.close();
    decoder?.close();
    decoder = null;
    post({ type: "closed" });
    port.close();
  }
});

api.connect();
