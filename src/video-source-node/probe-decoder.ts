#!/usr/bin/env node
/**
 * Which H.264 decoders this machine can open (openxr-video-probe-decoder,
 * npm run probe:decoder; an app's target check runs it too): the libavcodec found, then VAAPI,
 * NVDEC and software one by one, as VideoPaneConfig.decoder would try them.
 * Exits non-zero when not even software decoding opens (no libavcodec).
 *
 * Usage: openxr-video-probe-decoder [--vaapi-device /dev/dri/renderD128]
 */
import { H264Decoder } from "./h264-decoder.js";
import { libAv, libAvError } from "./libav.js";

const at = process.argv.indexOf("--vaapi-device");
const vaapiDevice = at > 0 ? (process.argv[at + 1] ?? "") : "/dev/dri/renderD128";
const av = libAv();
if (av === null) {
  console.log(`[decoder] ${libAvError()}`);
  process.exit(1);
}
console.log(`[decoder] ${av.version}`);
let software = false;
for (const kind of ["vaapi", "nvdec", "software"] as const) {
  const notes: string[] = [];
  try {
    const decoder = H264Decoder.open({ kind, vaapiDevice, log: (m) => notes.push(m) });
    const ok = decoder.chosen === kind;
    if (kind === "software") software = ok;
    console.log(`[decoder] ${kind.padEnd(8)} ${ok ? "opens" : `not available (${notes.at(-1) ?? "?"})`}`);
    decoder.close();
  } catch (err) {
    console.log(`[decoder] ${kind.padEnd(8)} fails: ${err instanceof Error ? err.message : String(err)}`);
  }
}
process.exit(software ? 0 : 1);
