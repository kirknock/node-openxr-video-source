/**
 * The capabilities of a fake Android camera that plays a fixture
 * (camera-fixture.ts): the fixture's size as the one native mode, plus
 * [extra] modes (the loopback test adds a scaled one to switch to; its
 * frames are still the fixture's, which the client takes as they come), and
 * a microphone (fake-audio.ts) unless [audio] says otherwise. With
 * [video] off it still lists its modes, as the phone with video off in its
 * settings does, and says why.
 */
import type { AudioCapabilities, CameraMode, Capabilities, StreamConfig } from "../../src/video-source-api/protocol.js";
import { FAKE_AUDIO_CAPS } from "./fake-audio.js";

export function fakeCapabilities(
  config: StreamConfig,
  extra: CameraMode[] = [],
  audio: AudioCapabilities = FAKE_AUDIO_CAPS,
  video: { enabled: boolean; reason?: string } = { enabled: true },
): Capabilities {
  const native: CameraMode = { width: config.width, height: config.height, native: true, captureFps: [config.fps], fps: { min: 1, max: config.fps } };
  const modes = [native, ...extra];
  const described = {
    camera: { id: "0", facing: "back", sensorOrientation: 90 },
    codec: "h264" as const,
    encoder: "fake",
    profiles: ["high", "baseline"],
    bitrateBps: { min: 500_000, max: 20_000_000 },
    rotation: ["auto" as const, 0 as const, 90 as const, 180 as const, 270 as const],
    modes,
  };
  return {
    name: "fake camera",
    camera: { id: "0", facing: "back", sensorOrientation: 90 },
    codec: "h264",
    encoder: "fake",
    profiles: ["high", "baseline"],
    bitrateBps: { min: 500_000, max: 20_000_000 },
    rotation: ["auto", 0, 90, 180, 270],
    modes,
    video: { ...video, ...described },
    audio,
  };
}
