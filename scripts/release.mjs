#!/usr/bin/env node
// Builds and publishes a t3-code-warp release: a macOS arm64 archive on GitHub, and the npm
// launcher that downloads it. The version is package.json's, T3 Code's version plus -warp.N.
//   version  bumps -warp.N, or starts at -warp.1 after a T3 Code import
//   build    builds and smoke-tests everything into release/<version>/. --allow-dirty builds
//            uncommitted changes for testing, and deploy refuses that build
//   deploy   tags HEAD, pushes the tag, creates the GitHub release, then publishes to npm
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const REPO = "Albro3459/t3-code-warp";
// sysinfo in T3's resource monitor needs a newer Rust than the one Warp pins
const RESOURCE_MONITOR_TOOLCHAIN = "1.95.0";

const root = path.resolve(import.meta.dirname, "..");
const t3 = path.join(root, "t3code");
const packagePath = path.join(root, "package.json");
const manifest = JSON.parse(fs.readFileSync(packagePath, "utf8"));
const { version } = manifest;
const tag = `v${version}`;
const out = path.join(root, "release", version);
const archive = `t3-${version}-darwin-arm64.tar.gz`;
const launcher = path.join(out, "npm", "t3-code-warp.tgz");
const buildCommitFile = path.join(out, "BUILD_COMMIT");

function fail(message) {
  console.error(`release: ${message}`);
  process.exit(1);
}

function run(command, args, options = {}) {
  console.log(`\n$ ${[command, ...args].join(" ")}`);
  const result = spawnSync(command, args, { stdio: "inherit", ...options });
  if (result.status !== 0) fail(`${command} exited with ${result.status ?? result.signal}`);
}

const read = (command, args, options = {}) =>
  execFileSync(command, args, { encoding: "utf8", cwd: root, ...options }).trim();

const succeeds = (command, args) =>
  spawnSync(command, args, { cwd: root, stdio: "ignore" }).status === 0;

const isDirty = () => read("git", ["status", "--porcelain"]) !== "";

function bumpVersion() {
  const base = JSON.parse(fs.readFileSync(path.join(t3, "apps/server/package.json"), "utf8")).version;
  const build = version.startsWith(`${base}-warp.`) ? Number(version.slice(base.length + 6)) : 0;
  const next = `${base}-warp.${Number.isInteger(build) ? build + 1 : 1}`;
  fs.writeFileSync(packagePath, `${JSON.stringify({ ...manifest, version: next }, null, 2)}\n`);
  console.log(`${version} -> ${next}`);
}

function build(allowDirty) {
  const nodeVersion = fs.readFileSync(path.join(root, ".nvmrc"), "utf8").trim();
  if (process.version !== `v${nodeVersion}`) {
    fail(`T3 Code builds with Node ${nodeVersion}. Run: fnm exec --using ${nodeVersion} npm run build:release`);
  }
  if (!allowDirty && isDirty()) fail("commit or stash changes first, or pass --allow-dirty to test");
  // Env files can hold T3 Connect keys or dev origins, which a build bakes in
  const envFiles = [".env", ".env.local", "apps/web/.env", "apps/web/.env.local"]
    .map((file) => path.join(t3, file))
    .filter((file) => fs.existsSync(file));
  if (envFiles.length > 0) fail(`move these aside for the build: ${envFiles.join(", ")}`);
  if (!succeeds("cargo", [`+${RESOURCE_MONITOR_TOOLCHAIN}`, "--version"])) {
    fail(`install Rust ${RESOURCE_MONITOR_TOOLCHAIN}: rustup toolchain install ${RESOURCE_MONITOR_TOOLCHAIN} --profile minimal`);
  }

  // Files in the archive are readable by everyone, as in upstream's CI builds, whatever this shell uses
  process.umask(0o022);
  // Nothing from this shell may reach the build either
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(T3CODE_|VITE_|EXPO_PUBLIC_)/.test(key)),
  );
  env.APP_VERSION = version;

  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out, { recursive: true });
  const warpBundle = path.join(out, "warp-bundle");
  run(path.join(root, "panelwarp/scripts/build-warp.sh"), ["--release", "--t3", warpBundle], {
    cwd: root,
    env: {
      ...env,
      WARP_SRC: path.join(root, "warp"),
      WARP_TARGET_DIR: path.join(root, "warp/target"),
      LOG: path.join(out, "warp-build.log"),
    },
  });

  run("vp", ["i"], { cwd: t3, env });
  run("vp", ["run", "--filter", "t3", "build"], { cwd: t3, env });
  run("node", ["scripts/apply-web-brand-assets.ts", "production", "apps/server/dist/client"], { cwd: t3, env });

  const monitorManifest = path.join(t3, "native/resource-monitor/Cargo.toml");
  run("cargo", [`+${RESOURCE_MONITOR_TOOLCHAIN}`, "build", "--locked", "--release", "--manifest-path", monitorManifest], {
    cwd: t3,
    env,
  });
  const monitorDir = path.join(out, "resource-monitor");
  fs.mkdirSync(path.join(monitorDir, "darwin-arm64"), { recursive: true });
  fs.copyFileSync(
    path.join(t3, "native/resource-monitor/target/release/t3-resource-monitor"),
    path.join(monitorDir, "darwin-arm64/t3-resource-monitor"),
  );

  run("node", ["apps/server/scripts/cli.ts", "build-exe"], { cwd: t3, env });
  run(
    "node",
    [
      "scripts/build-cli-archive.ts",
      "--platform", "mac",
      "--arch", "arm64",
      "--version", version,
      "--output-dir", out,
      "--resource-monitor-dir", monitorDir,
      "--warp-bundle-dir", warpBundle,
      "--panelwarp-dir", path.join(root, "panelwarp"),
    ],
    { cwd: t3, env },
  );
  run("node", ["scripts/smoke-cli-archive.ts", "--archive", path.join(out, archive), "--expect-version", version], {
    cwd: t3,
    env,
  });
  fs.writeFileSync(path.join(out, "SHA256SUMS"), `${read("shasum", ["-a", "256", archive], { cwd: out })}\n`);
  run("node", ["scripts/build-npm-launcher.ts", "--version", version, "--output-dir", path.join(out, "npm")], {
    cwd: t3,
    env,
  });

  const commit = read("git", ["rev-parse", "HEAD"]);
  fs.writeFileSync(buildCommitFile, `${commit}${isDirty() ? "-dirty" : ""}\n`);
  console.log(`\nBuilt ${version} from ${commit} into ${out}`);
}

function deploy() {
  if (!fs.existsSync(buildCommitFile)) fail(`no build for ${version}. Run npm run build:release first`);
  const built = fs.readFileSync(buildCommitFile, "utf8").trim();
  const head = read("git", ["rev-parse", "HEAD"]);
  if (built !== head || isDirty()) {
    fail(`release/${version} was built from ${built}, not a clean ${head}. Rebuild it`);
  }
  if (succeeds("git", ["rev-parse", "--verify", "--quiet", `refs/tags/${tag}`])) fail(`${tag} already exists`);
  if (!succeeds("gh", ["auth", "status"])) fail("log in with gh auth login");
  if (!succeeds("npm", ["whoami"])) fail("log in with npm login");

  // The tag is the release's source, which the AGPL requires us to offer
  run("git", ["tag", tag], { cwd: root });
  run("git", ["push", "origin", tag], { cwd: root });
  run(
    "gh",
    [
      "release", "create", tag,
      path.join(out, archive),
      path.join(out, "SHA256SUMS"),
      "--repo", REPO,
      "--title", tag,
      "--generate-notes",
      "--verify-tag",
      "--latest",
    ],
    { cwd: root },
  );
  // npm needs a tag for a prerelease version, and the launcher needs the GitHub release to exist
  run("npm", ["publish", launcher, "--access", "public", "--tag", "latest"], { cwd: root });
  console.log(`\nPublished ${version}. Try it with: npx @albro3459/t3-code-warp@${version} --version`);
}

const [command, ...flags] = process.argv.slice(2);
if (command === "version") bumpVersion();
else if (command === "build") build(flags.includes("--allow-dirty"));
else if (command === "deploy") deploy();
else fail("usage: node scripts/release.mjs version | build [--allow-dirty] | deploy");
