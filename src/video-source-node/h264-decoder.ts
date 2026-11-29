/**
 * H.264 Annex-B access units in, NV12 pictures out, with libavcodec
 * (libav.ts). Runs on the feed's worker thread (feed-worker.ts); every call is
 * synchronous and short, one access unit at a time.
 *
 * The decoder is chosen by config (VideoPaneConfig.decoder):
 *   vaapi    hardware, through VAAPI on a DRM render node (Intel, AMD)
 *   nvdec    hardware, through CUDA/NVDEC (NVIDIA)
 *   software libavcodec's own h264 decoder
 *   auto     the first of those three that opens
 * A hardware decoder is opened as the h264 decoder plus a hardware device
 * (AVCodecContext.hw_device_ctx); libavcodec's default get_format then picks
 * the hardware surfaces, and each picture is copied down to NV12 with
 * av_hwframe_transfer_data. If the hardware cannot take the stream after all,
 * libavcodec decodes in software instead; `active` follows what the pictures
 * actually are.
 *
 * Output is always packed NV12 (Y rows, then interleaved UV rows, no
 * padding), the one format the renderer draws: hardware pictures are NV12
 * already, software ones (yuv420p, yuvj420p) are interleaved here.
 */
import type { DecoderKind } from "./video-pane-config.js";
import { AVERROR_EAGAIN, libAv, libAvError, type LibAv } from "./libav.js";

export { nv12Bytes } from "./frame-slots.js";

export type ActiveDecoder = "vaapi" | "nvdec" | "software";

export interface DecoderOptions {
  kind: DecoderKind;
  /** The DRM render node for VAAPI. */
  vaapiDevice: string;
  log?: (message: string) => void;
}

/** Where a decoded picture is written: [width]x[height] NV12, [width]*[height]*3/2 bytes. */
export type Nv12Target = (width: number, height: number) => Uint8Array | null;

interface HwSetup {
  kind: ActiveDecoder;
  deviceType: string;
  pixFmt: string;
}

const HW: Record<"vaapi" | "nvdec", HwSetup> = {
  vaapi: { kind: "vaapi", deviceType: "vaapi", pixFmt: "vaapi" },
  nvdec: { kind: "nvdec", deviceType: "cuda", pixFmt: "cuda" },
};

export class H264Decoder {
  private ctx: unknown;
  private readonly pkt: unknown;
  private readonly frame: unknown;
  private readonly swFrame: unknown;
  private readonly hwPixFmt: number;
  private readonly nv12: number;
  private readonly yuv420p: number;
  private readonly yuvj420p: number;
  private hwDevice: unknown = null;
  private warnedFormat = -1;
  /** What decodes now: the choice, or software when the hardware passed the stream on. */
  active: ActiveDecoder;

  private constructor(
    private readonly av: LibAv,
    private readonly opts: DecoderOptions,
    readonly chosen: ActiveDecoder,
  ) {
    this.active = chosen;
    this.nv12 = av.pixFmt("nv12");
    this.yuv420p = av.pixFmt("yuv420p");
    this.yuvj420p = av.pixFmt("yuvj420p");
    this.hwPixFmt = chosen === "software" ? -1 : av.pixFmt(HW[chosen].pixFmt);
    this.pkt = av.packetAlloc();
    this.frame = av.frameAlloc();
    this.swFrame = av.frameAlloc();
    this.ctx = this.openContext();
  }

  /** Opens the decoder the options ask for; with "auto", the first that works. Throws when none does. */
  static open(opts: DecoderOptions): H264Decoder {
    const av = libAv();
    if (av === null) throw new Error(libAvError());
    const order: ActiveDecoder[] = opts.kind === "auto" ? ["vaapi", "nvdec", "software"] : [opts.kind];
    const failures: string[] = [];
    for (const kind of order) {
      try {
        const decoder = new H264Decoder(av, opts, kind);
        opts.log?.(`decoder: ${kind} (${av.version})`);
        return decoder;
      } catch (err) {
        failures.push(`${kind}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    // An explicit hardware choice that fails still shows video: software, with the reason in the log.
    if (opts.kind !== "auto" && opts.kind !== "software") {
      opts.log?.(`decoder: ${failures.join("; ")}; using software`);
      return new H264Decoder(av, opts, "software");
    }
    throw new Error(`no H.264 decoder opened (${failures.join("; ")})`);
  }

  /**
   * Decodes one access unit; each picture it completes is written to the
   * buffer [target] gives (null skips it). Returns the pictures written.
   * Throws on a decoding error (the caller drops to the next keyframe).
   */
  decode(data: Uint8Array, keyframe: boolean, target: Nv12Target): number {
    const av = this.av;
    av.packetFill(this.pkt, data, keyframe);
    let err = av.sendPacket(this.ctx, this.pkt);
    av.packetUnref(this.pkt);
    if (err < 0 && err !== AVERROR_EAGAIN) throw new Error(`decode: ${av.strerror(err)}`);
    let written = 0;
    for (;;) {
      err = av.receiveFrame(this.ctx, this.frame);
      if (err === AVERROR_EAGAIN || err < 0) break;
      try {
        if (this.writePicture(target)) written++;
      } finally {
        av.frameUnref(this.frame);
      }
    }
    return written;
  }

  /** Forgets every reference picture (after dropping packets); decoding resumes at a keyframe. */
  flush(): void {
    this.av.flush(this.ctx);
  }

  /** Starts over with a fresh context (a new stream size or profile). */
  reset(): void {
    this.av.freeContext(this.ctx);
    this.ctx = this.openContext();
    this.active = this.chosen;
  }

  close(): void {
    this.av.freeContext(this.ctx);
    this.av.packetFree(this.pkt);
    this.av.frameFree(this.frame);
    this.av.frameFree(this.swFrame);
    if (this.hwDevice !== null) this.av.bufferUnref(this.hwDevice);
    this.hwDevice = null;
  }

  private openContext(): unknown {
    const av = this.av;
    const codec = av.findDecoder("h264");
    if (codec === null) throw new Error("this libavcodec has no h264 decoder");
    const ctx = av.allocContext(codec);
    try {
      av.setOption(ctx, "flags", "+low_delay");
      if (this.chosen === "software") {
        // Slice threads add no delay (frame threads would hold pictures back).
        av.setOption(ctx, "threads", "auto");
        av.setOption(ctx, "thread_type", "slice");
      } else {
        av.setOption(ctx, "threads", "1");
        this.attachHwDevice(ctx);
      }
      av.open(ctx, codec);
      return ctx;
    } catch (err) {
      av.freeContext(ctx);
      throw err;
    }
  }

  private attachHwDevice(ctx: unknown): void {
    const av = this.av;
    const setup = HW[this.chosen as "vaapi" | "nvdec"];
    if (this.hwDevice === null) {
      const type = av.hwDeviceType(setup.deviceType);
      if (type <= 0) throw new Error(`this libavutil has no ${setup.deviceType} support`);
      const { ref, err } = av.hwDeviceCreate(type, this.chosen === "vaapi" ? this.opts.vaapiDevice : null);
      if (ref === null) throw new Error(`no ${setup.deviceType} device (${av.strerror(err)})`);
      this.hwDevice = ref;
    }
    const offset = av.hwDeviceCtxOffset(ctx);
    if (offset === null) throw new Error(`cannot locate AVCodecContext.hw_device_ctx in ${av.version}`);
    av.setPointer(ctx, offset, av.bufferRef(this.hwDevice));
  }

  private writePicture(target: Nv12Target): boolean {
    const av = this.av;
    let picture = this.frame;
    let info = av.frameInfo(picture);
    if (this.hwPixFmt >= 0 && info.format === this.hwPixFmt) {
      const err = av.hwTransfer(this.swFrame, picture);
      if (err < 0) throw new Error(`copying the picture from the GPU: ${av.strerror(err)}`);
      picture = this.swFrame;
      info = av.frameInfo(picture);
      this.active = this.chosen;
    } else if (this.chosen !== "software" && this.active !== "software") {
      this.active = "software";
      this.opts.log?.(`decoder: ${this.chosen} passed the stream to software decoding (${av.pixFmtName(info.format)} pictures)`);
    }
    try {
      const { width, height, format, linesize } = info;
      const out = target(width, height);
      if (out === null) return false;
      const chromaRows = height >> 1;
      const y = av.framePlane(picture, 0, linesize[0] * height);
      for (let row = 0; row < height; row++) out.set(y.subarray(row * linesize[0], row * linesize[0] + width), row * width);
      const uvBase = width * height;
      if (format === this.nv12) {
        const uv = av.framePlane(picture, 1, linesize[1] * chromaRows);
        for (let row = 0; row < chromaRows; row++) out.set(uv.subarray(row * linesize[1], row * linesize[1] + width), uvBase + row * width);
      } else if (format === this.yuv420p || format === this.yuvj420p) {
        const u = av.framePlane(picture, 1, linesize[1] * chromaRows);
        const v = av.framePlane(picture, 2, linesize[2] * chromaRows);
        const half = width >> 1;
        for (let row = 0; row < chromaRows; row++) {
          let o = uvBase + row * width;
          const ur = row * linesize[1];
          const vr = row * linesize[2];
          for (let x = 0; x < half; x++) {
            out[o++] = u[ur + x]!;
            out[o++] = v[vr + x]!;
          }
        }
      } else {
        if (this.warnedFormat !== format) this.opts.log?.(`decoder: cannot show ${av.pixFmtName(format)} pictures`);
        this.warnedFormat = format;
        return false;
      }
      return true;
    } finally {
      if (picture === this.swFrame) av.frameUnref(this.swFrame);
    }
  }
}
