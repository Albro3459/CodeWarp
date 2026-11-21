import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Deferred from "effect/Deferred";
import * as TestClock from "effect/testing/TestClock";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as ServerConfig from "../config.ts";
import * as WarpHost from "./WarpHost.ts";

const makeDirs = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-warp-host-" });
  const bundleDir = path.join(root, "bundle");
  const panelwarpDir = path.join(root, "panelwarp");
  yield* fs.makeDirectory(bundleDir);
  yield* fs.makeDirectory(path.join(panelwarpDir, "media"), { recursive: true });
  return { bundleDir, panelwarpDir, pagePath: path.join(panelwarpDir, "media", "t3-host.html") };
});

const makeHost = (
  env: Record<string, string>,
  start?: WarpHost.StartPtyHost,
  processEnv: NodeJS.ProcessEnv = {},
) =>
  WarpHost.make(start).pipe(
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown(env)),
    Effect.provideService(HostProcess.Environment, processEnv),
  );

it.layer(
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-warp-host-state-" }).pipe(
    Layer.provideMerge(NodeServices.layer),
  ),
)("WarpHost", (it) => {
  it.effect("shares one daemon start between concurrent callers and retries a failed one", () =>
    Effect.gen(function* () {
      const { bundleDir, panelwarpDir } = yield* makeDirs;
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const calls: Array<{ dir: string; options: WarpHost.PtyHostOptions }> = [];
      const starts: Array<PromiseWithResolvers<WarpHost.PtyHost>> = [];
      let called = Promise.withResolvers<void>();
      const host = yield* makeHost(
        {
          T3CODE_WARP_BUNDLE_DIR: bundleDir,
          T3CODE_PANELWARP_DIR: panelwarpDir,
          T3CODE_WARP_DETACH_TIMEOUT_MS: "30000",
        },
        (dir, options) => {
          calls.push({ dir, options });
          const start = Promise.withResolvers<WarpHost.PtyHost>();
          starts.push(start);
          called.resolve();
          return start.promise;
        },
      );

      const first = yield* Effect.forkChild(host.ensure);
      const second = yield* Effect.forkChild(host.ensure);
      yield* Effect.promise(() => called.promise);
      starts[0]!.resolve({ ptyBaseUrl: "ws://127.0.0.1:1/create?token=a" });
      expect(yield* Fiber.join(first)).toEqual({ ptyBaseUrl: "ws://127.0.0.1:1/create?token=a" });
      expect(yield* Fiber.join(second)).toEqual({ ptyBaseUrl: "ws://127.0.0.1:1/create?token=a" });
      expect(calls).toHaveLength(1);
      expect(calls[0]!.dir).toBe(panelwarpDir);
      expect(calls[0]!.options.storageDir).toBe(`${stateDir}/warp/daemon`);
      expect(calls[0]!.options.bundleDir).toBe(bundleDir);
      expect(calls[0]!.options.detachTimeoutMs).toBe(30000);

      called = Promise.withResolvers<void>();
      const failing = yield* Effect.forkChild(Effect.flip(host.ensure));
      yield* Effect.promise(() => called.promise);
      starts[1]!.reject(new Error("daemon exited"));
      expect((yield* Fiber.join(failing))._tag).toBe("WarpHostStartError");

      called = Promise.withResolvers<void>();
      const retried = yield* Effect.forkChild(host.ensure);
      yield* Effect.promise(() => called.promise);
      starts[2]!.resolve({ ptyBaseUrl: "ws://127.0.0.1:2/create?token=b" });
      expect(yield* Fiber.join(retried)).toEqual({ ptyBaseUrl: "ws://127.0.0.1:2/create?token=b" });
      expect(calls).toHaveLength(3);

      // The pane that started it may leave while other panes wait for the same start
      called = Promise.withResolvers<void>();
      const leaving = yield* Effect.forkChild(host.ensure);
      const staying = yield* Effect.forkChild(host.ensure);
      yield* Effect.promise(() => called.promise);
      yield* Fiber.interrupt(leaving);
      starts[3]!.resolve({ ptyBaseUrl: "ws://127.0.0.1:3/create?token=c" });
      expect(yield* Fiber.join(staying)).toEqual({ ptyBaseUrl: "ws://127.0.0.1:3/create?token=c" });
      expect(calls).toHaveLength(4);
    }),
  );

  it.effect("tells leases when ensure finds another daemon", () =>
    Effect.gen(function* () {
      const { bundleDir, panelwarpDir } = yield* makeDirs;
      const hosts = [
        "ws://127.0.0.1:1/create?token=a",
        "ws://127.0.0.1:1/create?token=a",
        "ws://127.0.0.1:2/create?token=b",
        "ws://127.0.0.1:2/create?token=b",
      ];
      const calls: Array<WarpHost.PtyHostOptions> = [];
      const host = yield* makeHost(
        { T3CODE_WARP_BUNDLE_DIR: bundleDir, T3CODE_PANELWARP_DIR: panelwarpDir },
        (_dir, options) => {
          calls.push(options);
          return Promise.resolve({ ptyBaseUrl: hosts[calls.length - 1]! });
        },
      );

      const first = yield* host.ensure;
      const onFirst = yield* Effect.forkChild(host.awaitReplaced(first));
      // The same daemon again
      yield* host.ensure;
      expect(onFirst.pollUnsafe()).toBeUndefined();
      const second = yield* host.ensure;
      yield* Fiber.join(onFirst);
      // A lease that connected to the old daemon after the switch closes right away
      yield* host.awaitReplaced(first);
      const onSecond = yield* Effect.forkChild(host.awaitReplaced(second));
      yield* host.ensure;
      expect(onSecond.pollUnsafe()).toBeUndefined();
      yield* Fiber.interrupt(onSecond);
      expect(calls[0]!.detachTimeoutMs).toBeUndefined();
    }),
  );

  it.effect("writes the host page config, escaped for a script", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const settingsFiles = JSON.stringify({
        "settings.toml": `${stateDir}/warp/settings/settings.toml`,
        "keybindings.yaml": `${stateDir}/warp/settings/keybindings.yaml`,
      });
      const { bundleDir, panelwarpDir, pagePath } = yield* makeDirs;
      yield* fs.writeFileString(
        pagePath,
        '<script type="application/json" id="warp-t3-config">__WARP_T3_CONFIG__</script>',
      );
      const binDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-warp-host-bin-" });
      for (const name of ["bash", "fish", "nu"]) {
        yield* fs.writeFileString(path.join(binDir, name), "#!/bin/sh\n");
        yield* fs.chmod(path.join(binDir, name), 0o755);
      }
      const page = (shell: string, terminalShell?: string, envPath = binDir) =>
        makeHost(
          { T3CODE_WARP_BUNDLE_DIR: bundleDir, T3CODE_PANELWARP_DIR: panelwarpDir, SHELL: shell },
          undefined,
          {
            PATH: envPath,
            ...(terminalShell === undefined ? {} : { T3CODE_TERMINAL_SHELL: terminalShell }),
          },
        ).pipe(Effect.flatMap((host) => host.hostPage));

      expect(yield* page("/opt/homebrew/bin/fish")).toBe(
        `<script type="application/json" id="warp-t3-config">{"shell":"fish","shellPath":"/opt/homebrew/bin/fish","settingsFiles":${settingsFiles}}</script>`,
      );
      expect(yield* page("/bin/tcsh")).toContain('{"shell":"zsh","shellPath":"/bin/zsh",');
      expect(yield* page("/tmp/</script><b>/bash")).toContain(
        '{"shell":"bash","shellPath":"/tmp/\\u003c/script>\\u003cb>/bash",',
      );

      // T3's terminal shell setting, when Warp supports it and it resolves
      expect(yield* page("/bin/zsh", path.join(binDir, "bash"))).toContain(
        `{"shell":"bash","shellPath":"${binDir}/bash",`,
      );
      expect(yield* page("/bin/zsh", "fish")).toContain(
        `{"shell":"fish","shellPath":"${binDir}/fish",`,
      );
      expect(yield* page("/bin/bash", path.join(binDir, "nu"))).toContain(
        '{"shell":"bash","shellPath":"/bin/bash",',
      );
      expect(yield* page("/bin/bash", path.join(binDir, "missing", "fish"))).toContain(
        '{"shell":"bash","shellPath":"/bin/bash",',
      );
      expect(yield* page("/bin/bash", "  ")).toContain('{"shell":"bash","shellPath":"/bin/bash",');
      // A relative PATH entry finds fish at a relative path, which the PTY host can't start
      expect(yield* page("/bin/bash", "fish", path.relative(process.cwd(), binDir))).toContain(
        '{"shell":"bash","shellPath":"/bin/bash",',
      );

      // Each build of warp.js or the wasm gets a new version
      const wasmDir = path.join(bundleDir, "assets", "client", "wasm");
      yield* fs.makeDirectory(wasmDir, { recursive: true });
      // Node reads a numeric time in seconds
      const writeBundleFile = (name: string, content: string, mtimeSeconds: number) =>
        fs
          .writeFileString(path.join(wasmDir, name), content)
          .pipe(Effect.andThen(fs.utimes(path.join(wasmDir, name), mtimeSeconds, mtimeSeconds)));
      yield* writeBundleFile("warp.js", "old", 1);
      yield* writeBundleFile("warp_bg.wasm", "wasm", 2);
      expect(yield* page("/bin/zsh")).toContain(',"bundleVersion":"3-3e8-4-7d0"}');
      yield* writeBundleFile("warp.js", "newer", 3);
      expect(yield* page("/bin/zsh")).toContain(',"bundleVersion":"5-bb8-4-7d0"}');
    }),
  );

  it.effect("is not configured without both folders or without the host page", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { bundleDir, panelwarpDir, pagePath } = yield* makeDirs;
      let started = 0;
      const start: WarpHost.StartPtyHost = () => {
        started++;
        return Promise.resolve({ ptyBaseUrl: "ws://127.0.0.1:1/create" });
      };
      const unset = yield* makeHost({ T3CODE_WARP_BUNDLE_DIR: bundleDir }, start);
      expect((yield* Effect.flip(unset.ensure))._tag).toBe("WarpNotConfiguredError");
      const missing = yield* makeHost(
        { T3CODE_WARP_BUNDLE_DIR: `${bundleDir}-missing`, T3CODE_PANELWARP_DIR: panelwarpDir },
        start,
      );
      expect((yield* Effect.flip(missing.ensure))._tag).toBe("WarpNotConfiguredError");
      expect(started).toBe(0);

      const configured = yield* makeHost(
        { T3CODE_WARP_BUNDLE_DIR: bundleDir, T3CODE_PANELWARP_DIR: panelwarpDir },
        start,
      );
      expect((yield* Effect.flip(configured.hostPage))._tag).toBe("WarpNotConfiguredError");
      yield* fs.writeFileString(pagePath, "page");
      expect(yield* configured.hostPage).toBe("page");
    }),
  );
});

it.effect("bounds a restore transfer without retrying a stuck daemon start", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    let calls = 0;
    const host = WarpHost.WarpHost.of({
      hostPage: Effect.die("hostPage must not run"),
      bundleFile: () => Effect.die("bundleFile must not run"),
      ensure: Effect.sync(() => {
        calls++;
      }).pipe(Effect.andThen(Deferred.succeed(started, undefined)), Effect.andThen(Effect.never)),
      awaitReplaced: () => Effect.die("awaitReplaced must not run"),
      closeThread: () => Effect.die("closeThread must not run"),
    });
    const transfer = yield* WarpHost.transferPanes([{ fromPaneId: "aa", toPaneId: "bb" }]).pipe(
      Effect.provideService(WarpHost.WarpHost, host),
      Effect.forkChild,
    );
    yield* Deferred.await(started);
    yield* TestClock.adjust("2 seconds");
    yield* Fiber.join(transfer);
    expect(calls).toBe(1);
  }),
);
