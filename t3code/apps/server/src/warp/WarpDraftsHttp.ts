import { AuthTerminalOperateScope } from "@t3tools/contracts/auth";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";

import { authenticateMediaRequest } from "../auth/http.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { requestUrl } from "../requestUrl.ts";
import * as WarpBlocks from "./WarpBlocks.ts";
import * as WarpHost from "./WarpHost.ts";

const DRAFTS_ROUTE_PREFIX = "/api/warp/drafts/";
// Read still encoded, so the id is one path segment
const CLOSE_PATH = /^\/api\/warp\/drafts\/([^/]+)\/close$/;
const MAX_BODY_BYTES = 1024;
// The daemon answers within about 5 s, as for archive and delete
const CLOSE_TIMEOUT = "10 seconds";

const decodeThreadId = Schema.decodeUnknownOption(ThreadId);
const decodeBody = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ page: Schema.String.check(Schema.isPattern(/^[a-z0-9_-]{8,64}$/)) }),
  ),
);

// POST /api/warp/drafts/<thread id>/close with {page}: a draft discarded in that browser tab. A
// thread T3 knows, like a draft that was sent, is left to archive and delete. 5xx tells the page
// to try again later
const closeHandler = Effect.gen(function* () {
  yield* authenticateMediaRequest(AuthTerminalOperateScope);
  const request = yield* HttpServerRequest.HttpServerRequest;
  const url = requestUrl(request);
  const rawThreadId = Option.isSome(url) ? CLOSE_PATH.exec(url.value.pathname)?.[1] : undefined;
  const threadId = Option.flatMap(Option.fromNullishOr(rawThreadId), (segment) => {
    // The router doesn't decode past a `;`, so a malformed escape there reaches this
    try {
      return decodeThreadId(decodeURIComponent(segment));
    } catch {
      return Option.none();
    }
  });
  const body = yield* request.text.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(MAX_BODY_BYTES)),
    Effect.option,
  );
  const page = Option.flatMap(body, decodeBody);
  if (Option.isNone(threadId) || Option.isNone(page)) {
    return HttpServerResponse.text("Bad Request", { status: 400 });
  }

  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const warp = yield* WarpHost.WarpHost;
  const blocks = yield* WarpBlocks.WarpBlocks;
  return yield* Effect.gen(function* () {
    const isKnown = yield* projections
      .getThread(threadId.value)
      .pipe(
        Effect.as(true),
        Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.succeed(false) }),
      );
    if (isKnown) return HttpServerResponse.empty({ status: 204 });
    const closed = yield* warp
      .closeThread(threadId.value, page.value.page)
      .pipe(Effect.timeout(CLOSE_TIMEOUT));
    // The shells are gone, and a retry would find none to remove blocks for
    yield* blocks
      .remove(closed)
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not remove a draft's Warp blocks", { closed, cause }),
        ),
      );
    return HttpServerResponse.empty({ status: 204 });
  }).pipe(
    Effect.catch((error) =>
      Effect.logWarning("Could not close a draft's Warp shells", {
        threadId: threadId.value,
        error,
      }).pipe(Effect.as(HttpServerResponse.text("Service Unavailable", { status: 503 }))),
    ),
  );
});

export const layer = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const warp = yield* WarpHost.WarpHost;
    const blocks = yield* WarpBlocks.WarpBlocks;
    yield* router.add(
      "POST",
      `${DRAFTS_ROUTE_PREFIX}*`,
      closeHandler.pipe(
        Effect.provideService(ProjectionStore.ProjectionStoreV2, projections),
        Effect.provideService(WarpHost.WarpHost, warp),
        Effect.provideService(WarpBlocks.WarpBlocks, blocks),
      ),
    );
  }),
);
