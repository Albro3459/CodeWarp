import * as NodeModule from "node:module";

import * as Config from "effect/Config";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Context from "effect/Context";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Mime from "effect/http/Mime";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

import type { PaneTransfer } from "./WarpLayout.ts";

import * as ServerConfig from "../config.ts";
import { shouldExcludeTerminalEnvKey } from "../terminal/Manager.ts";
import { type SettingsFileName, settingsFilePath } from "./WarpSettings.ts";

const CONFIG_TOKEN = "__WARP_T3_CONFIG__";
const requireFromHere = NodeModule.createRequire(import.meta.url);

export class WarpNotConfiguredError extends Schema.TaggedError<WarpNotConfiguredError>()(
  "WarpNotConfiguredError",
  {},
) {
  override get message(): string {
    return "Warp is not configured on this server.";
  }
}

export class WarpHostStartError extends Schema.TaggedError<WarpHostStartError>()(
  "WarpHostStartError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "The Warp PTY host did not start.";
  }
}

export type PtyHostOptions = {
  readonly storageDir: string;
  readonly bundleDir: string;
  readonly log: (message: string) => void;
  readonly env: NodeJS.ProcessEnv;
};

export type PtyHost = { readonly ptyBaseUrl: string };

export type StartPtyHost = (panelwarpDir: string, options: PtyHostOptions) => Promise<PtyHost>;

export type BundleFile = {
  readonly path: string;
  readonly contentType: string;
  /** Size of the raw file when `path` is its `.br` copy */
  readonly decodedLength?: string;
};

export class WarpHost extends Context.Service<
  WarpHost,
  {
    readonly hostPage: Effect.Effect<string, WarpNotConfiguredError>;
    readonly bundleFile: (
      relativePath: string,
      acceptsBrotli: boolean,
    ) => Effect.Effect<BundleFile | undefined, WarpNotConfiguredError>;
    readonly ensure: Effect.Effect<PtyHost, WarpNotConfiguredError | WarpHostStartError>;
  }
>()("t3/warp/WarpHost") {}

const requirePtyHost: StartPtyHost = (panelwarpDir, options) => {
  const { ensurePtyHost } = requireFromHere(`${panelwarpDir}/ptyHost.js`) as {
    ensurePtyHost: (options: PtyHostOptions) => Promise<PtyHost>;
  };
  return ensurePtyHost(options);
};

/**
 * The shell mirrors panelwarp's `shellLaunch`: Warp supports zsh, bash and fish. The settings
 * files' paths go with the page's requests to open them in T3's file editor.
 */
const hostPageConfig = (
  shell: string | undefined,
  settingsFiles: Record<SettingsFileName, string>,
) => {
  const name = (shell ?? "").replace(/^.*\//, "").replace(/^-/, "");
  const config = {
    ...(shell && (name === "zsh" || name === "bash" || name === "fish")
      ? { shell: name, shellPath: shell }
      : { shell: "zsh", shellPath: "/bin/zsh" }),
    settingsFiles,
  };
  // Sits inside a <script> element
  return JSON.stringify(config).replaceAll("<", "\\u003c");
};

export const make = Effect.fn("WarpHost.make")(function* (
  startPtyHost: StartPtyHost = requirePtyHost,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const context = yield* Effect.context<never>();
  const scope = yield* Effect.scope;
  const rawBundleDir = yield* Config.String("T3CODE_WARP_BUNDLE_DIR").pipe(Config.option);
  const rawPanelwarpDir = yield* Config.String("T3CODE_PANELWARP_DIR").pipe(Config.option);
  const shell = yield* Config.String("SHELL").pipe(Config.option);
  const pageConfig = hostPageConfig(Option.getOrUndefined(shell), {
    "settings.toml": settingsFilePath(path, stateDir, "settings.toml"),
    "keybindings.yaml": settingsFilePath(path, stateDir, "keybindings.yaml"),
  });

  const isDirectory = (dir: string) =>
    fileSystem.stat(dir).pipe(
      Effect.map((info) => info.type === "Directory"),
      Effect.orElseSucceed(() => false),
    );

  const paths = Effect.gen(function* () {
    if (Option.isNone(rawBundleDir) || Option.isNone(rawPanelwarpDir)) {
      return yield* new WarpNotConfiguredError();
    }
    const bundleDir = path.resolve(rawBundleDir.value);
    const panelwarpDir = path.resolve(rawPanelwarpDir.value);
    if (!(yield* isDirectory(bundleDir)) || !(yield* isDirectory(panelwarpDir))) {
      return yield* new WarpNotConfiguredError();
    }
    return { bundleDir, panelwarpDir };
  });

  const hostPage = Effect.gen(function* () {
    const { panelwarpDir } = yield* paths;
    const html = yield* fileSystem
      .readFileString(path.join(panelwarpDir, "media", "t3-host.html"))
      .pipe(Effect.mapError(() => new WarpNotConfiguredError()));
    return html.replaceAll(CONFIG_TOKEN, () => pageConfig);
  }).pipe(Effect.withSpan("WarpHost.hostPage"));

  // A file inside root after resolving symlinks, or undefined
  const fileInside = Effect.fnUntraced(function* (root: string, candidate: string) {
    const real = yield* fileSystem.realPath(candidate).pipe(Effect.option);
    if (Option.isNone(real) || !real.value.startsWith(`${root}${path.sep}`)) return undefined;
    const info = yield* fileSystem.stat(real.value).pipe(Effect.option);
    return Option.isSome(info) && info.value.type === "File"
      ? { path: real.value, info: info.value }
      : undefined;
  });
  const mtime = (info: FileSystem.File.Info) =>
    Option.getOrElse(
      Option.map(info.mtime, (date) => date.getTime()),
      () => 0,
    );

  const bundleFile = Effect.fn("WarpHost.bundleFile")(function* (
    relativePath: string,
    acceptsBrotli: boolean,
  ) {
    const { bundleDir } = yield* paths;
    const segments = relativePath.split("/");
    if (
      relativePath.includes("\0") ||
      relativePath.includes("\\") ||
      segments.some((segment) => segment === "" || segment === "." || segment === "..")
    ) {
      return undefined;
    }
    const root = yield* fileSystem.realPath(bundleDir).pipe(Effect.orElseSucceed(() => bundleDir));
    const filePath = path.join(root, ...segments);
    const raw = yield* fileInside(root, filePath);
    if (raw === undefined) return undefined;
    const contentType = Option.getOrElse(Mime.getType(filePath), () => "application/octet-stream");
    const brotli = acceptsBrotli ? yield* fileInside(root, `${filePath}.br`) : undefined;
    // A copy older than the raw file is left over from an earlier build
    return brotli === undefined || mtime(brotli.info) < mtime(raw.info)
      ? { path: raw.path, contentType }
      : { path: brotli.path, contentType, decodedLength: String(raw.info.size) };
  });

  const start = Effect.fn("WarpHost.start")(function* () {
    const { bundleDir, panelwarpDir } = yield* paths;
    const env: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(process.env)) {
      // Warp's bootstrap sets its own WARP_ variables. Inherited ones name the Warp that launched T3
      if (value !== undefined && !shouldExcludeTerminalEnvKey(key) && !key.startsWith("WARP_")) {
        env[key] = value;
      }
    }
    return yield* Effect.tryPromise({
      try: () =>
        startPtyHost(panelwarpDir, {
          storageDir: path.join(stateDir, "warp", "daemon"),
          bundleDir,
          env,
          log: (message) => Effect.runForkWith(context)(Effect.logInfo(message)),
        }),
      catch: (cause) => new WarpHostStartError({ cause }),
    });
  });

  // ensurePtyHost has no lock, and a restored layout opens every pane at once. Nothing is cached:
  // the daemon exits when idle, and a later call cheaply finds the running one.
  let inFlight: Deferred.Deferred<PtyHost, WarpNotConfiguredError | WarpHostStartError> | undefined;
  const ensure = Effect.uninterruptibleMask((restore) =>
    Effect.suspend(() => {
      if (inFlight !== undefined) return restore(Deferred.await(inFlight));
      const deferred = Deferred.makeUnsafe<PtyHost, WarpNotConfiguredError | WarpHostStartError>();
      inFlight = deferred;
      return start().pipe(
        Effect.exit,
        Effect.flatMap((exit) =>
          Effect.sync(() => {
            inFlight = undefined;
          }).pipe(Effect.andThen(Deferred.done(deferred, exit))),
        ),
        // Outlives the first caller, whose socket may go away while others wait.
        Effect.forkIn(scope),
        Effect.andThen(restore(Deferred.await(deferred))),
      );
    }),
  ).pipe(Effect.withSpan("WarpHost.ensure"));

  return WarpHost.of({ hostPage, bundleFile, ensure });
});

export const layer = Layer.effect(WarpHost, make());

/** A restore remains usable when the daemon is unavailable or its response is lost */
export const transferPanes = Effect.fn("WarpHost.transferPanes")(function* (
  transfers: ReadonlyArray<PaneTransfer>,
) {
  if (transfers.length === 0) return;
  yield* Effect.gen(function* () {
    const { ptyBaseUrl } = yield* (yield* WarpHost).ensure;
    const url = new URL(ptyBaseUrl);
    const token = url.searchParams.get("token");
    if (url.protocol !== "ws:" || url.hostname !== "127.0.0.1" || !token) return;
    url.protocol = "http:";
    url.pathname = "/transfer";
    url.search = "";
    const client = yield* HttpClient.HttpClient;
    const response = yield* HttpClientRequest.post(url.href).pipe(
      HttpClientRequest.setHeader("authorization", `Bearer ${token}`),
      HttpClientRequest.bodyJson({ panes: transfers }),
      Effect.flatMap(client.execute),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    );
    yield* response.text;
  }).pipe(Effect.provide(FetchHttpClient.layer), Effect.timeout("2 seconds"), Effect.ignore);
});
