import { expect, it } from "@effect/vitest";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeWS from "@effect/platform-node/NodeWS";
import {
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
  AuthTerminalOperateScope,
  type AuthEnvironmentScope,
} from "@t3tools/contracts/auth";
import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- NodeHttpServer.layer takes a Node server factory
import * as NodeHttp from "node:http";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import * as WarpBlocks from "./WarpBlocks.ts";
import * as WarpHost from "./WarpHost.ts";
import * as WarpHttp from "./WarpHttp.ts";
import * as WarpLayout from "./WarpLayout.ts";
import * as WarpLayoutHttp from "./WarpLayoutHttp.ts";
import * as WarpSettings from "./WarpSettings.ts";
import * as WarpSettingsHttp from "./WarpSettingsHttp.ts";

const WRITER = [AuthTerminalOperateScope, AuthSettingsWriteScope];

type Saved = { readonly changes: WarpSettings.SettingsChanges; readonly origin: unknown };

const fakeStore = (initial: WarpSettings.SettingsEntries | null, loadError?: Error) =>
  Effect.gen(function* () {
    const listeners = new Set<(changes: WarpSettings.SettingsChanges, origin?: unknown) => void>();
    const saves = yield* Queue.unbounded<Saved>();
    const unsubscribed = yield* Queue.unbounded<void>();
    const emit = (changes: WarpSettings.SettingsChanges, origin?: unknown) => {
      for (const listener of listeners) listener(changes, origin);
    };
    let beforeLoad: (() => void) | undefined;
    let held: Promise<void> | undefined;
    let saveError: Error | undefined;
    let fileWrite: WarpSettings.SettingsFileWrite = { status: "saved" };
    const fileWrites: Array<{ name: string; text: string; expected: string }> = [];
    let closes = 0;
    const store: WarpSettings.SettingsStore = {
      load: async () => {
        beforeLoad?.();
        beforeLoad = undefined;
        if (loadError) throw loadError;
        return initial;
      },
      save: async (changes, origin) => {
        Queue.offerUnsafe(saves, { changes, origin });
        if (saveError) throw saveError;
        await held;
        emit(changes, origin);
      },
      writeFile: async (name, text, expected) => {
        fileWrites.push({ name, text, expected });
        return fileWrite;
      },
      subscribe: (listener) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
          Queue.offerUnsafe(unsubscribed, undefined);
        };
      },
      close: () => {
        closes++;
      },
    };
    return {
      store,
      saves,
      unsubscribed,
      emit,
      closes: () => closes,
      fileWrites,
      answerFileWrites: (write: WarpSettings.SettingsFileWrite) => {
        fileWrite = write;
      },
      failSaves: (error: Error) => {
        saveError = error;
      },
      /** Saves wait until the returned function runs */
      holdSaves: () => {
        const hold = Promise.withResolvers<void>();
        held = hold.promise;
        return () => hold.resolve();
      },
      /** Runs inside the next load, after the connection subscribed */
      onNextLoad: (run: () => void) => {
        beforeLoad = run;
      },
    };
  });

const makeSettings = (
  store: WarpSettings.SettingsStore | WarpSettings.OpenSettingsStore,
  env?: Record<string, string>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-warp-panelwarp-" });
    return yield* WarpSettings.make(typeof store === "function" ? store : () => store).pipe(
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown(env ?? { T3CODE_PANELWARP_DIR: dir }),
      ),
    );
  });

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

// Handlers read these from the request's context
const layerRequestServices = (
  scopes: ReadonlyArray<AuthEnvironmentScope>,
  authError?: EnvironmentAuth.ServerAuthCredentialError,
  invalidated: Effect.Effect<void> = Effect.never,
) =>
  Layer.merge(
    layerAuth(scopes, authError),
    Layer.succeed(SessionStore.SessionStore, {
      awaitInvalidation: () => invalidated,
    } as unknown as SessionStore.SessionStore["Service"]),
  );

/** Every Warp route in one router, as server.ts registers them */
const warpRoutes = (settings: WarpSettings.WarpSettings["Service"]) =>
  Layer.mergeAll(WarpHttp.layer, WarpLayoutHttp.layer, WarpSettingsHttp.layer).pipe(
    Layer.provide(Layer.succeed(WarpSettings.WarpSettings, settings)),
    Layer.provide(
      Layer.succeed(WarpHost.WarpHost, {
        hostPage: Effect.succeed("<p>"),
        bundleFile: () => Effect.die("bundleFile must not run"),
        ensure: Effect.die("ensure must not run"),
        awaitReplaced: () => Effect.die("awaitReplaced must not run"),
        closeThread: () => Effect.die("closeThread must not run"),
      }),
    ),
    Layer.provide(
      Layer.succeed(WarpBlocks.WarpBlocks, {
        get: () => Effect.die("get must not run"),
        add: () => Effect.die("add must not run"),
        remove: () => Effect.die("remove must not run"),
        copy: () => Effect.die("copy must not run"),
      }),
    ),
    Layer.provide(
      Layer.succeed(WarpLayout.WarpLayout, {
        get: () => Effect.succeed("{}"),
        put: () => Effect.die("put must not run"),
        restore: () => Effect.die("restore must not run"),
        list: Effect.succeed([]),
      }),
    ),
  );

const webHandler = (
  settings: WarpSettings.WarpSettings["Service"],
  scopes: ReadonlyArray<AuthEnvironmentScope>,
  authError?: EnvironmentAuth.ServerAuthCredentialError,
) =>
  Effect.acquireRelease(
    Effect.sync(() =>
      HttpRouter.toWebHandler(
        warpRoutes(settings).pipe(
          Layer.provideMerge(layerRequestServices(scopes, authError)),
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
        (path: string, init?: RequestInit) =>
          Effect.promise(() => handler(new Request(`http://t3.test${path}`, init))),
    ),
  );

const serve = (
  settings: WarpSettings.WarpSettings["Service"],
  scopes: ReadonlyArray<AuthEnvironmentScope> = WRITER,
  invalidated?: Effect.Effect<void>,
) =>
  Effect.gen(function* () {
    const services = yield* Layer.build(
      HttpRouter.serve(warpRoutes(settings), { disableListenLog: true }).pipe(
        Layer.provideMerge(NodeHttpServer.layer(NodeHttp.createServer, { port: 0 })),
        Layer.provide(layerRequestServices(scopes, undefined, invalidated)),
      ),
    );
    const origin = HttpServer.formatAddress(
      Context.get(services, HttpServer.HttpServer).address,
    ).replace(/^http/, "ws");
    return `${origin}/api/warp/settings`;
  });

const openPage = (url: string) =>
  Effect.acquireRelease(
    Effect.gen(function* () {
      const messages = yield* Queue.unbounded<unknown>();
      const closed = yield* Deferred.make<number>();
      const opened = yield* Deferred.make<void>();
      const socket = new WebSocket(url);
      socket.addEventListener("open", () => Deferred.doneUnsafe(opened, Effect.void));
      socket.addEventListener("message", ({ data }) =>
        Queue.offerUnsafe(messages, JSON.parse(String(data))),
      );
      socket.addEventListener("close", ({ code }) =>
        Deferred.doneUnsafe(closed, Effect.succeed(code)),
      );
      yield* Effect.raceFirst(
        Deferred.await(opened),
        Deferred.await(closed).pipe(
          Effect.flatMap((code) => Effect.die(`closed with ${code} before opening`)),
        ),
      );
      return {
        socket,
        next: Queue.take(messages),
        pending: Queue.size(messages),
        closed: Deferred.await(closed),
        send: (message: unknown) => socket.send(JSON.stringify(message)),
      };
    }),
    ({ socket }) => Effect.sync(() => socket.close()),
  );

it.layer(
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-warp-settings-http-state-" }).pipe(
    Layer.provideMerge(NodeServices.layer),
  ),
)("Warp settings socket", (it) => {
  it.effect("requires terminal:operate, a configured panelwarp and an upgrade", () =>
    Effect.gen(function* () {
      const fake = yield* fakeStore(null);
      const settings = yield* makeSettings(fake.store);
      const upgrade = { headers: { upgrade: "websocket" } };
      const anonymous = yield* webHandler(
        settings,
        [],
        new EnvironmentAuth.ServerAuthMissingCredentialError({}),
      );
      expect((yield* anonymous("/api/warp/settings", upgrade)).status).toBe(401);
      const viewer = yield* webHandler(settings, [AuthOrchestrationOperateScope]);
      expect((yield* viewer("/api/warp/settings", upgrade)).status).toBe(403);
      const writer = yield* webHandler(settings, WRITER);
      expect((yield* writer("/api/warp/settings")).status).toBe(426);

      const unset = yield* webHandler(yield* makeSettings(fake.store, {}), WRITER);
      expect((yield* unset("/api/warp/settings", upgrade)).status).toBe(503);
      // The other Warp routes share the router
      expect((yield* writer("/api/warp/")).status).toBe(200);
      expect((yield* writer("/api/warp/layout/tab-aaaa")).status).toBe(200);
    }),
  );

  it.effect("sends the snapshot with the prefix, then saves and fans out changes", () =>
    Effect.gen(function* () {
      const fake = yield* fakeStore({ FontSize: '"14"', CustomKeybindings: '"x: y"' });
      const url = yield* serve(yield* makeSettings(fake.store));
      const sender = yield* openPage(url);
      const other = yield* openPage(url);
      const snapshot = {
        type: "snapshot",
        entries: { "warp:FontSize": '"14"', "warp:CustomKeybindings": '"x: y"' },
        canWrite: true,
      };
      expect(yield* sender.next).toEqual(snapshot);
      expect(yield* other.next).toEqual(snapshot);

      sender.send({ type: "save", changes: { "warp:FontSize": '"16"', "warp:Old": null } });
      const saved = yield* Queue.take(fake.saves);
      expect(saved.changes).toEqual({ FontSize: '"16"', Old: null });
      expect(yield* other.next).toEqual({
        type: "changes",
        changes: { "warp:FontSize": '"16"', "warp:Old": null },
      });

      expect(yield* sender.next).toEqual({ type: "saved" });

      // A disk edit reaches every page, and the sender's next message is that edit, not its save
      fake.emit({ FontSize: '"19"' });
      const edit = { type: "changes", changes: { "warp:FontSize": '"19"' } };
      expect(yield* sender.next).toEqual(edit);
      expect(yield* other.next).toEqual(edit);

      // Each socket saves under its own origin
      other.send({ type: "save", changes: { "warp:FontSize": '"20"' } });
      expect((yield* Queue.take(fake.saves)).origin).not.toBe(saved.origin);
    }),
  );

  it.effect("sends null while the folder holds nothing yet", () =>
    Effect.gen(function* () {
      const fake = yield* fakeStore(null);
      const page = yield* openPage(yield* serve(yield* makeSettings(fake.store)));
      expect(yield* page.next).toEqual({ type: "snapshot", entries: null, canWrite: true });
    }),
  );

  it.effect("delivers a change made while the snapshot loads after the snapshot", () =>
    Effect.gen(function* () {
      const fake = yield* fakeStore({});
      fake.onNextLoad(() => fake.emit({ FontSize: '"14"' }));
      const page = yield* openPage(yield* serve(yield* makeSettings(fake.store)));
      expect(yield* page.next).toEqual({ type: "snapshot", entries: {}, canWrite: true });
      expect(yield* page.next).toEqual({
        type: "changes",
        changes: { "warp:FontSize": '"14"' },
      });
    }),
  );

  it.effect("ignores keepalives, unknown types and binary frames", () =>
    Effect.gen(function* () {
      const fake = yield* fakeStore({});
      const page = yield* openPage(yield* serve(yield* makeSettings(fake.store)));
      yield* page.next;
      page.send({});
      page.send({ type: "ping", changes: "not an object" });
      page.socket.send("not json");
      page.socket.send(Uint8Array.of(1, 2, 3));
      page.send({ type: "save", changes: { "warp:FontSize": '"16"' } });
      expect((yield* Queue.take(fake.saves)).changes).toEqual({ FontSize: '"16"' });
      expect(yield* page.next).toEqual({ type: "saved" });
      expect(yield* Queue.size(fake.saves)).toBe(0);
      expect(page.socket.readyState).toBe(WebSocket.OPEN);
      // An ack for an ignored frame would have arrived before the save's own
      page.socket.close();
      yield* page.closed;
      expect(yield* page.pending).toBe(0);
    }),
  );

  it.effect("acknowledges each save once the store has it, in order", () =>
    Effect.gen(function* () {
      const fake = yield* fakeStore({});
      const page = yield* openPage(yield* serve(yield* makeSettings(fake.store)));
      yield* page.next;
      const release = fake.holdSaves();
      page.send({ type: "save", changes: { "warp:FontSize": '"16"' } });
      page.send({ type: "save", changes: { "warp:FontSize": '"17"' } });
      expect((yield* Queue.take(fake.saves)).changes).toEqual({ FontSize: '"16"' });
      // Sent while the store still holds the first save, so it arrives before any ack
      fake.emit({ Theme: '"dark"' });
      expect(yield* page.next).toEqual({ type: "changes", changes: { "warp:Theme": '"dark"' } });
      release();
      expect(yield* page.next).toEqual({ type: "saved" });
      expect((yield* Queue.take(fake.saves)).changes).toEqual({ FontSize: '"17"' });
      expect(yield* page.next).toEqual({ type: "saved" });
    }),
  );

  it.effect("closes with 1011 when the store rejects a save, with no ack for it", () =>
    Effect.gen(function* () {
      const fake = yield* fakeStore({});
      const page = yield* openPage(yield* serve(yield* makeSettings(fake.store)));
      yield* page.next;
      fake.failSaves(new Error("disk full"));
      page.send({ type: "save", changes: { "warp:FontSize": '"16"' } });
      expect((yield* Queue.take(fake.saves)).changes).toEqual({ FontSize: '"16"' });
      expect(yield* page.closed).toBe(1011);
      expect(yield* page.pending).toBe(0);
    }),
  );

  it.effect("answers 500 when the store's first load fails and opens a new store next time", () =>
    Effect.gen(function* () {
      const broken = yield* fakeStore(null, new Error("settings.toml: invalid TOML"));
      const healthy = yield* fakeStore({ FontSize: '"14"' });
      const stores = [broken.store, healthy.store];
      const settings = yield* makeSettings(() => stores.shift()!);
      const request = yield* webHandler(settings, WRITER);
      const response = yield* request("/api/warp/settings", { headers: { upgrade: "websocket" } });
      expect(response.status).toBe(500);
      yield* Queue.take(broken.unsubscribed);
      expect(broken.closes()).toBe(1);

      const connection = yield* settings.connect.pipe(Effect.scoped);
      expect(connection.snapshot).toEqual({ FontSize: '"14"' });
      expect(stores).toEqual([]);
    }),
  );

  it.effect("closes with 1008 on an invalid save and never stores it", () =>
    Effect.gen(function* () {
      const fake = yield* fakeStore({});
      const url = yield* serve(yield* makeSettings(fake.store));
      const tooManyKeys = Object.fromEntries(
        Array.from({ length: 1001 }, (_, index) => [`warp:Key${index}`, "1"]),
      );
      for (const message of [
        { type: "save", changes: { "t3code:x": "1" } },
        { type: "save", changes: { "warp:FontSize": '"16"', "t3code:x": "1" } },
        { type: "save", changes: { "warp:": "1" } },
        { type: "save", changes: { [`warp:${"k".repeat(257)}`]: "1" } },
        { type: "save", changes: { "warp:Font\nSize": "1" } },
        { type: "save", changes: { "warp:Font\u0085Size": "1" } },
        { type: "save", changes: { "warp:FontSize": 16 } },
        { type: "save", changes: { "warp:FontSize": "x".repeat(1024 * 1024 + 1) } },
        { type: "save", changes: tooManyKeys },
        { type: "save", changes: ["warp:FontSize"] },
        { type: "save", changes: [] },
        { type: "save", changes: null },
        { type: "save", changes: "warp:FontSize" },
        { type: "save" },
        {
          type: "save",
          changes: Object.fromEntries(
            Array.from({ length: 5 }, (_, index) => [`warp:Big${index}`, "x".repeat(1024 * 1024)]),
          ),
        },
      ]) {
        const page = yield* openPage(url);
        yield* page.next;
        page.send(message);
        expect(yield* page.closed).toBe(1008);
      }
      expect(yield* Queue.size(fake.saves)).toBe(0);

      const largest = yield* openPage(url);
      yield* largest.next;
      largest.send({
        type: "save",
        changes: {
          ...Object.fromEntries(
            Array.from({ length: 999 }, (_, index) => [`warp:Key${index}`, null]),
          ),
          [`warp:${"k".repeat(256)}`]: "x".repeat(1024 * 1024),
        },
      });
      const saved = yield* Effect.raceFirst(
        Queue.take(fake.saves),
        largest.closed.pipe(Effect.flatMap((code) => Effect.die(`closed with ${code}`))),
      );
      expect(Object.keys(saved.changes)).toHaveLength(1000);
    }),
  );

  it.effect("gives a session without settings:write the entries and drops its saves", () =>
    Effect.gen(function* () {
      const fake = yield* fakeStore({ FontSize: '"14"' });
      const url = yield* serve(yield* makeSettings(fake.store), [AuthTerminalOperateScope]);
      // A browser drops messages once it starts closing, and ws keeps every one until the close
      const socket = new NodeWS.WebSocket(url);
      const messages: Array<unknown> = [];
      const closed = Promise.withResolvers<void>();
      socket.on("message", (data) => {
        messages.push(JSON.parse(String(data)));
        if (messages.length > 1) return;
        socket.send(JSON.stringify({ type: "save", changes: { "warp:FontSize": '"16"' } }));
        socket.send(JSON.stringify({ type: "save", changes: { "t3code:x": "1" } }));
        socket.close();
      });
      socket.on("close", () => closed.resolve());
      yield* Effect.promise(() => closed.promise);
      expect(messages).toEqual([
        { type: "snapshot", entries: { "warp:FontSize": '"14"' }, canWrite: false },
      ]);
      // The connection unsubscribes only after reading every frame the page sent
      yield* Queue.take(fake.unsubscribed);
      expect(yield* Queue.size(fake.saves)).toBe(0);
    }),
  );

  it.effect("closes the socket when the session is revoked", () =>
    Effect.gen(function* () {
      const fake = yield* fakeStore({});
      const revoked = yield* Deferred.make<void>();
      const page = yield* openPage(
        yield* serve(yield* makeSettings(fake.store), WRITER, Deferred.await(revoked)),
      );
      yield* page.next;
      yield* Deferred.succeed(revoked, undefined);
      yield* page.closed;
      yield* Queue.take(fake.unsubscribed);
    }),
  );

  it.effect("saves a settings file for a session with terminal:operate and settings:write", () =>
    Effect.gen(function* () {
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const fake = yield* fakeStore({});
      const settings = yield* makeSettings(fake.store);
      const edit = {
        name: "settings.toml",
        path: `${stateDir}/warp/settings/settings.toml`,
        expected: "[a]\n",
        contents: "[b]\n",
      };
      const put = (body: unknown) => ({ method: "PUT", body: JSON.stringify(body) });
      const route = "/api/warp/settings/file";

      const anonymous = yield* webHandler(
        settings,
        [],
        new EnvironmentAuth.ServerAuthMissingCredentialError({}),
      );
      expect((yield* anonymous(route, put(edit))).status).toBe(401);
      const viewer = yield* webHandler(settings, [AuthSettingsWriteScope]);
      expect((yield* viewer(route, put(edit))).status).toBe(403);
      const reader = yield* webHandler(settings, [AuthTerminalOperateScope]);
      expect((yield* reader(route, put(edit))).status).toBe(403);
      const unset = yield* webHandler(yield* makeSettings(fake.store, {}), WRITER);
      expect((yield* unset(route, put(edit))).status).toBe(503);
      expect(fake.fileWrites).toEqual([]);

      const writer = yield* webHandler(settings, WRITER);
      for (const body of [
        { ...edit, name: "entries.json", path: `${stateDir}/warp/settings/entries.json` },
        { ...edit, contents: 1 },
        { name: edit.name, path: edit.path, contents: edit.contents },
        { ...edit, contents: "x".repeat(1024 * 1024 + 1) },
        "not an edit",
      ]) {
        expect((yield* writer(route, put(body))).status).toBe(400);
      }
      expect((yield* writer(route, { method: "PUT", body: "{" })).status).toBe(400);
      const tooLarge = yield* writer(route, {
        method: "PUT",
        body: "x".repeat(4 * 1024 * 1024 + 1),
      });
      expect(tooLarge.status).toBe(413);
      // The server writes only its own file, whatever path the client read
      for (const path of [
        "/tmp/settings.toml",
        `${stateDir}/warp/settings/keybindings.yaml`,
        `${stateDir}/warp/settings/../settings/settings.toml`,
      ]) {
        expect((yield* writer(route, put({ ...edit, path }))).status).toBe(404);
      }
      expect(fake.fileWrites).toEqual([]);

      expect((yield* writer(route, put(edit))).status).toBe(204);
      expect(fake.fileWrites).toEqual([
        { name: "settings.toml", text: "[b]\n", expected: "[a]\n" },
      ]);
      const keybindings = {
        ...edit,
        name: "keybindings.yaml",
        path: `${stateDir}/warp/settings/keybindings.yaml`,
      };
      expect((yield* writer(route, put(keybindings))).status).toBe(204);
      expect(fake.fileWrites.at(-1)?.name).toBe("keybindings.yaml");

      fake.answerFileWrites({ status: "conflict", current: "[c]\n" });
      const conflict = yield* writer(route, put(edit));
      expect(conflict.status).toBe(409);
      expect(yield* Effect.promise(() => conflict.json())).toEqual({ current: "[c]\n" });

      fake.answerFileWrites({ status: "invalid", message: "Invalid TOML at line 1" });
      const invalid = yield* writer(route, put(edit));
      expect(invalid.status).toBe(422);
      expect(yield* Effect.promise(() => invalid.json())).toEqual({
        message: "Invalid TOML at line 1",
      });
    }),
  );
});
