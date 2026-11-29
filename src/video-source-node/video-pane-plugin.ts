/**
 * Puts the configured video feeds in the scene: one VideoFeed (worker,
 * connection, decoder) and one VideoPane per VideoPaneConfigEntry, added at
 * start or later (addPane), removed with removePane.
 *
 * Placement waits for the first XR frame, when the head's pose is known: a
 * pane whose entry has a stored pose goes back there; the others are put in a
 * row in front of the user at a comfortable distance, slightly below eye
 * level, each nudged a little at random (position and yaw) so they read as
 * separate panes rather than a wall. Panes added later are placed in front of
 * the user as they are then.
 *
 * storePoses() writes each pane's pose (position, rotation, width) back into
 * its VideoPaneConfigEntry, so the config can be saved with the layout
 * (Config.save); nothing here writes the file.
 *
 * Every rendered frame each pane takes its feed's newest picture (no waiting:
 * the pictures come through shared memory, VideoFeed.latestFrame).
 */
import { Axis, Quaternion, Vector3, type Camera, type Observer, type Scene } from "@babylonjs/core";
import type { WebXRDefaultExperience } from "@babylonjs/core";
import type { VideoPaneConfig, VideoPaneConfigEntry } from "./video-pane-config.js";
import { VideoFeed } from "./video-feed.js";
import { VideoPane, type VideoPanePose } from "./video-pane.js";

/** Metres ahead of the head, and below eye level, for panes without a stored pose. */
const DISTANCE = 1.5;
const BELOW_EYES = 0.15;
const DEFAULT_WIDTH = 0.8;
const GAP = 0.12;
/** At most this far (metres) and this much yaw (radians) off the row, at random. */
const JITTER_POSITION = 0.05;
const JITTER_YAW = (3 * Math.PI) / 180;

export class VideoPanePlugin {
  private readonly panes = new Map<string, { entry: VideoPaneConfigEntry; pane: VideoPane }>();
  private readonly frameObserver: Observer<Scene>;
  private placed = false;
  /** Entries added before the first XR frame, placed then. */
  private readonly unplaced: VideoPaneConfigEntry[] = [];

  constructor(
    private readonly scene: Scene,
    private readonly xr: WebXRDefaultExperience,
    readonly config: VideoPaneConfig,
    private readonly random: () => number = Math.random,
  ) {
    this.frameObserver = scene.onBeforeRenderObservable.add(() => {
      const now = performance.now();
      for (const { pane } of this.panes.values()) pane.update(now);
    });
    for (const entry of config.feeds) this.addPane(entry, false);
    xr.baseExperience.sessionManager.onXRFrameObservable.addOnce(() => this.placeWaiting());
  }

  /** The panes, by feed id. */
  get videoPanes(): ReadonlyMap<string, VideoPane> {
    return new Map([...this.panes].map(([id, { pane }]) => [id, pane]));
  }

  /**
   * Adds a feed's pane (its stream starts at once unless the entry is paused).
   * [addToConfig]: also add the entry to the config's feeds (when it is not in them).
   */
  addPane(entry: VideoPaneConfigEntry, addToConfig = true): VideoPane {
    if (this.panes.has(entry.id)) throw new Error(`a pane for feed "${entry.id}" is already in the scene`);
    if (addToConfig && !this.config.feeds.includes(entry)) this.config.feeds.push(entry);
    const feed = new VideoFeed({
      id: entry.id,
      url: entry.url,
      key: entry.key,
      wish: { width: entry.width, height: entry.height, fps: entry.fps, bitrateBps: entry.bitrateBps, profile: entry.profile, rotation: entry.rotation },
      paused: entry.paused,
      decoder: this.config.decoderFor(entry),
      vaapiDevice: this.config.vaapiDevice,
    });
    const pose = entry.pose;
    const pane = new VideoPane(this.scene, feed, {
      title: entry.label ?? entry.id,
      position: pose === undefined ? new Vector3(0, 1.4, DISTANCE) : Vector3.FromArray(pose.position),
      rotation: pose === undefined ? undefined : Quaternion.FromArray(pose.rotation),
      width: pose?.width ?? DEFAULT_WIDTH,
      aspect: entry.width / entry.height,
    });
    this.panes.set(entry.id, { entry, pane });
    if (pose === undefined) {
      if (this.placed) this.placeInFront([entry]);
      else this.unplaced.push(entry);
    }
    console.log(`[video] ${entry.id}: ${entry.url} (${this.config.decoderFor(entry)} decoder)`);
    return pane;
  }

  /** Removes a feed's pane and stops its feed; [removeFromConfig]: also drops its entry from the config. */
  async removePane(id: string, removeFromConfig = false): Promise<void> {
    const found = this.panes.get(id);
    if (found === undefined) return;
    this.panes.delete(id);
    found.pane.dispose();
    await found.pane.feed.dispose();
    if (removeFromConfig) this.config.feeds = this.config.feeds.filter((entry) => entry !== found.entry);
  }

  /** Writes each pane's pose into its config entry (the config file is written only by Config.save). */
  storePoses(): VideoPaneConfig {
    for (const { entry, pane } of this.panes.values()) {
      const { position, rotation, width } = pane.getPose();
      entry.pose = {
        position: [round(position.x), round(position.y), round(position.z)],
        rotation: [round(rotation.x), round(rotation.y), round(rotation.z), round(rotation.w)],
        width: round(width),
      };
    }
    return this.config;
  }

  /** Puts every pane back to its entry's stored pose, if it has one. */
  restorePoses(): void {
    for (const { entry, pane } of this.panes.values()) {
      if (entry.pose === undefined) continue;
      pane.setPose({ position: Vector3.FromArray(entry.pose.position), rotation: Quaternion.FromArray(entry.pose.rotation), width: entry.pose.width });
    }
  }

  /** Removes every pane and stops every feed. */
  async dispose(): Promise<void> {
    this.scene.onBeforeRenderObservable.remove(this.frameObserver);
    await Promise.all([...this.panes.keys()].map((id) => this.removePane(id)));
  }

  private placeWaiting(): void {
    this.placed = true;
    this.placeInFront(this.unplaced.splice(0));
  }

  /** A row of panes, centred in front of the head, each jittered a little. */
  private placeInFront(entries: VideoPaneConfigEntry[]): void {
    if (entries.length === 0) return;
    const camera = this.xr.baseExperience.camera as Camera;
    camera.getViewMatrix(true); // refreshes its world matrix and global position
    const forward = camera.getDirection(Axis.Z);
    forward.y = 0;
    if (forward.lengthSquared() < 1e-6) forward.copyFrom(Axis.Z);
    forward.normalize();
    const right = Vector3.Cross(Axis.Y, forward);
    const yaw = Math.atan2(forward.x, forward.z);
    const widths = entries.map((entry) => this.panes.get(entry.id)!.pane.getPose().width);
    const rowWidth = widths.reduce((a, b) => a + b, 0) + GAP * (entries.length - 1);
    let x = -rowWidth / 2;
    entries.forEach((entry, i) => {
      const width = widths[i];
      const offset = x + width / 2;
      x += width + GAP;
      const jitter = (): number => (this.random() * 2 - 1) * JITTER_POSITION;
      const position = camera.globalPosition
        .add(forward.scale(DISTANCE + jitter()))
        .addInPlace(right.scale(offset + jitter()))
        .addInPlaceFromFloats(0, -BELOW_EYES + jitter(), 0);
      // Turned towards the head so a pane at the side of the row still faces the user.
      const towardsUser = Math.atan2(position.x - camera.globalPosition.x, position.z - camera.globalPosition.z);
      const rotation = Quaternion.RotationYawPitchRoll(towardsUser + (this.random() * 2 - 1) * JITTER_YAW, 0, 0);
      const pose: VideoPanePose = { position, rotation, width };
      this.panes.get(entry.id)!.pane.setPose(pose);
    });
    console.log(`[video] placed ${entries.length} pane(s) ${DISTANCE} m in front of the user (yaw ${((yaw * 180) / Math.PI).toFixed(0)}°)`);
  }
}

function round(value: number): number {
  return Math.round(value * 10000) / 10000;
}
