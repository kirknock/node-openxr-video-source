/**
 * The frame slots (src/video-source-node/frame-slots.ts) between a real
 * worker thread writing as fast as it can and this thread reading.
 *
 * Asserts:
 *   - before anything is published the reader gets null, and after a take nothing is fresh
 *   - the reader only ever gets the newest picture: seq numbers only go up, pictures it
 *     did not take are skipped, never queued
 *   - a picture is never torn: every byte of a taken picture carries its own seq
 *   - the writer is never held up by the reader (it publishes far more than are taken)
 */
import { Worker } from "node:worker_threads";
import { FrameSlots } from "../src/video-source-node/frame-slots.js";

function fail(msg: string): never {
  console.error(`FRAME-SLOTS SMOKE: FAIL (${msg})`);
  process.exit(1);
}

const W = 64;
const H = 32;
const slots = FrameSlots.create(W, H);
if (slots.takeLatest() !== null) fail("a picture before any was published");

const writer = new Worker(new URL("./fake/slot-writer.ts", import.meta.url), { workerData: { buffer: slots.buffer, width: W, height: H, ms: 400 } });

let taken = 0;
let lastSeq = 0;
let skipped = 0;
const reader = setInterval(() => {
  const frame = slots.takeLatest();
  if (frame === null) return;
  if (frame.seq <= lastSeq) fail(`seq went from ${lastSeq} to ${frame.seq}`);
  skipped += frame.seq - lastSeq - 1;
  lastSeq = frame.seq;
  const marker = frame.seq & 0xff;
  if (frame.ptsUs !== frame.seq) fail(`picture ${frame.seq} carries ptsUs ${frame.ptsUs}`);
  for (let i = 0; i < frame.nv12.length; i++) if (frame.nv12[i] !== marker) fail(`picture ${frame.seq} is torn at byte ${i}`);
  taken++;
}, 2);

writer.on("message", (published: number) => {
  clearInterval(reader);
  const last = slots.takeLatest();
  if (last !== null && last.seq <= lastSeq) fail("the last picture is older than one already taken");
  if (taken < 10) fail(`only ${taken} pictures taken`);
  if (published < taken * 10) fail(`the writer published only ${published} pictures for ${taken} taken: held up?`);
  if (slots.takeLatest() !== null) fail("a picture still fresh after it was taken");
  console.log(`[smoke] writer published ${published}, reader took ${taken} (skipped ${skipped}), none torn`);
  console.log("FRAME-SLOTS SMOKE: PASS");
  process.exit(0);
});
writer.on("error", (err) => {
  console.error(err);
  fail("writer failed");
});
