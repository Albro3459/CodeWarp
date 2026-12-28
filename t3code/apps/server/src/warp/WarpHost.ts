import * as NodeWS from "@effect/platform-node/NodeWS";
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
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";

import type { PaneTransfer } from "./WarpLayout.ts";

import * as ServerConfig from "../config.ts";
import { shouldExcludeTerminalEnvKey } from "../terminal/Manager.ts";
import { type SettingsFileName, settingsFilePath } from "./WarpSettings.ts";

const CONFIG_TOKEN = "__WARP_T3_CONFIG__";
const requireFromHere = NodeModule.createRequire(import.meta.url);

export class WarpNotConfiguredError extends Schema.TaggedError<WarpNotConfiguredError>()(
  "WarpNotConfiguredError",
  { cause: Schema.optional(Schema.Defect()) },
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

export class WarpControlError extends Schema.TaggedError<WarpControlError>()("WarpControlError", {
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return "The Warp PTY host did not answer a control message.";
  }
}

export type PtyHostOptions = {
  readonly storageDir: string;
  readonly bundleDir: string;
  readonly log: (message: string) => void;
  readonly env: NodeJS.ProcessEnv;
  /** Replaces the 10 minutes a detached shell waits for its page, for tests */
  readonly detachTimeoutMs?: number;
  /** Runs daemon.js in place of `node daemon.js` */
  readonly daemonCommand?: ReadonlyArray<string>;
};

export type PtyHost = { readonly ptyBaseUrl: string };

export type StartPtyHost = (panelwarpDir: string, options: PtyHostOptions) => Promise<PtyHost>;

/** The running daemon of any build, without starting one */
export type FindPtyHost = (
  panelwarpDir: string,
  options: { readonly storageDir: string },
) => Promise<PtyHost | null>;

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
    /** Resolves once `ensure` has found a daemon other than `host` */
    readonly awaitReplaced: (host: PtyHost) => Effect.Effect<void>;
    /**
     * Kills the thread's shells in a running daemon and every previous build, and returns their
     * pane ids. With a page, only that browser tab's shells. Starts no daemon
     */
    readonly closeThread: (
      threadId: string,
      page?: string,
    ) => Effect.Effect<ReadonlyArray<string>, WarpControlError>;
  }
>()("t3/warp/WarpHost") {}

const requirePtyHost: StartPtyHost = (panelwarpDir, options) => {
  const { ensurePtyHost } = requireFromHere(`${panelwarpDir}/ptyHost.js`) as {
    ensurePtyHost: (options: PtyHostOptions) => Promise<PtyHost>;
  };
  return ensurePtyHost(options);
};

const requireFindPtyHost: FindPtyHost = (panelwarpDir, options) => {
  const { findPtyHost } = requireFromHere(`${panelwarpDir}/ptyHost.js`) as {
    findPtyHost: (options: { readonly storageDir: string }) => Promise<PtyHost | null>;
  };
  return findPtyHost(options);
};

// The daemon's /control protocol (panelwarp/server.js, "Control")
const encodeControlMessage = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      closeThread: Schema.Struct({ thread: Schema.String, page: Schema.optional(Schema.String) }),
    }),
  ),
);
const decodeControlAnswer = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ closed: Schema.Array(Schema.String) })),
);

// One message to the daemon's /control and its answer
const sendControl = (url: URL, message: string) =>
  Effect.callback<string, WarpControlError>((resume) => {
    const socket = new NodeWS.WebSocket(url);
    const fail = (cause: unknown) => resume(Effect.fail(new WarpControlError({ cause })));
    socket.on("open", () => socket.send(message));
    socket.on("message", (data) => {
      resume(Effect.succeed(data.toString()));
      socket.close();
    });
    socket.on("unexpected-response", (request, response) => {
      // Daemons from before /control answer 404, or 400 from the oldest builds, and have no
      // thread tags to close
      const status = response.statusCode ?? 0;
      resume(
        status === 404 || status === 400
          ? Effect.succeed('{"closed":[]}')
          : Effect.fail(new WarpControlError({ cause: `HTTP ${status}` })),
      );
      request.destroy();
    });
    socket.on("error", fail);
    socket.on("close", () => fail("closed without an answer"));
    return Effect.sync(() => socket.terminate());
  });

// Mirrors panelwarp's `shellLaunch`: Warp supports zsh, bash and fish
const warpShell = (shellPath: string | undefined) => {
  const name = (shellPath ?? "").replace(/^.*\//, "").replace(/^-/, "");
  return shellPath && (name === "zsh" || name === "bash" || name === "fish")
    ? { shell: name, shellPath }
    : undefined;
};

/**
 * T3's terminal shell setting wins when Warp supports it, then `$SHELL`. The settings files'
 * paths go with the page's requests to open them in T3's file editor.
 */
const hostPageConfig = (
  terminalShell: string | undefined,
  shell: string | undefined,
  settingsFiles: Record<SettingsFileName, string>,
  bundleVersion: string | undefined,
) => {
  const config = {
    ...(warpShell(terminalShell) ?? warpShell(shell) ?? { shell: "zsh", shellPath: "/bin/zsh" }),
    settingsFiles,
    bundleVersion,
  };
  // Sits inside a <script> element
  return JSON.stringify(config).replaceAll("<", "\\u003c");
};

export const make = Effect.fn("WarpHost.make")(function* (
  startPtyHost: StartPtyHost = requirePtyHost,
  findPtyHost: FindPtyHost = requireFindPtyHost,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const context = yield* Effect.context<never>();
  const scope = yield* Effect.scope;
  // A release archive has both beside the executable
  const rawBundleDir = yield* Config.String("T3CODE_WARP_BUNDLE_DIR").pipe(
    Config.withDefault(path.join(import.meta.dirname, "warp")),
  );
  const rawPanelwarpDir = yield* Config.String("T3CODE_PANELWARP_DIR").pipe(
    Config.withDefault(path.join(import.meta.dirname, "panelwarp")),
  );
  const shell = yield* Config.String("SHELL").pipe(Config.option);
  // The live env, like T3's own terminals. Config keeps a copy from before fixPath adds the login
  // shell's PATH
  const processEnv = yield* HostProcess.Environment;
  const platform = yield* HostProcess.Platform;
  const resolveExecutable = yield* SpawnExecutableResolution;
  const detachTimeoutMs = yield* Config.Int("T3CODE_WARP_DETACH_TIMEOUT_MS").pipe(Config.option);
  const isExecutable = yield* HostProcess.IsExecutable;
  const executablePath = yield* HostProcess.ExecutablePath;
  const settingsFiles = {
    "settings.toml": settingsFilePath(path, stateDir, "settings.toml"),
    "keybindings.yaml": settingsFilePath(path, stateDir, "keybindings.yaml"),
  };

  const isDirectory = (dir: string) =>
    fileSystem.stat(dir).pipe(
      Effect.map((info) => info.type === "Directory"),
      Effect.orElseSucceed(() => false),
    );

  const paths = Effect.gen(function* () {
    const bundleDir = path.resolve(rawBundleDir);
    const panelwarpDir = path.resolve(rawPanelwarpDir);
    if (!(yield* isDirectory(bundleDir)) || !(yield* isDirectory(panelwarpDir))) {
      return yield* new WarpNotConfiguredError();
    }
    return { bundleDir, panelwarpDir };
  });

  const mtime = (info: FileSystem.File.Info) =>
    Option.getOrElse(
      Option.map(info.mtime, (date) => date.getTime()),
      () => 0,
    );

  // Changes with each build. The page puts it in the URLs of warp.js and its wasm, so a cache
  // can't pair a warp.js from an older build with a newer wasm (Cloudflare turns our no-cache
  // into a 4 hour max-age)
  const bundleVersion = (bundleDir: string) =>
    Effect.forEach(["warp.js", "warp_bg.wasm"], (name) =>
      fileSystem
        .stat(path.join(bundleDir, "assets", "client", "wasm", name))
        .pipe(Effect.map((info) => `${info.size.toString(16)}-${mtime(info).toString(16)}`)),
    ).pipe(
      Effect.map((parts) => parts.join("-")),
      Effect.orElseSucceed(() => undefined),
    );

  const hostPage = Effect.gen(function* () {
    const { bundleDir, panelwarpDir } = yield* paths;
    const html = yield* fileSystem
      .readFileString(path.join(panelwarpDir, "media", "t3-host.html"))
      .pipe(Effect.mapError((cause) => new WarpNotConfiguredError({ cause })));
    // Resolved like T3's own terminals. The PTY host starts shells in the thread's folder, so a
    // relative result would break every tab
    const configuredShell = processEnv.T3CODE_TERMINAL_SHELL?.trim();
    const resolvedShell = configuredShell
      ? yield* Effect.promise(async () => resolveExecutable(configuredShell, platform, processEnv))
      : undefined;
    const config = hostPageConfig(
      resolvedShell && path.isAbsolute(resolvedShell) ? resolvedShell : undefined,
      Option.getOrUndefined(shell),
      settingsFiles,
      yield* bundleVersion(bundleDir),
    );
    return html.replaceAll(CONFIG_TOKEN, () => config);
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

  // The daemon `ensure` last found. A panelwarp change makes it start a new build, and the leases
  // on the old one close so their pages reconnect to the new one
  let current: { ptyBaseUrl: string; replaced: Deferred.Deferred<void> } | undefined;
  const track = (host: PtyHost) =>
    Effect.suspend(() => {
      if (current?.ptyBaseUrl === host.ptyBaseUrl) return Effect.void;
      const previous = current;
      current = { ptyBaseUrl: host.ptyBaseUrl, replaced: Deferred.makeUnsafe<void>() };
      return previous === undefined ? Effect.void : Deferred.succeed(previous.replaced, undefined);
    });
  const awaitReplaced = (host: PtyHost) =>
    Effect.suspend(() =>
      current?.ptyBaseUrl === host.ptyBaseUrl ? Deferred.await(current.replaced) : Effect.void,
    );

  const storageDir = path.join(stateDir, "warp", "daemon");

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
          storageDir,
          bundleDir,
          env,
          log: (message) => Effect.runForkWith(context)(Effect.logInfo(message)),
          ...(Option.isSome(detachTimeoutMs) && { detachTimeoutMs: detachTimeoutMs.value }),
          // A packaged build is one executable, so it runs daemon.js through a hidden command
          ...(isExecutable && {
            daemonCommand: [executablePath, "__warp-daemon", path.join(panelwarpDir, "daemon.js")],
          }),
        }),
      catch: (cause) => new WarpHostStartError({ cause }),
    }).pipe(Effect.tap(track));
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

  // The step after T3's own terminal cleanup on archive and delete, and the draft route. `ensure`
  // would start a daemon just to find nothing in it
  const closeThread = Effect.fn("WarpHost.closeThread")(function* (
    threadId: string,
    page?: string,
  ) {
    const configured = yield* paths.pipe(Effect.option);
    if (Option.isNone(configured)) return [];
    const host = yield* Effect.tryPromise({
      try: () => findPtyHost(configured.value.panelwarpDir, { storageDir }),
      catch: (cause) => new WarpControlError({ cause }),
    });
    if (host === null) return [];
    const url = new URL(host.ptyBaseUrl);
    url.pathname = "/control";
    const message = yield* encodeControlMessage({
      closeThread: { thread: threadId, ...(page !== undefined && { page }) },
    }).pipe(Effect.mapError((cause) => new WarpControlError({ cause })));
    const { closed } = yield* sendControl(url, message).pipe(
      Effect.flatMap((answer) =>
        decodeControlAnswer(answer).pipe(
          Effect.mapError((cause) => new WarpControlError({ cause })),
        ),
      ),
    );
    return closed;
  });

  return WarpHost.of({ hostPage, bundleFile, ensure, awaitReplaced, closeThread });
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
