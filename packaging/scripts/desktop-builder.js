#!/usr/bin/env node

const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { PROJECT_ROOT, loadPackagingDependency, resolvePackagingDependency } = require("./tooling");
const { resolveDesktopBuildVersion } = require("./release-version");
const { buildSelfAwarenessBundle } = require("./build-self-awareness");
const { useLocalElectronDist } = require("./electron-dist");
const PACKAGE_JSON_PATH = path.join(PROJECT_ROOT, "package.json");
const { build, Platform, Arch, DIR_TARGET } = loadPackagingDependency("electron-builder");
const { serializeToYaml } = loadPackagingDependency("builder-util");
const ELECTRON_PACKAGE = loadPackagingDependency("electron/package.json");
const ELECTRON_DIST_PATH = path.join(
  path.dirname(resolvePackagingDependency("electron/package.json")),
  "dist"
);

// Zero-install Memo-Ray (MEMORAY-MERGE.md Phase 4): the vendored memory-graph
// server ships via `extraResources` and runs under Electron-as-node (no separate
// Node install). Its node_modules are gitignored, so on a clean CI clone they
// must be installed before electron-builder copies the folder — otherwise the
// shipped server can't `require('express')`. Idempotent: skips when present.
function ensureMemorayServerDeps() {
  const serverDir = path.join(PROJECT_ROOT, "memoray", "server");
  if (!fs.existsSync(path.join(serverDir, "index.js"))) {
    return; // memo-ray not vendored in this checkout — nothing to bundle.
  }
  if (fs.existsSync(path.join(serverDir, "node_modules"))) {
    return; // already installed (vendored or a prior build).
  }
  console.log("Installing vendored Memo-Ray server dependencies for the bundle…");
  // Run via the shell with a single command string: on Windows `npm` is `npm.cmd`,
  // which Node's spawnSync cannot launch directly (exits `null`) — the shell
  // resolves it. A single string (not an args array) avoids the shell-args
  // deprecation warning and keeps it cross-platform.
  const result = spawnSync("npm install --omit=dev --no-audit --no-fund", {
    cwd: serverDir,
    stdio: "inherit",
    shell: true
  });
  if (result.error || result.status !== 0) {
    const why = result.error ? result.error.message : `npm exited ${result.status}`;
    throw new Error(
      `Failed to install Memo-Ray server dependencies (${why}). ` +
        `The packaged app would ship a non-bootable memory-graph server.`
    );
  }
}

// Ensure the new prime-silo-nexus MCP server can run from the bundle.
function ensureMcpServerDeps() {
  const mcpDir = path.join(PROJECT_ROOT, "mcp");
  if (!fs.existsSync(path.join(mcpDir, "server.js"))) {
    return; // MCP server not present — nothing to bundle.
  }
  if (fs.existsSync(path.join(mcpDir, "node_modules"))) {
    return; // already installed.
  }
  console.log("Installing Prime-Silo Nexus MCP server dependencies for the bundle…");
  const result = spawnSync("npm install --omit=dev --no-audit --no-fund", {
    cwd: mcpDir,
    stdio: "inherit",
    shell: true
  });
  if (result.error || result.status !== 0) {
    const why = result.error ? result.error.message : `npm exited ${result.status}`;
    throw new Error(`Failed to install Prime-Silo Nexus MCP server dependencies (${why}).`);
  }
}

const PLATFORM_SPECS = {
  macos: {
    key: "macos",
    label: "macOS",
    builderPlatform: Platform.MAC,
    configKey: "mac",
    defaultTargets: ["dmg", "zip"],
    entryScript: "macos-package.js",
    preferredHost: "darwin"
  },
  windows: {
    key: "windows",
    label: "Windows",
    builderPlatform: Platform.WINDOWS,
    configKey: "win",
    defaultTargets: ["nsis"],
    entryScript: "windows-package.js",
    preferredHost: "win32"
  },
  linux: {
    key: "linux",
    label: "Linux",
    builderPlatform: Platform.LINUX,
    configKey: "linux",
    defaultTargets: ["AppImage"],
    entryScript: "linux-package.js",
    preferredHost: "linux"
  }
};

const ARCH_NAMES = new Set(["x64", "arm64", "universal"]);
const ARCH_VALUES = {
  x64: Arch.x64,
  arm64: Arch.arm64,
  universal: Arch.universal
};

const PLATFORM_UPDATE_CHANNELS = {
  macos: "metadata-latest",
  windows: "metadata-latest-windows",
  linux: "metadata-latest"
};

// The installer file extension each platform must emit. Used by the post-build
// guard so a silently-missing installer hard-fails the job instead of letting CI
// publish a release with no working installer (see assertInstallerArtifacts).
const INSTALLER_EXTENSIONS = {
  macos: [".dmg"],
  windows: [".exe"],
  linux: [".AppImage"]
};

function readPackageJson() {
  return JSON.parse(fs.readFileSync(PACKAGE_JSON_PATH, "utf8"));
}

function isTruthyEnv(value) {
  return ["1", "true", "yes"].includes(
    String(value || "")
      .trim()
      .toLowerCase()
  );
}

function applyAppleCredentialAliases(env = process.env) {
  if (!env.APPLE_APP_SPECIFIC_PASSWORD && env.APPLE_PASSWORD) {
    env.APPLE_APP_SPECIFIC_PASSWORD = env.APPLE_PASSWORD;
  }
}

function isFlag(value, ...names) {
  return names.includes(value);
}

function readFlagValue(argv, index, flagName) {
  const value = argv[index + 1];
  if (!value || value.startsWith("--")) {
    throw new Error(`${flagName} requires a value.`);
  }

  return value;
}

function normalizeArchName(value) {
  if (!value) {
    return null;
  }

  const normalized = String(value).trim().toLowerCase();
  if (normalized === "x64") {
    return "x64";
  }
  if (normalized === "arm64") {
    return "arm64";
  }
  if (normalized === "universal") {
    return "universal";
  }

  return null;
}

function defaultArchName(platformSpec) {
  if (platformSpec.key === "macos") {
    const normalized = normalizeArchName(process.arch);
    return normalized || "x64";
  }

  return "x64";
}

function addArchName(targetArchs, archName, platformSpec) {
  if (!ARCH_NAMES.has(archName)) {
    throw new Error(`Unsupported arch "${archName}". Use x64, arm64, or universal.`);
  }

  if (archName === "universal" && platformSpec.key !== "macos") {
    throw new Error("The universal arch target is only supported for macOS packaging.");
  }

  if (!targetArchs.includes(archName)) {
    targetArchs.push(archName);
  }
}

function parseArchList(rawValue, platformSpec) {
  const parts = String(rawValue)
    .split(",")
    .map((part) => normalizeArchName(part))
    .filter(Boolean);

  if (!parts.length) {
    throw new Error("Expected at least one arch value.");
  }

  const archs = [];
  parts.forEach((archName) => addArchName(archs, archName, platformSpec));
  return archs;
}

function parsePackagingArgs(argv, platformSpec) {
  const options = {
    appVersion: "",
    dir: false,
    dryRun: false,
    help: false,
    archs: [defaultArchName(platformSpec)]
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];

    if (isFlag(arg, "--help", "-h")) {
      options.help = true;
      continue;
    }

    if (arg === "--dir") {
      options.dir = true;
      continue;
    }

    if (arg === "--app-version") {
      options.appVersion = readFlagValue(argv, index, "--app-version");
      index += 1;
      continue;
    }

    if (arg.startsWith("--app-version=")) {
      options.appVersion = arg.slice("--app-version=".length).trim();
      if (!options.appVersion) {
        throw new Error("--app-version requires a value.");
      }
      continue;
    }

    if (arg === "--dry-run") {
      options.dryRun = true;
      continue;
    }

    if (isFlag(arg, "--x64", "--arm64", "--universal")) {
      const archName = arg.replace(/^--/, "");
      options.archs = [];
      addArchName(options.archs, archName, platformSpec);
      continue;
    }

    if (arg === "--arch") {
      options.archs = parseArchList(readFlagValue(argv, index, "--arch"), platformSpec);
      index += 1;
      continue;
    }

    if (arg.startsWith("--arch=")) {
      options.archs = parseArchList(arg.slice("--arch=".length), platformSpec);
      continue;
    }

    if (arg === "--publish" || arg.startsWith("--publish=")) {
      throw new Error(
        "The packaging scripts do not support --publish. They only build local artifacts; GitHub Release upload is handled by .github/workflows/release-desktop.yml."
      );
    }

    throw new Error(`Unknown packaging argument: ${arg}`);
  }

  return options;
}

function cloneBuildConfig(packageJson) {
  return JSON.parse(JSON.stringify(packageJson.build || {}));
}

function resolveProjectPath(relativePath) {
  return path.join(PROJECT_ROOT, relativePath);
}

function maybeStripMissingPath(object, key, warnings, description) {
  if (!object || typeof object[key] !== "string") {
    return;
  }

  if (fs.existsSync(resolveProjectPath(object[key]))) {
    return;
  }

  warnings.push(`Skipping missing ${description}: ${object[key]}`);
  delete object[key];
}

function resolvePlatformUpdateChannel(platformSpec) {
  return PLATFORM_UPDATE_CHANNELS[platformSpec.key] || "metadata-latest";
}

function normalizePublishEntries(value) {
  const entries = Array.isArray(value) ? value : value == null ? [] : [value];
  return entries
    .filter((entry) => entry !== null && entry !== undefined)
    .map((entry) => (typeof entry === "string" ? { provider: entry } : { ...entry }))
    .filter((entry) => typeof entry.provider === "string" && entry.provider.trim());
}

function applyPlatformPublishConfig(buildConfig, platformConfig, platformSpec) {
  const rootPublishEntries = normalizePublishEntries(buildConfig.publish);
  const platformPublishEntries = normalizePublishEntries(platformConfig.publish);
  const sourceEntries = platformPublishEntries.length ? platformPublishEntries : rootPublishEntries;

  if (!sourceEntries.length) {
    return;
  }

  const channel = resolvePlatformUpdateChannel(platformSpec);
  const configuredEntries = sourceEntries.map((entry) => ({
    ...entry,
    channel
  }));

  platformConfig.publish =
    Array.isArray(platformConfig.publish) ||
    (!platformPublishEntries.length && Array.isArray(buildConfig.publish))
      ? configuredEntries
      : configuredEntries[0];
}

function createBuildConfig(platformSpec, options) {
  const packageJson = readPackageJson();
  const buildConfig = cloneBuildConfig(packageJson);
  const platformConfig = {
    ...(buildConfig[platformSpec.configKey] || {})
  };
  const buildVersion = resolveDesktopBuildVersion({
    explicitValue: options.appVersion,
    packageVersion: packageJson.version,
    cwd: PROJECT_ROOT
  });
  const skipSigning = isTruthyEnv(process.env.SKIP_SIGNING);
  const warnings = [];

  maybeStripMissingPath(platformConfig, "icon", warnings, `${platformSpec.label} icon`);
  maybeStripMissingPath(
    platformConfig,
    "entitlements",
    warnings,
    `${platformSpec.label} entitlements`
  );
  maybeStripMissingPath(
    platformConfig,
    "entitlementsInherit",
    warnings,
    `${platformSpec.label} inherited entitlements`
  );

  if (skipSigning && platformSpec.key === "macos") {
    platformConfig.identity = null;
    platformConfig.notarize = false;
  }

  applyPlatformPublishConfig(buildConfig, platformConfig, platformSpec);
  buildConfig[platformSpec.configKey] = platformConfig;
  buildConfig.directories = {
    ...(buildConfig.directories || {}),
    output: path.join("dist", "desktop", platformSpec.key)
  };
  buildConfig.asar = false;
  buildConfig.buildVersion = buildVersion;
  buildConfig.electronVersion = ELECTRON_PACKAGE.version;
  if (
    useLocalElectronDist({
      hostPlatform: process.platform,
      hostArch: process.arch,
      preferredHost: platformSpec.preferredHost,
      archs: options.archs
    })
  ) {
    buildConfig.electronDist = ELECTRON_DIST_PATH;
  } else {
    delete buildConfig.electronDist;
    warnings.push(
      `Skipping local Electron dist override while packaging ${platformSpec.label} (${options.archs.join(", ")}) from ${process.platform}-${process.arch}; electron-builder will resolve the target runtime instead.`
    );
  }
  buildConfig.extraMetadata = {
    ...(buildConfig.extraMetadata || {}),
    version: buildVersion
  };

  return {
    buildConfig,
    buildVersion,
    packageJson,
    warnings
  };
}

function createTargets(platformSpec, options) {
  const targetNames = options.dir ? DIR_TARGET : platformSpec.defaultTargets;
  const archValues = options.archs.map((archName) => ARCH_VALUES[archName]);
  return platformSpec.builderPlatform.createTarget(targetNames, ...archValues);
}

function resolveUpdaterCacheDirName(packageJson, buildConfig) {
  const baseName = String(packageJson.name || buildConfig.productName || "app")
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase();

  return `${baseName || "app"}-updater`;
}

function resolvePrimaryPublishConfig(buildConfig, platformSpec) {
  const platformConfig = buildConfig[platformSpec.configKey] || {};
  const platformPublishEntries = normalizePublishEntries(platformConfig.publish);
  const rootPublishEntries = normalizePublishEntries(buildConfig.publish);
  return platformPublishEntries[0] || rootPublishEntries[0] || null;
}

function resolveMacDirAppPath(outputDir, productName, archName) {
  return path.join(
    resolveProjectPath(outputDir),
    `mac-${archName === "universal" ? "universal" : archName}`,
    `${productName}.app`
  );
}

function writeMacDirBuildUpdateConfig(options, buildConfig, packageJson, platformSpec) {
  if (!options.dir) {
    return [];
  }

  const publishConfig = resolvePrimaryPublishConfig(buildConfig, platformSpec);
  if (!publishConfig) {
    return [];
  }

  const productName = buildConfig.productName || packageJson.productName || packageJson.name;
  const appUpdateConfig = {
    ...publishConfig,
    updaterCacheDirName: resolveUpdaterCacheDirName(packageJson, buildConfig)
  };
  const writtenPaths = [];

  options.archs.forEach((archName) => {
    const resourcesDir = path.join(
      resolveMacDirAppPath(buildConfig.directories.output, productName, archName),
      "Contents",
      "Resources"
    );

    if (!fs.existsSync(resourcesDir)) {
      throw new Error(
        `Expected macOS unpacked app resources at ${path.relative(PROJECT_ROOT, resourcesDir)} after packaging.`
      );
    }

    const appUpdateConfigPath = path.join(resourcesDir, "app-update.yml");
    fs.writeFileSync(appUpdateConfigPath, serializeToYaml(appUpdateConfig));
    writtenPaths.push(appUpdateConfigPath);
  });

  return writtenPaths;
}

// Fail loudly if an installer build produced no installer. This is the guard that
// the v1.2.8 Windows-x64 release was missing: electron-builder packed + signed the
// (oversized) app but NSIS never emitted the .exe, yet the job exited 0 and CI
// published a release whose only Windows asset was the wrong-arch installer.
function assertInstallerArtifacts(platformSpec, options, artifacts) {
  const exts = INSTALLER_EXTENSIONS[platformSpec.key] || [];
  if (!exts.length) {
    return;
  }
  const installers = (Array.isArray(artifacts) ? artifacts : []).filter(
    (artifactPath) =>
      typeof artifactPath === "string" &&
      exts.some((ext) => artifactPath.toLowerCase().endsWith(ext.toLowerCase())) &&
      fs.existsSync(artifactPath)
  );
  // Each CI matrix job builds a single arch; a packaging run with N archs must
  // emit at least N installers. Zero installers is the silent-failure we guard.
  const expected = options.archs.length;
  if (installers.length < expected) {
    throw new Error(
      `${platformSpec.label} packaging produced ${installers.length} installer(s) ` +
        `(${exts.join(", ")}) but expected at least ${expected} ` +
        `(archs: ${options.archs.join(", ")}). electron-builder returned ` +
        `${Array.isArray(artifacts) ? artifacts.length : 0} artifact(s). This usually means the ` +
        `installer step failed silently — e.g. NSIS could not package an oversized ` +
        `payload. Refusing to continue so CI never publishes a release without a working installer.`
    );
  }
}

function printHelp(platformSpec) {
  console.log(`${platformSpec.label} packaging script`);
  console.log("");
  console.log("Usage:");
  console.log(`  node packaging/scripts/${platformSpec.entryScript} [options]`);
  console.log("");
  console.log("Options:");
  console.log("  --app-version <tag> Desktop app version or tag, for example v0.22 or 0.22.");
  console.log("  --dir              Build an unpacked app directory instead of installers.");
  console.log("  --arch <list>      Arch list: x64, arm64, universal (macOS only).");
  console.log("  --x64              Shortcut for --arch x64.");
  console.log("  --arm64            Shortcut for --arch arm64.");
  console.log("  --universal        Shortcut for --arch universal (macOS only).");
  console.log("  --dry-run          Print the resolved packaging plan without building.");
}

function printPlan(platformSpec, options, warnings, buildConfig, buildVersion) {
  console.log(`${platformSpec.label} packaging plan`);
  console.log("");
  console.log(`Host platform: ${process.platform}`);
  console.log(`Preferred host: ${platformSpec.preferredHost}`);
  console.log(`Build version: ${buildVersion}`);
  console.log(`Output directory: ${buildConfig.directories.output}`);
  console.log(`Targets: ${(options.dir ? [DIR_TARGET] : platformSpec.defaultTargets).join(", ")}`);
  console.log(`Archs: ${options.archs.join(", ")}`);

  if (warnings.length) {
    console.log("");
    warnings.forEach((warning) => {
      console.log(`Warning: ${warning}`);
    });
  }
}

function printHostNote(platformSpec) {
  if (process.platform === platformSpec.preferredHost) {
    return;
  }

  console.warn(
    `Packaging ${platformSpec.label} from ${process.platform} may require additional host tooling or may be unsupported by the target toolchain.`
  );
}

async function runDesktopPackaging(platformKey, argv = process.argv.slice(2)) {
  const platformSpec = PLATFORM_SPECS[platformKey];
  if (!platformSpec) {
    throw new Error(`Unknown desktop packaging platform: ${platformKey}`);
  }

  applyAppleCredentialAliases();

  const options = parsePackagingArgs(argv, platformSpec);
  if (options.help) {
    printHelp(platformSpec);
    return [];
  }

  const { buildConfig, buildVersion, packageJson, warnings } = createBuildConfig(
    platformSpec,
    options
  );
  printHostNote(platformSpec);

  if (options.dryRun) {
    printPlan(platformSpec, options, warnings, buildConfig, buildVersion);
    return [];
  }

  warnings.forEach((warning) => {
    console.warn(`Warning: ${warning}`);
  });

  // Regenerate the Benny self-awareness bundle so the shipped code snapshot,
  // static code-graph, manifests, and skills always track the code in this
  // build. Best-effort: a bundling failure must not abort the desktop build.
  try {
    const { bundle } = buildSelfAwarenessBundle({ projectRoot: PROJECT_ROOT });
    const c = bundle.counts;
    console.log(
      `Bundled Benny self-awareness: ${c.source_files} source files, ${c.manifests} manifests, ` +
        `${c.skills} skills, ${c.graph_nodes} graph nodes.`
    );
  } catch (error) {
    console.warn(`Warning: Failed to build self-awareness bundle: ${error.message || error}`);
  }

  // NOTE: the self-contained runtime bundle (Python + deps + Neo4j + JRE) is NO
  // LONGER packaged into the installer. Shipping ~600MB of executables/DLLs via
  // extraResources made electron-builder unreliable on Windows — Defender locks
  // freshly-written PE files mid-copy (EBUSY) and the build aborts before NSIS
  // (this is what broke v1.2.8). Instead the bundle is assembled + zipped as a
  // separate release asset (see packaging/scripts/pack-runtime-bundle.js) and the
  // app downloads + extracts it into userData on first launch
  // (packaging/desktop/runtime_fetch.js). Keeping the installer small + reliable.

  // Ensure the vendored Memo-Ray server can boot from the bundle (zero-install).
  ensureMemorayServerDeps();

  // Ensure the new Prime-Silo Nexus MCP server can boot from the bundle.
  ensureMcpServerDeps();

  // Bootstrap the self-workspace before packaging so it's fresh and complete in the bundle.
  console.log("Bootstrapping self-workspace for bundling...");
  const shellCmd = process.platform === "win32" ? "powershell" : "pwsh";
  const bootstrapResult = spawnSync(
    shellCmd,
    ["-File", path.join(PROJECT_ROOT, "scripts", "bootstrap-self-workspace.ps1")],
    {
      stdio: "inherit"
    }
  );
  if (bootstrapResult.error || bootstrapResult.status !== 0) {
    console.warn("Warning: Failed to bootstrap self-workspace before packaging.");
  }

  console.log(`Packaging Prime-Silo for ${platformSpec.label}...`);

  // Airtight backstop: electron-builder has been observed to ABANDON a large-app
  // build — the process exits 0 after the file walk without ever running the
  // installer target (NSIS), so neither the `await build()` below nor the
  // post-build assertInstallerArtifacts() ever run. A normal path sets
  // `packagingCompleted = true`; if the process exits while still false with a
  // zero exit code, force a failure so CI can never treat a no-installer build as
  // success (which is how v1.2.8 published a release with no Windows x64 installer).
  let packagingCompleted = options.dir === true;
  if (!options.dir) {
    process.on("exit", () => {
      if (
        !packagingCompleted &&
        (process.exitCode === 0 || process.exitCode === undefined || process.exitCode === null)
      ) {
        console.error(
          `FATAL: ${platformSpec.label} packaging exited without producing an installer ` +
            `(electron-builder did not complete the target build). Failing the job so a ` +
            `broken/installer-less release is never published.`
        );
        process.exitCode = 1;
      }
    });
  }

  const artifacts = await build({
    projectDir: PROJECT_ROOT,
    config: buildConfig,
    targets: createTargets(platformSpec, options),
    publish: null
  });

  const localUpdateConfigPaths =
    platformSpec.key === "macos"
      ? writeMacDirBuildUpdateConfig(options, buildConfig, packageJson, platformSpec)
      : [];

  localUpdateConfigPaths.forEach((appUpdateConfigPath) => {
    console.log(
      `Wrote ${path.relative(PROJECT_ROOT, appUpdateConfigPath)} for local updater testing.`
    );
  });

  if (options.dir) {
    console.log(`Created unpacked app output in ${buildConfig.directories.output}.`);
  } else {
    console.log(`Created ${artifacts.length} artifact(s) in ${buildConfig.directories.output}.`);
    artifacts.forEach((artifactPath) => {
      console.log(`- ${path.relative(PROJECT_ROOT, artifactPath)}`);
    });
    // Hard-fail if the installer is missing so CI cannot publish a broken release.
    assertInstallerArtifacts(platformSpec, options, artifacts);
  }

  // Reached only when build() returned AND (for installers) the installer exists.
  packagingCompleted = true;
  return artifacts;
}

module.exports = {
  runDesktopPackaging
};
