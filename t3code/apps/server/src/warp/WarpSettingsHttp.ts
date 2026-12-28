import { AuthSettingsWriteScope, AuthTerminalOperateScope } from "@t3tools/contracts/auth";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as Socket from "effect/socket/Socket";

import { authenticateMediaRequest, failEnvironmentScopeRequired } from "../auth/http.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as WarpSettings from "./WarpSettings.ts";

const KEY_PREFIX = "warp:";
// Every browser writes these into its localStorage, so only Warp's own keys get through
const KEY_PATTERN = /^warp:\P{Cc}{1,256}$/u;
const MAX_KEYS = 1000;
const MAX_VALUE_LENGTH = 1024 * 1024;
const MAX_MESSAGE_BYTES = 4 * 1024 * 1024;
const INVALID_SAVE = 1008;
// The page requeues every batch it has no `saved` for, so a later ack never confirms this one
const SAVE_FAILED = 1011;

const withPrefix = (entries: WarpSettings.SettingsChanges) =>
  Object.fromEntries(Object.entries(entries).map(([key, value]) => [KEY_PREFIX + key, value]));

const snapshotMessage = (entries: WarpSettings.SettingsEntries | null, canWrite: boolean) =>
  JSON.stringify({ type: "snapshot", entries: entries && withPrefix(entries), canWrite });

const changesMessage = (changes: WarpSettings.SettingsChanges) =>
  JSON.stringify({ type: "changes", changes: withPrefix(changes) });

// The page keeps sent keys until this arrives, and resends them after a reconnect
const SAVED_MESSAGE = JSON.stringify({ type: "saved" });

/** A save's changes with the prefix stripped, "ignore" for anything that isn't a save */
const decodeMessage = (text: string): WarpSettings.SettingsChanges | "ignore" | "invalid" => {
  if (text.length > MAX_MESSAGE_BYTES) return "invalid";
  if (new TextEncoder().encode(text).byteLength > MAX_MESSAGE_BYTES) return "invalid";
  let message: unknown;
  try {
    message = JSON.parse(text);
  } catch {
    return "ignore";
  }
  if (typeof message !== "object" || message === null || !("type" in message)) return "ignore";
  if (message.type !== "save") return "ignore";
  const changes = "changes" in message ? message.changes : undefined;
  if (typeof changes !== "object" || changes === null || Array.isArray(changes)) return "invalid";
  const entries = Object.entries(changes);
  if (entries.length > MAX_KEYS) return "invalid";
  const isValid = entries.every(
    ([key, value]) =>
      KEY_PATTERN.test(key) &&
      (value === null || (typeof value === "string" && value.length <= MAX_VALUE_LENGTH)),
  );
  // fromEntries defines `__proto__` as a key instead of setting the prototype
  return isValid
    ? Object.fromEntries(entries.map(([key, value]) => [key.slice(KEY_PREFIX.length), value]))
    : "invalid";
};

const notConfigured = () =>
  Effect.succeed(HttpServerResponse.text("Warp is not configured", { status: 503 }));

// Request middleware owns tracing, including long-lived WebSocket sessions.
const settingsHandler = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (request.headers.upgrade?.toLowerCase() !== "websocket") {
    return HttpServerResponse.text("Upgrade Required", { status: 426 });
  }
  const session = yield* authenticateMediaRequest(AuthTerminalOperateScope);
  const canWrite = session.scopes.includes(AuthSettingsWriteScope);
  const settings = yield* WarpSettings.WarpSettings;
  const sessions = yield* SessionStore.SessionStore;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const connection = yield* settings.connect;
      const socket = yield* request.upgrade;
      const reader = yield* socket.reader;
      const writer = yield* socket.writer;
      yield* writer.write(snapshotMessage(connection.snapshot, canWrite));
      // Both loops run once per message for the socket's life; the request span covers them.
      const send = Effect.fnUntraced(function* () {
        while (true) {
          const changes = yield* Queue.take(connection.changes);
          yield* writer.write(changesMessage(changes));
        }
      });
      const receive = Effect.fnUntraced(function* () {
        while (true) {
          for (const frame of yield* reader.pull) {
            // A session without settings:write keeps its changes in its own browser
            if (!canWrite || typeof frame !== "string") continue;
            const changes = decodeMessage(frame);
            if (changes === "ignore") continue;
            if (changes === "invalid") {
              return yield* writer.write(new Socket.CloseEvent(INVALID_SAVE, "Invalid save"));
            }
            const isSaved = yield* connection.save(changes).pipe(
              Effect.as(true),
              Effect.catchTags({
                WarpSettingsStoreError: (error) =>
                  Effect.logWarning("Warp settings save failed", { cause: error.cause }).pipe(
                    Effect.as(false),
                  ),
              }),
            );
            if (!isSaved) {
              return yield* writer.write(new Socket.CloseEvent(SAVE_FAILED, "Save failed"));
            }
            yield* writer.write(SAVED_MESSAGE);
          }
        }
      });
      yield* Effect.raceFirst(
        Effect.raceFirst(send(), receive()),
        sessions
          .awaitInvalidation(session.sessionId, session.proofKeyThumbprint)
          .pipe(Effect.ignore),
      ).pipe(Effect.catchTags({ SocketError: () => Effect.void }));
      return HttpServerResponse.empty();
    }),
  ).pipe(
    Effect.catchTags({
      WarpNotConfiguredError: notConfigured,
      WarpSettingsStoreError: (error) =>
        Effect.logWarning("Warp settings store failed", { cause: error.cause }).pipe(
          Effect.as(HttpServerResponse.text("Warp settings are unavailable", { status: 500 })),
        ),
      // The browser left before its socket was accepted.
      SocketError: () => Effect.succeed(HttpServerResponse.empty()),
    }),
  );
});

// Two 1 MiB texts with room for JSON escaping
const MAX_FILE_BODY_BYTES = 4 * 1024 * 1024;
const RESPONSE_HEADERS = { "cache-control": "no-store", "x-content-type-options": "nosniff" };

const decodeFileEdit = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      name: Schema.Literals(WarpSettings.SETTINGS_FILE_NAMES),
      path: Schema.String,
      expected: Schema.String.check(Schema.isMaxLength(MAX_VALUE_LENGTH)),
      contents: Schema.String.check(Schema.isMaxLength(MAX_VALUE_LENGTH)),
    }),
  ),
);

/** Saves settings.toml or keybindings.yaml from T3's file editor */
const fileHandler = Effect.gen(function* () {
  const session = yield* authenticateMediaRequest(AuthTerminalOperateScope);
  if (!session.scopes.includes(AuthSettingsWriteScope)) {
    return yield* failEnvironmentScopeRequired(AuthSettingsWriteScope);
  }
  const request = yield* HttpServerRequest.HttpServerRequest;
  const body = yield* request.text.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(MAX_FILE_BODY_BYTES)),
    Effect.result,
  );
  if (body._tag === "Failure") {
    return body.failure.reason._tag === "RequestParseError" &&
      body.failure.reason.reason === "BodyTooLarge"
      ? HttpServerResponse.text("Request is larger than 4 MiB", { status: 413 })
      : HttpServerResponse.text("Bad Request", { status: 400 });
  }
  const edit = yield* decodeFileEdit(body.success).pipe(Effect.option);
  if (edit._tag === "None") return HttpServerResponse.text("Bad Request", { status: 400 });
  const written = yield* (yield* WarpSettings.WarpSettings).writeFile(edit.value);
  switch (written.status) {
    case "saved":
      return HttpServerResponse.empty({ status: 204 });
    case "conflict":
      return HttpServerResponse.jsonUnsafe(
        { current: written.current },
        { status: 409, headers: RESPONSE_HEADERS },
      );
    case "invalid":
      return HttpServerResponse.jsonUnsafe(
        { message: written.message },
        { status: 422, headers: RESPONSE_HEADERS },
      );
  }
}).pipe(
  Effect.catchTags({
    WarpNotConfiguredError: notConfigured,
    WarpSettingsFileNotFoundError: (error) =>
      Effect.succeed(HttpServerResponse.text(error.message, { status: 404 })),
    WarpSettingsStoreError: (error) =>
      Effect.logWarning("Warp settings file save failed", { cause: error.cause }).pipe(
        Effect.as(HttpServerResponse.text("Warp settings are unavailable", { status: 500 })),
      ),
  }),
);

export const layer = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const settings = yield* WarpSettings.WarpSettings;
    yield* router.add(
      "GET",
      "/api/warp/settings",
      Effect.provideService(settingsHandler, WarpSettings.WarpSettings, settings),
    );
    yield* router.add(
      "PUT",
      "/api/warp/settings/file",
      Effect.provideService(fileHandler, WarpSettings.WarpSettings, settings),
    );
  }),
);
