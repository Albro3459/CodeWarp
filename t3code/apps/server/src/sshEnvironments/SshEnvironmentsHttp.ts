import {
  AuthAccessWriteScope,
  AuthTerminalOperateScope,
  DesktopSshEnvironmentEnsureInputSchema,
  DesktopSshEnvironmentTargetSchema,
  SSH_ENVIRONMENTS_HTTP_PATHS,
  SshEnvironmentReleaseClaimRequest,
  SshEnvironmentResolveRequest,
  type SshEnvironmentFailure,
} from "@t3tools/contracts";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";

import { authenticateMediaRequest, failEnvironmentScopeRequired } from "../auth/http.ts";
import * as SshEnvironments from "./SshEnvironments.ts";

const MAX_BODY_BYTES = 64 * 1024;
const RESPONSE_HEADERS = { "cache-control": "no-store", "x-content-type-options": "nosniff" };

const badRequest = HttpServerResponse.text("Bad Request", { status: 400 });

const readBody = Effect.fnUntraced(function* <S extends Schema.Top>(schema: S) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const body = yield* request.text.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(MAX_BODY_BYTES)),
    Effect.option,
  );
  if (body._tag === "None") return body;
  return yield* Schema.decodeEffect(Schema.fromJsonString(schema))(body.value).pipe(Effect.option);
});

const json = (body: unknown, status = 200) =>
  HttpServerResponse.jsonUnsafe(body, { status, headers: RESPONSE_HEADERS });

const failure = (error: SshEnvironments.SshEnvironmentSetupError) =>
  Effect.succeed(
    json(
      { phase: error.phase, diagnostics: error.diagnostics } satisfies SshEnvironmentFailure,
      502,
    ),
  );

// Each route runs ssh as this server's OS user, which a session with terminal access can already
// do from a shell. A route that returns a pairing credential also needs access:write
const hostsHandler = Effect.gen(function* () {
  yield* authenticateMediaRequest(AuthTerminalOperateScope);
  const hosts = yield* (yield* SshEnvironments.SshEnvironments).discoverHosts.pipe(
    Effect.catchTags({
      SshHostDiscoveryError: () => Effect.succeed(null),
    }),
  );
  return hosts === null
    ? HttpServerResponse.text("Couldn't read this server's SSH config", { status: 500 })
    : json(hosts);
});

const resolveHandler = Effect.gen(function* () {
  yield* authenticateMediaRequest(AuthTerminalOperateScope);
  const input = yield* readBody(SshEnvironmentResolveRequest);
  if (input._tag === "None") return badRequest;
  return yield* (yield* SshEnvironments.SshEnvironments).resolveHost(input.value.alias).pipe(
    Effect.map((target) => json(target)),
    Effect.catchTags({ SshEnvironmentSetupError: failure }),
  );
});

const ensureHandler = Effect.gen(function* () {
  const session = yield* authenticateMediaRequest(AuthTerminalOperateScope);
  const input = yield* readBody(DesktopSshEnvironmentEnsureInputSchema);
  if (input._tag === "None") return badRequest;
  const { target, options } = input.value;
  if (options?.issuePairingToken === true && !session.scopes.includes(AuthAccessWriteScope)) {
    return yield* failEnvironmentScopeRequired(AuthAccessWriteScope);
  }
  return yield* (yield* SshEnvironments.SshEnvironments).ensure(target, options).pipe(
    Effect.map((bootstrap) => json(bootstrap)),
    Effect.catchTags({ SshEnvironmentSetupError: failure }),
  );
});

const releaseClaimHandler = Effect.gen(function* () {
  yield* authenticateMediaRequest(AuthTerminalOperateScope);
  const input = yield* readBody(SshEnvironmentReleaseClaimRequest);
  if (input._tag === "None") return badRequest;
  yield* (yield* SshEnvironments.SshEnvironments).releaseClaim(input.value.claim);
  return HttpServerResponse.empty({ status: 204 });
});

const disconnectHandler = Effect.gen(function* () {
  yield* authenticateMediaRequest(AuthTerminalOperateScope);
  const input = yield* readBody(DesktopSshEnvironmentTargetSchema);
  if (input._tag === "None") return badRequest;
  return yield* (yield* SshEnvironments.SshEnvironments)
    .disconnect(input.value)
    .pipe(
      Effect.as(HttpServerResponse.empty({ status: 204 })),
      Effect.catchTags({ SshEnvironmentSetupError: failure }),
    );
});

export const layer = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const sshEnvironments = yield* SshEnvironments.SshEnvironments;
    const routes = [
      ["GET", SSH_ENVIRONMENTS_HTTP_PATHS.hosts, hostsHandler],
      ["POST", SSH_ENVIRONMENTS_HTTP_PATHS.resolve, resolveHandler],
      ["POST", SSH_ENVIRONMENTS_HTTP_PATHS.ensure, ensureHandler],
      ["POST", SSH_ENVIRONMENTS_HTTP_PATHS.releaseClaim, releaseClaimHandler],
      ["POST", SSH_ENVIRONMENTS_HTTP_PATHS.disconnect, disconnectHandler],
    ] as const;
    for (const [method, path, handler] of routes) {
      yield* router.add(
        method,
        path,
        handler.pipe(Effect.provideService(SshEnvironments.SshEnvironments, sshEnvironments)),
      );
    }
  }),
);
