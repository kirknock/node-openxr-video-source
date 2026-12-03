/**
 * A VideoPane on real GL (no OpenXR runtime, no phone): a stand-in feed
 * hands it NV12 pictures of four coloured quadrants, encoded as a phone's
 * encoder would (BT.709, limited range), and the pane is drawn face on.
 *
 * Asserts:
 *   - the NV12 shader turns the planes back into the quadrants' colours, the right way up
 *   - a stream rotation of 90 degrees turns the picture clockwise (and the pane takes its portrait aspect)
 *   - without a fresh picture the pane darkens the last one and shows its message ("Waiting for feed")
 */
import { resolveProfile } from "@kirknock/node-openxr-core/config/profile.js";
import { xrEnv, xrEnvDebug } from "@kirknock/node-openxr-core/config/config.js";
import { createHeadlessGlesContext } from "@kirknock/node-openxr-webgl/gles-ffi.js";
import { createWebGL2Context } from "@kirknock/node-openxr-webgl/webgl2-shim.js";
import { createBrowserEnvironment } from "@kirknock/node-openxr-webgl/webgl2-engine.js";
import type { FrameView } from "../src/video-source-node/frame-slots.js";
import type { FeedStatus } from "../src/video-source-api/video-panel-api.js";

const SIZE = 256;
const W = 1280;
const H = 720;

type Rgb = [number, number, number];
const RED: Rgb = [1, 0, 0];
const GREEN: Rgb = [0, 1, 0];
const BLUE: Rgb = [0, 0, 1];
const WHITE: Rgb = [1, 1, 1];

function fail(msg: string): never {
  console.error(`VIDEO-PANE GL SMOKE: FAIL (${msg})`);
  process.exit(1);
}

/** BT.709 limited range, as the shader expects for 720p. */
function yuv([r, g, b]: Rgb): [number, number, number] {
  const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return [Math.round(16 + 219 * y), Math.round(128 + (224 * (b - y)) / 1.8556), Math.round(128 + (224 * (r - y)) / 1.5748)];
}

/** NV12 of [W]x[H]: top-left, top-right, bottom-left, bottom-right quadrants. */
function quadrants(tl: Rgb, tr: Rgb, bl: Rgb, br: Rgb): Uint8Array {
  const out = new Uint8Array(W * H * 1.5);
  const at = (x: number, y: number): Rgb => (y < H / 2 ? (x < W / 2 ? tl : tr) : x < W / 2 ? bl : br);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) out[y * W + x] = yuv(at(x, y))[0];
  for (let y = 0; y < H / 2; y++) {
    for (let x = 0; x < W / 2; x++) {
      const [, u, v] = yuv(at(x * 2, y * 2));
      out[W * H + y * W + x * 2] = u;
      out[W * H + y * W + x * 2 + 1] = v;
    }
  }
  return out;
}

/** What VideoPane uses of a VideoFeed. */
class StandInFeed {
  status: FeedStatus = { link: "streaming", message: "1280x720 @30 fps" };
  isPaused = false;
  next: FrameView | null = null;
  private seq = 0;
  show(nv12: Uint8Array, rotation: number): void {
    this.next = { width: W, height: H, rotation, seq: ++this.seq, ptsUs: 0, nv12 };
  }
  latestFrame(): FrameView | null {
    const frame = this.next;
    this.next = null;
    return frame;
  }
  pause(): void {
    this.isPaused = true;
  }
  resume(): void {
    this.isPaused = false;
  }
}

async function main(): Promise<void> {
  const env = xrEnv(process.env, xrEnvDebug(process.env));
  createHeadlessGlesContext(resolveProfile(env), env);
  const gl = createWebGL2Context(env.debug);
  const canvas = await createBrowserEnvironment(gl, SIZE, SIZE, env);
  const glAny = gl as unknown as Record<string, (...args: unknown[]) => unknown> & Record<string, number>;
  const target = glAny.createTexture() as { name: number };
  glAny.bindTexture(glAny.TEXTURE_2D, target);
  glAny.texImage2D(glAny.TEXTURE_2D, 0, glAny.RGBA8, SIZE, SIZE, 0, glAny.RGBA, glAny.UNSIGNED_BYTE, null);
  gl.setDefaultFramebufferTarget(target.name, SIZE, SIZE);

  const BABYLON = await import("@babylonjs/core");
  const { VideoPane } = await import("../src/video-source-node/video-pane.js");
  const engine = new BABYLON.Engine(canvas, true);
  const scene = new BABYLON.Scene(engine);
  scene.clearColor = new BABYLON.Color4(0, 0, 0, 1);
  const camera = new BABYLON.FreeCamera("view", new BABYLON.Vector3(0, 0, -1.2), scene);
  camera.setTarget(BABYLON.Vector3.Zero());
  camera.fov = 1.0;
  const halfView = 1.2 * Math.tan(0.5);

  const feed = new StandInFeed();
  const pane = new VideoPane(scene, feed as never, { title: "stand-in", position: BABYLON.Vector3.Zero(), width: 1 });

  const pixels = new Uint8Array(SIZE * SIZE * 4);
  const shot = async (): Promise<void> => {
    pane.update();
    await scene.whenReadyAsync();
    scene.render();
    glAny.readPixels(0, 0, SIZE, SIZE, glAny.RGBA, glAny.UNSIGNED_BYTE, pixels);
  };
  /** The colour at world (x, y) on the pane's plane (readPixels rows start at the bottom). */
  const colourAt = (x: number, y: number): Rgb => {
    const px = Math.round(SIZE / 2 + (x / halfView) * (SIZE / 2));
    const py = Math.round(SIZE / 2 + (y / halfView) * (SIZE / 2));
    const i = (py * SIZE + px) * 4;
    return [pixels[i], pixels[i + 1], pixels[i + 2]];
  };
  const near = (got: Rgb, want: Rgb, scale = 1): boolean => got.every((c, i) => Math.abs(c - want[i] * 255 * scale) <= 24);
  const name = (c: Rgb): string => `rgb(${c.join(",")})`;

  // Upright: 16:9, quadrants where they were drawn.
  feed.show(quadrants(RED, GREEN, BLUE, WHITE), 0);
  await shot();
  const qx = 0.25;
  const qy = 0.5625 / 4;
  const upright: Array<[string, number, number, Rgb]> = [
    ["top-left", -qx, qy, RED],
    ["top-right", qx, qy, GREEN],
    ["bottom-left", -qx, -qy, BLUE],
    ["bottom-right", qx, -qy, WHITE],
  ];
  for (const [where, x, y, want] of upright) {
    const got = colourAt(x, y);
    if (!near(got, want)) fail(`${where} is ${name(got)}, expected ${name(want.map((c) => c * 255) as Rgb)}`);
  }
  console.log("[smoke] NV12 decodes to the right colours, the right way up");

  // Turned 90 degrees clockwise: the pane becomes portrait (width 1, height 16/9) and the quadrants rotate.
  feed.show(quadrants(RED, GREEN, BLUE, WHITE), 90);
  await shot();
  const px = 0.25;
  const py = 1.7778 / 4;
  // In view only up to halfView: sample inside it.
  const sy = Math.min(py, halfView * 0.8);
  const turned: Array<[string, number, number, Rgb]> = [
    ["top-left", -px, sy, BLUE],
    ["top-right", px, sy, RED],
    ["bottom-left", -px, -sy, WHITE],
    ["bottom-right", px, -sy, GREEN],
  ];
  for (const [where, x, y, want] of turned) {
    const got = colourAt(x, y);
    if (!near(got, want)) fail(`rotation 90: ${where} is ${name(got)}, expected ${name(want.map((c) => c * 255) as Rgb)}`);
  }
  console.log("[smoke] rotation 90 turns the picture clockwise, portrait pane");

  // No feed: the last picture darkened, and the message.
  feed.status = { link: "connecting", message: "connection lost; retrying in 2 s" };
  await shot();
  const dimTopRight = colourAt(px, sy);
  if (!near(dimTopRight, RED, 0.35)) fail(`waiting: the last picture is ${name(dimTopRight)}, expected it darkened`);
  let textPixels = 0;
  for (let y = -0.08; y <= 0.08; y += 0.01) {
    for (let x = -0.4; x <= 0.4; x += 0.01) {
      const [r, g, b] = colourAt(x, y);
      if (r > 180 && g > 180 && b > 180) textPixels++;
    }
  }
  if (textPixels < 10) fail(`waiting: no message text at the centre (${textPixels} light samples)`);
  console.log(`[smoke] waiting for the feed: picture darkened, message shown (${textPixels} light samples)`);

  pane.dispose();
  console.log("VIDEO-PANE GL SMOKE: PASS");
  process.exit(0);
}

main().catch((err: unknown) => {
  console.error(err);
  fail("exception");
});
