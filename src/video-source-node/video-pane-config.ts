/**
 * The video feeds in an app's config file, under "videoPanes":
 *
 *   "videoPanes": {
 *     "decoder": "auto",
 *     "feeds": [
 *       { "id": "kitchen", "url": "ws://192.168.1.20:8787/xrcam", "key": "<the phone's key>",
 *         "width": 1280, "height": 720, "fps": 30,
 *         "pose": { "position": [0.2, 1.5, 1.4], "rotation": [0, 0, 0, 1], "width": 0.8 } }
 *     ]
 *   }
 *
 * VideoPaneConfig holds what applies to every feed (the decoder), and one
 * VideoPaneConfigEntry per feed: how to reach its phone (the xrcam URL and the
 * shared key typed into the phone's settings), the stream to ask for, and,
 * once the user has placed it and the layout was stored (VideoPanePlugin
 * storePoses), where its pane is. Same rules as the rest of the file: a field
 * left out keeps its default, a field of the wrong type is an error.
 */

/** Which libavcodec decoder to use: auto tries vaapi, then nvdec, then software. */
export type DecoderKind = "auto" | "vaapi" | "nvdec" | "software";
export const DECODER_KINDS: readonly DecoderKind[] = ["auto", "vaapi", "nvdec", "software"];

export type StreamRotation = "auto" | 0 | 90 | 180 | 270;
const ROTATIONS: readonly StreamRotation[] = ["auto", 0, 90, 180, 270];

/** Where a pane is: world position and orientation (a quaternion), and its width in metres. */
export interface PanePose {
  position: [number, number, number];
  rotation: [number, number, number, number];
  width: number;
}

export interface VideoPaneConfigEntryJson {
  id: string;
  label?: string;
  url: string;
  key: string;
  width: number;
  height: number;
  fps: number;
  bitrateBps?: number;
  profile?: string;
  rotation?: StreamRotation;
  decoder?: DecoderKind;
  paused?: boolean;
  pose?: PanePose;
}

export interface VideoPaneConfigJson {
  decoder: DecoderKind;
  vaapiDevice: string;
  feeds: VideoPaneConfigEntryJson[];
}

const ENTRY_DEFAULTS = { width: 1280, height: 720, fps: 30 } as const;
const MIN_KEY_CHARS = 16;

/** Reads typed fields out of one JSON object, naming the object in errors. */
class Fields {
  constructor(
    private readonly json: Record<string, unknown>,
    private readonly where: string,
  ) {}

  static of(value: unknown, where: string): Fields {
    if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${where}: expected a JSON object`);
    return new Fields(value as Record<string, unknown>, where);
  }

  error(key: string, expected: string): Error {
    return new Error(`${this.where}: "${key}" must be ${expected}, got ${JSON.stringify(this.json[key])}`);
  }

  string(key: string): string | undefined {
    const value = this.json[key];
    if (value === undefined) return undefined;
    if (typeof value !== "string") throw this.error(key, "a string");
    return value;
  }

  boolean(key: string): boolean | undefined {
    const value = this.json[key];
    if (value === undefined) return undefined;
    if (typeof value !== "boolean") throw this.error(key, "true or false");
    return value;
  }

  /** A positive whole number. */
  count(key: string): number | undefined {
    const value = this.json[key];
    if (value === undefined) return undefined;
    if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) throw this.error(key, "a positive whole number");
    return value;
  }

  oneOf<T>(key: string, allowed: readonly T[]): T | undefined {
    const value = this.json[key];
    if (value === undefined) return undefined;
    if (!allowed.includes(value as T)) throw this.error(key, `one of ${allowed.map((a) => JSON.stringify(a)).join(", ")}`);
    return value as T;
  }

  numbers(key: string, length: number): number[] | undefined {
    const value = this.json[key];
    if (value === undefined) return undefined;
    if (!Array.isArray(value) || value.length !== length || !value.every((n) => typeof n === "number" && Number.isFinite(n))) {
      throw this.error(key, `an array of ${length} numbers`);
    }
    return value as number[];
  }

  value(key: string): unknown {
    return this.json[key];
  }
}

function parsePose(value: unknown, where: string): PanePose {
  const f = Fields.of(value, where);
  const position = f.numbers("position", 3);
  const rotation = f.numbers("rotation", 4);
  const width = f.value("width");
  if (position === undefined) throw f.error("position", "an array of 3 numbers");
  if (rotation === undefined) throw f.error("rotation", "an array of 4 numbers");
  if (typeof width !== "number" || !(width > 0)) throw f.error("width", "a positive number (metres)");
  return { position: position as PanePose["position"], rotation: rotation as PanePose["rotation"], width };
}

/** One feed: one phone, the stream asked of it, and where its pane is. */
export class VideoPaneConfigEntry implements VideoPaneConfigEntryJson {
  /** Tells the feeds apart (log, the pane's title when there is no label); unique in the file. */
  id: string;
  /** Shown on the pane; default: the phone's own name, else the id. */
  label?: string;
  /** The phone's xrcam address, ws://<phone>:8787/xrcam (shown on the phone's main screen). */
  url: string;
  /** The shared key from the phone's settings (at least 16 characters). */
  key: string;
  /** The stream to ask for; fitted to what the phone offers (its capabilities). */
  width: number;
  height: number;
  fps: number;
  bitrateBps?: number;
  profile?: string;
  rotation?: StreamRotation;
  /** Overrides VideoPaneConfig.decoder for this feed. */
  decoder?: DecoderKind;
  /** Start with the stream paused (the pane shows "Paused" until resumed). */
  paused?: boolean;
  /** Where the user left the pane (VideoPanePlugin.storePoses); default: placed in front of the user. */
  pose?: PanePose;

  constructor(fields: Pick<VideoPaneConfigEntryJson, "id" | "url" | "key"> & Partial<VideoPaneConfigEntryJson>) {
    this.id = fields.id;
    this.label = fields.label;
    this.url = fields.url;
    this.key = fields.key;
    this.width = fields.width ?? ENTRY_DEFAULTS.width;
    this.height = fields.height ?? ENTRY_DEFAULTS.height;
    this.fps = fields.fps ?? ENTRY_DEFAULTS.fps;
    this.bitrateBps = fields.bitrateBps;
    this.profile = fields.profile;
    this.rotation = fields.rotation;
    this.decoder = fields.decoder;
    this.paused = fields.paused;
    this.pose = fields.pose;
  }

  static fromJSON(value: unknown, where: string): VideoPaneConfigEntry {
    const f = Fields.of(value, where);
    const url = f.string("url");
    const key = f.string("key");
    if (url === undefined || !/^wss?:\/\//.test(url)) throw f.error("url", 'a WebSocket address such as "ws://192.168.1.20:8787/xrcam"');
    if (key === undefined || key.length < MIN_KEY_CHARS) throw f.error("key", `the phone's shared key (at least ${MIN_KEY_CHARS} characters)`);
    const pose = f.value("pose");
    return new VideoPaneConfigEntry({
      id: f.string("id") ?? new URL(url).host,
      label: f.string("label"),
      url,
      key,
      width: f.count("width"),
      height: f.count("height"),
      fps: f.count("fps"),
      bitrateBps: f.count("bitrateBps"),
      profile: f.string("profile"),
      rotation: f.oneOf("rotation", ROTATIONS),
      decoder: f.oneOf("decoder", DECODER_KINDS),
      paused: f.boolean("paused"),
      pose: pose === undefined ? undefined : parsePose(pose, `${where}.pose`),
    });
  }

  /** The fields that are set, in a stable order (undefined ones are left out of the file). */
  toJSON(): VideoPaneConfigEntryJson {
    return {
      id: this.id,
      label: this.label,
      url: this.url,
      key: this.key,
      width: this.width,
      height: this.height,
      fps: this.fps,
      bitrateBps: this.bitrateBps,
      profile: this.profile,
      rotation: this.rotation,
      decoder: this.decoder,
      paused: this.paused,
      pose: this.pose,
    };
  }
}

/** The "videoPanes" section: the decoder and the feeds. */
export class VideoPaneConfig implements VideoPaneConfigJson {
  decoder: DecoderKind;
  /** The DRM render node VAAPI decodes on. */
  vaapiDevice: string;
  feeds: VideoPaneConfigEntry[];

  constructor(fields: Partial<Omit<VideoPaneConfigJson, "feeds">> & { feeds?: VideoPaneConfigEntry[] } = {}) {
    this.decoder = fields.decoder ?? "auto";
    this.vaapiDevice = fields.vaapiDevice ?? "/dev/dri/renderD128";
    this.feeds = fields.feeds ?? [];
  }

  static fromJSON(value: unknown, where = "videoPanes"): VideoPaneConfig {
    const f = Fields.of(value, where);
    const feedsJson = f.value("feeds") ?? [];
    if (!Array.isArray(feedsJson)) throw f.error("feeds", "an array of feeds");
    const feeds = feedsJson.map((feed: unknown, i) => VideoPaneConfigEntry.fromJSON(feed, `${where}.feeds[${i}]`));
    const ids = new Set<string>();
    for (const feed of feeds) {
      if (ids.has(feed.id)) throw new Error(`${where}.feeds: two feeds have the id "${feed.id}"`);
      ids.add(feed.id);
    }
    return new VideoPaneConfig({ decoder: f.oneOf("decoder", DECODER_KINDS), vaapiDevice: f.string("vaapiDevice"), feeds });
  }

  toJSON(): VideoPaneConfigJson {
    return { decoder: this.decoder, vaapiDevice: this.vaapiDevice, feeds: this.feeds.map((feed) => feed.toJSON()) };
  }

  /** The decoder for one feed: its own choice, else the section's. */
  decoderFor(entry: VideoPaneConfigEntry): DecoderKind {
    return entry.decoder ?? this.decoder;
  }
}
