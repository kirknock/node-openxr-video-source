/**
 * The fake phone's microphone, for the audio loopback test and the fake
 * camera server: what the Android app's AudioCapture does, over a test signal
 * instead of a microphone, and faster than real time.
 *
 * PCM: the signal (TEST_SIGNAL_MS long, looped) goes through the same voice
 * gate as the phone's (a port of VoiceGate.kt: pre-roll, hangover, numbered
 * segments) in 20 ms frames, and out as AUDIO_DATA records of up to 5 frames,
 * a segment's last record flagged; AUDIO_LEVEL every 12 frames when asked.
 * Opus: the records of a recording from the phone (audio-fixture.ts) are
 * played back as they are, its gate already applied, looped with their
 * segment numbers moved on.
 *
 * The signal: 500 ms of silence, a 1 s burst of 440 Hz at -20 dBFS (RMS),
 * 1 s of silence, another burst, 500 ms of silence.
 */
import type { AudioCapabilities, AudioInput, AudioPacket, AudioStartRequest, AudioState } from "../../src/video-source-api/protocol.js";
import { BUILTIN_INPUT, encodeAudioData, encodeAudioLevel, splitOpusPackets } from "../../src/video-source-api/protocol.js";

/** A Bluetooth headset that is connected (the fake server can take it away, --headset-leaves). */
export const FAKE_HEADSET: AudioInput = { id: "bt:00:11:22:33:44:55", type: "bluetooth", name: "Fake headset", sampleRate: 16000 };

export const FAKE_AUDIO_CAPS: AudioCapabilities = {
  enabled: true,
  codecs: ["pcm_s16le", "opus"],
  sampleRates: [16000, 24000, 48000],
  opusBitrateBps: { min: 6000, max: 64000 },
  sources: ["voice_recognition", "mic"],
  inputs: [BUILTIN_INPUT, FAKE_HEADSET],
  thresholdDbfs: { min: -90, max: 0 },
};

export const FRAME_MS = 20;
const FRAMES_PER_RECORD = 5;
const LEVEL_FRAMES = 12;
const FLOOR_DBFS = -90;
export const TEST_SIGNAL_MS = 4000;
/** Where the bursts are in the signal, in ms. */
export const BURSTS: [number, number][] = [
  [500, 1500],
  [2500, 3500],
];
export const BURST_RMS_DBFS = -20;

export function dbfs(amplitude: number): number {
  return amplitude <= 0 ? FLOOR_DBFS : Math.max(FLOOR_DBFS, 20 * Math.log10(amplitude));
}

export function rmsDbfs(samples: Int16Array): number {
  if (samples.length === 0) return FLOOR_DBFS;
  let sum = 0;
  for (const s of samples) sum += s * s;
  return dbfs(Math.sqrt(sum / samples.length) / 32768);
}

/** The test signal at [sampleRate]. */
export function testSignal(sampleRate: number): Int16Array {
  const out = new Int16Array((sampleRate * TEST_SIGNAL_MS) / 1000);
  const amplitude = 32768 * 10 ** (BURST_RMS_DBFS / 20) * Math.SQRT2;
  for (const [from, to] of BURSTS) {
    for (let i = (sampleRate * from) / 1000; i < (sampleRate * to) / 1000; i++) out[i] = Math.round(amplitude * Math.sin((2 * Math.PI * 440 * i) / sampleRate));
  }
  return out;
}

/** VoiceGate.kt, the same rules (PROTOCOL.md section 8). */
export class VoiceGate {
  segment = 0;
  open = false;
  private prerollFrames = 0;
  private hangoverFrames = 0;
  private preroll: { samples: Int16Array; ptsUs: number }[] = [];
  private quiet = 0;

  constructor(
    private threshold: number | null,
    prerollMs: number,
    hangoverMs: number,
    private readonly sink: { frame(segment: number, first: boolean, samples: Int16Array, ptsUs: number): void; end(segment: number): void },
  ) {
    this.configure(threshold, prerollMs, hangoverMs);
  }

  configure(threshold: number | null, prerollMs: number, hangoverMs: number): void {
    this.threshold = threshold;
    this.prerollFrames = Math.floor(prerollMs / FRAME_MS);
    this.hangoverFrames = Math.floor(hangoverMs / FRAME_MS);
    while (this.preroll.length > this.prerollFrames) this.preroll.shift();
  }

  push(samples: Int16Array, ptsUs: number, level: number): void {
    const loud = this.threshold === null || level >= this.threshold;
    if (!this.open) {
      if (!loud) {
        this.hold(samples, ptsUs);
        return;
      }
      this.open = true;
      this.segment++;
      this.quiet = 0;
      let first = true;
      for (const h of this.preroll) {
        this.sink.frame(this.segment, first, h.samples, h.ptsUs);
        first = false;
      }
      this.preroll = [];
      this.sink.frame(this.segment, first, samples, ptsUs);
      return;
    }
    this.quiet = loud ? 0 : this.quiet + 1;
    if (this.quiet > this.hangoverFrames) {
      this.end();
      this.hold(samples, ptsUs);
      return;
    }
    this.sink.frame(this.segment, false, samples, ptsUs);
  }

  close(): void {
    if (this.open) this.end();
    this.preroll = [];
  }

  private end(): void {
    this.open = false;
    this.quiet = 0;
    this.sink.end(this.segment);
  }

  private hold(samples: Int16Array, ptsUs: number): void {
    if (this.prerollFrames === 0) return;
    if (this.preroll.length === this.prerollFrames) this.preroll.shift();
    this.preroll.push({ samples, ptsUs });
  }
}

export interface FakeMicrophoneOptions {
  /** How much faster than real time (default 1). */
  speed?: number;
  /** For Opus: the recording to play back. */
  opus?: { state: AudioState; packets: AudioPacket[] };
}

/** Sends AUDIO_DATA (and AUDIO_LEVEL) plaintexts through [send] from start() to stop(). */
export class FakeMicrophone {
  /** AUDIO_DATA records sent. */
  records = 0;
  private timer: NodeJS.Timeout | null = null;
  private readonly signal: Int16Array;
  private readonly frameSamples: number;
  private position = 0;
  private framesDone = 0;
  private seq = 0;
  private readonly gate: VoiceGate;
  private out: Int16Array[] = [];
  private outPts = 0;
  private outStart = false;
  private outSegment = 0;
  private levelFrames = 0;
  private levelPower = 0;
  private levelPeak = 0;
  private opusAt = 0;
  private opusLoops = 0;

  constructor(
    private request: AudioStartRequest,
    private readonly send: (plain: Buffer) => void,
    private readonly options: FakeMicrophoneOptions = {},
  ) {
    this.frameSamples = (request.sampleRate * FRAME_MS) / 1000;
    this.signal = testSignal(request.sampleRate);
    this.gate = new VoiceGate(request.thresholdDbfs, request.prerollMs, request.hangoverMs, {
      frame: (segment, first, samples, ptsUs) => {
        if (first) {
          this.outStart = true;
          this.outSegment = segment;
        }
        if (this.out.length === 0) this.outPts = ptsUs;
        this.out.push(samples);
        if (this.out.length === FRAMES_PER_RECORD) this.flush(false);
      },
      end: () => this.flush(true),
    });
  }

  /** The OpusHead of the recording played back. */
  get opusHead(): string | undefined {
    return this.options.opus?.state.opusHead;
  }

  start(): void {
    const tickMs = (FRAMES_PER_RECORD * FRAME_MS) / (this.options.speed ?? 1);
    this.timer = setInterval(() => (this.request.codec === "opus" ? this.tickOpus() : this.tickPcm()), tickMs);
  }

  /** The gate and levels change, as the phone's do without a new capture. */
  reconfigure(request: AudioStartRequest): void {
    this.request = request;
    this.gate.configure(request.thresholdDbfs, request.prerollMs, request.hangoverMs);
  }

  /** Ends an open segment and stops. */
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.request.codec !== "opus") this.gate.close();
  }

  private tickPcm(): void {
    for (let f = 0; f < FRAMES_PER_RECORD; f++) {
      const samples = this.signal.slice(this.position, this.position + this.frameSamples);
      this.position = (this.position + this.frameSamples) % this.signal.length;
      const ptsUs = this.framesDone * FRAME_MS * 1000;
      this.framesDone++;
      const level = rmsDbfs(samples);
      this.gate.push(samples, ptsUs, level);
      this.levelPower += 10 ** (level / 10);
      for (const s of samples) this.levelPeak = Math.max(this.levelPeak, Math.abs(s));
      if (++this.levelFrames === LEVEL_FRAMES) {
        if (this.request.levels) {
          const rms = Math.max(FLOOR_DBFS, 10 * Math.log10(this.levelPower / LEVEL_FRAMES));
          this.send(encodeAudioLevel({ rmsDbfs: Math.round(rms * 10) / 10, peakDbfs: Math.round(dbfs(this.levelPeak / 32768) * 10) / 10, gateOpen: this.gate.open }));
        }
        this.levelFrames = 0;
        this.levelPower = 0;
        this.levelPeak = 0;
      }
    }
  }

  private tickOpus(): void {
    const packets = this.options.opus?.packets ?? [];
    if (packets.length === 0) return;
    const pk = packets[this.opusAt];
    const segments = Math.max(...packets.map((p) => p.segment));
    // Checks the record's packets parse, as the client will.
    splitOpusPackets(pk.data);
    this.send(encodeAudioData({ ...pk, segment: pk.segment + this.opusLoops * segments, seq: this.seq++, data: Buffer.from(pk.data) }));
    this.records++;
    if (++this.opusAt === packets.length) {
      this.opusAt = 0;
      this.opusLoops++;
    }
  }

  private flush(end: boolean): void {
    if (this.out.length === 0 && !end) return;
    const pcm = Buffer.alloc(this.out.reduce((n, s) => n + s.length * 2, 0));
    let at = 0;
    for (const s of this.out) for (const v of s) at = pcm.writeInt16LE(v, at);
    this.send(encodeAudioData({ start: this.outStart, end, segment: this.outSegment, seq: this.seq++, ptsUs: this.outPts, data: pcm }));
    this.records++;
    this.out = [];
    this.outStart = false;
  }
}

