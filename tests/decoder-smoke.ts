/**
 * The H.264 decoder (src/video-source-node/h264-decoder.ts, libavcodec through
 * koffi) on the recorded phone stream in tests/fixtures/camera.xrcam
 * (1920x1080 Baseline, as the Android app sends it). Needs libavcodec 60+
 * installed (Ubuntu: libavcodec60); no GPU.
 *
 * Asserts:
 *   - software decoding turns every access unit into a 1920x1080 NV12 picture with real content
 *   - "auto" opens a decoder (hardware when the machine has one, software otherwise)
 *   - asking for VAAPI or NVDEC on a machine without them still decodes (software, with the reason logged)
 *   - after flush() decoding picks up again at a keyframe
 */
import { readFileSync } from "node:fs";
import { H264Decoder, nv12Bytes } from "../src/video-source-node/h264-decoder.js";
import { readFixture } from "./fake/camera-fixture.js";

function fail(msg: string): never {
  console.error(`DECODER SMOKE: FAIL (${msg})`);
  process.exit(1);
}

const { config, packets } = readFixture(readFileSync(new URL("./fixtures/camera.xrcam", import.meta.url)));
const logs: string[] = [];
const log = (m: string): void => {
  logs.push(m);
};

function decodeAll(decoder: H264Decoder, from = 0): { pictures: number; out: Uint8Array | null; ms: number } {
  let out: Uint8Array | null = null;
  let pictures = 0;
  const t0 = performance.now();
  for (const packet of packets.slice(from)) {
    pictures += decoder.decode(packet.data, packet.keyframe, (w, h) => {
      if (w !== config.width || h !== config.height) fail(`a ${w}x${h} picture from a ${config.width}x${config.height} stream`);
      return (out ??= new Uint8Array(nv12Bytes(w, h)));
    });
  }
  return { pictures, out, ms: performance.now() - t0 };
}

const software = H264Decoder.open({ kind: "software", vaapiDevice: "/dev/dri/renderD128", log });
const { pictures, out, ms } = decodeAll(software);
if (pictures !== packets.length) fail(`${pictures} pictures from ${packets.length} access units`);
const luma = out!.subarray(0, config.width * config.height);
let min = 255;
let max = 0;
for (let i = 0; i < luma.length; i += 101) {
  min = Math.min(min, luma[i]);
  max = Math.max(max, luma[i]);
}
if (max - min < 64) fail(`flat picture (luma ${min}..${max})`);
console.log(`[smoke] software: ${pictures} pictures ${config.width}x${config.height} in ${ms.toFixed(0)} ms, luma ${min}..${max}`);

// Mid-stream flush: the next pictures come only from the next keyframe on.
software.flush();
const secondKey = packets.findIndex((p, i) => i > 0 && p.keyframe);
if (secondKey < 0) fail("the fixture has a single keyframe");
const after = decodeAll(software, secondKey);
if (after.pictures !== packets.length - secondKey) fail(`after flush: ${after.pictures} pictures from ${packets.length - secondKey}`);
software.close();
console.log(`[smoke] after flush, decoding resumes at the keyframe (${after.pictures} pictures)`);

const auto = H264Decoder.open({ kind: "auto", vaapiDevice: "/dev/dri/renderD128", log });
const autoRun = decodeAll(auto);
if (autoRun.pictures !== packets.length) fail(`auto (${auto.active}): ${autoRun.pictures} pictures`);
console.log(`[smoke] auto opened ${auto.chosen}, decoded with ${auto.active}`);
auto.close();

for (const kind of ["vaapi", "nvdec"] as const) {
  const decoder = H264Decoder.open({ kind, vaapiDevice: "/dev/dri/renderD128", log });
  const run = decodeAll(decoder);
  if (run.pictures !== packets.length) fail(`${kind} (${decoder.active}): ${run.pictures} pictures`);
  console.log(`[smoke] ${kind} asked: ${decoder.chosen === kind ? `${kind} decoded` : `not available here, decoded with ${decoder.active}`}`);
  decoder.close();
}
console.log(logs.map((m) => `  ${m}`).join("\n"));
console.log("DECODER SMOKE: PASS");
