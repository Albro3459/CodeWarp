import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { describe, expect, it } from "vite-plus/test";

import type { DraftThreadState } from "../../composerDraftStore";
import { resolveWarpThread } from "./warpOpenThread";

const LOCAL = EnvironmentId.make("environment-local");
const REMOTE = EnvironmentId.make("environment-remote");

describe("resolveWarpThread", () => {
  const threads = new Map([
    [`${LOCAL}:thread-open`, { archivedAt: null }],
    [`${LOCAL}:thread-archived`, { archivedAt: "2026-11-17T10:00:00.000Z" }],
    [`${REMOTE}:thread-remote`, { archivedAt: null }],
  ]);
  const draftSessions = {
    "draft-listed": { threadId: ThreadId.make("thread-draft"), environmentId: LOCAL },
    "draft-unlisted": { threadId: ThreadId.make("thread-unlisted"), environmentId: LOCAL },
    "draft-moved": { threadId: ThreadId.make("thread-moved"), environmentId: REMOTE },
  } as unknown as Record<string, DraftThreadState>;
  const resolve = (key: string, primaryEnvironmentId: EnvironmentId | null = LOCAL) =>
    resolveWarpThread({
      key,
      primaryEnvironmentId,
      readThread: (ref: ScopedThreadRef) =>
        threads.get(`${ref.environmentId}:${ref.threadId}`) ?? null,
      draftSessions,
      isListedDraft: (threadId) => threadId === "thread-draft" || threadId === "thread-moved",
    });

  it("opens this environment's threads and this page's listed drafts", () => {
    expect(resolve("thread-open")).toEqual({
      kind: "server",
      threadRef: { environmentId: LOCAL, threadId: "thread-open" },
    });
    expect(resolve("thread-draft")).toEqual({
      kind: "draft",
      threadRef: { environmentId: LOCAL, threadId: "thread-draft" },
      draftId: "draft-listed",
    });
  });

  it("ignores archived threads, other environments' threads and drafts, unlisted drafts and unknown keys", () => {
    expect(resolve("thread-archived")).toBeNull();
    expect(resolve("thread-remote")).toBeNull();
    // A listed draft whose environment changed since Warp showed it
    expect(resolve("thread-moved")).toBeNull();
    expect(resolve("thread-unlisted")).toBeNull();
    expect(resolve("thread-gone")).toBeNull();
    expect(resolve("thread-open", null)).toBeNull();
  });
});
