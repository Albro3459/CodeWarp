import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  type EnvironmentId,
  INCOGNITO_BROWSER_PROFILE_ID,
  type PreviewSessionSnapshot,
  ThreadId,
} from "@t3tools/contracts";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import { type ClosedViewEntry, useClosedViewStore } from "./closedViewStore";

const refA = scopeThreadRef("env-1" as EnvironmentId, ThreadId.make("thread-A"));
const refB = scopeThreadRef("env-2" as EnvironmentId, ThreadId.make("thread-A"));
const diff = (threadRef: typeof refA) =>
  ({ kind: "panel-tab", threadRef, surface: { kind: "diff", id: "diff" } }) as const;

beforeEach(() => {
  useClosedViewStore.setState({ entries: [] });
});

const snapshot: PreviewSessionSnapshot = {
  threadId: refA.threadId,
  tabId: "private-tab",
  profileId: INCOGNITO_BROWSER_PROFILE_ID,
  navStatus: { _tag: "Success", url: "https://private.example", title: "Private page" },
  canGoBack: false,
  canGoForward: false,
  updatedAt: "2026-10-06T17:00:00.000Z",
};

describe("closedViewStore", () => {
  it.each([
    { id: "bad", kind: "browser", threadRef: refA, snapshot: {} },
    {
      id: "bad",
      kind: "browser",
      threadRef: refA,
      snapshot: { ...snapshot, profileId: "default", navStatus: null },
    },
    { id: "bad", kind: "panel-tab", surface: { kind: "diff", id: "diff" } },
    { id: "bad", kind: "panel-tab", threadRef: refA },
    { id: "bad", kind: "panel-tab", threadRef: {}, surface: { kind: "diff", id: "diff" } },
    { id: "bad", kind: "panel-tab", threadRef: refA, surface: {} },
    { id: "bad", kind: "panel-tab", threadRef: refA, surface: { kind: "file", id: "file:x" } },
    {
      id: "bad",
      kind: "panel-tab",
      threadRef: refA,
      surface: { kind: "device", id: "device:x", target: {} },
    },
    {
      id: "bad",
      kind: "panel-tab",
      threadRef: refA,
      surface: { kind: "pull-request", id: "pull-request:x", repository: "owner/repo", number: 1 },
    },
    {
      id: "bad",
      kind: "panel-tab",
      threadRef: refA,
      surface: { kind: "thread", id: "thread:x" },
    },
    {
      id: "bad",
      kind: "panel-tab",
      threadRef: refA,
      surface: { kind: "linked-thread", id: "linked-thread:x", viaEnvironmentId: "env-1" },
    },
  ])("discards incomplete saved views %j while retaining valid history", async (entry) => {
    const id = useClosedViewStore.getState().remember(diff(refA));
    const { storage, name } = useClosedViewStore.persist.getOptions();
    await storage!.setItem(name!, {
      state: { entries: [entry as ClosedViewEntry, ...useClosedViewStore.getState().entries] },
      version: 1,
    });
    await useClosedViewStore.persist.rehydrate();
    expect(useClosedViewStore.persist.hasHydrated()).toBe(true);
    expect(useClosedViewStore.getState().entries).toEqual([{ ...diff(refA), id }]);
    expect(() => useClosedViewStore.getState().remember(diff(refB))).not.toThrow();
  });

  it("keeps private tabs available in memory without saving their metadata", async () => {
    const store = useClosedViewStore.getState();
    const publicId = store.remember(diff(refA));
    const privateId = store.remember({ kind: "browser", threadRef: refA, snapshot });
    expect(useClosedViewStore.getState().entries.map((entry) => entry.id)).toEqual([
      privateId,
      publicId,
    ]);
    const { storage, name } = useClosedViewStore.persist.getOptions();
    const saved = JSON.stringify(await storage!.getItem(name!));
    expect(saved).not.toContain("private.example");
    expect(saved).not.toContain("Private page");
    await useClosedViewStore.persist.rehydrate();
    expect(useClosedViewStore.getState().entries.map((entry) => entry.id)).toEqual([publicId]);
  });

  it("removes private metadata and malformed entries from history saved by earlier versions", async () => {
    const store = useClosedViewStore.getState();
    const sideChatId = store.remember({
      kind: "panel-tab",
      threadRef: refA,
      // Saved before a side chat's tab became a `thread` surface.
      surface: { id: "side-chat:side", kind: "side-chat", threadId: "side" } as never,
    });
    const publicId = store.remember(diff(refA));
    const browserId = store.remember({
      kind: "browser",
      threadRef: refA,
      snapshot: {
        ...snapshot,
        tabId: "public-tab",
        profileId: "default",
        navStatus: { _tag: "Success", url: "https://public.example", title: "Public page" },
      },
    });
    store.remember({ kind: "browser", threadRef: refA, snapshot });
    const { storage, name } = useClosedViewStore.persist.getOptions();
    await storage!.setItem(name!, {
      state: {
        entries: [
          null,
          {},
          { kind: "browser" },
          { kind: "browser", snapshot: null },
          ...useClosedViewStore.getState().entries,
        ] as ClosedViewEntry[],
      },
      version: 0,
    });
    await useClosedViewStore.persist.rehydrate();
    expect(useClosedViewStore.persist.hasHydrated()).toBe(true);
    expect(useClosedViewStore.getState().entries.map((entry) => entry.id)).toEqual([
      browserId,
      publicId,
      sideChatId,
    ]);
    expect(useClosedViewStore.getState().entries.at(-1)).toMatchObject({
      surface: { id: "thread:side", kind: "thread", threadId: "side" },
    });
    const saved = JSON.stringify(await storage!.getItem(name!));
    expect(saved).not.toContain("private.example");
    expect(saved).not.toContain("Private page");
  });

  it("keeps file tabs saved before FileRef, relative until a thread's folder resolves them", async () => {
    const { storage, name } = useClosedViewStore.persist.getOptions();
    await storage!.setItem(name!, {
      state: {
        entries: [
          {
            id: "folder",
            kind: "panel-tab",
            threadRef: refA,
            surface: { id: "files", kind: "files", folderTrail: "apps/web" },
          },
          {
            id: "file",
            kind: "panel-tab",
            threadRef: refA,
            surface: {
              id: "file:src/app.ts",
              kind: "file",
              relativePath: "src/app.ts",
              revealLine: 4,
              revealRequestId: 2,
            },
          },
          {
            id: "host-file",
            kind: "panel-tab",
            threadRef: refA,
            surface: {
              id: "file:/tmp/notes.md",
              kind: "file",
              relativePath: "/tmp/notes.md",
              revealLine: null,
              revealRequestId: 1,
            },
          },
        ] as unknown as ClosedViewEntry[],
      },
      version: 2,
    });
    await useClosedViewStore.persist.rehydrate();
    expect(
      useClosedViewStore
        .getState()
        .entries.map((entry) => entry.kind === "panel-tab" && entry.surface),
    ).toEqual([
      {
        id: "file:local:",
        kind: "file",
        ref: { host: "local", path: "" },
        isFolder: true,
        revealLine: null,
        revealRequestId: 0,
        folderTrail: "apps/web",
      },
      {
        id: "file:local:src/app.ts",
        kind: "file",
        ref: { host: "local", path: "src/app.ts" },
        revealLine: 4,
        revealRequestId: 2,
      },
      {
        id: "file:local:/tmp/notes.md",
        kind: "file",
        ref: { host: "local", path: "/tmp/notes.md" },
        revealLine: null,
        revealRequestId: 1,
      },
    ]);
  });

  it("renames CodeWarp's version 3 side chat tabs and converts legacy file tabs", async () => {
    const { storage, name } = useClosedViewStore.persist.getOptions();
    await storage!.setItem(name!, {
      state: {
        entries: [
          {
            id: "side-chat",
            kind: "panel-tab",
            threadRef: refA,
            surface: { id: "side-chat:thread-B", kind: "side-chat", threadId: "thread-B" },
          },
          {
            id: "file",
            kind: "panel-tab",
            threadRef: refA,
            surface: { id: "file:src/app.ts", kind: "file", relativePath: "src/app.ts" },
          },
          {
            id: "folder",
            kind: "panel-tab",
            threadRef: refA,
            surface: { id: "files", kind: "files" },
          },
        ] as unknown as ClosedViewEntry[],
      },
      version: 3,
    });
    await useClosedViewStore.persist.rehydrate();
    expect(
      useClosedViewStore
        .getState()
        .entries.map((entry) => entry.kind === "panel-tab" && entry.surface),
    ).toEqual([
      { id: "thread:thread-B", kind: "thread", threadId: ThreadId.make("thread-B") },
      {
        id: "file:local:src/app.ts",
        kind: "file",
        ref: { host: "local", path: "src/app.ts" },
        revealLine: null,
        revealRequestId: 0,
      },
      {
        id: "file:local:",
        kind: "file",
        ref: { host: "local", path: "" },
        isFolder: true,
        revealLine: null,
        revealRequestId: 0,
      },
    ]);
  });
});
