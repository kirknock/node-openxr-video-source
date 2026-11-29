// Test groups for the node-openxr test runner (@kirknock/node-openxr-core scripts/run-tests.mjs).
// decoder and video-feed need libavcodec 60+ (Ubuntu: libavcodec60); video-feed runs fake phones on local ports.
export const GROUPS = {
  pure: [
    "tests/video-pane-config-smoke.ts",
    "tests/xrcam-protocol-smoke.ts",
    "tests/frame-slots-smoke.ts",
    "tests/decoder-smoke.ts",
    "tests/video-feed-smoke.ts",
  ],
  gl: ["tests/video-pane-gl-smoke.ts"],
};
