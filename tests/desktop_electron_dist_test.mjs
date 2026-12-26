// T-066: a cross-arch desktop build never reuses the host's unpacked Electron.
//   node tests/desktop_electron_dist_test.mjs
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { useLocalElectronDist: use } = require("../packaging/scripts/electron-dist.js");

const mac = { hostPlatform: "darwin", preferredHost: "darwin" };
// release matrix: macOS arm64 is cross-built on macos-15-intel (x64) → must download arm64 Electron
assert.equal(use({ ...mac, hostArch: "x64", archs: ["arm64"] }), false);
// same-arch builds keep the fast local dist
assert.equal(use({ ...mac, hostArch: "x64", archs: ["x64"] }), true);
assert.equal(use({ ...mac, hostArch: "arm64", archs: ["arm64"] }), true);
// universal needs both arches; several arches in one run → never the local dist
assert.equal(use({ ...mac, hostArch: "x64", archs: ["universal"] }), false);
assert.equal(use({ ...mac, hostArch: "x64", archs: ["x64", "arm64"] }), false);
// other platforms in the matrix run native, and a foreign host never uses it
assert.equal(
  use({ hostPlatform: "linux", preferredHost: "linux", hostArch: "arm64", archs: ["arm64"] }),
  true
);
assert.equal(
  use({ hostPlatform: "win32", preferredHost: "win32", hostArch: "arm64", archs: ["arm64"] }),
  true
);
assert.equal(
  use({ hostPlatform: "linux", preferredHost: "darwin", hostArch: "x64", archs: ["x64"] }),
  false
);
assert.equal(use({ ...mac, hostArch: "x64", archs: [] }), false);
console.log("desktop_electron_dist_test: 9 checks pass");
