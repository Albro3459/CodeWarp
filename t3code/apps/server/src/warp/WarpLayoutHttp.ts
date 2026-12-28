import { AuthTerminalOperateScope } from "@t3tools/contracts/auth";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import type * as HttpServerError from "effect/http/HttpServerError";

import { authenticateMediaRequest } from "../auth/http.ts";
import { requestUrl } from "../requestUrl.ts";
import * as WarpBlocks from "./WarpBlocks.ts";
import * as WarpLayout from "./WarpLayout.ts";
import * as WarpHost from "./WarpHost.ts";

const LAYOUT_ROUTE_PREFIX = "/api/warp/layout/";
const MAX_LAYOUT_BYTES = 4 * 1024 * 1024;
const RESPONSE_HEADERS = { "cache-control": "no-store", "x-content-type-options": "nosniff" };

const badRequest = () => Effect.succeed(HttpServerResponse.text("Bad Request", { status: 400 }));

// Read still encoded, so an encoded slash or dot fails the tab id check. A path that URL parsing
// moved out of the prefix (`%2e%2e`) gets `/`, which the check refuses too.
const tabIdFromRequest = Effect.gen(function* () {
  const url = requestUrl(yield* HttpServerRequest.HttpServerRequest);
  return Option.isSome(url) && url.value.pathname.startsWith(LAYOUT_ROUTE_PREFIX)
    ? url.value.pathname.slice(LAYOUT_ROUTE_PREFIX.length)
    : "/";
});

// The router already gives `/api/warp/layout/` to the wildcard route, so the list shares it
const getHandler = Effect.gen(function* () {
  yield* authenticateMediaRequest(AuthTerminalOperateScope);
  const warpLayout = yield* WarpLayout.WarpLayout;
  const tabId = yield* tabIdFromRequest;
  if (tabId === "") {
    return HttpServerResponse.jsonUnsafe(yield* warpLayout.list, { headers: RESPONSE_HEADERS });
  }
  const layout = yield* warpLayout.get(tabId);
  return layout === undefined
    ? HttpServerResponse.text("Not Found", { status: 404, headers: RESPONSE_HEADERS })
    : HttpServerResponse.text(layout, {
        contentType: "application/json",
        headers: RESPONSE_HEADERS,
      });
}).pipe(Effect.catchTags({ WarpLayoutInvalidError: badRequest }));

const readBody = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  return yield* request.text.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(MAX_LAYOUT_BYTES)),
    Effect.result,
  );
});

const bodyError = (error: HttpServerError.HttpServerError) =>
  error.reason._tag === "RequestParseError" && error.reason.reason === "BodyTooLarge"
    ? HttpServerResponse.text("Layout is larger than 4 MiB", { status: 413 })
    : HttpServerResponse.text("Bad Request", { status: 400 });

const putHandler = Effect.gen(function* () {
  yield* authenticateMediaRequest(AuthTerminalOperateScope);
  const body = yield* readBody;
  if (body._tag === "Failure") return bodyError(body.failure);
  yield* (yield* WarpLayout.WarpLayout).put(yield* tabIdFromRequest, body.success);
  return HttpServerResponse.empty({ status: 204 });
}).pipe(Effect.catchTags({ WarpLayoutInvalidError: badRequest }));

const restoreHandler = Effect.gen(function* () {
  yield* authenticateMediaRequest(AuthTerminalOperateScope);
  const path = yield* tabIdFromRequest;
  if (!path.endsWith("/restore")) return yield* badRequest();
  const body = yield* readBody;
  if (body._tag === "Failure") return bodyError(body.failure);
  if (body.success !== "") return yield* badRequest();
  const restored = yield* (yield* WarpLayout.WarpLayout).restore(path.slice(0, -"/restore".length));
  if (restored === undefined)
    return HttpServerResponse.text("Not Found", { status: 404, headers: RESPONSE_HEADERS });
  yield* WarpHost.transferPanes(restored.transfers);
  // The restored panes start with their old panes' output, like an unloaded thread shown again
  yield* (yield* WarpBlocks.WarpBlocks)
    .copy(restored.transfers)
    .pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Could not copy the restored Warp panes' blocks", { cause }),
      ),
    );
  return HttpServerResponse.jsonUnsafe({ tabId: restored.tabId }, { headers: RESPONSE_HEADERS });
}).pipe(Effect.catchTags({ WarpLayoutInvalidError: badRequest }));

export const layer = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const layouts = yield* WarpLayout.WarpLayout;
    const host = yield* WarpHost.WarpHost;
    const blocks = yield* WarpBlocks.WarpBlocks;
    const provide = Effect.provideService(WarpLayout.WarpLayout, layouts);
    yield* router.add("GET", `${LAYOUT_ROUTE_PREFIX}*`, provide(getHandler));
    yield* router.add("PUT", `${LAYOUT_ROUTE_PREFIX}*`, provide(putHandler));
    yield* router.add(
      "POST",
      `${LAYOUT_ROUTE_PREFIX}*`,
      provide(restoreHandler).pipe(
        Effect.provideService(WarpHost.WarpHost, host),
        Effect.provideService(WarpBlocks.WarpBlocks, blocks),
      ),
    );
  }),
);
