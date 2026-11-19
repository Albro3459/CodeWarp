// @effect-diagnostics nodeBuiltinImport:off -- a listening Unix socket stands in for an SSH ControlMaster
import * as NodeNet from "node:net";

import { expect, it } from "@effect/vitest";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthOrchestrationOperateScope,
  AuthSessionId,
  AuthTerminalOperateScope,
  type AuthEnvironmentScope,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { HttpRouter } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as WarpSsh from "./WarpSsh.ts";
import * as WarpSshHttp from "./WarpSshHttp.ts";

const MAX_BODY_BYTES = 6 * 1024 * 1024;

const layerAuth = (
  scopes: ReadonlyArray<AuthEnvironmentScope>,
  authError?: EnvironmentAuth.ServerAuthCredentialError,
) =>
  Layer.succeed(EnvironmentAuth.EnvironmentAuth, {
    authenticateWebSocketUpgrade: () =>
      authError
        ? Effect.fail(authError)
        : Effect.succeed({
            sessionId: AuthSessionId.make("test"),
            subject: "test",
            method: "browser-session-cookie",
            scopes,
          }),
  } as unknown as EnvironmentAuth.EnvironmentAuth["Service"]);

/**
 * sshd hands the remote command to the login shell, so this runs it with `shell` right here.
 * `shFolder` goes first on PATH, so the `sh` in it runs the script, like dash on Ubuntu
 */
const layerSshAsLocalShell = (shell: string, shFolder: string | null) =>
  Layer.effect(
    ChildProcessSpawner.ChildProcessSpawner,
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      return ChildProcessSpawner.make((command) =>
        spawner.spawn(
          command._tag === "StandardCommand" && command.command === "ssh"
            ? ChildProcess.make(shell, ["-c", String(command.args.at(-1))], {
                ...command.options,
                ...(shFolder === null
                  ? {}
                  : { env: { PATH: `${shFolder}:${process.env.PATH}` }, extendEnv: true }),
              })
            : command,
        ),
      );
    }),
  );

type Route = "resolve-paths" | "read" | "file";

const webHandler = (
  ssh: Layer.Layer<WarpSsh.WarpSsh>,
  scopes: ReadonlyArray<AuthEnvironmentScope>,
  authError?: EnvironmentAuth.ServerAuthCredentialError,
) =>
  Effect.acquireRelease(
    Effect.sync(() =>
      HttpRouter.toWebHandler(
        WarpSshHttp.layer.pipe(
          Layer.provideMerge(ssh),
          Layer.provideMerge(layerAuth(scopes, authError)),
          Layer.provideMerge(NodeHttpPlatform.layer),
          Layer.provideMerge(NodeServices.layer),
        ),
        { disableLogger: true },
      ),
    ),
    ({ dispose }) => Effect.promise(dispose),
  ).pipe(
    Effect.map(
      ({ handler }) =>
        (route: Route, body: unknown) =>
          Effect.promise(async () => {
            const response = await handler(
              new Request(`http://t3.test/api/warp/ssh/${route}`, {
                method: route === "file" ? "PUT" : "POST",
                body: typeof body === "string" ? body : JSON.stringify(body),
              }),
            );
            const isJson = response.headers.get("content-type")?.includes("json");
            return {
              status: response.status,
              body: isJson
                ? ((await response.json()) as Record<string, unknown>)
                : { text: await response.text() },
            };
          }).pipe(Effect.orDie),
    ),
  );

const untouchedSsh = Layer.succeed(WarpSsh.WarpSsh, {
  resolvePaths: () => Effect.die("resolvePaths must not run"),
  read: () => Effect.die("read must not run"),
  write: () => Effect.die("write must not run"),
});

/** A temp home with a listening socket where Warp's SSH wrapper puts its ControlMaster */
const makeHome = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // Short, since Unix socket paths are limited to about 100 bytes
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3ssh" });
  yield* fs.makeDirectory(path.join(home, ".ssh"));
  const socketPath = path.join(home, ".ssh", "4242");
  let server = NodeNet.createServer((connection) => connection.destroy());
  const listen = Effect.callback<void>((resume) => {
    server.listen(socketPath, () => resume(Effect.void));
  });
  const close = Effect.callback<void>((resume) => void server.close(() => resume(Effect.void)));
  yield* Effect.acquireRelease(listen, () => close);
  /** A new master at the same path, as after `ssh` to another host from the same Warp pane */
  const replaceMaster = Effect.gen(function* () {
    yield* close;
    server = NodeNet.createServer((connection) => connection.destroy());
    yield* listen;
  });
  return { home, socketPath, replaceMaster };
});

const sshLayer = (home: string, shell: string | null, shFolder: string | null = null) =>
  WarpSsh.layer.pipe(
    Layer.provide(Layer.succeed(HostProcess.HomeDirectory, home)),
    Layer.provide(shell === null ? Layer.empty : layerSshAsLocalShell(shell, shFolder)),
    Layer.provide(NodeServices.layer),
  );

it.effect("every route requires terminal:operate", () =>
  Effect.gen(function* () {
    const anonymous = yield* webHandler(
      untouchedSsh,
      [],
      new EnvironmentAuth.ServerAuthMissingCredentialError({}),
    );
    const viewer = yield* webHandler(untouchedSsh, [AuthOrchestrationOperateScope]);
    for (const route of ["resolve-paths", "read", "file"] as const) {
      expect((yield* anonymous(route, "{}")).status).toBe(401);
      expect((yield* viewer(route, "{}")).status).toBe(403);
    }
  }),
);

it.effect("refuses bodies over 6 MiB and requests outside the limits", () =>
  Effect.gen(function* () {
    const request = yield* webHandler(untouchedSsh, [AuthTerminalOperateScope]);
    const socketPath = "/home/me/.ssh/1";
    const longest = "a".repeat(4096);

    expect((yield* request("file", " ".repeat(MAX_BODY_BYTES + 1))).status).toBe(413);
    expect(
      (yield* request("file", {
        socketPath,
        path: "/a",
        version: "1 1",
        connection: "1",
        contents: "a".repeat(5 * 1024 * 1024 + 1),
      })).status,
    ).toBe(413);
    for (const [route, body] of [
      ["resolve-paths", ""],
      ["resolve-paths", { socketPath, cwd: "relative", home: null, candidates: [] }],
      ["resolve-paths", { socketPath, cwd: "/", home: "~", candidates: [] }],
      ["resolve-paths", { socketPath, cwd: "/a\nb", home: null, candidates: [] }],
      ["resolve-paths", { socketPath, cwd: "/", home: null, candidates: [`${longest}a`] }],
      [
        "resolve-paths",
        { socketPath, cwd: "/", home: null, candidates: Array.from({ length: 513 }, () => "a") },
      ],
      ["read", { socketPath }],
      ["read", { socketPath, path: "a.txt" }],
      ["read", { socketPath, path: "/a\0" }],
      ["read", { socketPath, path: `/${longest}` }],
      ["file", { socketPath, path: "/a", connection: "1", contents: "" }],
      ["file", { socketPath, path: "/a", version: "1 1", contents: "" }],
      ["file", { socketPath, path: "/a", version: "", connection: "1", contents: "" }],
      ["file", { socketPath, path: "/a", version: "1\n2", connection: "1", contents: "" }],
    ] as const) {
      expect((yield* request(route, body)).status).toBe(400);
    }
  }),
);

it.layer(NodeServices.layer)("Warp SSH routes", (it) => {
  it.effect("accept only a live socket Warp's SSH wrapper made", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { home, socketPath } = yield* makeHome;
      yield* fs.writeFileString(path.join(home, ".ssh", "77"), "");
      yield* fs.symlink(socketPath, path.join(home, ".ssh", "78"));
      const request = yield* webHandler(sshLayer(home, "/bin/sh"), [AuthTerminalOperateScope]);
      const read = (socket: string) => request("read", { socketPath: socket, path: "/" });

      for (const socket of [
        path.join(home, "4242"),
        path.join(home, ".ssh", "control"),
        `${home}/.ssh/../.ssh/4242`,
        path.join(home, ".ssh", "77"),
        path.join(home, ".ssh", "78"),
      ]) {
        expect(yield* read(socket)).toEqual({
          status: 400,
          body: { reason: "invalid-socket", message: "That isn't a Warp SSH session." },
        });
      }
      expect((yield* read(path.join(home, ".ssh", "79"))).body.reason).toBe("ended");
      expect((yield* read(socketPath)).body.kind).toBe("folder");
    }),
  );

  it.effect("tell masters apart by mtime where the file system has no birth time", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { home, socketPath, replaceMaster } = yield* makeHome;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-warp-ssh-nfs-" });
      const file = path.join(root, "notes.txt");
      yield* fs.writeFileString(file, "Hello, World\n");
      // As on NFS: Node reports birth time 0, and the new socket gets the freed inode back
      const layerNoBirthTime = Layer.effect(
        FileSystem.FileSystem,
        Effect.map(FileSystem.FileSystem, (real) => ({
          ...real,
          lstat: (target: string) =>
            real.lstat(target).pipe(
              Effect.map((info) => ({
                ...info,
                ino: Option.some(1n),
                birthtime: Option.some(DateTime.toDateUtc(DateTime.makeUnsafe(0))),
              })),
            ),
        })),
      );
      const request = yield* webHandler(
        WarpSsh.layer.pipe(
          Layer.provide(Layer.succeed(HostProcess.HomeDirectory, home)),
          Layer.provide(layerSshAsLocalShell("/bin/sh", null)),
          Layer.provide(layerNoBirthTime),
          Layer.provide(NodeServices.layer),
        ),
        [AuthTerminalOperateScope],
      );
      const read = yield* request("read", { socketPath, path: file });

      yield* replaceMaster;
      // Bound later than the first master, whatever the clock's resolution
      yield* fs.utimes(
        socketPath,
        0,
        DateTime.toDateUtc(DateTime.makeUnsafe("2030-01-01T00:00:00Z")),
      );
      const moved = yield* request("file", {
        socketPath,
        path: file,
        version: read.body.version,
        connection: read.body.connection,
        contents: "Elsewhere\n",
      });
      expect([moved.status, moved.body.reason]).toEqual([412, "moved"]);
      expect(yield* fs.readFileString(file)).toBe("Hello, World\n");
    }),
  );

  it.effect("say the session ended when the master is gone, without connecting anew", () =>
    Effect.gen(function* () {
      const { home, socketPath } = yield* makeHome;
      // Real ssh: the socket answers nothing a master would, so it falls back to a new
      // connection, which the ProxyCommand ends
      const request = yield* webHandler(sshLayer(home, null), [AuthTerminalOperateScope]);
      expect(yield* request("read", { socketPath, path: "/tmp" })).toEqual({
        status: 410,
        body: {
          reason: "ended",
          message:
            "The SSH session ended or refused a new connection. Open the file again from a live one.",
        },
      });
    }),
  );

  it.effect("resolve, read, list and save remote files with paths as data", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { home, socketPath, replaceMaster } = yield* makeHome;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-warp-ssh-remote-" });
      const folder = path.join(root, "a b");
      const hostile = path.join(folder, "it's $(touch pwned); `touch pwned`.txt");
      const pwned = path.join(root, "pwned");
      yield* fs.makeDirectory(path.join(folder, "sub"), { recursive: true });
      yield* fs.writeFileString(hostile, "Hello, World\n");
      yield* fs.writeFileString(path.join(folder, ".hidden"), "");
      yield* fs.writeFileString(path.join(folder, "-rf"), "");
      yield* fs.writeFile(path.join(folder, "image.bin"), new Uint8Array([0, 1, 2]));
      yield* fs.writeFileString(path.join(folder, "big.txt"), "a".repeat(5 * 1024 * 1024 + 1));
      yield* fs.symlink(hostile, path.join(folder, "link.txt"));
      yield* fs.chmod(hostile, 0o640);
      // The login shell only passes the command on, and the script runs in `sh`: macOS's is
      // bash, Ubuntu's dash
      const dashFolder = path.join(root, "dash-as-sh");
      yield* fs.makeDirectory(dashFolder);
      yield* fs.symlink("/bin/dash", path.join(dashFolder, "sh"));

      for (const [shell, shFolder] of [
        ["/bin/sh", null],
        ["/bin/bash", null],
        ["/bin/dash", null],
        ["/bin/zsh", null],
        ["/bin/ksh", null],
        ["/bin/csh", null],
        ["/bin/tcsh", null],
        ["/bin/bash", dashFolder],
        ["/bin/zsh", dashFolder],
      ] as const) {
        if (!(yield* fs.exists(shell)) || (shFolder !== null && !(yield* fs.exists("/bin/dash")))) {
          continue;
        }
        yield* fs.writeFileString(hostile, "Hello, World\n");
        const request = yield* webHandler(sshLayer(home, shell, shFolder), [
          AuthTerminalOperateScope,
        ]);

        const resolved = yield* request("resolve-paths", {
          socketPath,
          cwd: folder,
          home: root,
          candidates: [
            path.basename(hostile),
            "sub",
            "~/a b",
            "~",
            "../a b/-rf",
            "missing.txt",
            "$(touch pwned)",
            "",
            "x\ny",
          ],
        });
        expect(resolved).toEqual({
          status: 200,
          body: [
            { absolutePath: hostile, isDir: false },
            { absolutePath: path.join(folder, "sub"), isDir: true },
            { absolutePath: folder, isDir: true },
            { absolutePath: root, isDir: true },
            { absolutePath: path.join(folder, "-rf"), isDir: false },
            null,
            null,
            null,
            null,
          ],
        });

        const listed = yield* request("read", { socketPath, path: folder });
        expect(listed).toEqual({
          status: 200,
          body: {
            kind: "folder",
            entries: [
              { name: "sub", isDir: true },
              { name: "-rf", isDir: false },
              { name: ".hidden", isDir: false },
              { name: "big.txt", isDir: false },
              { name: "image.bin", isDir: false },
              { name: path.basename(hostile), isDir: false },
              { name: "link.txt", isDir: false },
            ],
          },
        });

        const read = yield* request("read", { socketPath, path: hostile });
        expect(read.status).toBe(200);
        expect(read.body.kind).toBe("file");
        expect(read.body.contents).toBe("Hello, World\n");
        const version = read.body.version as string;
        const connection = read.body.connection as string;
        expect(connection).toMatch(/^\d+:\d+:\d+:\d+$/);

        for (const [file, status, reason] of [
          [path.join(folder, "missing.txt"), 404, "missing"],
          [path.join(folder, "image.bin"), 415, "binary"],
          [path.join(folder, "big.txt"), 413, "too-large"],
        ] as const) {
          const failed = yield* request("read", { socketPath, path: file });
          expect([failed.status, failed.body.reason]).toEqual([status, reason]);
        }

        // Saved in place through the link, keeping the link and the file's mode
        const saved = yield* request("file", {
          socketPath,
          path: path.join(folder, "link.txt"),
          version,
          connection,
          contents: "Hello, edited\n",
        });
        expect(saved.status).toBe(200);
        expect(yield* fs.readFileString(hostile)).toBe("Hello, edited\n");
        expect((yield* fs.lstat(path.join(folder, "link.txt"))).type).toBe("SymbolicLink");
        expect((yield* fs.stat(hostile)).mode & 0o777).toBe(0o640);

        // The old version is stale now, and the conflict brings the current text
        const conflict = yield* request("file", {
          socketPath,
          path: hostile,
          version,
          connection,
          contents: "Mine\n",
        });
        expect(conflict).toEqual({
          status: 409,
          body: { version: saved.body.version, current: "Hello, edited\n" },
        });
        expect(yield* fs.readFileString(hostile)).toBe("Hello, edited\n");
        const overwritten = yield* request("file", {
          socketPath,
          path: hostile,
          version: conflict.body.version,
          connection,
          contents: "Mine\n",
        });
        expect(overwritten.status).toBe(200);
        expect(yield* fs.readFileString(hostile)).toBe("Mine\n");

        // A new master at the same path is another connection, maybe to another host with the
        // same user and hostname, so a save read over the old one is refused
        yield* replaceMaster;
        const moved = yield* request("file", {
          socketPath,
          path: hostile,
          version: overwritten.body.version,
          connection,
          contents: "Elsewhere\n",
        });
        expect([moved.status, moved.body.reason]).toEqual([412, "moved"]);
        expect(yield* fs.readFileString(hostile)).toBe("Mine\n");
        const reread = yield* request("read", { socketPath, path: hostile });
        expect(reread.body.connection).not.toBe(connection);

        // Saves never create files or write folders, and leave no staging file behind
        for (const [file, status] of [
          [path.join(folder, "new.txt"), 404],
          [path.join(folder, "sub"), 422],
        ] as const) {
          expect(
            (yield* request("file", {
              socketPath,
              path: file,
              version,
              connection: reread.body.connection,
              contents: "",
            })).status,
          ).toBe(status);
        }
        expect(yield* fs.exists(path.join(folder, "new.txt"))).toBe(false);
        expect(
          (yield* fs.readDirectory(folder)).filter((name) => name.startsWith(".t3-warp-save")),
        ).toEqual([]);
      }
      expect(yield* fs.exists(pwned)).toBe(false);
    }),
  );
});
