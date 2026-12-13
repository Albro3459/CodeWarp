import * as Schema from "effect/Schema";

/**
 * Routes on a CodeWarp server that set up an environment on another machine with this server's
 * own SSH config, keys and agent. The web app calls them on the server that serves it
 */
export const SSH_ENVIRONMENTS_HTTP_PATHS = {
  hosts: "/api/ssh-environments/hosts",
  resolve: "/api/ssh-environments/resolve",
  ensure: "/api/ssh-environments/ensure",
  releaseClaim: "/api/ssh-environments/release-claim",
  disconnect: "/api/ssh-environments/disconnect",
} as const;

/** How far setup got: logging in over SSH, installing CodeWarp there, or starting it */
export const SshEnvironmentSetupPhase = Schema.Literals(["connect", "install", "start"]);
export type SshEnvironmentSetupPhase = typeof SshEnvironmentSetupPhase.Type;

export const SshEnvironmentResolveRequest = Schema.Struct({ alias: Schema.String });

export const SshEnvironmentReleaseClaimRequest = Schema.Struct({ claim: Schema.String });

/** The body of a failed request. `diagnostics` is ssh's or the remote's own output */
export const SshEnvironmentFailure = Schema.Struct({
  phase: SshEnvironmentSetupPhase,
  diagnostics: Schema.String,
});
export type SshEnvironmentFailure = typeof SshEnvironmentFailure.Type;
