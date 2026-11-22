import {
  DEFAULT_CLIENT_SETTINGS,
  type FileRef,
  type PreviewSessionSnapshot,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import * as previewRuntime from "./browser/previewRuntime";
import { type ClosedViewEntry, useClosedViewStore } from "./closedViewStore";
import { __setClientSettingsForTests } from "./hooks/useSettings";
import { readThreadPreviewState, resetPreviewStateForTests } from "./previewStateStore";
import { planNextReopen, type ReopenOwnerState, reopenClosedView } from "./reopenClosedView";
import {
  hostRightPanel,
  selectThreadRightPanelState,
  type ThreadRightPanelState,
  useRightPanelStore,
} from "./rightPanelStore";

const threadRef = {
  environmentId: "local" as ScopedThreadRef["environmentId"],
  threadId: "thread-1" as ScopedThreadRef["threadId"],
};
const snapshot: PreviewSessionSnapshot = {
  threadId: threadRef.threadId,
  tabId: "old-tab",
  navStatus: { _tag: "Success", url: "https://example.com", title: "Example" },
  canGoBack: false,
  canGoForward: false,
  viewport: { _tag: "freeform", width: 1200, height: 800 },
  profileId: "work",
  zoomFactor: 1.5,
  colorScheme: "dark",
  updatedAt: "2026-09-22T12:00:00.000Z",
};

beforeEach(() => {
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  resetPreviewStateForTests();
  useClosedViewStore.setState({ entries: [] });
  useRightPanelStore.setState({ byThreadKey: {}, userActionRevisionByThreadKey: {} });
  useRightPanelStore.getState().reconcileFileSurfaces(threadRef, null);
});

const ROOT = "/repo";
const local = (path: string): FileRef => ({
  host: "local",
  path: path === "" ? ROOT : `${ROOT}/${path}`,
});
const fileId = (path: string) => `file:local:${local(path).path}`;

describe("reopenClosedView", () => {
  it.each([
    { path: "src/app.ts", line: 18, folderTrail: undefined },
    { path: "apps", line: null, folderTrail: "apps/web/src" },
    { path: "", line: null, folderTrail: "apps/web/src" },
  ])("restores the captured file or folder tab at '$path'", async ({ path, line, folderTrail }) => {
    const panels = useRightPanelStore.getState();
    if (folderTrail === undefined) {
      panels.openFileRef(threadRef, local(path), line === null ? undefined : { line });
    } else {
      panels.openFileRef(threadRef, local(folderTrail), { isFolder: true });
      panels.navigateFile(threadRef, fileId(folderTrail), local(path), {
        isFolder: true,
        folderTrail: local(folderTrail).path,
      });
    }
    const expected = {
      kind: "file",
      id: fileId(path),
      ref: local(path),
      ...(folderTrail === undefined ? {} : { isFolder: true }),
      revealLine: line,
      revealRequestId: 1,
      ...(folderTrail === undefined ? {} : { folderTrail: local(folderTrail).path }),
    };
    const before = selectThreadRightPanelState(
      useRightPanelStore.getState().byThreadKey,
      threadRef,
    );
    expect(before.surfaces).toEqual([expected]);
    panels.closeSurface(threadRef, expected.id);
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, threadRef).surfaces,
    ).toEqual([]);
    const entries = useClosedViewStore.getState().entries;
    expect(entries).toEqual([
      { id: expect.any(String), kind: "panel-tab", threadRef, surface: expected },
    ]);
    const openPreview = vi.fn();
    const reopened = await reopenClosedView(entries[0]!, { openPreview });
    expect(reopened).toBe(true);
    const state = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, threadRef);
    expect(state.isOpen).toBe(true);
    expect(state.activeSurfaceId).toBe(expected.id);
    expect(state.surfaces).toEqual([expected]);
    expect(openPreview).not.toHaveBeenCalled();
  });

  it.each([
    { hosted: false, folderTrail: "packages/contracts/src" },
    { hosted: false, folderTrail: undefined },
    { hosted: true, folderTrail: "packages/contracts/src" },
    { hosted: true, folderTrail: undefined },
  ])(
    "preserves an open root tab with trail $folderTrail (hosted: $hosted)",
    async ({ hosted, folderTrail }) => {
      const panels = useRightPanelStore.getState();
      panels.openFileRef(threadRef, local("apps/web/src"), { isFolder: true });
      panels.navigateFile(threadRef, fileId("apps/web/src"), local(""), {
        isFolder: true,
        folderTrail: local("apps/web/src").path,
      });
      panels.closeSurface(threadRef, fileId(""));
      const entry = useClosedViewStore.getState().entries[0]!;
      const hostRef = hosted
        ? { ...threadRef, threadId: "host" as ScopedThreadRef["threadId"] }
        : threadRef;
      const unhost = hosted ? hostRightPanel(threadRef, hostRef) : undefined;
      try {
        if (folderTrail === undefined) {
          panels.openFileRef(threadRef, local(""), { isFolder: true });
        } else {
          panels.openFileRef(threadRef, local(folderTrail), { isFolder: true });
          panels.navigateFile(threadRef, fileId(folderTrail), local(""), {
            isFolder: true,
            folderTrail: local(folderTrail).path,
          });
        }
        panels.close(threadRef);
        const before = selectThreadRightPanelState(
          useRightPanelStore.getState().byThreadKey,
          hostRef,
        );
        expect(before.isOpen).toBe(false);
        const plan = planNextReopen([entry], () => ({
          environmentKnown: true,
          catalogReady: true,
          ownerExists: true,
          sideChatExists: true,
          shellLive: true,
          panel: before,
        }));
        expect(plan.restore).toBe(entry);
        const openPreview = vi.fn();
        expect(await reopenClosedView(plan.restore!, { openPreview })).toBe(true);
        const after = selectThreadRightPanelState(
          useRightPanelStore.getState().byThreadKey,
          hostRef,
        );
        expect(after.isOpen).toBe(true);
        expect(after.activeSurfaceId).toBe(fileId(""));
        expect(after.surfaces.map((surface) => surface.id)).toEqual([fileId("")]);
        const [root] = after.surfaces;
        expect(root?.kind === "file" ? root.folderTrail : null).toBe(
          folderTrail === undefined ? undefined : local(folderTrail).path,
        );
        expect(openPreview).not.toHaveBeenCalled();
      } finally {
        unhost?.();
      }
    },
  );

  it("reopens tabs saved with a relative path only once the thread's folder is known", async () => {
    const options = { openPreview: vi.fn() };
    const view = {
      kind: "panel-tab",
      threadRef,
      surface: {
        kind: "file",
        id: "file:local:src/app.ts",
        ref: { host: "local", path: "src/app.ts" },
        revealLine: null,
        revealRequestId: 0,
        folderTrail: "src/app.ts/x",
      },
    } as const;
    expect(await reopenClosedView(view, options)).toBe(false);
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, threadRef).surfaces,
    ).toEqual([]);

    useRightPanelStore.getState().reconcileFileSurfaces(threadRef, ROOT);
    expect(await reopenClosedView(view, options)).toBe(true);
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, threadRef).surfaces,
    ).toEqual([
      expect.objectContaining({ id: fileId("src/app.ts"), folderTrail: "/repo/src/app.ts/x" }),
    ]);
  });

  it("recreates a server browser tab with its saved URL, viewport, profile, zoom and appearance, then selects its new ID", async () => {
    using _runtime = vi.spyOn(previewRuntime, "previewRuntimeFor").mockReturnValue("server");
    const openPreview = vi.fn(async () => AsyncResult.success({ ...snapshot, tabId: "new-tab" }));
    const result = await reopenClosedView(
      { kind: "browser", threadRef, snapshot },
      { openPreview },
    );
    expect(result).toBe(true);
    expect(openPreview).toHaveBeenCalledWith({
      environmentId: threadRef.environmentId,
      input: {
        threadId: threadRef.threadId,
        url: "https://example.com",
        viewport: snapshot.viewport,
        profileId: "work",
        runtime: "server",
        zoomFactor: 1.5,
        colorScheme: "dark",
      },
    });
    expect(readThreadPreviewState(threadRef).snapshot?.tabId).toBe("new-tab");
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, threadRef)
        .activeSurfaceId,
    ).toBe("browser:new-tab");
  });

  it("leaves the panel unchanged when a browser resource fails to reopen", async () => {
    const result = await reopenClosedView(
      { kind: "browser", threadRef, snapshot },
      {
        openPreview: async () => AsyncResult.failure(Cause.fail(new Error("offline"))),
      },
    );
    expect(result).toBe(false);
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, threadRef).surfaces,
    ).toEqual([]);
  });
});

describe("planNextReopen", () => {
  const entries: ClosedViewEntry[] = [
    { id: "a", kind: "panel-tab", threadRef, surface: { kind: "diff", id: "diff" } },
    {
      id: "b",
      kind: "panel-tab",
      threadRef,
      surface: {
        kind: "file",
        id: "file:local:/repo",
        ref: { host: "local", path: "/repo" },
        isFolder: true,
        revealLine: null,
        revealRequestId: 1,
      },
    },
  ];
  const known: ReopenOwnerState = {
    environmentKnown: true,
    catalogReady: true,
    ownerExists: true,
    sideChatExists: true,
    shellLive: true,
    panel: { isOpen: false, activeSurfaceId: null, surfaces: [] },
  };
  const openDiff: ThreadRightPanelState = {
    isOpen: true,
    activeSurfaceId: "diff",
    surfaces: [{ kind: "diff", id: "diff" }],
  };

  it.each([
    ["restores the newest entry", [known, known], [], "a"],
    [
      "drops a removed environment once the catalog is ready",
      [{ ...known, environmentKnown: false }, known],
      ["a"],
      "b",
    ],
    [
      "waits for the catalog before dropping",
      [{ ...known, environmentKnown: false, catalogReady: false }, known],
      [],
      null,
    ],
    [
      "skips but keeps a thread deleted from a live shell",
      [{ ...known, ownerExists: false }, known],
      [],
      "b",
    ],
    [
      "skips but keeps a side chat deleted from a live shell",
      [{ ...known, sideChatExists: false }, known],
      [],
      "b",
    ],
    [
      "waits when a cached shell lacks the side chat",
      [{ ...known, sideChatExists: false, shellLive: false }, known],
      [],
      null,
    ],
    [
      "waits when a cached shell lacks the thread",
      [{ ...known, ownerExists: false, shellLive: false }, known],
      [],
      null,
    ],
    ["drops a tab that is already open", [{ ...known, panel: openDiff }, known], ["a"], "b"],
    [
      "restores a tab whose panel is hidden",
      [{ ...known, panel: { ...openDiff, isOpen: false } }],
      [],
      "a",
    ],
  ] as const)("%s", (_name, owners, dropped, restored) => {
    const plan = planNextReopen(
      entries.slice(0, owners.length),
      (e) => owners[entries.indexOf(e)]!,
    );
    expect(plan.drop.map((e) => e.id)).toEqual(dropped);
    expect(plan.restore?.id ?? null).toBe(restored);
  });
});
