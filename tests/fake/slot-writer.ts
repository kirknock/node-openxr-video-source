/** For frame-slots-smoke.ts: publishes pictures into the slots as fast as it can, each filled with its seq. */
import { parentPort, workerData } from "node:worker_threads";
import { FrameSlots } from "../../src/video-source-node/frame-slots.js";

const { buffer, width, height, ms } = workerData as { buffer: SharedArrayBuffer; width: number; height: number; ms: number };
const slots = FrameSlots.attach(buffer);
const end = Date.now() + ms;
let n = 0;
while (Date.now() < end) {
  n++;
  slots.writeTarget(width, height)!.fill(n & 0xff);
  slots.publish(width, height, 0, n);
}
parentPort!.postMessage(n);
