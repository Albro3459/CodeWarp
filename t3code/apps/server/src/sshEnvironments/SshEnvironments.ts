import {
  type DesktopDiscoveredSshHost,
  type DesktopSshEnvironmentBootstrap,
  type DesktopSshEnvironmentEnsureOptions,
  type DesktopSshEnvironmentTarget,
  SshEnvironmentSetupPhase,
} from "@t3tools/contracts";
import { CLI_RELEASE_BASE_URL_ENV } from "@t3tools/shared/cliRelease";
import * as NetService from "@t3tools/shared/Net";
import * as SshAuth from "@t3tools/ssh/auth";
import { resolveSshTarget, sshSetupPhase } from "@t3tools/ssh/command";
import { discoverSshHosts } from "@t3tools/ssh/config";
import type {
  SshCommandError,
  SshHostDiscoveryError,
  SshInvalidTargetError,
  SshLaunchError,
  SshPairingError,
  SshPasswordPromptError,
  SshReadinessError,
} from "@t3tools/ssh/errors";
import * as SshTunnel from "@t3tools/ssh/tunnel";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { HttpClient } from "effect/http";
import { ChildProcessSpawner } from "effect/process";

import packageJson from "../../package.json" with { type: "json" };
import * as ServerConfig from "../config.ts";

const MAX_DIAGNOSTICS_LENGTH = 2_000;

type SshSetupFailure =
  | SshCommandError
  | SshInvalidTargetError
  | SshPasswordPromptError
  | NetService.NetError
  | SshLaunchError
  | SshReadinessError
  | SshPairingError;

export class SshEnvironmentSetupError extends Schema.TaggedError<SshEnvironmentSetupError>()(
  "SshEnvironmentSetupError",
  {
    phase: SshEnvironmentSetupPhase,
    // ssh's and the remote's own output, like DeviceBootError's: the owner needs it to fix their
    // SSH setup or the remote host
    diagnostics: Schema.String.check(Schema.isMaxLength(MAX_DIAGNOSTICS_LENGTH)),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `SSH environment setup failed at ${this.phase}.\n\n${this.diagnostics}`;
  }

  static from(phase: SshEnvironmentSetupPhase, cause: { readonly message: string }) {
    const diagnostics =
      cause.message.length > MAX_DIAGNOSTICS_LENGTH
        ? `${cause.message.slice(0, MAX_DIAGNOSTICS_LENGTH - 1)}…`
        : cause.message;
    return new SshEnvironmentSetupError({ phase, diagnostics, cause });
  }

  static fromSsh(error: SshSetupFailure) {
    switch (error._tag) {
      case "SshCommandError":
        return SshEnvironmentSetupError.from(sshSetupPhase(error.stderr), error);
      case "SshLaunchError":
      case "SshReadinessError":
      case "SshPairingError":
        return SshEnvironmentSetupError.from("start", error);
      default:
        return SshEnvironmentSetupError.from("connect", error);
    }
  }
}

/**
 * Sets up environments on other machines over SSH, as this server's OS user with its own
 * `~/.ssh/config`, keys, agent and known hosts. Nothing prompts: a login that needs a password,
 * passphrase or new host key fails
 */
export class SshEnvironments extends Context.Service<
  SshEnvironments,
  {
    readonly discoverHosts: Effect.Effect<
      ReadonlyArray<DesktopDiscoveredSshHost>,
      SshHostDiscoveryError
    >;
    readonly resolveHost: (
      alias: string,
    ) => Effect.Effect<DesktopSshEnvironmentTarget, SshEnvironmentSetupError>;
    /** Installs or reuses CodeWarp there, starts it, and forwards a loopback port here to it */
    readonly ensure: (
      target: DesktopSshEnvironmentTarget,
      options?: DesktopSshEnvironmentEnsureOptions,
    ) => Effect.Effect<DesktopSshEnvironmentBootstrap, SshEnvironmentSetupError>;
    readonly releaseClaim: (claim: string) => Effect.Effect<void>;
    /** Closes the forward and stops the server there if this server started it */
    readonly disconnect: (
      target: DesktopSshEnvironmentTarget,
    ) => Effect.Effect<void, SshEnvironmentSetupError>;
  }
>()("t3/sshEnvironments/SshEnvironments") {}

// Remote servers record this ID as their owner, so a restart here still owns them
const readOrCreateLauncherId = Effect.fn("SshEnvironments.readOrCreateLauncherId")(
  function* (filePath: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    const random = yield* SecureRandom.SecureRandom;
    // Any other read failure may hide a stored ID, which a new one would overwrite
    const stored = yield* fileSystem.readFileString(filePath).pipe(
      Effect.catchIf(
        (cause) => cause.reason._tag === "NotFound",
        () => Effect.succeed(""),
      ),
    );
    if (/^[0-9a-f]{32}$/u.test(stored.trim())) return stored.trim();
    const launcherId = (yield* random.uuidV4()).replace(/-/g, "");
    yield* fileSystem.writeFileString(filePath, `${launcherId}\n`);
    return launcherId;
  },
  Effect.orElseSucceed(() => null),
);

const layerManager = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    const devEntryPath = yield* Config.String("T3CODE_DEV_REMOTE_T3_SERVER_ENTRY_PATH").pipe(
      Config.option,
    );
    const releaseBaseUrl = yield* Config.String(CLI_RELEASE_BASE_URL_ENV).pipe(Config.option);
    // A dev server's version has no release, so dev runs a source checkout on the remote instead
    const runner: SshTunnel.RemoteT3RunnerOptions =
      config.devUrl !== undefined && Option.isSome(devEntryPath)
        ? { nodeScriptPath: devEntryPath.value, nodeEngineRange: packageJson.engines.node }
        : {
            archiveVersion: packageJson.version,
            ...(Option.isSome(releaseBaseUrl) ? { releaseBaseUrl: releaseBaseUrl.value } : {}),
          };
    const launcherId = yield* Effect.cached(
      readOrCreateLauncherId(path.join(config.stateDir, "ssh-launcher-id")).pipe(
        Effect.provide(yield* Effect.context<FileSystem.FileSystem | SecureRandom.SecureRandom>()),
      ),
    );
    return SshTunnel.SshEnvironmentManager.layer({
      resolveCliRunner: Effect.succeed(runner),
      resolveLauncherId: launcherId,
      keepRemoteServersOnClose: true,
    });
  }),
);

const make = Effect.gen(function* () {
  const manager = yield* SshTunnel.SshEnvironmentManager;
  const context = yield* Effect.context<
    | ChildProcessSpawner.ChildProcessSpawner
    | Digest.Digest
    | SecureRandom.SecureRandom
    | FileSystem.FileSystem
    | Path.Path
    | HttpClient.HttpClient
    | NetService.NetService
    | SshAuth.SshPasswordPrompt
  >();

  return SshEnvironments.of({
    discoverHosts: discoverSshHosts({}).pipe(
      Effect.withSpan("SshEnvironments.discoverHosts"),
      Effect.provide(context),
    ),
    resolveHost: Effect.fn("SshEnvironments.resolveHost")(
      function* (alias) {
        return yield* resolveSshTarget(alias.trim());
      },
      Effect.mapError(SshEnvironmentSetupError.fromSsh),
      Effect.provide(context),
    ),
    ensure: Effect.fn("SshEnvironments.ensure")(
      function* (target, options) {
        return yield* manager.ensureEnvironment(target, options);
      },
      Effect.mapError(SshEnvironmentSetupError.fromSsh),
      Effect.provide(context),
    ),
    releaseClaim: Effect.fn("SshEnvironments.releaseClaim")(function* (claim) {
      yield* manager.finishTunnelClaim(claim, false);
    }),
    disconnect: Effect.fn("SshEnvironments.disconnect")(
      function* (target) {
        return yield* manager.disconnectEnvironment(target);
      },
      Effect.mapError(SshEnvironmentSetupError.fromSsh),
      Effect.provide(context),
    ),
  });
});

export const layer = Layer.effect(SshEnvironments, make).pipe(
  Layer.provide(layerManager),
  Layer.provide(SshAuth.SshPasswordPrompt.disabledLayer),
  Layer.provide(NetService.layer),
);
