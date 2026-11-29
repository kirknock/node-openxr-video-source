/**
 * The "videoPanes" section of an app's config file (src/video-source-node/video-pane-config.ts).
 *
 * Asserts:
 *   - an empty section gives the defaults; JSON.stringify gives exactly the section's fields
 *   - feeds round-trip with their defaults and poses; the decoder is chosen per feed
 *   - a bad url, a short key, a bad decoder, a bad fps, a bad pose, a non-array feeds
 *     and two feeds with one id are errors, named by where they are
 */
import { VideoPaneConfig } from "../src/video-source-node/video-pane-config.js";

function fail(msg: string): never {
  console.error(`VIDEO-PANE CONFIG SMOKE: FAIL (${msg})`);
  process.exit(1);
}

function check(ok: boolean, msg: string): void {
  if (!ok) fail(msg);
}

function throws(fn: () => unknown, match: string, msg: string): void {
  try {
    fn();
  } catch (err) {
    check(String(err).includes(match), `${msg}: wrong error ${String(err)}`);
    return;
  }
  fail(`${msg}: no error`);
}

const empty = VideoPaneConfig.fromJSON({});
check(
  JSON.stringify(empty) === '{"decoder":"auto","vaapiDevice":"/dev/dri/renderD128","feeds":[]}',
  `defaults: ${JSON.stringify(empty)}`,
);
check(JSON.stringify(new VideoPaneConfig()) === JSON.stringify(empty), "the constructor's defaults match fromJSON's");

const key = "0123456789abcdef";
const withFeeds = VideoPaneConfig.fromJSON({
  decoder: "software",
  feeds: [
    { url: "ws://10.0.0.5:8787/xrcam", key },
    { id: "desk", label: "Desk", url: "ws://10.0.0.6:8787/xrcam", key, width: 960, height: 540, fps: 15, rotation: 90, decoder: "vaapi", paused: true,
      pose: { position: [0.1, 1.5, 1.2], rotation: [0, 0.1, 0, 0.995], width: 0.6 } },
  ],
});
const [plain, desk] = withFeeds.feeds;
check(plain?.id === "10.0.0.5:8787" && plain.width === 1280 && plain.height === 720 && plain.fps === 30, "a feed's defaults (id from the url)");
check(desk?.label === "Desk" && desk.rotation === 90 && desk.paused === true && desk.pose?.width === 0.6, "a feed's own fields and pose");
check(withFeeds.decoderFor(plain) === "software" && withFeeds.decoderFor(desk) === "vaapi", "decoder per feed");
const json = JSON.stringify(withFeeds);
check(JSON.stringify(VideoPaneConfig.fromJSON(JSON.parse(json))) === json, "feeds round-trip through JSON");
check(!json.includes('"bitrateBps"') && !json.includes('"profile"'), `fields left unset stay out of the file: ${json}`);

const feedError = (feed: Record<string, unknown>, match: string, msg: string): void =>
  throws(() => VideoPaneConfig.fromJSON({ feeds: [{ url: "ws://h:8787/xrcam", key, ...feed }] }), match, msg);
feedError({ url: "http://h/" }, '"url" must be a WebSocket address', "http url");
feedError({ key: "short" }, "at least 16 characters", "short key");
feedError({ decoder: "quicksync" }, '"decoder" must be one of', "unknown decoder");
feedError({ fps: 0 }, '"fps" must be a positive whole number', "fps 0");
feedError({ pose: { position: [0, 1], rotation: [0, 0, 0, 1], width: 1 } }, '"position" must be an array of 3 numbers', "bad pose");
feedError({ key: 5 }, "videoPanes.feeds[0]", "the error names the feed");
throws(() => VideoPaneConfig.fromJSON({ feeds: {} }), '"feeds" must be an array', "feeds not an array");
throws(
  () => VideoPaneConfig.fromJSON({ feeds: [{ id: "a", url: "ws://h/", key }, { id: "a", url: "ws://g/", key }] }),
  'two feeds have the id "a"',
  "duplicate id",
);

console.log("VIDEO-PANE CONFIG SMOKE: PASS");
