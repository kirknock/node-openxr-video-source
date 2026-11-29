/**
 * The xrcam client code (src/video-source-api/protocol.ts) against the test
 * vectors of PROTOCOL.md section 9, which the Android app's CryptoTest.kt
 * checks too, and chooseStart against a phone's capabilities.
 *
 * Asserts:
 *   - the handshake MACs and both session keys
 *   - records sealed with kS2C at counters 0 and 1, and that they open in order only
 *   - the FRAME header (keyframe flag, ptsUs, Annex-B body)
 *   - chooseStart: an exact mode, the nearest mode with a warning, fps clamped to the mode
 */
import * as p from "../src/video-source-api/protocol.js";
import { chooseStart } from "../src/video-source-api/stream-choice.js";

function fail(msg: string): never {
  console.error(`XRCAM PROTOCOL SMOKE: FAIL (${msg})`);
  process.exit(1);
}

const hex = (b: Uint8Array): string => Buffer.from(b).toString("hex");
const range = (from: number, n: number): Buffer => Buffer.from(Array.from({ length: n }, (_, i) => from + i));

const K = Buffer.from("xrcam-test-key-0123456789", "utf8");
const sN = range(0x00, 32);
const cN = range(0x20, 32);
const expect = (what: string, got: string, want: string): void => {
  if (got !== want) fail(`${what}: ${got}, expected ${want}`);
};
expect("client mac", hex(p.clientMac(K, sN, cN)), "ba5a851eb600ec9b8bfc4942d977e6451cef278176bf15af61575279d9235c2e");
expect("server mac", hex(p.serverMac(K, sN, cN)), "68d8db7d7f813172abfd9a46bb960ed2077d58a29dcdd1f37cb2ba53970e9405");
const keys = p.deriveSessionKeys(K, sN, cN);
expect("kS2C", hex(keys.s2c), "39a423fa59c5392aea65b2b81bd3a065b3e6748b1417f2c3a9d3a83b59f757e3");
expect("kC2S", hex(keys.c2s), "265ceb79a2aa534d0d1c9a641fa89d55d006b8319aca59589a20df1477dc3a26");

const sealer = new p.RecordSealer(keys.s2c);
const plain = Buffer.concat([Buffer.of(0x01), Buffer.from("hello")]);
const r0 = sealer.seal(plain);
const r1 = sealer.seal(plain);
expect("record 0", hex(r0), "00000000000000005134384b22f82a3653da3fe724d90c01b6eca1f8e9ad");
expect("record 1", hex(r1), "0000000000000001892d20d52ff930c28d7bbd5976b2a199b22811e1b40d");
const opener = new p.RecordOpener(keys.s2c);
try {
  opener.open(r1);
  fail("record 1 opened before record 0");
} catch (err) {
  if (!(err instanceof p.ProtocolError)) throw err;
}
if (!opener.open(r0).equals(plain) || !opener.open(r1).equals(plain)) fail("records do not open in order");
console.log("[smoke] MACs, session keys and records match PROTOCOL.md section 9");

const au = Buffer.from("00000001674d", "hex");
const frame = p.parsePayload(p.encodeFrame({ keyframe: true, ptsUs: 1_234_567, data: au }));
if (frame.type !== p.MSG_FRAME || !frame.packet.keyframe || frame.packet.ptsUs !== 1_234_567 || hex(frame.packet.data) !== hex(au)) fail("FRAME round trip");
console.log("[smoke] FRAME header parses (keyframe, ptsUs, Annex-B)");

const caps = p.parseCapabilities(
  JSON.stringify({
    name: "Test phone",
    camera: { id: "0", facing: "back", sensorOrientation: 90 },
    codec: "h264",
    encoder: "c2.test",
    profiles: ["high", "baseline"],
    bitrateBps: { min: 500000, max: 50000000 },
    rotation: ["auto", 0, 90, 180, 270],
    modes: [
      { width: 1920, height: 1080, native: true, captureFps: [30], fps: { min: 1, max: 30 } },
      { width: 960, height: 540, native: false, source: { width: 1920, height: 1080 }, captureFps: [30], fps: { min: 1, max: 30 } },
    ],
  }),
);
const exact = chooseStart(caps, { width: 960, height: 540, fps: 15 });
if (exact === null || exact.request.width !== 960 || exact.request.fps !== 15 || exact.warnings.length !== 0) fail(`exact mode: ${JSON.stringify(exact)}`);
const nearest = chooseStart(caps, { width: 1280, height: 720, fps: 60 });
if (nearest === null || nearest.request.width !== 960 || nearest.request.fps !== 30 || nearest.warnings.length !== 2) fail(`nearest mode: ${JSON.stringify(nearest)}`);
console.log(`[smoke] chooseStart: exact mode, or the nearest with warnings (${nearest.warnings.join("; ")})`);

console.log("XRCAM PROTOCOL SMOKE: PASS");
