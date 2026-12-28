import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { FileRef } from "@t3tools/contracts/files";
import type { PreviewSessionSnapshot } from "@t3tools/contracts/preview";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import * as previewRuntime from "./browser/previewRuntime";
import { type ClosedViewEntry, useClosedViewStore } from "./closedViewStore";
import { __setClientSettingsForTests } from "./hooks/useSettings";
import { readThreadPreviewState, resetPreviewStateForTests } from "./previewStateStore";
import { planNextReopen, type ReopenOwnerState, reopenClosedView } from "./reopenClosedView";
import {
  selectThreadRightPanelState,
  showPanelOnPage,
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
  it.each([{ path: "src/app.ts", line: 18, folderTrail: undefined }])(
    "restores the captured file or folder tab at '$path'",
    async ({ path, line, folderTrail }) => {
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
        revealRequestId: expect.any(Number),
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
      const state = selectThreadRightPanelState(
        useRightPanelStore.getState().byThreadKey,
        threadRef,
      );
      expect(state.isOpen).toBe(true);
      expect(state.activeSurfaceId).toBe(expected.id);
      expect(state.surfaces).toEqual([expected]);
      expect(openPreview).not.toHaveBeenCalled();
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

  it("reopens an SSH tab with the label and machine ID its ended session is matched by", async () => {
    const view = {
      kind: "panel-tab",
      threadRef,
      surface: {
        kind: "file",
        id: "file:ssh-0000000000000001:/etc/hosts",
        ref: { host: "ssh-0000000000000001", path: "/etc/hosts" },
        revealLine: null,
        revealRequestId: 0,
        label: "ubuntu@gateway",
        machineId: "1117 64",
      },
    } as const;
    expect(await reopenClosedView(view, { openPreview: vi.fn() })).toBe(true);
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, threadRef).surfaces,
    ).toEqual([
      expect.objectContaining({
        id: view.surface.id,
        label: "ubuntu@gateway",
        machineId: "1117 64",
      }),
    ]);
  });

  it("leaves going to the reopened view's thread to its caller, also from a workflow run", async () => {
    let shown = 0;
    using _page = {
      [Symbol.dispose]: showPanelOnPage(threadRef, () => (shown += 1)),
    };
    const reopen = (view: Parameters<typeof reopenClosedView>[0]) =>
      reopenClosedView(view, {
        openPreview: vi.fn(async () => AsyncResult.success({ ...snapshot, tabId: "new-tab" })),
      });
    await reopen({ kind: "panel-tab", threadRef, surface: { id: "diff", kind: "diff" } });
    await reopen({ kind: "browser", threadRef, snapshot });
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, threadRef).surfaces,
    ).toHaveLength(2);
    expect(shown).toBe(0);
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
    ["drops a tab that is already open", [{ ...known, panel: openDiff }, known], ["a"], "b"],
  ] as const)("%s", (_name, owners, dropped, restored) => {
    const plan = planNextReopen(
      entries.slice(0, owners.length),
      (e) => owners[entries.indexOf(e)]!,
    );
    expect(plan.drop.map((e) => e.id)).toEqual(dropped);
    expect(plan.restore?.id ?? null).toBe(restored);
  });
});
