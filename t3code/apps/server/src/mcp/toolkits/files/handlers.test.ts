import { expect, it } from "@effect/vitest";
import type { AuthEnvironmentScope } from "@t3tools/contracts/auth";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { FilesError, type FilesReadInput, type FilesWriteInput } from "@t3tools/contracts/files";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as Files from "../../../files/Files.ts";
import * as SshHosts from "../../../files/SshHosts.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as FilesHandlers from "./handlers.ts";
import { FilesToolkit } from "./tools.ts";

const OLD_HOST = "ssh-0123456789abcdef";
const NEW_HOST = "ssh-fedcba9876543210";
const OTHER_HOST = "ssh-1111111111111111";
const LINK = `t3-ssh://ubuntu@web-1/etc/nginx/nginx.conf?host=${OLD_HOST}`;

const fullAccessThreadId = ThreadId.make("thread:full-access");
const supervisedThreadId = ThreadId.make("thread:supervised");
const shells = new Map([
  [fullAccessThreadId, liveThreadShell(fullAccessThreadId)],
  [supervisedThreadId, liveThreadShell(supervisedThreadId, { runtimeMode: "approval-required" })],
]);

const threadCaller = (threadId: ThreadId): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment:files"),
  requestNamespace: `provider:${threadId}`,
  thread: {
    threadId,
    providerSessionId: `provider:${threadId}`,
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
});

const fullAccessClient: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("environment:files"),
  requestNamespace: "client:session",
  thread: undefined,
  client: { sessionId: "session", label: "Claude Code", access: "full-access" },
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
};

const liveHosts = [
  { id: NEW_HOST, label: "ubuntu@web-1", home: "/home/ubuntu" },
  { id: OTHER_HOST, label: "pi@raspberrypi", home: "/home/pi" },
] as const;

/** Files over one ended session and two live ones, recording what each call asked for */
const makeWorld = () => {
  const reads: Array<{ input: FilesReadInput; scopes: ReadonlyArray<AuthEnvironmentScope> }> = [];
  const writes: Array<{ input: FilesWriteInput; scopes: ReadonlyArray<AuthEnvironmentScope> }> = [];
  const hostEnded = (host: string) => host === OLD_HOST;
  const files = Layer.mock(Files.Files)({
    hosts: Effect.succeed({ hosts: liveHosts }),
    read: (input, scopes) => {
      reads.push({ input, scopes });
      return hostEnded(input.ref.host)
        ? Effect.fail(new FilesError({ reason: "host-ended", path: input.ref.path }))
        : Effect.succeed({
            contents: "worker_processes 1;\n",
            version: "v1",
            byteLength: 20,
            truncated: false,
            writable: scopes.includes("filesystem:write"),
          });
    },
    write: (input, scopes) => {
      writes.push({ input, scopes });
      return input.expectedVersion === "v1"
        ? Effect.succeed({ version: "v2" })
        : Effect.fail(
            new FilesError({
              reason: "conflict",
              path: input.ref.path,
              current: "worker_processes 4;\n",
              version: "v3",
            }),
          );
    },
  });
  const sshHosts = Layer.mock(SshHosts.SshHosts)({
    host: (id) => {
      const host = liveHosts.find((live) => live.id === id);
      return host === undefined
        ? Effect.fail(new FilesError({ reason: "host-ended" }))
        : Effect.succeed({ ...host, tools: {} as never });
    },
  });
  return { reads, writes, layer: Layer.mergeAll(files, sshHosts) };
};

type ToolServices =
  | Files.Files
  | SshHosts.SshHosts
  | ThreadManagement.ThreadManagementService
  | McpInvocationContext.McpInvocationContext;

const run = <A>(
  scope: McpInvocationContext.McpInvocationScope,
  world: ReturnType<typeof makeWorld>,
  body: (
    call: (
      name: keyof typeof FilesToolkit.tools,
      params: object,
    ) => Effect.Effect<unknown, never, ToolServices>,
  ) => Effect.Effect<A, never, ToolServices>,
) =>
  Effect.gen(function* () {
    const toolkit = yield* FilesToolkit;
    return yield* body((name, params) =>
      toolkit.handle(name, params as never).pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.map((parts) => parts.at(-1)?.result),
        Effect.orDie,
      ),
    );
  }).pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(FilesHandlers.layer).pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            world.layer,
            Layer.succeed(McpInvocationContext.McpInvocationContext, scope),
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadShell: (threadId) => Effect.succeed(shells.get(threadId) ?? null),
            }),
          ),
        ),
      ),
    ),
  );

it.effect("answers with the link chat carries, parentheses encoded", () => {
  const world = makeWorld();
  return run(threadCaller(supervisedThreadId), world, (call) =>
    Effect.gen(function* () {
      expect(
        yield* call("t3_files_read", { path: "/srv/my site/a (1)?#.conf", host: NEW_HOST }),
      ).toMatchObject({
        url: `t3-ssh://ubuntu@web-1/srv/my%20site/a%20%281%29%3F%23.conf?host=${NEW_HOST}`,
      });
    }),
  );
});

it.effect("refuses a host whose label isn't the link's, naming both", () => {
  const world = makeWorld();
  return run(threadCaller(fullAccessThreadId), world, (call) =>
    Effect.gen(function* () {
      expect(yield* call("t3_files_read", { path: LINK, host: OTHER_HOST })).toMatchObject({
        code: "invalid_request",
        message: expect.stringMatching(/ubuntu@web-1.*pi@raspberrypi|pi@raspberrypi.*ubuntu@web-1/),
      });
      expect(
        yield* call("t3_files_write", {
          path: LINK,
          host: OTHER_HOST,
          contents: "a",
          version: "v1",
        }),
      ).toMatchObject({ code: "invalid_request" });
      expect(world.reads).toEqual([]);
      expect(world.writes).toEqual([]);
    }),
  );
});

it.effect("refuses a link whose label isn't its own host's", () => {
  const world = makeWorld();
  return run(threadCaller(fullAccessThreadId), world, (call) =>
    Effect.gen(function* () {
      const forged = `t3-ssh://root@prod/srv/app.conf?host=${NEW_HOST}`;
      expect(yield* call("t3_files_read", { path: forged })).toMatchObject({
        code: "invalid_request",
        message: expect.stringMatching(/root@prod.*ubuntu@web-1/),
      });
      expect(
        yield* call("t3_files_write", { path: forged, contents: "a", version: "v1" }),
      ).toMatchObject({ code: "invalid_request" });
      expect(world.reads).toEqual([]);
      expect(world.writes).toEqual([]);
    }),
  );
});

it.effect("reads a linked file on its host, and a host and path, with the caller's scopes", () => {
  const world = makeWorld();
  return run(threadCaller(supervisedThreadId), world, (call) =>
    Effect.gen(function* () {
      expect(
        yield* call("t3_files_read", {
          path: `t3-ssh://ubuntu@web-1/srv/my%20site/./app.conf?host=${NEW_HOST}`,
        }),
      ).toEqual({
        url: `t3-ssh://ubuntu@web-1/srv/my%20site/app.conf?host=${NEW_HOST}`,
        contents: "worker_processes 1;\n",
        version: "v1",
        truncated: false,
        writable: false,
      });
      yield* call("t3_files_read", { path: "/etc/hosts/", host: OTHER_HOST });
      // `host` wins over the link's own, so a re-picked session reaches the same path
      yield* call("t3_files_read", { path: LINK, host: NEW_HOST });
      expect(world.reads).toEqual([
        {
          input: { ref: { host: NEW_HOST, path: "/srv/my site/app.conf" } },
          scopes: ["filesystem:read", "terminal:operate"],
        },
        {
          input: { ref: { host: OTHER_HOST, path: "/etc/hosts" } },
          scopes: ["filesystem:read", "terminal:operate"],
        },
        {
          input: { ref: { host: NEW_HOST, path: "/etc/nginx/nginx.conf" } },
          scopes: ["filesystem:read", "terminal:operate"],
        },
      ]);
    }),
  );
});

it.effect("refuses this machine, relative paths and a path with no host", () => {
  const world = makeWorld();
  return run(threadCaller(fullAccessThreadId), world, (call) =>
    Effect.gen(function* () {
      expect(yield* call("t3_files_read", { path: "/etc/hosts", host: "local" })).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("Use your own tools"),
      });
      expect(
        yield* call("t3_files_write", {
          path: "t3-ssh://me@laptop/tmp/a?host=local",
          contents: "",
          version: "v1",
        }),
      ).toMatchObject({ code: "invalid_request" });
      expect(yield* call("t3_files_list", { path: "etc", host: NEW_HOST })).toMatchObject({
        code: "invalid_request",
      });
      expect(yield* call("t3_files_list", { path: "/etc" })).toMatchObject({
        code: "invalid_request",
      });
      expect(world.reads).toEqual([]);
      expect(world.writes).toEqual([]);
    }),
  );
});

it.effect("answers an ended session with live hosts of its label, and never retries on one", () => {
  const world = makeWorld();
  return run(threadCaller(fullAccessThreadId), world, (call) =>
    Effect.gen(function* () {
      expect(yield* call("t3_files_read", { path: LINK })).toMatchObject({
        _tag: "FilesToolError",
        reason: "host-ended",
        message: expect.stringContaining("ubuntu@web-1"),
        hosts: [{ host: NEW_HOST, label: "ubuntu@web-1", home: "/home/ubuntu" }],
      });
      // Without a link the label is unknown, so every live session is offered
      expect(
        yield* call("t3_files_read", { path: "/etc/nginx/nginx.conf", host: OLD_HOST }),
      ).toMatchObject({
        reason: "host-ended",
        hosts: [{ host: NEW_HOST }, { host: OTHER_HOST }],
      });
      // An ended host passed over a live link's own is the one named
      expect(
        yield* call("t3_files_read", {
          path: `t3-ssh://ubuntu@web-1/etc/hosts?host=${NEW_HOST}`,
          host: OLD_HOST,
        }),
      ).toMatchObject({
        reason: "host-ended",
        message: expect.stringContaining(`The SSH session to ${OLD_HOST} ended`),
      });
      expect(world.reads.map(({ input }) => input.ref.host)).toEqual([
        OLD_HOST,
        OLD_HOST,
        OLD_HOST,
      ]);
    }),
  );
});

it.effect("writes against a read's version and answers a conflict with the current text", () => {
  const world = makeWorld();
  return run(threadCaller(fullAccessThreadId), world, (call) =>
    Effect.gen(function* () {
      expect(yield* call("t3_files_read", { path: LINK, host: NEW_HOST })).toMatchObject({
        writable: true,
      });
      expect(
        yield* call("t3_files_write", { path: LINK, host: NEW_HOST, contents: "a", version: "v1" }),
      ).toEqual({
        url: `t3-ssh://ubuntu@web-1/etc/nginx/nginx.conf?host=${NEW_HOST}`,
        version: "v2",
      });
      expect(
        yield* call("t3_files_write", {
          path: LINK,
          host: NEW_HOST,
          contents: "b",
          version: "v1-old",
        }),
      ).toMatchObject({
        _tag: "FilesToolError",
        reason: "conflict",
        current: "worker_processes 4;\n",
        version: "v3",
      });
      expect(world.writes.map(({ scopes }) => scopes)).toEqual([
        ["filesystem:read", "filesystem:write", "terminal:operate"],
        ["filesystem:read", "filesystem:write", "terminal:operate"],
      ]);
    }),
  );
});

it.effect.each([
  ["a supervised thread", threadCaller(supervisedThreadId), "capability_denied"],
  ["a full-access client outside any thread", fullAccessClient, "thread_credential_required"],
] as const)("refuses writes from %s", ([_, scope, code]) => {
  const world = makeWorld();
  return run(scope, world, (call) =>
    Effect.gen(function* () {
      expect(
        yield* call("t3_files_write", { path: LINK, host: NEW_HOST, contents: "a", version: "v1" }),
      ).toMatchObject({ code });
      expect(world.writes).toEqual([]);
      if (code === "capability_denied") {
        expect(
          yield* call("t3_files_write", {
            path: LINK,
            host: NEW_HOST,
            contents: "a",
            version: "v1",
          }),
        ).toMatchObject({ message: expect.stringContaining("Saving files on SSH hosts") });
      }
    }),
  );
});
