// Copied from node-openxr-android-camera-web/shared/xrcam/protocol.ts (each xrcam client keeps its own copy;
// PROTOCOL.md in node-openxr-android-camera-server): change them together.
/**
 * The xrcam wire protocol, client side (PROTOCOL.md, kept with the Android camera app): the handshake
 * MACs, the HKDF session keys and the AES-256-GCM records, with node:crypto.
 * The Android server's Crypto.kt does the same; the test vectors in
 * tests/camera-protocol-smoke.ts and CryptoTest.kt keep the two in step.
 * Also the payloads: v2 lets the client choose the stream (CAPABILITIES,
 * START, STOP, STATE; PROTOCOL.md sections 5 and 6), and the microphone
 * (AUDIO_START, AUDIO_STOP, AUDIO_STATE, AUDIO_DATA, AUDIO_LEVEL; section 8).
 */
import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const PROTOCOL_VERSION = 2;
export const WS_PATH = "/xrcam";
export const DEFAULT_PORT = 8787;
export const NONCE_BYTES = 32;

export const MSG_CONFIG = 0x01;
export const MSG_FRAME = 0x02;
export const MSG_CAPABILITIES = 0x03;
export const MSG_STATE = 0x04;
export const MSG_AUDIO_STATE = 0x05;
export const MSG_AUDIO_DATA = 0x06;
export const MSG_AUDIO_LEVEL = 0x07;
export const MSG_REQUEST_KEYFRAME = 0x10;
export const MSG_STATS = 0x11;
export const MSG_GET_CAPABILITIES = 0x12;
export const MSG_START = 0x13;
export const MSG_STOP = 0x14;
export const MSG_AUDIO_START = 0x15;
export const MSG_AUDIO_STOP = 0x16;

/** AUDIO_DATA flags. */
export const AUDIO_SEGMENT_START = 1;
export const AUDIO_SEGMENT_END = 2;
const AUDIO_HEADER_BYTES = 18;

export const CLOSE_PROTOCOL = 4400;
export const CLOSE_AUTH = 4401;
export const CLOSE_TIMEOUT = 4408;
export const CLOSE_REPLACED = 4409;

const COUNTER_BYTES = 8;
const TAG_BYTES = 16;

export interface StreamConfig {
  codec: "h264";
  width: number;
  height: number;
  fps: number;
  bitrateBps: number;
  profile: string;
  /** Degrees clockwise (0, 90, 180, 270) that turn the pictures upright; 0 when the server sends none. */
  rotation: number;
  /** The camera makes this size itself (false: the phone's GPU scales it); true when the server sends none. */
  native: boolean;
}

export interface Size {
  width: number;
  height: number;
}

/** One size the phone can stream, from CAPABILITIES. */
export interface CameraMode extends Size {
  native: boolean;
  /** What a non-native mode is scaled down from. */
  source?: Size;
  /** The rates the camera captures at, ascending. */
  captureFps: number[];
  /** Whole rates from min to max can be sent. */
  fps: { min: number; max: number };
}

export type Rotation = "auto" | 0 | 90 | 180 | 270;

export interface Capabilities {
  /** The name set in the phone's settings, to tell phones apart ("" when the phone sends none). */
  name: string;
  camera: { id: string; facing: string; sensorOrientation: number };
  codec: "h264";
  encoder: string;
  profiles: string[];
  bitrateBps: { min: number; max: number };
  rotation: Rotation[];
  /** Largest first. */
  modes: CameraMode[];
  /**
   * The camera's video in one place: whether START may be sent ([enabled], else [reason]) and what can be asked
   * for (the same codec, encoder, profiles, bitrate range, rotations and modes as above). Described even when off.
   */
  video: VideoCapabilities;
  /** The microphone: whether AUDIO_START may be sent and its codecs, rates and sources (described even when off). */
  audio: AudioCapabilities;
}

export interface VideoCapabilities {
  /** Whether START may be sent. */
  enabled: boolean;
  /** Why not enabled ("off in settings", "no camera permission"). */
  reason?: string;
  camera: Capabilities["camera"];
  codec: "h264";
  encoder: string;
  profiles: string[];
  bitrateBps: { min: number; max: number };
  rotation: Rotation[];
  /** Largest first. */
  modes: CameraMode[];
}

export type AudioCodec = "pcm_s16le" | "opus";
export type AudioSource = "voice_recognition" | "mic";
/** What AUDIO_STATE reports: also voice_communication, which a Bluetooth input is always recorded with. */
export type AudioStateSource = AudioSource | "voice_communication";
export type AudioInputType = "builtin" | "bluetooth" | "usb" | "wired";

/** One microphone the phone can record from (CAPABILITIES' audio.inputs). */
export interface AudioInput {
  /** "builtin", "wired", "bt:<address>", "ble:<address>", "usb:<address>"; stable across reconnects. */
  id: string;
  type: AudioInputType;
  name: string;
  /** The link's rate, when the phone knows a single one (Bluetooth: 8000 or 16000). */
  sampleRate?: number;
}

export const BUILTIN_INPUT: AudioInput = { id: "builtin", type: "builtin", name: "Phone microphone" };

export interface AudioCapabilities {
  /** Whether AUDIO_START may be sent. */
  enabled: boolean;
  /** Why not enabled ("off in settings", "no microphone permission", …). */
  reason?: string;
  codecs: AudioCodec[];
  /** PCM rates; Opus is always 48000. */
  sampleRates: number[];
  opusBitrateBps?: { min: number; max: number };
  sources: AudioSource[];
  /** The microphones connected now, the phone's own first ([BUILTIN_INPUT] for a phone that sends none). */
  inputs: AudioInput[];
  thresholdDbfs: { min: number; max: number };
}

/** AUDIO_START. [thresholdDbfs] null sends everything, as one segment. */
export interface AudioStartRequest {
  codec: AudioCodec;
  sampleRate: number;
  /** Opus only. */
  bitrateBps?: number;
  source: AudioSource;
  /** An id from audio.inputs; the phone refuses one that is not connected. */
  input: string;
  thresholdDbfs: number | null;
  prerollMs: number;
  hangoverMs: number;
  levels: boolean;
}

/** AUDIO_STATE: the audio as it now runs (when [on]), and why not or what was refused ([error]). */
export interface AudioState {
  on: boolean;
  codec?: AudioCodec;
  sampleRate?: number;
  bitrateBps?: number;
  /** What Android records with: voice_communication on a Bluetooth input, whatever was asked. */
  source?: AudioStateSource;
  input?: string;
  thresholdDbfs?: number | null;
  prerollMs?: number;
  hangoverMs?: number;
  levels?: boolean;
  /** Opus: the RFC 7845 identification header, base64. */
  opusHead?: string;
  /** Android gives the capture zeros (privacy toggle, or another app has the microphone). */
  silenced?: boolean;
  error: string | null;
}

/** One AUDIO_DATA record. */
export interface AudioPacket {
  /** First record of [segment]. */
  start: boolean;
  /** Last record of [segment] (its audio may be empty). */
  end: boolean;
  segment: number;
  seq: number;
  /** Capture time of the first sample, on the phone's monotonic clock. */
  ptsUs: number;
  /** PCM s16le samples, or Opus packets each prefixed with a 2-byte big-endian length; a view into the record. */
  data: Uint8Array;
}

export interface AudioLevel {
  rmsDbfs: number;
  peakDbfs: number;
  gateOpen: boolean;
}

export interface StartRequest extends Size {
  fps: number;
  bitrateBps: number;
  profile: string;
  rotation: Rotation;
}

/** STATE: whether frames are being sent, and why not when something failed. */
export interface ServerState {
  streaming: boolean;
  error: string | null;
}

export interface VideoPacket {
  keyframe: boolean;
  ptsUs: number;
  /** One Annex-B access unit; a view into the decrypted record. */
  data: Uint8Array;
}

function hmac(key: Uint8Array, ...parts: Uint8Array[]): Buffer {
  const h = createHmac("sha256", key);
  for (const p of parts) h.update(p);
  return h.digest();
}

const ascii = (s: string): Buffer => Buffer.from(s, "ascii");

export function clientMac(key: Uint8Array, serverNonce: Uint8Array, clientNonce: Uint8Array): Buffer {
  return hmac(key, ascii("xrcam-c"), serverNonce, clientNonce);
}

export function serverMac(key: Uint8Array, serverNonce: Uint8Array, clientNonce: Uint8Array): Buffer {
  return hmac(key, ascii("xrcam-s"), serverNonce, clientNonce);
}

/** Constant-time comparison of two MACs (false for different lengths). */
export function macEquals(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

export interface SessionKeys {
  s2c: Buffer;
  c2s: Buffer;
}

/** HKDF-SHA256 with one 32-byte output block per direction. */
export function deriveSessionKeys(key: Uint8Array, serverNonce: Uint8Array, clientNonce: Uint8Array): SessionKeys {
  const prk = hmac(Buffer.concat([serverNonce, clientNonce]), key);
  const expand = (info: string): Buffer => hmac(prk, ascii(info), Uint8Array.of(1));
  return { s2c: expand("xrcam-v1 s2c"), c2s: expand("xrcam-v1 c2s") };
}

export function newNonce(): Buffer {
  return randomBytes(NONCE_BYTES);
}

export class ProtocolError extends Error {}

function gcmNonce(counter: bigint): Buffer {
  const nonce = Buffer.alloc(12);
  nonce.writeBigUInt64BE(counter, 4);
  return nonce;
}

/** Seals records for one direction; the counter advances by one per record. */
export class RecordSealer {
  private counter = 0n;
  constructor(private readonly key: Uint8Array) {}

  seal(plaintext: Uint8Array): Buffer {
    const counter = this.counter++;
    const cipher = createCipheriv("aes-256-gcm", this.key, gcmNonce(counter));
    const head = Buffer.alloc(COUNTER_BYTES);
    head.writeBigUInt64BE(counter);
    const body = cipher.update(plaintext);
    const tail = cipher.final();
    return Buffer.concat([head, body, tail, cipher.getAuthTag()]);
  }
}

/** Opens records for one direction; anything but the next counter or a bad tag throws ProtocolError. */
export class RecordOpener {
  private expected = 0n;
  constructor(private readonly key: Uint8Array) {}

  open(record: Uint8Array): Buffer {
    if (record.length < COUNTER_BYTES + TAG_BYTES) throw new ProtocolError("record too short");
    const buf = Buffer.from(record.buffer, record.byteOffset, record.byteLength);
    const counter = buf.readBigUInt64BE(0);
    if (counter !== this.expected) throw new ProtocolError(`record counter ${counter}, expected ${this.expected}`);
    const decipher = createDecipheriv("aes-256-gcm", this.key, gcmNonce(counter));
    decipher.setAuthTag(buf.subarray(buf.length - TAG_BYTES));
    try {
      const out = Buffer.concat([decipher.update(buf.subarray(COUNTER_BYTES, buf.length - TAG_BYTES)), decipher.final()]);
      this.expected++;
      return out;
    } catch {
      throw new ProtocolError("record authentication failed");
    }
  }
}

export type Payload =
  | { type: typeof MSG_CONFIG; config: StreamConfig }
  | { type: typeof MSG_FRAME; packet: VideoPacket }
  /** [text]: the document as the phone sent it (its "Show capabilities" shows the same). */
  | { type: typeof MSG_CAPABILITIES; capabilities: Capabilities; text: string }
  | { type: typeof MSG_STATE; state: ServerState }
  | { type: typeof MSG_AUDIO_STATE; state: AudioState }
  | { type: typeof MSG_AUDIO_DATA; packet: AudioPacket }
  | { type: typeof MSG_AUDIO_LEVEL; level: AudioLevel }
  | { type: "unknown"; code: number };

export function parsePayload(plain: Buffer): Payload {
  if (plain.length < 1) throw new ProtocolError("empty payload");
  const type = plain[0];
  if (type === MSG_CONFIG) {
    const config = JSON.parse(plain.subarray(1).toString("utf8")) as StreamConfig;
    if (config.codec !== "h264" || !(config.width > 0) || !(config.height > 0)) throw new ProtocolError(`bad config ${plain.subarray(1).toString("utf8")}`);
    const r = Number(config.rotation ?? 0);
    config.rotation = Number.isInteger(r) && r % 90 === 0 ? ((r % 360) + 360) % 360 : 0;
    config.native = config.native !== false;
    return { type, config };
  }
  if (type === MSG_CAPABILITIES) {
    const text = plain.subarray(1).toString("utf8");
    return { type, capabilities: parseCapabilities(text), text };
  }
  if (type === MSG_STATE) {
    const state = JSON.parse(plain.subarray(1).toString("utf8")) as ServerState;
    if (typeof state.streaming !== "boolean") throw new ProtocolError("bad state");
    return { type, state: { streaming: state.streaming, error: typeof state.error === "string" ? state.error : null } };
  }
  if (type === MSG_FRAME) {
    if (plain.length < 10) throw new ProtocolError("frame too short");
    const keyframe = (plain[1] & 1) !== 0;
    const ptsUs = Number(plain.readBigInt64BE(2));
    return { type, packet: { keyframe, ptsUs, data: plain.subarray(10) } };
  }
  if (type === MSG_AUDIO_DATA) {
    if (plain.length < AUDIO_HEADER_BYTES) throw new ProtocolError("audio data too short");
    const flags = plain[1];
    return {
      type,
      packet: {
        start: (flags & AUDIO_SEGMENT_START) !== 0,
        end: (flags & AUDIO_SEGMENT_END) !== 0,
        segment: plain.readUInt32BE(2),
        seq: plain.readUInt32BE(6),
        ptsUs: Number(plain.readBigInt64BE(10)),
        data: plain.subarray(AUDIO_HEADER_BYTES),
      },
    };
  }
  if (type === MSG_AUDIO_STATE) {
    const state = JSON.parse(plain.subarray(1).toString("utf8")) as AudioState;
    if (typeof state.on !== "boolean") throw new ProtocolError("bad audio state");
    state.error = typeof state.error === "string" ? state.error : null;
    return { type, state };
  }
  if (type === MSG_AUDIO_LEVEL) {
    const level = JSON.parse(plain.subarray(1).toString("utf8")) as AudioLevel;
    if (!Number.isFinite(level.rmsDbfs) || !Number.isFinite(level.peakDbfs)) throw new ProtocolError("bad audio level");
    return { type, level: { rmsDbfs: level.rmsDbfs, peakDbfs: level.peakDbfs, gateOpen: level.gateOpen === true } };
  }
  return { type: "unknown", code: type };
}

export const NO_AUDIO: AudioCapabilities = { enabled: false, reason: "not supported by the phone", codecs: [], sampleRates: [], sources: [], inputs: [BUILTIN_INPUT], thresholdDbfs: { min: -90, max: 0 } };

/** The capabilities' "audio" (its codecs and rates even when off), or NO_AUDIO for a phone that sends none. */
function parseAudioCapabilities(audio: unknown): AudioCapabilities {
  if (typeof audio !== "object" || audio === null) return NO_AUDIO;
  const a = audio as Partial<AudioCapabilities>;
  const enabled = a.enabled === true && Array.isArray(a.codecs) && a.codecs.length > 0;
  const reason = typeof a.reason === "string" ? a.reason : a.enabled === true ? "no codec" : "off";
  if (!Array.isArray(a.codecs) || !Array.isArray(a.sampleRates)) return { ...NO_AUDIO, reason };
  return {
    enabled,
    ...(enabled ? {} : { reason }),
    codecs: a.codecs.filter((c): c is AudioCodec => c === "pcm_s16le" || c === "opus"),
    sampleRates: a.sampleRates.filter((r) => Number.isInteger(r) && r > 0),
    ...(a.opusBitrateBps !== undefined ? { opusBitrateBps: a.opusBitrateBps } : {}),
    sources: Array.isArray(a.sources) && a.sources.length > 0 ? a.sources : ["voice_recognition"],
    inputs: parseAudioInputs(a.inputs),
    thresholdDbfs: a.thresholdDbfs ?? { min: -90, max: 0 },
  };
}

const INPUT_TYPES: readonly string[] = ["builtin", "bluetooth", "usb", "wired"];

/** The well-formed inputs, the phone's own always among them (first when the phone did not list it). */
function parseAudioInputs(inputs: unknown): AudioInput[] {
  const ok = Array.isArray(inputs)
    ? inputs.filter((i): i is AudioInput => typeof i === "object" && i !== null && typeof i.id === "string" && typeof i.name === "string" && INPUT_TYPES.includes(i.type))
    : [];
  const out = ok.map((i) => ({ id: i.id, type: i.type, name: i.name, ...(Number.isInteger(i.sampleRate) && i.sampleRate! > 0 ? { sampleRate: i.sampleRate } : {}) }));
  return out.some((i) => i.id === BUILTIN_INPUT.id) ? out : [BUILTIN_INPUT, ...out];
}

export function parseCapabilities(text: string): Capabilities {
  const caps = JSON.parse(text) as Capabilities;
  const okRange = (r: { min: number; max: number } | undefined): boolean => r !== undefined && Number.isFinite(r.min) && Number.isFinite(r.max) && r.min <= r.max;
  if (caps.codec !== "h264" || !Array.isArray(caps.modes) || !Array.isArray(caps.profiles) || !okRange(caps.bitrateBps)) {
    throw new ProtocolError(`bad capabilities ${text.slice(0, 200)}`);
  }
  for (const m of caps.modes) {
    if (!(m.width > 0) || !(m.height > 0) || typeof m.native !== "boolean" || !okRange(m.fps) || !Array.isArray(m.captureFps)) {
      throw new ProtocolError(`bad capabilities mode ${JSON.stringify(m)}`);
    }
  }
  if (!Array.isArray(caps.rotation)) caps.rotation = ["auto"];
  if (typeof caps.name !== "string") caps.name = "";
  caps.audio = parseAudioCapabilities(caps.audio);
  // On the wire "video" only says whether it is on (a phone that sends none, from before the setting, streams);
  // here it also gathers what the client can ask for.
  const video = caps.video as { enabled?: unknown; reason?: unknown } | undefined;
  const off = video?.enabled === false;
  caps.video = {
    enabled: !off,
    ...(off ? { reason: typeof video.reason === "string" ? video.reason : "off" } : {}),
    camera: caps.camera,
    codec: caps.codec,
    encoder: caps.encoder,
    profiles: caps.profiles,
    bitrateBps: caps.bitrateBps,
    rotation: caps.rotation,
    modes: caps.modes,
  };
  return caps;
}

/** [capabilities] as the phone sends them: "video" carries only enabled and reason (the rest is at the top). */
export function encodeCapabilities(capabilities: Capabilities | string): Buffer {
  const wire = (c: Capabilities): unknown => ({ ...c, video: { enabled: c.video.enabled, ...(c.video.reason !== undefined ? { reason: c.video.reason } : {}) } });
  const text = typeof capabilities === "string" ? capabilities : JSON.stringify(wire(capabilities), null, 2);
  return Buffer.concat([Uint8Array.of(MSG_CAPABILITIES), Buffer.from(text, "utf8")]);
}

export function encodeState(state: ServerState): Buffer {
  return Buffer.concat([Uint8Array.of(MSG_STATE), Buffer.from(JSON.stringify(state), "utf8")]);
}

export function encodeStart(request: StartRequest): Buffer {
  return Buffer.concat([Uint8Array.of(MSG_START), Buffer.from(JSON.stringify(request), "utf8")]);
}

/** A START body: rejects what PROTOCOL.md does not allow (the fake servers use it). */
export function parseStart(body: Buffer): StartRequest {
  const r = JSON.parse(body.toString("utf8")) as StartRequest;
  const whole = (n: unknown): boolean => Number.isInteger(n) && (n as number) > 0;
  if (!whole(r.width) || !whole(r.height) || !whole(r.fps) || !whole(r.bitrateBps) || typeof r.profile !== "string") {
    throw new ProtocolError(`bad start ${body.toString("utf8")}`);
  }
  if (!["auto", 0, 90, 180, 270].includes(r.rotation)) throw new ProtocolError(`bad start rotation ${String(r.rotation)}`);
  return r;
}

export function encodeStop(): Buffer {
  return Buffer.of(MSG_STOP);
}

export function encodeGetCapabilities(): Buffer {
  return Buffer.of(MSG_GET_CAPABILITIES);
}

export function encodeConfig(config: StreamConfig): Buffer {
  return Buffer.concat([Uint8Array.of(MSG_CONFIG), Buffer.from(JSON.stringify(config), "utf8")]);
}

export function encodeFrame(packet: VideoPacket): Buffer {
  const head = Buffer.alloc(10);
  head[0] = MSG_FRAME;
  head[1] = packet.keyframe ? 1 : 0;
  head.writeBigInt64BE(BigInt(packet.ptsUs), 2);
  return Buffer.concat([head, packet.data]);
}

export function encodeRequestKeyframe(): Buffer {
  return Buffer.of(MSG_REQUEST_KEYFRAME);
}

export function encodeStats(stats: { decodedFps: number; droppedFrames: number; decoder: string }): Buffer {
  return Buffer.concat([Uint8Array.of(MSG_STATS), Buffer.from(JSON.stringify(stats), "utf8")]);
}

export function encodeAudioStart(request: AudioStartRequest): Buffer {
  return Buffer.concat([Uint8Array.of(MSG_AUDIO_START), Buffer.from(JSON.stringify(request), "utf8")]);
}

export function encodeAudioStop(): Buffer {
  return Buffer.of(MSG_AUDIO_STOP);
}

/** An AUDIO_START body, with PROTOCOL.md's defaults for what is missing (the fake servers use it). */
export function parseAudioStart(body: Buffer): AudioStartRequest {
  const o = JSON.parse(body.toString("utf8")) as Partial<AudioStartRequest>;
  const codec = o.codec ?? "pcm_s16le";
  const sampleRate = o.sampleRate ?? (codec === "opus" ? 48000 : 16000);
  const r: AudioStartRequest = {
    codec,
    sampleRate,
    bitrateBps: codec === "opus" ? (o.bitrateBps ?? 24000) : sampleRate * 16,
    source: o.source ?? "voice_recognition",
    input: o.input ?? BUILTIN_INPUT.id,
    thresholdDbfs: o.thresholdDbfs === undefined ? -45 : o.thresholdDbfs,
    prerollMs: o.prerollMs ?? 300,
    hangoverMs: o.hangoverMs ?? 600,
    levels: o.levels === true,
  };
  if (typeof r.codec !== "string" || typeof r.input !== "string" || !Number.isInteger(r.sampleRate) || (r.thresholdDbfs !== null && !Number.isFinite(r.thresholdDbfs))) {
    throw new ProtocolError(`bad audio start ${body.toString("utf8")}`);
  }
  return r;
}

export function encodeAudioState(state: AudioState): Buffer {
  return Buffer.concat([Uint8Array.of(MSG_AUDIO_STATE), Buffer.from(JSON.stringify(state), "utf8")]);
}

export function encodeAudioData(packet: Omit<AudioPacket, "start" | "end"> & { start?: boolean; end?: boolean }): Buffer {
  const head = Buffer.alloc(AUDIO_HEADER_BYTES);
  head[0] = MSG_AUDIO_DATA;
  head[1] = (packet.start === true ? AUDIO_SEGMENT_START : 0) | (packet.end === true ? AUDIO_SEGMENT_END : 0);
  head.writeUInt32BE(packet.segment, 2);
  head.writeUInt32BE(packet.seq, 6);
  head.writeBigInt64BE(BigInt(packet.ptsUs), 10);
  return Buffer.concat([head, packet.data]);
}

export function encodeAudioLevel(level: AudioLevel): Buffer {
  return Buffer.concat([Uint8Array.of(MSG_AUDIO_LEVEL), Buffer.from(JSON.stringify(level), "utf8")]);
}

/** The Opus packets of an AUDIO_DATA record (each prefixed with its 2-byte big-endian length). */
export function splitOpusPackets(data: Uint8Array): Uint8Array[] {
  const packets: Uint8Array[] = [];
  let at = 0;
  while (at + 2 <= data.length) {
    const length = (data[at] << 8) | data[at + 1];
    if (at + 2 + length > data.length) throw new ProtocolError("truncated Opus packet");
    packets.push(data.subarray(at + 2, at + 2 + length));
    at += 2 + length;
  }
  if (at !== data.length) throw new ProtocolError("trailing byte after Opus packets");
  return packets;
}

/** The inverse of splitOpusPackets. */
export function joinOpusPackets(packets: Uint8Array[]): Buffer {
  return Buffer.concat(packets.flatMap((p) => [Buffer.from([p.length >> 8, p.length & 0xff]), p]));
}
