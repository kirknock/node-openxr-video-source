/**
 * The format of tests/fixtures/*.xraudio, a short recording of the Android
 * app's audio, which the fake phone replays: "XRAUDFX1", u32 AUDIO_STATE length,
 * the AUDIO_STATE JSON (codec, rate, opusHead), then per AUDIO_DATA record
 * u32 length and the record's plaintext (type byte, header, audio) as the
 * phone sent it. The OpenXR demo client's tools/record-audio-fixture.ts
 * recorded the one here.
 */
import { MSG_AUDIO_DATA, parsePayload, type AudioPacket, type AudioState } from "../../src/video-source-api/protocol.js";

const MAGIC = "XRAUDFX1";

export function writeAudioFixture(state: AudioState, records: Buffer[]): Buffer {
  const json = Buffer.from(JSON.stringify(state), "utf8");
  const parts: Buffer[] = [Buffer.from(MAGIC, "ascii"), u32(json.length), json];
  for (const r of records) parts.push(u32(r.length), r);
  return Buffer.concat(parts);
}

export function readAudioFixture(buf: Buffer): { state: AudioState; packets: AudioPacket[] } {
  if (buf.toString("ascii", 0, 8) !== MAGIC) throw new Error("not an xrcam audio fixture");
  const jsonLength = buf.readUInt32BE(8);
  const state = JSON.parse(buf.toString("utf8", 12, 12 + jsonLength)) as AudioState;
  const packets: AudioPacket[] = [];
  let o = 12 + jsonLength;
  while (o < buf.length) {
    const len = buf.readUInt32BE(o);
    const payload = parsePayload(buf.subarray(o + 4, o + 4 + len));
    if (payload.type !== MSG_AUDIO_DATA) throw new Error("not an AUDIO_DATA record");
    packets.push(payload.packet);
    o += 4 + len;
  }
  return { state, packets };
}

function u32(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
}
