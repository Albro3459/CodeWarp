#!/usr/bin/env node
// Builds and publishes a CodeWarp release: a macOS arm64 archive on GitHub, and the npm
// launcher that downloads it. The version is package.json's, T3 Code's version plus -warp.N
//   version  starts at -warp.1 after a T3 Code import, bumps -warp.N once v<version> is tagged,
//            and otherwise leaves an unreleased version alone
//   build    builds and smoke-tests everything into release/<version>/, from a fresh worktree of
//            HEAD. --allow-dirty builds this checkout as it is, for testing, and deploy refuses it
//   deploy   tags the built commit, pushes the tag, creates the GitHub release, then publishes to
//            npm. A deploy that failed partway can run again: it checks and skips finished steps
import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const REPO = "Albro3459/CodeWarp";
const NPM_PACKAGE = "@albro3459/codewarp";
const CARGO_ABOUT_VERSION = "0.8.4";
const WARP_T3_FEATURES = "remote_tty,terminal_only";
// sysinfo in T3's resource monitor needs a newer Rust than the one Warp pins
const RESOURCE_MONITOR_TOOLCHAIN = "1.95.0";
// T3 Connect's public settings, which phone notifications publish through. The server needs these,
// and the web client also needs the JWT template
const CONNECT_SERVER_KEYS = ["T3CODE_RELAY_URL", "T3CODE_CLERK_PUBLISHABLE_KEY", "T3CODE_CLERK_CLI_OAUTH_CLIENT_ID"];
const CONNECT_KEYS = [...CONNECT_SERVER_KEYS, "T3CODE_CLERK_JWT_TEMPLATE"];

const root = path.resolve(import.meta.dirname, "..");
const packagePath = path.join(root, "package.json");
const manifest = JSON.parse(fs.readFileSync(packagePath, "utf8"));
const { version } = manifest;
const tag = `v${version}`;
const out = path.join(root, "release", version);
const archive = path.join(out, `codewarp-${version}-darwin-arm64.tar.gz`);
const sums = path.join(out, "SHA256SUMS");
const launcher = path.join(out, "npm", "codewarp.tgz");
const buildFile = path.join(out, "BUILD.json");

// Throws, so `finally` blocks still clean up; the entry point prints it
function fail(message) {
  throw new Error(message);
}

function run(command, args, options = {}) {
  console.log(`\n$ ${[command, ...args].join(" ")}`);
  const result = spawnSync(command, args, { stdio: "inherit", ...options });
  if (result.status !== 0) fail(`${command} exited with ${result.status ?? result.signal}`);
}

const read = (command, args, options = {}) =>
  execFileSync(command, args, { encoding: "utf8", cwd: root, ...options }).trim();

/** The command's trimmed output, or null when it fails */
function tryRead(command, args) {
  const result = spawnSync(command, args, { cwd: root, encoding: "utf8" });
  return result.status === 0 ? result.stdout.trim() : null;
}

const succeeds = (command, args) =>
  spawnSync(command, args, { cwd: root, stdio: "ignore" }).status === 0;

const isDirty = () => read("git", ["status", "--porcelain"]) !== "";

const fileHash = (file, algorithm, encoding = "hex") =>
  crypto.createHash(algorithm).update(fs.readFileSync(file)).digest(encoding);

// A T3 Code import starts at -warp.1, and a release after a tagged one bumps -warp.N. An untagged
// version hasn't been released yet, so it stays, which lets an import's PR set the version and the
// release run this again safely
function bumpVersion() {
  const t3Version = JSON.parse(
    fs.readFileSync(path.join(root, "t3code/apps/server/package.json"), "utf8"),
  ).version;
  const build = version.startsWith(`${t3Version}-warp.`)
    ? Number(version.slice(t3Version.length + 6))
    : 0;
  let next;
  if (!Number.isInteger(build) || build < 1) next = `${t3Version}-warp.1`;
  else if (succeeds("git", ["rev-parse", "--quiet", "--verify", `refs/tags/${tag}`])) {
    next = `${t3Version}-warp.${build + 1}`;
  } else {
    console.log(`${version} isn't tagged yet, so it stays`);
    return;
  }
  fs.writeFileSync(packagePath, `${JSON.stringify({ ...manifest, version: next }, null, 2)}\n`);
  console.log(`${version} -> ${next}`);
}

/** Files under the release that mention this machine's home folder, user or hostname, which must stay private */
function findPersonalDetails() {
  const scan = fs.mkdtempSync(path.join(os.tmpdir(), "codewarp-scan-"));
  try {
    run("tar", ["-xzf", archive, "-C", scan]);
    run("tar", ["-xzf", launcher, "-C", scan]);
    // A Mac's hostname can carry its organization's domain, in any case. grep -i folds only ASCII,
    // so the original spellings go in too
    const identities = [os.homedir(), os.userInfo().username, os.hostname()];
    const names = [...new Set([...identities, ...identities.map((name) => name.toLowerCase())])];
    // A UTF-8 locale makes grep skip matches in files that aren't valid UTF-8
    const found = spawnSync("grep", ["-rliF", ...names.flatMap((name) => ["-e", name]), scan], {
      encoding: "utf8",
      env: { ...process.env, LC_ALL: "C" },
    });
    // grep exits 1 when nothing matches, and 2 when it couldn't read something
    if (found.status !== 0 && found.status !== 1) fail(`couldn't scan the release: ${found.stderr}`);
    const files = found.stdout.trim().split("\n").filter(Boolean);
    for (const file of [archive, launcher]) {
      const entries = read("tar", ["-tzvf", file]).toLowerCase().split("\n");
      if (entries.some((line) => names.some((name) => line.includes(name)))) {
        files.push(`${path.basename(file)} (owners, entry names or link targets)`);
      }
    }
    return files.map((file) => file.replace(`${scan}/`, ""));
  } finally {
    fs.rmSync(scan, { recursive: true, force: true });
  }
}

function build(allowDirty) {
  const nodeVersion = fs.readFileSync(path.join(root, ".nvmrc"), "utf8").trim();
  if (process.version !== `v${nodeVersion}`) {
    fail(`T3 Code builds with Node ${nodeVersion}. Run: fnm exec --using ${nodeVersion} npm run build:release`);
  }
  if (!allowDirty && isDirty()) fail("commit or stash changes first, or pass --allow-dirty to test");
  const cargoAbout = tryRead("cargo", ["about", "--version"]);
  if (cargoAbout !== `cargo-about ${CARGO_ABOUT_VERSION}`) {
    fail(`expected cargo-about ${CARGO_ABOUT_VERSION}, found ${cargoAbout ?? "no working cargo-about"}. Run: cargo install cargo-about --version ${CARGO_ABOUT_VERSION} --locked`);
  }
  // The archive ships the license of the Node that builds the executable
  if (!fs.existsSync(path.join(path.dirname(path.dirname(process.execPath)), "LICENSE"))) {
    fail(`no LICENSE in the Node install at ${process.execPath}. Use an official Node build, such as fnm's`);
  }
  if (!succeeds("cargo", [`+${RESOURCE_MONITOR_TOOLCHAIN}`, "--version"])) {
    fail(`install Rust ${RESOURCE_MONITOR_TOOLCHAIN}: rustup toolchain install ${RESOURCE_MONITOR_TOOLCHAIN} --profile minimal`);
  }
  const commit = read("git", ["rev-parse", "HEAD"]);

  // A clean build comes from a fresh worktree of HEAD at a neutral path: edits made during the
  // build can't reach it, ignored files like .env.local aren't there, and the binaries don't
  // carry this checkout's path
  // Env files can hold dev origins or another T3 Connect deployment, which a build bakes in. A
  // worktree has none
  const envFiles = ["t3code", "t3code/apps/web", "t3code/apps/server"].flatMap((dir) =>
    fs
      .readdirSync(path.join(root, dir))
      .filter((name) => name.startsWith(".env") && name !== ".env.example")
      .map((name) => path.join(root, dir, name)),
  );
  if (allowDirty && envFiles.length > 0) fail(`move these aside for the build: ${envFiles.join(", ")}`);
  // .env.example holds the T3 Connect settings T3's official builds use, and follows upstream merges
  const envExample = fs.readFileSync(path.join(root, "t3code/.env.example"), "utf8");
  const connectSettings = Object.fromEntries(
    CONNECT_KEYS.map((key) => {
      const value = envExample.match(new RegExp(`^${key}=(.+)$`, "m"))?.[1].trim();
      if (!value) fail(`t3code/.env.example has no ${key}`);
      return [key, value];
    }),
  );
  const src = allowDirty ? root : fs.mkdtempSync(path.join(os.tmpdir(), "codewarp-build-"));

  // Files in the archive are readable by everyone, as in upstream's CI builds, whatever this shell uses
  process.umask(0o022);
  // Nothing from this shell may reach the build either
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(T3CODE_|VITE_|EXPO_PUBLIC_)/.test(key)),
  );
  Object.assign(env, connectSettings);
  env.APP_VERSION = version;
  // No ._ files for macOS metadata in the archives
  env.COPYFILE_DISABLE = "1";

  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out, { recursive: true });
  try {
    if (!allowDirty) run("git", ["worktree", "add", "--detach", src, commit], { cwd: root });
    buildFrom(src, env);
  } finally {
    if (!allowDirty && spawnSync("git", ["worktree", "remove", "--force", src], { cwd: root, stdio: "inherit" }).status !== 0) {
      fs.rmSync(src, { recursive: true, force: true });
      console.warn(`\nCouldn't remove the build worktree ${src}. Its folder is gone; run git worktree prune to forget it`);
    }
  }

  const personal = findPersonalDetails();
  if (personal.length > 0) {
    const list = personal.map((file) => `  ${file}`).join("\n");
    if (!allowDirty) fail(`the release names this machine's user, home folder or hostname in:\n${list}`);
    console.warn(`\nThis test build names this machine's user, home folder or hostname in:\n${list}`);
  }
  const record = {
    version,
    commit,
    deployable: !allowDirty,
    archiveSha256: fileHash(archive, "sha256"),
    launcherSha256: fileHash(launcher, "sha256"),
  };
  fs.writeFileSync(buildFile, `${JSON.stringify(record, null, 2)}\n`);
  console.log(`\nBuilt ${version} from ${commit}${allowDirty ? " with uncommitted changes" : ""} into ${out}`);
}

function generateRustLicenses(src, env, warpBundle, monitorDir) {
  const warp = path.join(src, "warp");
  const t3 = path.join(src, "t3code");
  const warpLicenses = path.join(warpBundle, "THIRD_PARTY_LICENSES.txt");
  const monitorLicenses = path.join(monitorDir, "THIRD_PARTY_LICENSES.txt");
  const config = path.join(warp, "about.toml");
  const template = path.join(warp, "about.hbs");

  fs.mkdirSync(warpBundle, { recursive: true });
  fs.mkdirSync(monitorDir, { recursive: true });
  // Match the defaults in warp/script/wasm/bundle plus the features passed by this release
  const features = `release_bundle,gui,${WARP_T3_FEATURES}`;
  run("cargo", [
    "about", "generate", "--locked", "--fail", "--target", "wasm32-unknown-unknown",
    "--features", features, "--manifest-path", "app/Cargo.toml",
    "--config", config, "--output-file", warpLicenses, template,
  ], { cwd: warp, env });

  const prepareScript = fs.readFileSync(path.join(warp, "script/prepare_bundled_resources"), "utf8");
  const additionalLicenses = prepareScript.match(/^ADDITIONAL_LICENSES=\(\n([\s\S]+?)^\)$/m)?.[1];
  if (!additionalLicenses) fail("couldn't find Warp's ADDITIONAL_LICENSES in prepare_bundled_resources");
  for (const line of additionalLicenses.trim().split("\n")) {
    const entry = line.trim().match(/^"([^|"]+)\|([^|"]+)\|([^|"]+)"$/);
    if (!entry) fail(`invalid entry in Warp's ADDITIONAL_LICENSES: ${line.trim()}`);
    const [, name, license, file] = entry;
    const text = fs.readFileSync(path.join(warp, file), "utf8");
    fs.appendFileSync(warpLicenses, `\n${name} (${license})\n${"-".repeat(80)}\n${text}\n`);
  }

  // about.toml skips crates that aren't on crates.io, so Warp's git dependencies go in here. Some
  // carry other authors' notices. A git checkout's root holds .cargo-ok
  const metadata = JSON.parse(read("cargo", [
    "metadata", "--format-version", "1", "--locked", "--filter-platform", "wasm32-unknown-unknown",
    "--features", features, "--manifest-path", "app/Cargo.toml",
  ], { cwd: warp, env, maxBuffer: 256 * 1024 * 1024 }));
  const gitLicenses = new Map();
  for (const pkg of metadata.packages) {
    if (!pkg.source?.startsWith("git+") || pkg.publish?.length !== 0) continue;
    let dir = path.dirname(pkg.manifest_path);
    let files;
    for (;;) {
      files = fs.readdirSync(dir).filter((name) => /^(LICENSE|COPYING|NOTICE)/i.test(name)).sort();
      if (files.length > 0 || fs.existsSync(path.join(dir, ".cargo-ok")) || dir === path.dirname(dir)) break;
      dir = path.dirname(dir);
    }
    if (files.length === 0) fail(`no license file for ${pkg.name} from ${pkg.source}`);
    // Named without the manifest's license, which can differ from the files'
    gitLicenses.set(dir, { files, crates: [...(gitLicenses.get(dir)?.crates ?? []), pkg.name] });
  }
  for (const [dir, { files, crates }] of gitLicenses) {
    const text = files.map((name) => fs.readFileSync(path.join(dir, name), "utf8")).join("\n");
    fs.appendFileSync(warpLicenses, `\n${crates.join(", ")}\n${"-".repeat(80)}\n${text}\n`);
  }

  run("cargo", [
    `+${RESOURCE_MONITOR_TOOLCHAIN}`, "about", "generate", "--locked", "--fail",
    "--target", "aarch64-apple-darwin", "--manifest-path", "native/resource-monitor/Cargo.toml",
    "--config", config, "--output-file", monitorLicenses, template,
  ], { cwd: t3, env });
  const monitorText = fs.readFileSync(monitorLicenses, "utf8")
    .replace("Third-Party Licenses for Warp", "Third-Party Licenses for the CodeWarp Resource Monitor")
    .replace("in the Warp distribution.", "in the CodeWarp resource monitor.");
  fs.writeFileSync(monitorLicenses, monitorText);
}

function buildFrom(src, env) {
  const t3 = path.join(src, "t3code");
  const warpBundle = path.join(out, "warp-bundle");
  const monitorDir = path.join(out, "resource-monitor");
  generateRustLicenses(src, env, warpBundle, monitorDir);
  run(path.join(src, "panelwarp/scripts/build-warp.sh"), ["--release", "--t3", warpBundle, "--features", WARP_T3_FEATURES], {
    cwd: src,
    env: {
      ...env,
      WARP_SRC: path.join(src, "warp"),
      // This checkout's build cache, which a fresh worktree reuses for its dependencies
      WARP_TARGET_DIR: path.join(root, "warp/target"),
      T3_SRC: t3,
      LOG: path.join(out, "warp-build.log"),
    },
  });

  run("vp", ["i"], { cwd: t3, env });
  run("vp", ["run", "--filter", "t3", "build"], { cwd: t3, env });
  run("node", ["scripts/apply-web-brand-assets.ts", "production", "apps/server/dist/client"], { cwd: t3, env });

  run(
    "cargo",
    [`+${RESOURCE_MONITOR_TOOLCHAIN}`, "build", "--locked", "--release", "--manifest-path", "native/resource-monitor/Cargo.toml"],
    // Its panic messages name dependency sources under ~/.cargo
    { cwd: t3, env: { ...env, RUSTFLAGS: `--remap-path-prefix=${os.homedir()}=~` } },
  );
  fs.mkdirSync(path.join(monitorDir, "darwin-arm64"), { recursive: true });
  fs.copyFileSync(
    path.join(t3, "native/resource-monitor/target/release/t3-resource-monitor"),
    path.join(monitorDir, "darwin-arm64/t3-resource-monitor"),
  );

  run("node", ["apps/server/scripts/cli.ts", "build-exe"], { cwd: t3, env });
  // Without these, publishing activity fails only once someone turns it on
  const executable = fs.readFileSync(path.join(t3, "apps/server/dist-exe/t3"));
  const missing = CONNECT_SERVER_KEYS.filter((key) => !executable.includes(env[key]));
  if (missing.length > 0) fail(`the executable is missing T3 Connect's ${missing.join(", ")}`);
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
      "--panelwarp-dir", path.join(src, "panelwarp"),
    ],
    { cwd: t3, env },
  );
  run("node", ["scripts/smoke-cli-archive.ts", "--archive", archive, "--expect-version", version, "--expect-warp"], { cwd: t3, env });
  fs.writeFileSync(sums, `${fileHash(archive, "sha256")}  ${path.basename(archive)}\n`);
  run("node", ["scripts/build-npm-launcher.ts", "--version", version, "--output-dir", path.join(out, "npm")], {
    cwd: t3,
    env,
  });
}

function deploy() {
  if (!fs.existsSync(buildFile)) fail(`no build for ${version}. Run npm run build:release first`);
  const record = JSON.parse(fs.readFileSync(buildFile, "utf8"));
  if (!record.deployable) fail(`release/${version} is a test build with uncommitted changes. Rebuild it`);
  if (
    fileHash(archive, "sha256") !== record.archiveSha256 ||
    fileHash(launcher, "sha256") !== record.launcherSha256 ||
    fs.readFileSync(sums, "utf8") !== `${record.archiveSha256}  ${path.basename(archive)}\n`
  ) {
    fail(`release/${version} changed since it was built. Rebuild it`);
  }
  if (!succeeds("gh", ["auth", "status"])) fail("log in with gh auth login");
  if (!succeeds("npm", ["whoami"])) fail("log in with npm login");

  // The tag is the release's source, which the AGPL requires us to offer
  const localTag = tryRead("git", ["rev-parse", "--verify", "--quiet", `refs/tags/${tag}^{commit}`]);
  if (localTag !== null && localTag !== record.commit) fail(`${tag} already points at ${localTag}`);
  if (localTag === null) run("git", ["tag", tag, record.commit], { cwd: root });
  // An annotated tag lists its commit on the ^{} line
  const remoteRefs = new Map(
    read("git", ["ls-remote", "origin", `refs/tags/${tag}`, `refs/tags/${tag}^{}`])
      .split("\n")
      .filter(Boolean)
      .map((line) => line.split(/\s+/).reverse()),
  );
  const remoteTag = remoteRefs.get(`refs/tags/${tag}^{}`) ?? remoteRefs.get(`refs/tags/${tag}`) ?? null;
  if (remoteTag !== null && remoteTag !== record.commit) fail(`origin's ${tag} points at ${remoteTag}`);
  if (remoteTag === null) run("git", ["push", "origin", `refs/tags/${tag}`], { cwd: root });

  // GitHub's full release list includes drafts. A failed listing throws here, since creating a
  // release without proof there's none could leave a second draft for the tag
  const releases = read("gh", [
    "api", "--paginate", `repos/${REPO}/releases`,
    "--jq", `.[] | select(.tag_name == "${tag}") | {draft, assets: [.assets[] | {name, state}]} | tojson`,
  ])
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  if (releases.length > 1) fail(`${REPO} has ${releases.length} releases for ${tag}. Delete the extra drafts`);
  if (releases.length === 0) {
    run(
      "gh",
      ["release", "create", tag, archive, sums, "--repo", REPO, "--title", tag, "--generate-notes", "--verify-tag", "--latest"],
      { cwd: root },
    );
  } else {
    // An earlier attempt's release, maybe still a draft, must hold this build's exact files, or
    // the launcher's checksum check fails
    const [release] = releases;
    const uploaded = new Set(release.assets.filter((asset) => asset.state === "uploaded").map((asset) => asset.name));
    // Check every finished file first, so a mismatch stops before anything is added
    const download = fs.mkdtempSync(path.join(os.tmpdir(), "codewarp-deploy-"));
    try {
      for (const file of [archive, sums]) {
        const name = path.basename(file);
        if (!uploaded.has(name)) continue;
        run("gh", ["release", "download", tag, "--repo", REPO, "--pattern", name, "--dir", download], { cwd: root });
        if (fileHash(path.join(download, name), "sha256") !== fileHash(file, "sha256")) {
          fail(`the ${tag} GitHub release has a different ${name}. Delete the release or bump the version`);
        }
      }
    } finally {
      fs.rmSync(download, { recursive: true, force: true });
    }
    // An interrupted upload leaves a placeholder asset with the file's name
    for (const asset of release.assets.filter((asset) => asset.state !== "uploaded")) {
      run("gh", ["release", "delete-asset", tag, asset.name, "--repo", REPO, "--yes"], { cwd: root });
    }
    const missing = [archive, sums].filter((file) => !uploaded.has(path.basename(file)));
    if (missing.length > 0) run("gh", ["release", "upload", tag, ...missing, "--repo", REPO], { cwd: root });
    if (release.draft) run("gh", ["release", "edit", tag, "--repo", REPO, "--draft=false", "--latest"], { cwd: root });
  }
  if (read("gh", ["release", "view", tag, "--repo", REPO, "--json", "isDraft", "--jq", ".isDraft"]) !== "false") {
    fail(`the ${tag} GitHub release is still a draft`);
  }

  const published = tryRead("npm", ["view", `${NPM_PACKAGE}@${version}`, "dist.integrity"]);
  const integrity = `sha512-${fileHash(launcher, "sha512", "base64")}`;
  if (published === null || published === "") {
    // npm needs a tag for a prerelease version, and the launcher needs the GitHub release to exist
    run("npm", ["publish", launcher, "--access", "public", "--tag", "latest"], { cwd: root });
  } else if (published !== integrity) {
    fail(`${NPM_PACKAGE}@${version} is already on npm with different contents. Bump the version`);
  }
  console.log(`\nPublished ${version}. Try it with: npx ${NPM_PACKAGE}@${version} --version`);
}

const [command, ...flags] = process.argv.slice(2);
try {
  if (command === "version") bumpVersion();
  else if (command === "build") build(flags.includes("--allow-dirty"));
  else if (command === "deploy") deploy();
  else fail("usage: node scripts/release.mjs version | build [--allow-dirty] | deploy");
} catch (error) {
  console.error(`release: ${error.message}`);
  process.exitCode = 1;
}
