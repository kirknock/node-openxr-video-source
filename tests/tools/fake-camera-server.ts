/**
 * A stand-in for the Android app: serves a fixture (tests/camera-fixture.ts)
 * over the xrcam protocol, looping in real time, so an OpenXR app can be run
 * with a stream but without a phone. It offers the fixture's size as its one
 * mode, streams from START (at the fps asked for, slowed down) to STOP,
 * and refuses a START that does not fit its capabilities, as the phone does.
 * Its microphone (tests/fake-audio.ts) answers AUDIO_START: PCM is a test
 * signal of two tone bursts through the phone's voice gate, Opus a recording
 * from the phone (tests/fixtures/voice-opus.xraudio), both in real time.
 * Its inputs are the phone's microphone and a Bluetooth "Fake headset"
 * (tests/fake-audio.ts FAKE_HEADSET); on the headset AUDIO_STATE reports the
 * voice_communication source, as the phone does. With --headset-leaves S the
 * headset disconnects S seconds after each client authenticates: CAPABILITIES
 * again without it, and audio running on it stops with "input Fake headset
 * disconnected". AUDIO_START on an input not connected is refused.
 *
 * Usage: npm run fake-phone -- [--headset-leaves S] KEY [PORT=8787] [FIXTURE=tests/fixtures/camera.xrcam]
 * then point a feed (VideoPaneConfigEntry) at ws://127.0.0.1:PORT/xrcam with KEY.
 */
import { readFileSync } from "node:fs";
import { WebSocketServer } from "ws";
import * as p from "../../src/video-source-api/protocol.js";
import { readFixture } from "../fake/camera-fixture.js";
import { fakeCapabilities } from "../fake/fake-camera.js";
import { FAKE_HEADSET, FakeMicrophone } from "../fake/fake-audio.js";
import { readAudioFixture } from "../fake/audio-fixture.js";

const args = process.argv.slice(2);
const leavesAt = args.indexOf("--headset-leaves");
const headsetLeavesS = leavesAt < 0 ? null : Number(args.splice(leavesAt, 2)[1]);
const [keyText, portText, fixture] = args;
if (keyText === undefined || (headsetLeavesS !== null && !(headsetLeavesS >= 0))) {
  console.error("usage: fake-camera-server.ts [--headset-leaves SECONDS] KEY [PORT] [FIXTURE]");
  process.exit(2);
}
const key = Buffer.from(keyText, "utf8");
const port = Number(portText ?? p.DEFAULT_PORT);
const { config, packets } = readFixture(readFileSync(fixture ?? new URL("../fixtures/camera.xrcam", import.meta.url)));
const caps = fakeCapabilities(config);
const opus = readAudioFixture(readFileSync(new URL("../fixtures/voice-opus.xraudio", import.meta.url)));
const wss = new WebSocketServer({ port, path: p.WS_PATH, perMessageDeflate: false });
console.log(`fake camera on ws://0.0.0.0:${port}${p.WS_PATH}: ${config.width}x${config.height}@${config.fps}, ${packets.length} frames looped` +
  (headsetLeavesS === null ? "" : `, the headset leaves ${headsetLeavesS} s after each authentication`));

wss.on("connection", (ws, req) => {
  const sN = p.newNonce();
  let timer: NodeJS.Timeout | null = null;
  let opener: p.RecordOpener | null = null;
  let sealer: p.RecordSealer | null = null;
  let mic: FakeMicrophone | null = null;
  let micInput: string | null = null;
  // This connection's view: the headset leaves it alone (another client may still have it).
  let connCaps = caps;
  let headsetTimer: NodeJS.Timeout | null = null;
  const send = (plain: Buffer): void => {
    if (sealer !== null && ws.readyState === ws.OPEN) ws.send(sealer.seal(plain));
  };
  ws.send(JSON.stringify({ type: "hello", v: p.PROTOCOL_VERSION, serverNonce: sN.toString("base64") }));
  ws.on("close", () => {
    if (timer) clearInterval(timer);
    if (headsetTimer) clearTimeout(headsetTimer);
    mic?.stop();
  });
  ws.on("message", (data: Buffer, isBinary: boolean) => {
    if (isBinary) {
      const msg = opener?.open(data);
      if (msg === undefined || sealer === null) return;
      if (msg[0] === p.MSG_REQUEST_KEYFRAME) console.log("keyframe requested");
      else if (msg[0] === p.MSG_GET_CAPABILITIES) send(p.encodeCapabilities(connCaps));
      else if (msg[0] === p.MSG_STOP) {
        if (timer) clearInterval(timer);
        timer = null;
        ws.send(sealer.seal(p.encodeState({ streaming: false, error: null })));
        console.log("stopped");
      } else if (msg[0] === p.MSG_START) start(p.parseStart(msg.subarray(1)));
      else if (msg[0] === p.MSG_AUDIO_START) {
        const r = p.parseAudioStart(msg.subarray(1));
        const input = connCaps.audio.inputs.find((i) => i.id === r.input);
        if (input === undefined) {
          send(p.encodeAudioState({ on: false, error: `input ${r.input} is not connected` }));
          console.log(`AUDIO_START refused: input ${r.input} is not connected`);
          return;
        }
        mic?.stop();
        mic = new FakeMicrophone(r, send, { opus });
        micInput = input.id;
        mic.start();
        const source = input.type === "bluetooth" ? "voice_communication" : r.source;
        send(p.encodeAudioState({ on: true, ...r, source, ...(r.codec === "opus" ? { opusHead: mic.opusHead! } : {}), silenced: false, error: null }));
        console.log(`audio: ${r.codec} ${r.sampleRate} Hz from ${input.name}, threshold ${r.thresholdDbfs}`);
      } else if (msg[0] === p.MSG_AUDIO_STOP) {
        mic?.stop();
        mic = null;
        micInput = null;
        send(p.encodeAudioState({ on: false, error: null }));
        console.log("audio stopped");
      }
      return;
    }
    const auth = JSON.parse(data.toString()) as { clientNonce: string; mac: string };
    const cN = Buffer.from(auth.clientNonce, "base64");
    if (!p.macEquals(Buffer.from(auth.mac, "base64"), p.clientMac(key, sN, cN))) {
      console.log(`${req.socket.remoteAddress}: wrong key`);
      ws.close(p.CLOSE_AUTH, "auth failed");
      return;
    }
    console.log(`${req.socket.remoteAddress}: authenticated`);
    ws.send(JSON.stringify({ type: "auth-ok", mac: p.serverMac(key, sN, cN).toString("base64") }));
    const keys = p.deriveSessionKeys(key, sN, cN);
    sealer = new p.RecordSealer(keys.s2c);
    opener = new p.RecordOpener(keys.c2s);
    send(p.encodeCapabilities(connCaps));
    if (headsetLeavesS !== null) headsetTimer = setTimeout(headsetLeaves, headsetLeavesS * 1000);
  });

  /** As the phone does when a headset disconnects: new capabilities, and the audio on it stops. */
  function headsetLeaves(): void {
    connCaps = { ...caps, audio: { ...caps.audio, inputs: caps.audio.inputs.filter((i) => i.id !== FAKE_HEADSET.id) } };
    send(p.encodeCapabilities(connCaps));
    console.log(`${FAKE_HEADSET.name} disconnected`);
    if (micInput === FAKE_HEADSET.id) {
      mic?.stop();
      mic = null;
      micInput = null;
      send(p.encodeAudioState({ on: false, error: `input ${FAKE_HEADSET.name} disconnected` }));
    }
  }

  function start(r: p.StartRequest): void {
    const s = sealer!;
    const mode = caps.modes.find((m) => m.width === r.width && m.height === r.height);
    const bad = mode === undefined ? `${r.width}x${r.height} is not offered` : r.fps > mode.fps.max ? `fps ${r.fps} is above ${mode.fps.max}` : !caps.profiles.includes(r.profile) ? `profile ${r.profile}` : null;
    if (bad !== null) {
      ws.send(s.seal(p.encodeState({ streaming: false, error: bad })));
      console.log(`START refused: ${bad}`);
      return;
    }
    const rotation = r.rotation === "auto" ? 90 : r.rotation;
    ws.send(s.seal(p.encodeConfig({ ...config, fps: r.fps, bitrateBps: r.bitrateBps, profile: r.profile, rotation, native: true })));
    ws.send(s.seal(p.encodeState({ streaming: true, error: null })));
    console.log(`streaming ${r.width}x${r.height} @${r.fps}`);
    if (timer) clearInterval(timer);
    // The recording played at the rate asked for (slower, not skipping: dropping a recording's frames would
    // break its references).
    let i = 0;
    timer = setInterval(() => {
      const pk = packets[i % packets.length];
      ws.send(s.seal(p.encodeFrame({ keyframe: pk.keyframe, ptsUs: Math.round((i * 1e6) / config.fps), data: pk.data })));
      i++;
    }, 1000 / Math.min(r.fps, config.fps));
  }
});
