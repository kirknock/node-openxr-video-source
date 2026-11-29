/**
 * A VideoFeed end to end, against fake phones (tests/tools/fake-camera-server.ts,
 * which serves the xrcam protocol from tests/fixtures/camera.xrcam): the
 * worker connects, decodes and publishes pictures the main thread takes.
 * Needs libavcodec 60+; no GPU, no OpenXR runtime.
 *
 * Asserts:
 *   - the feed connects, streams, and pictures arrive through the frame slots
 *   - supportedModes() lists the phone's modes
 *   - pause() stops the pictures (the phone gets STOP), resume() brings them back
 *   - when the phone goes away the feed says so and keeps trying; when it is back, video resumes
 *   - a wrong key is reported as such, without giving up
 */
import { spawn, type ChildProcess } from "node:child_process";
import { VideoFeed } from "../src/video-source-node/video-feed.js";

const PORT = 18_900 + Math.floor(Math.random() * 90);
const KEY = "video-feed-smoke-key-01";

function fail(msg: string): never {
  console.error(`VIDEO-FEED SMOKE: FAIL (${msg})`);
  for (const phone of phones) phone.kill("SIGKILL");
  process.exit(1);
}

const phones: ChildProcess[] = [];
function startPhone(port: number, key: string): ChildProcess {
  const child = spawn(process.execPath, [...process.execArgv, new URL("./tools/fake-camera-server.ts", import.meta.url).pathname, key, String(port)], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  phones.push(child);
  return child;
}

async function waitFor(what: string, ms: number, ready: () => boolean): Promise<void> {
  const end = Date.now() + ms;
  while (!ready()) {
    if (Date.now() > end) fail(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** Counts pictures taken from the feed, as the render loop would. */
function counter(feed: VideoFeed): { count: () => number; stop: () => void; last: () => { width: number; height: number } | null } {
  let n = 0;
  let last: { width: number; height: number } | null = null;
  const timer = setInterval(() => {
    const frame = feed.latestFrame();
    if (frame !== null) {
      n++;
      last = { width: frame.width, height: frame.height };
    }
  }, 10);
  return { count: () => n, stop: () => clearInterval(timer), last: () => last };
}

async function main(): Promise<void> {
  let phone = startPhone(PORT, KEY);
  const feed = new VideoFeed({ id: "smoke", url: `ws://127.0.0.1:${PORT}/xrcam`, key: KEY, wish: { width: 1920, height: 1080, fps: 30 }, decoder: "software", vaapiDevice: "" });
  const pictures = counter(feed);

  await waitFor("pictures", 15_000, () => pictures.count() >= 10);
  if (feed.status.link !== "streaming") fail(`status ${feed.status.link} while pictures arrive`);
  const modes = feed.supportedModes();
  if (modes.length !== 1 || modes[0].width !== 1920 || modes[0].height !== 1080) fail(`modes ${JSON.stringify(modes)}`);
  const size = pictures.last()!;
  console.log(`[smoke] streaming: ${pictures.count()} pictures ${size.width}x${size.height}; modes ${modes.map((m) => `${m.width}x${m.height}`).join(", ")}`);

  feed.pause();
  await waitFor("paused", 3000, () => feed.status.link === "paused");
  await new Promise((r) => setTimeout(r, 300));
  const atPause = pictures.count();
  await new Promise((r) => setTimeout(r, 700));
  if (pictures.count() !== atPause) fail(`${pictures.count() - atPause} pictures while paused`);
  feed.resume();
  await waitFor("pictures after resume", 5000, () => pictures.count() >= atPause + 10);
  console.log("[smoke] pause stops the pictures, resume brings them back");

  phone.kill("SIGKILL");
  await waitFor("the feed to notice the phone left", 8000, () => feed.status.link === "connecting");
  console.log(`[smoke] phone gone: ${feed.status.message}`);
  await new Promise((r) => setTimeout(r, 1500));
  const beforeReturn = pictures.count();
  phone = startPhone(PORT, KEY);
  await waitFor("video after the phone came back", 20_000, () => feed.status.link === "streaming" && pictures.count() >= beforeReturn + 10);
  console.log("[smoke] phone back: the feed reconnected by itself and streams again");
  pictures.stop();
  await feed.dispose();

  const wrong = new VideoFeed({ id: "wrong-key", url: `ws://127.0.0.1:${PORT}/xrcam`, key: "not-the-phones-key-000", wish: {}, decoder: "software", vaapiDevice: "" });
  await waitFor("the wrong key to be reported", 5000, () => /key/.test(feed.status.message) || /key/.test(wrong.status.message));
  if (wrong.status.link !== "connecting" || !/retrying in 30 s/.test(wrong.status.message)) fail(`wrong key: ${wrong.status.link}: ${wrong.status.message}`);
  console.log(`[smoke] wrong key: ${wrong.status.message}`);
  await wrong.dispose();

  for (const p of phones) p.kill("SIGKILL");
  console.log("VIDEO-FEED SMOKE: PASS");
  process.exit(0);
}

main().catch((err: unknown) => {
  console.error(err);
  fail("exception");
});
