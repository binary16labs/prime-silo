"use strict";

// T-066: may the build reuse the Electron that `npm ci` unpacked on this machine?
// Only when this machine IS the target: same platform AND one target arch equal to this
// machine's arch. A cross-arch build (arm64 on an Intel macOS runner) must let
// electron-builder download the target-arch Electron; reusing the local dist copied the x64
// Electron.app into the arm64 app (antigravity, T-066 send-back 2026-12-26).
function useLocalElectronDist({ hostPlatform, hostArch, preferredHost, archs }) {
  return (
    hostPlatform === preferredHost &&
    Array.isArray(archs) &&
    archs.length === 1 &&
    archs[0] === hostArch
  );
}

module.exports = { useLocalElectronDist };
