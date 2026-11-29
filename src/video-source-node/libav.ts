/**
 * The few libavcodec/libavutil calls the H.264 decoder needs, through koffi
 * (no headers, no native addon): FFmpeg 6.x, 7.x and 8.x (libavcodec 60-62,
 * libavutil 58-60), whichever is installed (Ubuntu 24.04: libavcodec60).
 *
 * Fields are read at the offsets FFmpeg has kept since 4.x: AVPacket data at
 * 24 and size at 32, AVFrame data[8] at 0, linesize[8] at 64, width/height at
 * 104/108, format at 116, AVOption offset at 16. The one field written,
 * AVCodecContext.hw_device_ctx, has no setter and moves between versions, so
 * its offset is found at run time: it is the pointer right before
 * hwaccel_flags, whose offset the context's AVOption table gives; the slot
 * must be 8-aligned and still NULL in a fresh context, or hardware decoding is
 * refused (hwDeviceCtxOffset() returns null) rather than written blind.
 *
 * Pixel formats and hardware device types are looked up by name
 * (av_get_pix_fmt, av_hwdevice_find_type_by_name), never as enum numbers.
 */
import koffi from "koffi";

type Ptr = unknown;

const AVCODEC = ["libavcodec.so.62", "libavcodec.so.61", "libavcodec.so.60", "libavcodec.so"];
/** libavutil's soname for each libavcodec major: they are only compatible in these pairs. */
const AVUTIL_FOR: Record<number, string> = { 62: "libavutil.so.60", 61: "libavutil.so.59", 60: "libavutil.so.58" };

export const AVERROR_EAGAIN = -11;
/** FFERRTAG('E','O','F',' '). */
export const AVERROR_EOF = -0x20464f45;
const AV_LOG_ERROR = 16;

const PKT_DATA = 24;
const PKT_SIZE = 32;
const PKT_FLAGS = 40;
const AV_PKT_FLAG_KEY = 1;
const FRAME_LINESIZE = 64;
const FRAME_WIDTH = 104;
const FRAME_HEIGHT = 108;
const FRAME_FORMAT = 116;
const OPTION_OFFSET = 16;

export interface LibAv {
  /** "libavcodec 60.31.102" */
  version: string;
  major: number;
  findDecoder(name: string): Ptr | null;
  allocContext(codec: Ptr): Ptr;
  /** Sets an AVOption on the codec context (before open). */
  setOption(ctx: Ptr, name: string, value: string): void;
  open(ctx: Ptr, codec: Ptr): void;
  freeContext(ctx: Ptr): void;
  sendPacket(ctx: Ptr, pkt: Ptr | null): number;
  receiveFrame(ctx: Ptr, frame: Ptr): number;
  flush(ctx: Ptr): void;
  packetAlloc(): Ptr;
  /** Allocates the packet's buffer for [data] and copies it in; [keyframe] sets AV_PKT_FLAG_KEY. */
  packetFill(pkt: Ptr, data: Uint8Array, keyframe: boolean): void;
  packetUnref(pkt: Ptr): void;
  packetFree(pkt: Ptr): void;
  frameAlloc(): Ptr;
  frameUnref(frame: Ptr): void;
  frameFree(frame: Ptr): void;
  frameInfo(frame: Ptr): { width: number; height: number; format: number; linesize: [number, number, number] };
  /** A view of [length] bytes of plane [plane]'s memory (valid until the frame is unreffed). */
  framePlane(frame: Ptr, plane: number, length: number): Uint8Array;
  pixFmt(name: string): number;
  pixFmtName(format: number): string;
  hwDeviceType(name: string): number;
  /** An AVBufferRef for the device, or the error. */
  hwDeviceCreate(type: number, device: string | null): { ref: Ptr | null; err: number };
  bufferRef(ref: Ptr): Ptr;
  bufferUnref(ref: Ptr): void;
  hwTransfer(dst: Ptr, src: Ptr): number;
  /** Where AVCodecContext.hw_device_ctx is in [ctx], or null when it cannot be told safely. */
  hwDeviceCtxOffset(ctx: Ptr): number | null;
  setPointer(base: Ptr, offset: number, value: Ptr): void;
  strerror(err: number): string;
}

let cached: LibAv | null | undefined;
let loadError = "";

function loadFirst(names: readonly string[]): { lib: koffi.IKoffiLib; name: string } | null {
  for (const name of names) {
    try {
      return { lib: koffi.load(name), name };
    } catch {
      // the next one
    }
  }
  return null;
}

/** libavcodec and libavutil, loaded once per thread; null when not installed (libAvError() says why). */
export function libAv(): LibAv | null {
  if (cached !== undefined) return cached;
  cached = null;
  const avcodec = loadFirst(AVCODEC);
  if (avcodec === null) {
    loadError = `libavcodec not found (${AVCODEC.join(", ")}; install libavcodec60 or newer)`;
    return null;
  }
  const versionFn = avcodec.lib.func("unsigned int avcodec_version()");
  const raw = versionFn() as number;
  const major = raw >>> 16;
  const avutilName = AVUTIL_FOR[major];
  const avutil = avutilName === undefined ? null : loadFirst([avutilName]);
  if (avutil === null) {
    loadError = `libavcodec ${major} is not supported, or its libavutil (${avutilName ?? "?"}) is missing`;
    return null;
  }
  const c = avcodec.lib;
  const u = avutil.lib;

  const findDecoder = c.func("void *avcodec_find_decoder_by_name(const char *name)");
  const allocContext = c.func("void *avcodec_alloc_context3(void *codec)");
  const open2 = c.func("int avcodec_open2(void *ctx, void *codec, void *options)");
  const freeContext = c.func("void avcodec_free_context(_Inout_ void **ctx)");
  const sendPacket = c.func("int avcodec_send_packet(void *ctx, void *pkt)");
  const receiveFrame = c.func("int avcodec_receive_frame(void *ctx, void *frame)");
  const flush = c.func("void avcodec_flush_buffers(void *ctx)");
  const packetAlloc = c.func("void *av_packet_alloc()");
  const newPacket = c.func("int av_new_packet(void *pkt, int size)");
  const packetUnref = c.func("void av_packet_unref(void *pkt)");
  const packetFree = c.func("void av_packet_free(_Inout_ void **pkt)");
  const frameAlloc = u.func("void *av_frame_alloc()");
  const frameUnref = u.func("void av_frame_unref(void *frame)");
  const frameFree = u.func("void av_frame_free(_Inout_ void **frame)");
  const getPixFmt = u.func("int av_get_pix_fmt(const char *name)");
  const getPixFmtName = u.func("const char *av_get_pix_fmt_name(int fmt)");
  const hwFindType = u.func("int av_hwdevice_find_type_by_name(const char *name)");
  const hwCreate = u.func("int av_hwdevice_ctx_create(_Out_ void **ref, int type, const char *device, void *opts, int flags)");
  const bufferRef = u.func("void *av_buffer_ref(void *buf)");
  const bufferUnref = u.func("void av_buffer_unref(_Inout_ void **buf)");
  const hwTransfer = u.func("int av_hwframe_transfer_data(void *dst, void *src, int flags)");
  const optSet = u.func("int av_opt_set(void *obj, const char *name, const char *val, int search_flags)");
  const optFind = u.func("void *av_opt_find(void *obj, const char *name, const char *unit, int opt_flags, int search_flags)");
  const strerror = u.func("int av_strerror(int errnum, _Out_ char *buf, size_t size)");
  const setLogLevel = u.func("void av_log_set_level(int level)");
  setLogLevel(AV_LOG_ERROR);

  const errText = (err: number): string => {
    const buf = Buffer.alloc(128);
    strerror(err, buf, buf.length);
    return buf.toString("utf8", 0, Math.max(0, buf.indexOf(0)));
  };
  const check = (what: string, err: number): void => {
    if (err < 0) throw new Error(`${what}: ${errText(err)} (${err})`);
  };
  const optionOffset = (ctx: Ptr, name: string): number | null => {
    const opt = optFind(ctx, name, null, 0, 0);
    return opt === null ? null : (koffi.decode(opt, OPTION_OFFSET, "int") as number);
  };

  cached = {
    version: `libavcodec ${major}.${(raw >>> 8) & 0xff}.${raw & 0xff}`,
    major,
    findDecoder: (name) => findDecoder(name) as Ptr | null,
    allocContext: (codec) => {
      const ctx = allocContext(codec);
      if (ctx === null) throw new Error("avcodec_alloc_context3 failed");
      return ctx;
    },
    setOption: (ctx, name, value) => check(`option ${name}=${value}`, optSet(ctx, name, value, 0) as number),
    open: (ctx, codec) => check("avcodec_open2", open2(ctx, codec, null) as number),
    freeContext: (ctx) => freeContext([ctx]),
    sendPacket: (ctx, pkt) => sendPacket(ctx, pkt) as number,
    receiveFrame: (ctx, frame) => receiveFrame(ctx, frame) as number,
    flush: (ctx) => flush(ctx),
    packetAlloc: () => packetAlloc() as Ptr,
    packetFill: (pkt, data, keyframe) => {
      check("av_new_packet", newPacket(pkt, data.length) as number);
      const dst = koffi.decode(pkt, PKT_DATA, "void *") as Ptr;
      new Uint8Array(koffi.view(dst, data.length)).set(data);
      if (keyframe) koffi.encode(pkt, PKT_FLAGS, "int", (koffi.decode(pkt, PKT_FLAGS, "int") as number) | AV_PKT_FLAG_KEY);
      if ((koffi.decode(pkt, PKT_SIZE, "int") as number) !== data.length) throw new Error("AVPacket layout is not the expected one");
    },
    packetUnref: (pkt) => packetUnref(pkt),
    packetFree: (pkt) => packetFree([pkt]),
    frameAlloc: () => frameAlloc() as Ptr,
    frameUnref: (frame) => frameUnref(frame),
    frameFree: (frame) => frameFree([frame]),
    frameInfo: (frame) => {
      const linesize = koffi.decode(frame, FRAME_LINESIZE, "int", 3) as number[];
      return {
        width: koffi.decode(frame, FRAME_WIDTH, "int") as number,
        height: koffi.decode(frame, FRAME_HEIGHT, "int") as number,
        format: koffi.decode(frame, FRAME_FORMAT, "int") as number,
        linesize: [linesize[0], linesize[1], linesize[2]],
      };
    },
    framePlane: (frame, plane, length) => new Uint8Array(koffi.view(koffi.decode(frame, plane * 8, "void *"), length)),
    pixFmt: (name) => getPixFmt(name) as number,
    pixFmtName: (format) => (getPixFmtName(format) as string | null) ?? `#${format}`,
    hwDeviceType: (name) => hwFindType(name) as number,
    hwDeviceCreate: (type, device) => {
      const out: [Ptr | null] = [null];
      const err = hwCreate(out, type, device, null, 0) as number;
      return { ref: err < 0 ? null : out[0], err };
    },
    bufferRef: (ref) => bufferRef(ref) as Ptr,
    bufferUnref: (ref) => bufferUnref([ref]),
    hwTransfer: (dst, src) => hwTransfer(dst, src, 0) as number,
    hwDeviceCtxOffset: (ctx) => {
      const flags = optionOffset(ctx, "hwaccel_flags");
      if (flags === null) return null;
      const offset = flags - 8;
      if (offset <= 0 || offset % 8 !== 0) return null;
      return koffi.decode(ctx, offset, "void *") === null ? offset : null;
    },
    setPointer: (base, offset, value) => koffi.encode(base, offset, "void *", value),
    strerror: errText,
  };
  return cached;
}

export function libAvError(): string {
  return loadError;
}
