#!/usr/bin/env node
// GitHub archives avoid npm scanning delays; output <output-dir>/t3/ and publishable t3.tgz.
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { CLI_NPM_BIN_NAME, CLI_NPM_PACKAGE_NAME } from "@t3tools/shared/cliRelease";
import { fromJsonStringPretty } from "@t3tools/shared/schemaJson";

import { windowsSystemTar } from "./lib/windows-tar.ts";

// The output file names; the published name is CLI_NPM_PACKAGE_NAME
export const NPM_LAUNCHER_PACKAGE_NAME = "codewarp";

const encodePackageJson = Schema.encodeEffect(fromJsonStringPretty(Schema.Unknown));

export class NpmLauncherCommandFailedError extends Schema.TaggedError<NpmLauncherCommandFailedError>()(
  "NpmLauncherCommandFailedError",
  { command: Schema.String, exitCode: Schema.Int },
) {
  override get message(): string {
    return `${this.command} exited with code ${this.exitCode}.`;
  }
}

/** engines requires import.meta.dirname and fetch. `t3code` is read back by npmReleaseDatabaseMigration. */
export function npmLauncherPackageManifest(version: string, databaseMigration: number) {
  return {
    name: CLI_NPM_PACKAGE_NAME,
    version,
    description:
      "CodeWarp, an unofficial fork based on the T3 Code source code, with Warp's terminal. Downloads the self-contained executable, AGPL-3.0, from the GitHub Release.",
    // The launcher is T3 Code's MIT code. The archive it downloads is AGPL, as its NOTICE.md says
    license: "MIT",
    repository: { type: "git", url: "https://github.com/Albro3459/CodeWarp" },
    bin: { [CLI_NPM_BIN_NAME]: "./bin/t3.mjs" },
    files: ["bin", "dist"],
    engines: { node: ">=20.11" },
    t3code: { databaseMigration },
  };
}

/** Highest server migration id, from the `NNN_Name.ts` files the server registers. */
const latestServerMigrationId = Effect.fn("latestServerMigrationId")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* path.fromFileUrl(
    new URL("../apps/server/src/persistence/Migrations/", import.meta.url),
  );
  const ids = (yield* fs.readDirectory(dir)).flatMap((name) => {
    const id = /^(\d+)_\w+\.ts$/.exec(name)?.[1];
    return id === undefined ? [] : [Number(id)];
  });
  return Math.max(0, ...ids);
});

export const buildNpmLauncher = Effect.fn("buildNpmLauncher")(function* (input: {
  readonly version: string;
  readonly outputDir: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const sourceDir = yield* path.fromFileUrl(new URL("./npm-launcher/", import.meta.url));

  yield* fs.makeDirectory(input.outputDir, { recursive: true });
  const scratch = yield* fs.makeTempDirectoryScoped({
    directory: input.outputDir,
    prefix: ".launcher-",
  });
  const stageDir = path.join(scratch, "package");
  yield* fs.makeDirectory(path.join(stageDir, "bin"), { recursive: true });
  yield* fs.makeDirectory(path.join(stageDir, "dist"));
  yield* fs.writeFileString(
    path.join(stageDir, "package.json"),
    `${yield* encodePackageJson(
      npmLauncherPackageManifest(input.version, yield* latestServerMigrationId()),
    )}\n`,
  );
  yield* fs.copyFile(path.join(sourceDir, "t3.mjs"), path.join(stageDir, "bin/t3.mjs"));
  yield* fs.chmod(path.join(stageDir, "bin/t3.mjs"), 0o755);
  yield* fs.copyFile(path.join(sourceDir, "bin.mjs"), path.join(stageDir, "dist/bin.mjs"));
  const repoRoot = yield* path.fromFileUrl(new URL("../../", import.meta.url));
  for (const [from, to] of [
    ["t3code/LICENSE", "LICENSE"],
    ["README.md", "README.md"],
    // The repo's NOTICE.md describes the AGPL archive, which this package doesn't contain
    ["t3code/scripts/npm-launcher/NOTICE.md", "NOTICE.md"],
  ] as const) {
    yield* fs.copyFile(path.join(repoRoot, from), path.join(stageDir, to));
  }

  const packageDir = path.join(input.outputDir, NPM_LAUNCHER_PACKAGE_NAME);
  const tarball = path.join(input.outputDir, `${NPM_LAUNCHER_PACKAGE_NAME}.tgz`);
  yield* fs.remove(tarball, { force: true });
  const tar = (yield* HostProcess.Platform) === "win32" ? windowsSystemTar() : "tar";
  // npm tarballs root everything under `package/`.
  const child = yield* spawner.spawn(
    ChildProcess.make(
      tar,
      [
        // CodeWarp: no builder's user names or macOS file metadata in the entries
        ...((yield* HostProcess.Platform) === "darwin"
          ? ["--numeric-owner", "--no-mac-metadata", "--no-xattrs"]
          : []),
        "-czf",
        tarball,
        "-C",
        scratch,
        "package",
      ],
      {
        stdout: "inherit",
        stderr: "inherit",
      },
    ),
  );
  const exitCode = Number(yield* child.exitCode);
  if (exitCode !== 0) {
    return yield* new NpmLauncherCommandFailedError({ command: `tar (${tarball})`, exitCode });
  }
  yield* fs.remove(packageDir, { recursive: true, force: true });
  yield* fs.rename(stageDir, packageDir);
  yield* Effect.log(`[npm-launcher] Wrote ${packageDir} and ${tarball}`);
  return { packageDir, tarball };
}, Effect.scoped);

const command = Command.make(
  "build-npm-launcher",
  {
    version: Flag.String("version").pipe(
      Flag.withDescription("Exact release version; the launcher downloads this version's archive."),
    ),
    outputDir: Flag.String("output-dir").pipe(Flag.withDefault("npm-packages")),
  },
  buildNpmLauncher,
).pipe(Command.withDescription("Build the CodeWarp npm launcher package."));

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(Layer.mergeAll(Logger.layer([Logger.consolePretty()]), NodeServices.layer)),
    NodeRuntime.runMain,
  );
}
