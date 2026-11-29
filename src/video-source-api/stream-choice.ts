// Copied from node-openxr-android-camera-web/shared/xrcam/stream-choice.ts (each xrcam client keeps its own copy;
// PROTOCOL.md in node-openxr-android-camera-server): change them together.
/**
 * Turns what the user asked for (flags, env, or a startStreaming() call) into
 * a START the phone accepts, from its CAPABILITIES (PROTOCOL.md section 6).
 * Whatever is not offered is replaced by the nearest thing that is, with a
 * warning, so a wish written for one phone still streams from another:
 *
 *   - size: the exact mode, else the one nearest in area (same aspect first);
 *     unset, 1920x1080 if offered, else the largest no wider than 1920
 *   - fps: clamped to the mode's range; unset, its maximum
 *   - bitrate: clamped to the phone's range; unset, 10 Mbps
 *   - profile: unset or not offered, High if offered, else the first
 *   - rotation: unset or not offered, auto
 */
import type { CameraMode, Capabilities, Rotation, StartRequest } from "./protocol.js";

export interface StreamWish {
  width?: number;
  height?: number;
  fps?: number;
  bitrateBps?: number;
  profile?: string;
  rotation?: Rotation;
  /** Only modes the camera makes itself (no GPU scaling on the phone). */
  nativeOnly?: boolean;
}

export const DEFAULT_BITRATE_BPS = 10_000_000;
const NEAR_LISTED = 6;

const describe = (m: CameraMode): string => `${m.width}x${m.height}${m.native ? "" : " (scaled)"}`;

function pickMode(caps: Capabilities, wish: StreamWish, warnings: string[]): CameraMode | null {
  const modes = wish.nativeOnly === true ? caps.modes.filter((m) => m.native) : caps.modes;
  if (modes.length === 0) return null;
  if (wish.width === undefined || wish.height === undefined) {
    return modes.find((m) => m.width === 1920 && m.height === 1080) ?? modes.find((m) => m.width <= 1920) ?? modes[0];
  }
  const exact = modes.find((m) => m.width === wish.width && m.height === wish.height);
  if (exact !== undefined) return exact;
  const area = wish.width * wish.height;
  const aspect = wish.width / wish.height;
  const sameAspect = modes.filter((m) => Math.abs(m.width / m.height - aspect) < 0.01);
  const pool = sameAspect.length > 0 ? sameAspect : modes;
  const nearest = pool.reduce((a, b) => (Math.abs(b.width * b.height - area) < Math.abs(a.width * a.height - area) ? b : a));
  // A phone can offer a hundred modes: name the few nearest, not all.
  const near = [...pool].sort((a, b) => Math.abs(a.width * a.height - area) - Math.abs(b.width * b.height - area)).slice(0, NEAR_LISTED);
  const more = modes.length > near.length ? `; ${modes.length} modes in all` : "";
  warnings.push(`${wish.width}x${wish.height} is not offered; using ${describe(nearest)} (nearest offered: ${near.map(describe).join(", ")}${more})`);
  return nearest;
}

/** The START for [wish], or null when the phone offers no mode at all; [warnings] says what was changed. */
export function chooseStart(caps: Capabilities, wish: StreamWish): { request: StartRequest; warnings: string[] } | null {
  const warnings: string[] = [];
  const mode = pickMode(caps, wish, warnings);
  if (mode === null) return null;

  let fps = wish.fps ?? mode.fps.max;
  const clampedFps = Math.min(mode.fps.max, Math.max(mode.fps.min, Math.round(fps)));
  if (clampedFps !== fps) warnings.push(`${fps} fps is outside ${mode.fps.min}..${mode.fps.max} for ${describe(mode)}; using ${clampedFps}`);
  fps = clampedFps;

  const { min, max } = caps.bitrateBps;
  let bitrateBps = wish.bitrateBps ?? DEFAULT_BITRATE_BPS;
  const clampedBitrate = Math.min(max, Math.max(min, Math.round(bitrateBps)));
  if (clampedBitrate !== bitrateBps && wish.bitrateBps !== undefined) {
    warnings.push(`${(bitrateBps / 1e6).toFixed(2)} Mbps is outside ${(min / 1e6).toFixed(2)}..${(max / 1e6).toFixed(2)}; using ${(clampedBitrate / 1e6).toFixed(2)}`);
  }
  bitrateBps = clampedBitrate;

  let profile = wish.profile ?? "high";
  if (!caps.profiles.includes(profile)) {
    const fallback = caps.profiles.includes("high") ? "high" : caps.profiles[0] ?? "baseline";
    if (wish.profile !== undefined) warnings.push(`profile ${profile} is not offered; using ${fallback}`);
    profile = fallback;
  }

  let rotation: Rotation = wish.rotation ?? "auto";
  if (!caps.rotation.includes(rotation)) {
    warnings.push(`rotation ${rotation} is not offered; using auto`);
    rotation = "auto";
  }
  return { request: { width: mode.width, height: mode.height, fps, bitrateBps, profile, rotation }, warnings };
}
