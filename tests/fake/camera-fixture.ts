/**
 * The format of tests/fixtures/*.xrcam, a short recording of the Android
 * app's stream, which the fake phone replays: "XRCAMFX1", u32 config length, config
 * JSON, then per access unit u32 length, u8 flags (bit 0 keyframe), the
 * Annex-B bytes. It starts at a keyframe. The OpenXR demo client's
 * tools/record-camera-fixture.ts recorded the one here.
 */
import type { StreamConfig, VideoPacket } from "../../src/video-source-api/protocol.js";

const MAGIC = "XRCAMFX1";

export function writeFixture(config: StreamConfig, packets: VideoPacket[]): Buffer {
  const json = Buffer.from(JSON.stringify(config), "utf8");
  const parts: Buffer[] = [Buffer.from(MAGIC, "ascii"), u32(json.length), json];
  for (const p of packets) parts.push(u32(p.data.length), Buffer.of(p.keyframe ? 1 : 0), Buffer.from(p.data));
  return Buffer.concat(parts);
}

export function readFixture(buf: Buffer): { config: StreamConfig; packets: VideoPacket[] } {
  if (buf.toString("ascii", 0, 8) !== MAGIC) throw new Error("not an xrcam fixture");
  const jsonLength = buf.readUInt32BE(8);
  const config = JSON.parse(buf.toString("utf8", 12, 12 + jsonLength)) as StreamConfig;
  const packets: VideoPacket[] = [];
  let o = 12 + jsonLength;
  let pts = 0;
  while (o < buf.length) {
    const len = buf.readUInt32BE(o);
    const keyframe = (buf[o + 4] & 1) !== 0;
    packets.push({ keyframe, ptsUs: pts, data: buf.subarray(o + 5, o + 5 + len) });
    pts += Math.round(1e6 / config.fps);
    o += 5 + len;
  }
  return { config, packets };
}

function u32(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
}
