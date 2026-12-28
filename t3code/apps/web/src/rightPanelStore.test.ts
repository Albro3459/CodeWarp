import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { FileRef } from "@t3tools/contracts/files";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { useClosedViewStore } from "./closedViewStore";
import { createMemoryStorage } from "./lib/storage";
import { reopenClosedView } from "./reopenClosedView";
import {
  type FileTabMode,
  hostRightPanel,
  isPreviewFileSurface,
  migratePersistedRightPanelState,
  openPanelInPlace,
  pullRequestSurface,
  pullRequestSurfaceId,
  withPullRequestUrlHost,
  selectActiveRightPanel,
  selectActiveRightPanelSurface,
  selectThreadPanelOpen,
  selectThreadRightPanelState,
  showPanelOnPage,
  startPanelOpen,
  useRightPanelStore,
} from "./rightPanelStore";

const refA = scopeThreadRef("env-1" as EnvironmentId, ThreadId.make("thread-A"));
const refB = scopeThreadRef("env-1" as EnvironmentId, ThreadId.make("thread-B"));
const threadKey = scopedThreadKey;

const ROOT = "/repo";
/** A path in the thread's folder, "" for the folder itself */
const local = (path: string): FileRef => ({
  host: "local",
  path: path === "" ? ROOT : `${ROOT}/${path.replace(/\/$/, "")}`,
});
const fileId = (path: string) => `file:local:${local(path).path}`;
const openFile = (ref: ScopedThreadRef, path: string, line?: number, tabMode?: FileTabMode) =>
  useRightPanelStore.getState().openFileRef(ref, local(path === "." ? "" : path), {
    ...(line === undefined ? {} : { line }),
    ...(path === "." || path.endsWith("/") ? { isFolder: true } : {}),
    ...(tabMode === undefined ? {} : { tabMode }),
  });

beforeEach(() => {
  useClosedViewStore.setState({ entries: [] });
  useRightPanelStore.setState({
    byThreadKey: {},
    threadPanelVisibilityByThreadKey: {},
    terminalObservationsByThreadKey: {},
    userActionRevisionByThreadKey: {},
    closeRevisionByThreadKey: {},
  });
  for (const ref of [refA, refB]) useRightPanelStore.getState().reconcileFileSurfaces(ref, ROOT);
});

async function reloadRightPanelStore() {
  const { storage, name } = useRightPanelStore.persist.getOptions();
  const persisted = await storage!.getItem(name!);
  expect(persisted).not.toBeNull();
  useRightPanelStore.setState(useRightPanelStore.getInitialState());
  await storage!.setItem(name!, persisted!);
  await useRightPanelStore.persist.rehydrate();
  expect(useRightPanelStore.persist.hasHydrated()).toBe(true);
}

describe("rightPanelStore", () => {
  it.each(["upstream", "FileRef"])(
    "rehydrates version 15 %s tabs alongside issues",
    async (shape) => {
      useRightPanelStore.getState().openIssue(refB, {
        projectId: "project-a",
        tracker: "github",
        scope: "owner/repo",
        key: "42",
      });
      const issue = selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refB)!;
      const file =
        shape === "upstream"
          ? {
              id: "file:src/app.ts",
              kind: "file",
              relativePath: "src/app.ts",
              revealLine: 4,
              revealRequestId: 2,
            }
          : {
              id: fileId("src/app.ts"),
              kind: "file",
              ref: local("src/app.ts"),
              revealLine: 4,
              revealRequestId: 2,
            };
      const folder =
        shape === "upstream"
          ? { id: "files", kind: "files" }
          : {
              id: fileId(""),
              kind: "file",
              ref: local(""),
              isFolder: true,
              revealLine: null,
              revealRequestId: 0,
            };
      const { storage, name } = useRightPanelStore.persist.getOptions();
      await storage!.setItem(name!, {
        state: {
          byThreadKey: {
            [threadKey(refA)]: {
              isOpen: true,
              activeSurfaceId: file.id,
              surfaces: [folder, file, issue],
              ...(shape === "FileRef" ? { fileRoot: ROOT } : {}),
            },
          },
        },
        version: 15,
      });
      await useRightPanelStore.persist.rehydrate();
      useRightPanelStore.getState().reconcileFileSurfaces(refA, ROOT);
      const state = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);
      expect(state.surfaces).toEqual([
        {
          id: fileId(""),
          kind: "file",
          ref: local(""),
          isFolder: true,
          revealLine: null,
          revealRequestId: 0,
        },
        {
          id: fileId("src/app.ts"),
          kind: "file",
          ref: local("src/app.ts"),
          revealLine: 4,
          revealRequestId: 2,
        },
        issue,
      ]);
      expect(state.activeSurfaceId).toBe(fileId("src/app.ts"));
    },
  );

  it("rehydrates CodeWarp's version 16 side chat, folder and Warp tabs", async () => {
    const { storage, name } = useRightPanelStore.persist.getOptions();
    await storage!.setItem(name!, {
      state: {
        byThreadKey: {
          [threadKey(refA)]: {
            isOpen: true,
            activeSurfaceId: "side-chat:thread-B",
            surfaces: [
              { id: "files", kind: "files" },
              { id: "side-chat:thread-B", kind: "side-chat", threadId: "thread-B" },
              { id: "warp", kind: "warp" },
            ],
            fileRoot: ROOT,
          },
        },
      },
      version: 16,
    });
    await useRightPanelStore.persist.rehydrate();
    useRightPanelStore.getState().reconcileFileSurfaces(refA, ROOT);
    const state = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);
    expect(state.surfaces).toEqual([
      {
        id: fileId(""),
        kind: "file",
        ref: local(""),
        isFolder: true,
        revealLine: null,
        revealRequestId: 0,
      },
      { id: "thread:thread-B", kind: "thread", threadId: ThreadId.make("thread-B") },
      { id: "warp", kind: "warp" },
    ]);
    expect(state.activeSurfaceId).toBe("thread:thread-B");
  });

  it("opens a hosted side chat's panel actions in its parent's panel until unhosted", () => {
    const unhost = hostRightPanel(refB, refA);
    openFile(refB, "src/app.ts");
    expect(selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA)?.id).toBe(
      fileId("src/app.ts"),
    );
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refB).surfaces,
    ).toEqual([]);
    unhost();
    openFile(refB, "src/app.ts");
    expect(selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refB)?.id).toBe(
      fileId("src/app.ts"),
    );
  });

  it("shows a thread's page for what the user opens in its unseen panel, and only for that", () => {
    const store = useRightPanelStore.getState();
    const activeId = () =>
      selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA)?.id;
    const startedOnThreadPage = startPanelOpen();
    let shown = 0;
    const stop = showPanelOnPage(refA, () => {
      // The page reads the panel as it navigates, so the open is stored by now.
      expect(activeId()).toBeDefined();
      shown += 1;
    });

    store.openThread(refA, ThreadId.make("subagent"));
    expect(shown).toBe(1);
    // Asking for the tab that is already active still has to show it.
    store.openThread(refA, ThreadId.make("subagent"));
    expect(shown).toBe(2);
    startPanelOpen()(() => openFile(refA, "src/late.ts"));
    expect(shown).toBe(3);

    openFile(refB, "src/other-thread.ts");
    store.closeSurface(refA, fileId("src/late.ts"));
    openPanelInPlace(() => openFile(refA, "src/reopened.ts"));
    startedOnThreadPage(() => openFile(refA, "src/slow.ts"));
    expect(activeId()).toBe(fileId("src/slow.ts"));
    expect(shown).toBe(3);

    stop();
    openFile(refA, "src/after.ts");
    expect(shown).toBe(3);
  });

  it("keeps the panels another browser tab saved, closed or removed after this tab loaded", async () => {
    const localStorage = createMemoryStorage();
    vi.stubGlobal("window", { localStorage });
    const openTab = async () => {
      vi.resetModules();
      return (await import("./rightPanelStore")).useRightPanelStore;
    };
    const refC = scopeThreadRef("env-1" as EnvironmentId, ThreadId.make("thread-C"));
    const saved = async () =>
      Object.fromEntries(
        Object.entries((await openTab()).getState().byThreadKey).map(([key, thread]) => [
          key.slice("env-1:".length),
          thread.surfaces.map((surface) => surface.id),
        ]),
      );
    try {
      (await openTab()).getState().openFileRef(refC, local("src/shared.ts"));
      const first = await openTab();
      const second = await openTab();

      first.getState().openFileRef(refA, local("src/a.ts"));
      first.getState().closeSurface(refC, fileId("src/shared.ts"));
      second.getState().open(refB, "subagents");
      expect(await saved()).toEqual({
        "thread-A": [fileId("src/a.ts")],
        "thread-B": ["subagents"],
      });

      // Both tabs on one thread: the last change wins.
      second.getState().open(refC, "diff");
      expect((await saved())["thread-C"]).toEqual([fileId("src/shared.ts"), "diff"]);

      using _failedRead = vi.spyOn(localStorage, "getItem").mockImplementationOnce(() => {
        throw new Error("Storage temporarily unavailable");
      });
      second.getState().open(refB, "diff");
      expect((await saved())["thread-B"]).toEqual(["subagents"]);

      // Only the first tab ever held thread A's panel.
      second.getState().removeThread(refA);
      first.getState().open(refC, "subagents");
      const after = await saved();
      expect(after).not.toHaveProperty("thread-A");
      expect(after["thread-B"]).toEqual(["subagents", "diff"]);
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("records single and bulk tab closes, newest first", () => {
    const store = useRightPanelStore.getState();
    const pr = pullRequestSurface({
      projectId: "project-a",
      repository: "pingdotgg/t3code",
      number: 42,
    });
    openFile(refA, "src/app.ts");
    store.open(refA, "device");
    store.openPullRequest(refA, pr);
    store.open(refA, "diff");
    store.closeSurface(refA, pr.id);
    store.closeSurfacesToRight(refA, "device");
    store.closeOtherSurfaces(refA, fileId("src/app.ts"));
    expect(
      useClosedViewStore
        .getState()
        .entries.map((entry) => (entry.kind === "panel-tab" ? entry.surface.id : null)),
    ).toEqual(["device", "diff", pr.id]);
  });

  it("keeps one Warp tab per thread through reload, close and reopen", async () => {
    const store = useRightPanelStore.getState();
    store.open(refA, "warp");
    openFile(refA, ".");
    store.open(refA, "warp");
    await reloadRightPanelStore();
    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      isOpen: true,
      activeSurfaceId: "warp",
      fileRoot: ROOT,
      surfaces: [
        { id: "warp", kind: "warp" },
        {
          id: fileId(""),
          kind: "file",
          ref: local(""),
          isFolder: true,
          revealLine: null,
          revealRequestId: expect.any(Number),
        },
      ],
    });

    store.closeSurface(refA, "warp");
    await useClosedViewStore.persist.rehydrate();
    const [closed] = useClosedViewStore.getState().entries;
    expect(closed).toMatchObject({ kind: "panel-tab", surface: { id: "warp", kind: "warp" } });
    await reopenClosedView(closed!, {
      openPreview: () => {
        throw new Error("A Warp tab must not create a browser session");
      },
    });
    expect(selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, refA)).toBe("warp");
  });

  it("does not save an incidental folder tab replacement when opening an existing file", () => {
    openFile(refA, "src/app.ts");
    openFile(refA, ".");
    openFile(refA, "src/app.ts");

    expect(useClosedViewStore.getState().entries).toEqual([]);
  });

  it("gives each host/device its own tab and preserves renamed tabs", () => {
    const store = useRightPanelStore.getState();
    const android = {
      hostId: "nucbox",
      deviceId: "emulator-5580",
      name: "Pixel",
      platform: "android",
    } as const;
    const ios = { hostId: "macmini", deviceId: "ios-1", name: "iPhone", platform: "ios" } as const;
    store.open(refA, "device");
    store.openDevice(refA, android);
    store.open(refA, "device");
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA).surfaces,
    ).toHaveLength(2);
    store.openDevice(refA, ios);
    let state = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);
    expect(state.surfaces.map((surface) => surface.id)).toEqual([
      "device:nucbox:emulator-5580",
      "device:macmini:ios-1",
    ]);
    store.renameDevice(refA, "device:nucbox:emulator-5580", "Android test", "Device");
    store.openDevice(refA, android);
    state = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);
    expect(state.surfaces).toHaveLength(2);
    expect(state.surfaces[0]).toMatchObject({ title: "Android test", target: android });
    expect(state.activeSurfaceId).toBe("device:nucbox:emulator-5580");
    store.closeSurface(refA, state.activeSurfaceId!);
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA).surfaces,
    ).toEqual([expect.objectContaining({ target: ios })]);
  });

  it.each(["one"])("keeps device tabs dismissed across reload after closing %s", (mode) => {
    const store = useRightPanelStore.getState();
    const target = {
      hostId: "nucbox",
      deviceId: "emulator-5580",
      name: "Pixel",
      platform: "android",
    } as const;
    openFile(refA, ".");
    store.openDevice(refA, target);
    if (mode === "one") store.closeSurface(refA, "device:nucbox:emulator-5580");
    if (mode === "all") store.closeAllSurfaces(refA);
    if (mode === "others") store.closeOtherSurfaces(refA, fileId(""));
    if (mode === "right") store.closeSurfacesToRight(refA, fileId(""));
    const persisted = JSON.parse(
      JSON.stringify({ byThreadKey: useRightPanelStore.getState().byThreadKey }),
    );
    useRightPanelStore.setState(migratePersistedRightPanelState(persisted));
    store.openDevice(refA, target, true);
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA).surfaces.some(
        (surface) => surface.kind === "device",
      ),
    ).toBe(false);
    store.openDevice(refA, target);
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA).surfaces.some(
        (surface) => surface.kind === "device",
      ),
    ).toBe(true);
  });

  it("closes a stopped device's tabs in that environment without dismissing them", () => {
    const store = useRightPanelStore.getState();
    const target = {
      hostId: "nucbox",
      deviceId: "emulator-5580",
      name: "Pixel",
      platform: "android",
    } as const;
    const otherEnv = scopeThreadRef("env-2" as EnvironmentId, ThreadId.make("thread-A"));
    for (const ref of [refA, refB, otherEnv]) store.openDevice(ref, target);
    store.closeStoppedDevice("env-1", target);
    const deviceIds = (ref: typeof refA) =>
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ref).surfaces.map(
        (surface) => surface.id,
      );
    expect([deviceIds(refA), deviceIds(refB), deviceIds(otherEnv)]).toEqual([
      [],
      [],
      ["device:nucbox:emulator-5580"],
    ]);
    store.openDevice(refA, target, true);
    expect(deviceIds(refA)).toEqual(["device:nucbox:emulator-5580"]);
  });

  const completedDiff = { kind: "diff", turnId: RunId.make("turn-1") } as const;
  const linkedPullRequest = pullRequestSurface({
    projectId: "project-a",
    repository: "pingdotgg/t3code",
    number: 42,
  });

  it.each([
    { order: "diff-first", surface: linkedPullRequest },
    { order: "pull-request-first", surface: linkedPullRequest },
  ])(
    "prioritizes $surface.kind over browser and diff with $order delivery",
    ({ order, surface }) => {
      const store = useRightPanelStore.getState();
      store.openBrowser(refA, "existing-browser");
      const revision = store.getUserActionRevision(refA);
      const requests = order === "diff-first" ? [completedDiff, surface] : [surface, completedDiff];
      for (const surface of requests) store.openProactive(refA, surface, revision);
      store.reconcileBrowserSurfaces(refA, ["existing-browser", "agent-browser"]);

      expect(
        selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA),
      ).toEqual(surface);

      store.open(refA, "diff");
      expect(selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, refA)).toBe("diff");
    },
  );

  it.each([
    { choice: "file", choose: () => openFile(refA, "src/app.ts") },
    { choice: "hide", choose: () => useRightPanelStore.getState().close(refA) },
  ])("keeps a later $choice choice when automatic requests arrive", ({ choose }) => {
    const store = useRightPanelStore.getState();
    store.open(refA, "diff");
    const revision = store.getUserActionRevision(refA);
    choose();
    const chosen = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);

    expect(store.openProactive(refA, completedDiff, revision)).toBe(false);
    expect(store.openProactive(refA, linkedPullRequest, revision)).toBe(false);
    expect(
      store.openProactive(refA, { id: "pull-requests", kind: "pull-requests" }, revision),
    ).toBe(false);
    const { isOpen, activeSurfaceId, surfaces } = selectThreadRightPanelState(
      useRightPanelStore.getState().byThreadKey,
      refA,
    );
    expect({ isOpen, activeSurfaceId, surfaces }).toEqual({
      isOpen: chosen.isOpen,
      activeSurfaceId: chosen.activeSurfaceId,
      surfaces: chosen.surfaces,
    });
  });

  it.each([
    { name: "Linked items", surface: { id: "pull-requests", kind: "pull-requests" } as const },
    { name: "linked pull request", surface: linkedPullRequest },
  ])(
    "keeps a closed proactive $name tab closed when the thread is revisited",
    async ({ surface }) => {
      const store = useRightPanelStore.getState();
      expect(store.openProactive(refA, surface, store.getUserActionRevision(refA))).toBe(true);

      store.closeSurface(refA, surface.id);
      await reloadRightPanelStore();
      expect(store.openProactive(refA, surface, store.getUserActionRevision(refA))).toBe(false);
      expect(selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, refA)).toBeNull();
    },
  );

  it("offers each completed diff once across dismissal, panel changes, and reload", async () => {
    const store = useRightPanelStore.getState();
    expect(store.openProactive(refA, completedDiff, store.getUserActionRevision(refA))).toBe(true);
    expect(selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, refA)).toBe("diff");

    store.close(refA);
    await reloadRightPanelStore();
    expect(store.openProactive(refA, completedDiff, store.getUserActionRevision(refA))).toBe(false);
    expect(selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, refA)).toBeNull();

    openFile(refA, ".");
    openFile(refA, "src/app.ts");
    await reloadRightPanelStore();
    expect(store.openProactive(refA, completedDiff, store.getUserActionRevision(refA))).toBe(false);
    expect(selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, refA)).toBe("file");

    store.closeAllSurfaces(refA);
    await reloadRightPanelStore();
    expect(store.openProactive(refA, completedDiff, store.getUserActionRevision(refA))).toBe(false);
    expect(selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, refA)).toBeNull();

    const otherEnvironment = scopeThreadRef("env-2" as EnvironmentId, refA.threadId);
    for (const ref of [refB, otherEnvironment]) {
      expect(store.openProactive(ref, completedDiff, store.getUserActionRevision(ref))).toBe(true);
      expect(selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, ref)).toBe("diff");
    }

    const nextTurn = { ...completedDiff, turnId: RunId.make("turn-2") };
    expect(store.openProactive(refA, nextTurn, store.getUserActionRevision(refA))).toBe(true);
    expect(selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, refA)).toBe("diff");

    const completedWhileOpen = { ...completedDiff, turnId: RunId.make("turn-3") };
    const existingDiff = selectActiveRightPanelSurface(
      useRightPanelStore.getState().byThreadKey,
      refA,
    );
    expect(store.openProactive(refA, completedWhileOpen, store.getUserActionRevision(refA))).toBe(
      false,
    );
    expect(selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA)).toEqual(
      existingDiff,
    );
    store.closeSurface(refA, "diff");
    await reloadRightPanelStore();
    expect(store.openProactive(refA, completedWhileOpen, store.getUserActionRevision(refA))).toBe(
      false,
    );
    expect(selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, refA)).toBeNull();

    // A later storage migration must preserve the dismissal, just like an ordinary reload.
    const { storage, name, version } = useRightPanelStore.persist.getOptions();
    const persisted = await storage!.getItem(name!);
    await storage!.setItem(name!, { ...persisted!, version: version! - 1 });
    await reloadRightPanelStore();
    expect(store.openProactive(refA, completedWhileOpen, store.getUserActionRevision(refA))).toBe(
      false,
    );
    expect(selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, refA)).toBeNull();

    expect(
      store.openProactive(
        refA,
        { ...completedDiff, turnId: RunId.make("turn-4") },
        store.getUserActionRevision(refA),
      ),
    ).toBe(true);
    expect(selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, refA)).toBe("diff");
    store.closeSurface(refA, "diff");
    store.open(refA, "diff");
    expect(selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, refA)).toBe("diff");
  });

  it("does not treat resource reconciliation as a manual choice", () => {
    const store = useRightPanelStore.getState();
    openFile(refA, "src/app.ts");
    const revision = store.getUserActionRevision(refA);
    store.reconcileBrowserSurfaces(refA, ["agent-browser"]);
    store.reconcileFileSurfaces(refA, ROOT);

    expect(store.openProactive(refA, completedDiff, revision)).toBe(true);
    expect(selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, refA)).toBe("diff");
  });

  it("opens subagents proactively once per key, preserves dismissal across reload, and allows proactive diff after settle", async () => {
    const store = useRightPanelStore.getState();
    const activePanel = () =>
      selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, refA);
    const rev = () => store.getUserActionRevision(refA);
    const initialRevision = rev();

    expect(store.openProactive(refA, { kind: "subagents", key: "c1" }, initialRevision)).toBe(true);
    expect(activePanel()).toBe("subagents");
    expect(store.openProactive(refA, completedDiff, initialRevision)).toBe(true);
    expect(activePanel()).toBe("diff");
    store.open(refA, "subagents");
    expect(
      store.openProactive(refA, { kind: "diff", turnId: RunId.make("turn-2") }, initialRevision),
    ).toBe(false);
    expect(activePanel()).toBe("subagents");

    store.closeSurface(refA, "diff");
    store.closeSurface(refA, "subagents");
    await reloadRightPanelStore();
    expect(store.openProactive(refA, { kind: "subagents", key: "c1" }, rev())).toBe(false);
    expect(activePanel()).toBeNull();
    expect(store.openProactive(refA, { kind: "subagents", key: "c1,c2" }, rev())).toBe(true);
    expect(activePanel()).toBe("subagents");

    store.close(refA);
    expect(store.openProactive(refA, { kind: "subagents", key: "c1,c2" }, rev())).toBe(false);
    expect(store.openProactive(refA, { kind: "subagents", key: "c1,c2,c3" }, rev())).toBe(true);
    expect(activePanel()).toBe("subagents");

    store.closeSurface(refA, "subagents");
    expect(store.openProactive(refA, { kind: "subagents", key: "c1,c2" }, rev())).toBe(false);
    expect(activePanel()).toBeNull();
    // A follow-up joins its child's entry, which was offered under its spawn record id.
    expect(
      store.openProactive(refA, { kind: "subagents", key: "c1|c4|thread:k1,c2,c3" }, rev()),
    ).toBe(false);
    // Its child stays seen once the spawn record drops out of the loaded window.
    expect(store.openProactive(refA, { kind: "subagents", key: "c4|thread:k1" }, rev())).toBe(
      false,
    );
    expect(activePanel()).toBeNull();
  });

  it("closes an open thread details popover when opening a thread tab while the panel is open", () => {
    const store = useRightPanelStore.getState();
    const popoverOpen = () =>
      selectThreadPanelOpen(
        useRightPanelStore.getState().threadPanelVisibilityByThreadKey,
        refA,
        "popover",
      );
    store.open(refA, "subagents");
    store.setThreadPanelOpen(refA, "popover", true);
    expect(popoverOpen()).toBe(true);
    store.openThread(refA, ThreadId.make("child-1"));
    expect(popoverOpen()).toBe(false);
    expect(selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA)?.id).toBe(
      "thread:child-1",
    );
  });

  it("keeps saved linked threads it can show and drops surfaces it cannot", () => {
    const linked = {
      id: "linked-thread:stale-id",
      kind: "linked-thread",
      viaEnvironmentId: "env-1",
      environmentId: "env-b",
      threadId: "there",
      label: "fs-17",
    };
    const migrated = migratePersistedRightPanelState({
      byThreadKey: {
        "env-1:thread-A": {
          isOpen: true,
          activeSurfaceId: "linked-thread:stale-id",
          surfaces: [
            linked,
            { ...linked, id: "linked-thread:no-thread", threadId: undefined },
            { id: "hologram:1", kind: "hologram" },
            null,
            { id: "diff", kind: "diff" },
          ],
        },
      },
    });
    expect(selectThreadRightPanelState(migrated.byThreadKey, refA)).toEqual({
      isOpen: true,
      // The saved id no longer names a surface, so the first one left is shown.
      activeSurfaceId: "linked-thread:env-1:env-b:there",
      surfaces: [
        {
          id: "linked-thread:env-1:env-b:there",
          kind: "linked-thread",
          viaEnvironmentId: "env-1",
          environmentId: "env-b",
          threadId: "there",
          label: "fs-17",
          title: null,
        },
        { id: "diff", kind: "diff" },
      ],
    });
  });

  it("opens a side chat or subagent once per thread, and never the panel's own thread", () => {
    const store = useRightPanelStore.getState();
    const child = ThreadId.make("child");
    store.openThread(refA, child);
    store.open(refA, "diff");
    store.openThread(refA, child);
    store.openThread(refA, refA.threadId);
    const panel = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);
    expect(panel.surfaces.map((surface) => surface.id)).toEqual(["thread:child", "diff"]);
    expect(panel.activeSurfaceId).toBe("thread:child");
  });

  // regression: #56014 a starting subagent switched an active side chat to the Subagents tab
  it("keeps an active side chat in front when subagents are offered proactively", () => {
    const store = useRightPanelStore.getState();
    store.openThread(refA, ThreadId.make("side"));
    const revisionAtTurnStart = store.getUserActionRevision(refA);
    store.openProactive(refA, { kind: "subagents", key: "c1" }, revisionAtTurnStart);
    expect(selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA)?.id).toBe(
      "thread:side",
    );
  });

  it("adds the subagents tab behind an active side chat, and in front of one that shows no composer", () => {
    const store = useRightPanelStore.getState();
    store.openThread(refA, ThreadId.make("side"));
    const revision = store.getUserActionRevision(refA);
    expect(store.openProactive(refA, { kind: "subagents", key: "c1" }, revision)).toBe(true);
    const behind = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);
    expect(behind.surfaces.map((surface) => surface.id)).toEqual(["thread:side", "subagents"]);
    expect(behind.activeSurfaceId).toBe("thread:side");

    store.closeSurface(refA, "subagents");
    store.openProactive(
      refA,
      { kind: "subagents", key: "c1,c2", activeThreadYields: true },
      store.getUserActionRevision(refA),
    );
    expect(selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA)?.id).toBe(
      "subagents",
    );
  });

  // regression: a Source PR in a GitHub checkout opened as a GitHub PR "not found"
  it("takes a host-less pull request's host from its URL", () => {
    const sourcePullRequest = {
      projectId: "project-a",
      repository: "pingdotgg/t3code",
      number: 49038,
      url: "https://source.tanstack.com/@pingdotgg/t3code/pull/49038",
    };
    const hosted = pullRequestSurface({ ...sourcePullRequest, host: "source.tanstack.com" });
    expect(withPullRequestUrlHost(sourcePullRequest)).toEqual({
      ...sourcePullRequest,
      host: "source.tanstack.com",
    });
    expect(withPullRequestUrlHost({ ...sourcePullRequest, host: "github.com" }).host).toBe(
      "github.com",
    );

    const hostless = { ...sourcePullRequest, id: pullRequestSurfaceId(sourcePullRequest) };
    const migrated = migratePersistedRightPanelState({
      byThreadKey: {
        "env-1:thread-A": {
          isOpen: true,
          activeSurfaceId: hostless.id,
          surfaces: [{ ...hostless, kind: "pull-request" }],
        },
      },
    });
    const panel = selectThreadRightPanelState(migrated.byThreadKey, refA);
    expect(panel.surfaces).toEqual([hosted]);
    expect(panel.activeSurfaceId).toBe(hosted.id);

    // Saved beside the hosted tab of the same PR, the two become one, keeping the active tab.
    const both = migratePersistedRightPanelState({
      byThreadKey: {
        "env-1:thread-A": {
          isOpen: true,
          activeSurfaceId: hostless.id,
          surfaces: [
            { ...hosted, detailTab: "summary" },
            { ...hostless, kind: "pull-request", detailTab: "code" },
          ],
        },
      },
    });
    const merged = selectThreadRightPanelState(both.byThreadKey, refA);
    expect(merged.surfaces).toEqual([{ ...hosted, detailTab: "code" }]);
    expect(merged.activeSurfaceId).toBe(hosted.id);
  });

  it("keeps side chat tabs saved before they became thread surfaces", () => {
    const migrated = migratePersistedRightPanelState({
      byThreadKey: {
        "env-1:thread-A": {
          isOpen: true,
          activeSurfaceId: "side-chat:side",
          surfaces: [
            { id: "diff", kind: "diff" },
            { id: "side-chat:side", kind: "side-chat", threadId: "side" },
            { id: "side-chat:gone", kind: "side-chat" },
            { id: "thread:stale", kind: "thread", threadId: "sub" },
          ],
        },
      },
    });
    expect(selectThreadRightPanelState(migrated.byThreadKey, refA)).toEqual({
      isOpen: true,
      activeSurfaceId: "thread:side",
      surfaces: [
        { id: "diff", kind: "diff" },
        { id: "thread:side", kind: "thread", threadId: "side" },
        { id: "thread:sub", kind: "thread", threadId: "sub" },
      ],
    });
  });

  it("opens the thread's folder as a tab that a file opened elsewhere replaces", () => {
    const store = useRightPanelStore.getState();
    openFile(refA, "README.md");
    openFile(refA, ".");
    openFile(refA, ".");
    const state = () =>
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);
    expect(state().activeSurfaceId).toBe(fileId(""));
    expect(state().surfaces.map((surface) => surface.id)).toEqual([
      fileId("README.md"),
      fileId(""),
    ]);
    expect(state().surfaces[1]).toMatchObject({ ref: local(""), isFolder: true });

    openFile(refA, "src/index.ts");
    expect(state().surfaces.map((surface) => surface.id)).toEqual([
      fileId("README.md"),
      fileId("src/index.ts"),
    ]);
    store.closeSurface(refA, fileId("src/index.ts"));
    expect(state().activeSurfaceId).toBe(fileId("README.md"));
  });

  it("walks a folder tab up and back down in one tab", () => {
    const store = useRightPanelStore.getState();
    const state = () =>
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);
    openFile(refA, "README.md");
    openFile(refA, "apps/web/src");

    store.navigateFile(refA, fileId("apps/web/src"), local("apps"), {
      isFolder: true,
      folderTrail: local("apps/web/src").path,
    });
    expect(state().activeSurfaceId).toBe(fileId("apps"));
    expect(state().surfaces).toEqual([
      expect.objectContaining({ id: fileId("README.md") }),
      expect.objectContaining({
        id: fileId("apps"),
        ref: local("apps"),
        isFolder: true,
        folderTrail: "/repo/apps/web/src",
      }),
    ]);

    // Up past the workspace to the filesystem root
    store.navigateFile(
      refA,
      fileId("apps"),
      { host: "local", path: "/" },
      {
        isFolder: true,
        folderTrail: "/repo/apps/web/src",
      },
    );
    expect(state().surfaces[1]).toMatchObject({
      id: "file:local:/",
      ref: { host: "local", path: "/" },
      folderTrail: "/repo/apps/web/src",
    });

    store.navigateFile(refA, "file:local:/", local("apps/web/src"), {
      isFolder: true,
      folderTrail: "/repo/apps/web/src",
    });
    expect(state().activeSurfaceId).toBe(fileId("apps/web/src"));
    expect(state().surfaces[1]).toEqual({
      id: fileId("apps/web/src"),
      kind: "file",
      ref: local("apps/web/src"),
      isFolder: true,
      revealLine: null,
      revealRequestId: 1,
    });
  });

  it("keeps an SSH tab's stored label when a link to the same host claims another", () => {
    const store = useRightPanelStore.getState();
    const ref = { host: "ssh-0000000000000003", path: "/srv/app.conf" } as const;
    store.openFileRef(refA, ref, { label: "ubuntu@staging" });
    store.openFileRef(refA, ref, { label: "root@prod" });
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA).surfaces.at(-1),
    ).toMatchObject({ ref, label: "ubuntu@staging" });
  });

  it("keeps a live session's label and machine ID on its tabs in every thread, replacing old ones", () => {
    const store = useRightPanelStore.getState();
    const ref = { host: "ssh-0000000000000001", path: "/etc/hosts" } as const;
    const other = { host: "ssh-0000000000000002", path: "/etc/hosts" } as const;
    const refC = scopeThreadRef("env-2" as EnvironmentId, ThreadId.make("thread-C"));
    const host = { id: ref.host, label: "ubuntu@test-host", home: "/home/ubuntu" };
    store.openFileRef(refA, ref);
    store.openFileRef(refA, other);
    store.openFileRef(refB, ref);
    store.openFileRef(refC, ref);
    const tabs = () =>
      [refA, refB, refC].flatMap((thread) =>
        selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, thread).surfaces.map(
          (tab) => (tab.kind === "file" ? [tab.ref?.host, tab.label, tab.machineId] : null),
        ),
      );

    store.setFileHost("env-1", { ...host, machineId: "1117 64" });
    expect(tabs()).toEqual([
      [ref.host, "ubuntu@test-host", "1117 64"],
      [other.host, undefined, undefined],
      [ref.host, "ubuntu@test-host", "1117 64"],
      [ref.host, undefined, undefined],
    ]);
    store.setFileHost("env-1", host);
    expect(tabs().map((tab) => tab?.[2])).toEqual([undefined, undefined, undefined, undefined]);
  });

  it("keeps an SSH tab's label and machine up its host and takes the new label on another host", () => {
    const store = useRightPanelStore.getState();
    const state = () =>
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);
    const ended = { host: "ssh-0000000000000001", path: "/etc/nginx" } as const;
    store.openFileRef(refA, ended, { isFolder: true, label: "ubuntu@test-host" });
    store.setFileHost("env-1", {
      id: ended.host,
      label: "ubuntu@test-host",
      home: "/home/ubuntu",
      machineId: "1117 64",
    });

    store.navigateFile(
      refA,
      "file:ssh-0000000000000001:/etc/nginx",
      { ...ended, path: "/etc" },
      {
        isFolder: true,
      },
    );
    expect(state().surfaces.at(-1)).toMatchObject({
      id: "file:ssh-0000000000000001:/etc",
      label: "ubuntu@test-host",
      machineId: "1117 64",
    });

    const live = { host: "ssh-0000000000000002", path: "/etc" } as const;
    store.navigateFile(refA, "file:ssh-0000000000000001:/etc", live, {
      isFolder: true,
      label: "ubuntu@test-host",
    });
    expect(state().surfaces.at(-1)).toMatchObject({ ref: live, label: "ubuntu@test-host" });
    // The live session's own machine ID arrives once its tab shows it
    expect(state().surfaces.at(-1)).not.toHaveProperty("machineId");
    store.navigateFile(
      refA,
      "file:ssh-0000000000000002:/etc",
      { host: "local", path: "/etc" },
      {
        isFolder: true,
      },
    );
    expect(state().surfaces.at(-1)).toEqual({
      id: "file:local:/etc",
      kind: "file",
      ref: { host: "local", path: "/etc" },
      isFolder: true,
      revealLine: null,
      revealRequestId: 1,
    });
  });

  it("switches to a tab that already shows the folder instead of replacing it", () => {
    const store = useRightPanelStore.getState();
    openFile(refA, "apps/");
    openFile(refA, "apps/web/src", 12);

    store.navigateFile(refA, fileId("apps/web/src"), local("apps"), {
      isFolder: true,
      folderTrail: "/repo/apps/web/src",
    });
    const state = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);
    expect(state.activeSurfaceId).toBe(fileId("apps"));
    expect(state.surfaces.map((surface) => surface.id)).toEqual([fileId("apps")]);
  });

  it("keeps a file's tab when walking up from it, and comes back to it", () => {
    const store = useRightPanelStore.getState();
    const state = () =>
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);
    openFile(refA, "src/app.ts", 40);
    const appFile = {
      id: fileId("src/app.ts"),
      kind: "file",
      ref: local("src/app.ts"),
      revealLine: 40,
      revealRequestId: expect.any(Number),
    };

    store.navigateFile(refA, fileId("src/app.ts"), local("src"), {
      isFolder: true,
      folderTrail: "/repo/src/app.ts",
      keepSource: true,
    });
    expect(state().activeSurfaceId).toBe(fileId("src"));
    expect(state().surfaces).toEqual([
      appFile,
      expect.objectContaining({ id: fileId("src"), folderTrail: "/repo/src/app.ts" }),
    ]);

    store.navigateFile(refA, fileId("src"), local("src/app.ts"), {
      isFolder: false,
      folderTrail: "/repo/src/app.ts",
    });
    expect(state().activeSurfaceId).toBe(fileId("src/app.ts"));
    expect(state().surfaces).toEqual([appFile]);
  });

  it("drops a folder tab's claim where it is, without showing the tab or the panel", () => {
    const store = useRightPanelStore.getState();
    const state = () =>
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);
    openFile(refA, "src/app.ts");
    store.navigateFile(refA, fileId("src/app.ts"), local("src"), {
      isFolder: true,
      folderTrail: "/repo/src/app.ts",
      keepSource: true,
    });
    // The user moves on while Retry asks the host what the path is
    store.activateSurface(refA, fileId("src/app.ts"));
    store.close(refA);

    store.dropFileSurfaceFolder(refA, fileId("src"));
    expect(state()).toMatchObject({ isOpen: false, activeSurfaceId: fileId("src/app.ts") });
    expect(state().surfaces[1]).toEqual({
      id: fileId("src"),
      kind: "file",
      ref: local("src"),
      revealLine: null,
      revealRequestId: 1,
    });

    // A tab that closed, or isn't a folder tab, stays as it is
    const before = state();
    store.dropFileSurfaceFolder(refA, "file:local:/gone");
    store.dropFileSurfaceFolder(refA, fileId("src/app.ts"));
    expect(state()).toBe(before);
  });

  // regression: #15045 breadcrumb navigation from a closed tab must not resurrect it
  it("ignores navigation from a tab that was closed", () => {
    const store = useRightPanelStore.getState();
    openFile(refA, "apps/");
    const before = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);
    store.navigateFile(refA, "file:local:/gone", local(""), {
      isFolder: true,
      folderTrail: "/gone",
    });
    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA)).toBe(
      before,
    );
  });

  it.each([
    ["generated\\", "generated"],
    ["notes/meeting ", "notes/meeting"],
    [" notes/meeting", "notes/meeting"],
  ])("keeps %j and %j in separate file tabs", (firstPath, secondPath) => {
    openFile(refA, firstPath);
    openFile(refA, secondPath);

    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA).surfaces,
    ).toMatchObject([
      { id: fileId(firstPath), ref: local(firstPath) },
      { id: fileId(secondPath), ref: local(secondPath) },
    ]);
  });

  it("keeps attachment and file ids disjoint", () => {
    openFile(refA, "attachment:shared-id");
    useRightPanelStore.getState().openAttachment(refA, {
      type: "file",
      id: "shared-id",
      name: "report.pdf",
      mimeType: "application/pdf",
      sizeBytes: 42,
    });

    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA).surfaces.map(
        (surface) => surface.id,
      ),
    ).toEqual([fileId("attachment:shared-id"), "attachment:shared-id"]);
  });

  it("reuses a file preview while preserving files opened permanently", () => {
    const store = useRightPanelStore.getState();
    const state = () =>
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);
    openFile(refA, ".");
    openFile(refA, "src/index.ts", undefined, "preview");
    openFile(refA, "README.md", undefined, "preview");
    expect(state().surfaces.map((surface) => surface.id)).toEqual([fileId("README.md")]);

    openFile(refA, "README.md");
    openFile(refA, "src/app.ts", undefined, "preview");
    openFile(refA, "README.md", undefined, "preview");
    openFile(refA, "package.json", undefined, "preview");
    expect(state().surfaces.map((surface) => surface.id)).toEqual([
      fileId("README.md"),
      fileId("package.json"),
    ]);
    expect(state().activeSurfaceId).toBe(fileId("package.json"));
    store.keepFile(refA, fileId("package.json"));
    expect(
      state().surfaces.find((surface) => surface.id === fileId("package.json")),
    ).not.toHaveProperty("tabMode");
    openFile(refA, "src/other.ts", undefined, "preview");
    expect(state().surfaces.map((surface) => surface.id)).toEqual([
      fileId("README.md"),
      fileId("package.json"),
      fileId("src/other.ts"),
    ]);
    expect(useClosedViewStore.getState().entries).toEqual([]);
  });

  it("never opens a folder as a preview, so a file preview beside it stays", () => {
    const state = () =>
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);
    openFile(refA, "src/app.ts", undefined, "preview");
    openFile(refA, "src/", undefined, "preview");
    expect(state().surfaces).toEqual([
      expect.objectContaining({ id: fileId("src/app.ts"), tabMode: "preview" }),
      expect.not.objectContaining({ tabMode: "preview" }),
    ]);
    openFile(refA, "README.md", undefined, "preview");
    expect(state().surfaces.map((surface) => surface.id)).toEqual([
      fileId("README.md"),
      fileId("src"),
    ]);
  });

  it("keeps hosted file previews", () => {
    const store = useRightPanelStore.getState();
    const unhost = hostRightPanel(refB, refA);
    try {
      openFile(refB, "src/hosted.ts", undefined, "preview");
      const preview = selectActiveRightPanelSurface(
        useRightPanelStore.getState().byThreadKey,
        refA,
      );
      expect(preview).toBeDefined();
      expect(isPreviewFileSurface(preview!)).toBe(true);

      store.keepFile(refB, fileId("src/hosted.ts"));
      const kept = selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA);
      expect(kept).toBeDefined();
      expect(kept).not.toHaveProperty("tabMode");
      expect(isPreviewFileSurface(kept!)).toBe(false);
    } finally {
      unhost();
    }
  });

  it("validates persisted file tabMode values and caps preview tabs to one per thread", () => {
    const saved = (path: string, revealRequestId: number, extra: object) => ({
      id: fileId(path),
      kind: "file",
      ref: local(path),
      revealLine: null,
      revealRequestId,
      ...extra,
    });
    const migrated = migratePersistedRightPanelState({
      byThreadKey: {
        "env-1:thread-A": {
          isOpen: true,
          activeSurfaceId: fileId("src/second.ts"),
          surfaces: [
            {
              id: "attachment:att-1",
              kind: "file",
              revealLine: null,
              revealRequestId: 0,
              tabMode: "preview",
              attachment: {
                type: "file",
                id: "att-1",
                name: "README.md",
                mimeType: "text/markdown",
                sizeBytes: 12,
              },
            },
            saved("src", 0, { isFolder: true, tabMode: "preview" }),
            saved("src/kept.ts", 1, { tabMode: "kept" }),
            saved("src/invalid.ts", 2, { tabMode: "bogus" }),
            saved("src/first.ts", 3, { tabMode: "preview" }),
            saved("src/second.ts", 4, { tabMode: "preview" }),
          ],
        },
      },
    });
    const surfaces = migrated.byThreadKey["env-1:thread-A"]?.surfaces ?? [];
    expect(surfaces.filter(isPreviewFileSurface).map((surface) => surface.id)).toEqual([
      fileId("src/second.ts"),
    ]);
    for (const surface of surfaces) {
      if (surface.id === fileId("src/second.ts")) {
        expect(surface).toMatchObject({ tabMode: "preview" });
      } else {
        expect(surface).not.toHaveProperty("tabMode");
      }
    }
  });

  it("keeps a workspace file preview when an attachment shares its name", () => {
    const store = useRightPanelStore.getState();
    const state = () =>
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);
    store.openAttachment(refA, {
      type: "file",
      id: "att-readme",
      name: "README.md",
      mimeType: "text/markdown",
      sizeBytes: 12,
    });
    openFile(refA, "README.md", undefined, "preview");
    store.keepFile(refA, fileId("README.md"));
    openFile(refA, "src/other.ts", undefined, "preview");
    expect(state().surfaces.map((surface) => surface.id)).toEqual([
      "attachment:att-readme",
      fileId("README.md"),
      fileId("src/other.ts"),
    ]);
  });

  it("updates line reveal requests when reopening a file surface", () => {
    openFile(refA, "src/index.ts", 42);
    const requestId = () => {
      const surface = selectActiveRightPanelSurface(
        useRightPanelStore.getState().byThreadKey,
        refA,
      );
      if (surface?.kind !== "file") return expect.unreachable();
      return surface.revealRequestId;
    };
    const first = requestId();
    openFile(refA, "src/index.ts", 87);
    expect(requestId()).toBeGreaterThan(first);
    const indexFile = { id: fileId("src/index.ts"), kind: "file", ref: local("src/index.ts") };

    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      isOpen: true,
      activeSurfaceId: fileId("src/index.ts"),
      fileRoot: ROOT,
      surfaces: [{ ...indexFile, revealLine: 87, revealRequestId: expect.any(Number) }],
    });

    openFile(refA, "src/index.ts");

    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      isOpen: true,
      activeSurfaceId: fileId("src/index.ts"),
      fileRoot: ROOT,
      surfaces: [{ ...indexFile, revealLine: null, revealRequestId: expect.any(Number) }],
    });
  });

  it("moves local tabs and folder trails under the thread's folder when it moves", () => {
    const store = useRightPanelStore.getState();
    const state = () =>
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);
    openFile(refA, "src/index.ts");
    store.openFileRef(refA, { host: "local", path: "/etc/hosts" });
    openFile(refA, "apps/web");
    store.navigateFile(refA, fileId("apps/web"), local("apps"), {
      isFolder: true,
      folderTrail: "/repo/apps/web",
    });

    store.reconcileFileSurfaces(refA, "/worktrees/feature");
    expect(state().fileRoot).toBe("/worktrees/feature");
    expect(state().activeSurfaceId).toBe("file:local:/worktrees/feature/apps");
    expect(state().surfaces).toEqual([
      expect.objectContaining({
        id: "file:local:/worktrees/feature/src/index.ts",
        ref: { host: "local", path: "/worktrees/feature/src/index.ts" },
      }),
      expect.objectContaining({ id: "file:local:/etc/hosts" }),
      expect.objectContaining({
        id: "file:local:/worktrees/feature/apps",
        folderTrail: "/worktrees/feature/apps/web",
      }),
    ]);

    // The same folder again changes nothing
    const before = state();
    store.reconcileFileSurfaces(refA, "/worktrees/feature");
    expect(state()).toBe(before);
  });

  it("keeps the moved tab active when it lands on a tab already open", () => {
    const store = useRightPanelStore.getState();
    store.reconcileFileSurfaces(refA, "/repo/worktrees/feature");
    store.openFileRef(refA, { host: "local", path: "/repo/x.ts" });
    store.openFileRef(refA, { host: "local", path: "/repo/worktrees/feature/x.ts" });

    store.reconcileFileSurfaces(refA, ROOT);
    const state = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);
    expect(state.surfaces.map((surface) => surface.id)).toEqual(["file:local:/repo/x.ts"]);
    expect(state.activeSurfaceId).toBe("file:local:/repo/x.ts");
  });

  it("leaves a tab in place when its draft couldn't move with it", () => {
    const store = useRightPanelStore.getState();
    store.reconcileFileSurfaces(refA, "/repo/worktrees/feature");
    store.openFileRef(refA, { host: "local", path: "/repo/x.ts" });
    store.openFileRef(refA, { host: "local", path: "/repo/worktrees/feature/x.ts" });
    store.openFileRef(refA, { host: "local", path: "/repo/worktrees/feature/y.ts" });
    store.activateSurface(refA, "file:local:/repo/worktrees/feature/x.ts");

    store.reconcileFileSurfaces(refA, ROOT, new Set(["file:local:/repo/worktrees/feature/x.ts"]));
    const state = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);
    expect(state.surfaces.map((surface) => surface.id)).toEqual([
      "file:local:/repo/x.ts",
      "file:local:/repo/worktrees/feature/x.ts",
      "file:local:/repo/y.ts",
    ]);
    expect(state.activeSurfaceId).toBe("file:local:/repo/worktrees/feature/x.ts");
  });

  it("keeps file tabs and attachments when the thread has no folder", () => {
    const attachment = {
      type: "file" as const,
      id: "thread-A-attachment-pdf",
      name: "report.pdf",
      mimeType: "application/pdf",
      sizeBytes: 42,
    };
    const store = useRightPanelStore.getState();
    openFile(refA, "README.md");
    store.openAttachment(refA, attachment);

    store.reconcileFileSurfaces(refA, null);

    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA).surfaces.map(
        (surface) => surface.id,
      ),
    ).toEqual([fileId("README.md"), "attachment:thread-A-attachment-pdf"]);
  });

  it("resolves saved relative file tabs once the thread's folder is known", () => {
    const migrated = migratePersistedRightPanelState({
      byThreadKey: {
        [threadKey(refA)]: {
          isOpen: true,
          activeSurfaceId: fileId("src/app.ts"),
          surfaces: [
            { id: "files", kind: "files", folderTrail: "apps/web" },
            {
              id: fileId("src/app.ts"),
              kind: "file",
              relativePath: "src/app.ts",
              revealLine: 4,
              revealRequestId: 2,
              folderTrail: "src/app.ts",
            },
            {
              id: "file:/tmp/notes.md",
              kind: "file",
              relativePath: "/tmp/notes.md",
              revealLine: null,
              revealRequestId: 1,
            },
            {
              id: "attachment:a",
              kind: "file",
              relativePath: "report.pdf",
              revealLine: null,
              revealRequestId: 0,
              attachment: {
                type: "file",
                id: "a",
                name: "report.pdf",
                mimeType: "application/pdf",
                sizeBytes: 1,
              },
            },
          ],
        },
        [threadKey(refB)]: {
          isOpen: true,
          activeSurfaceId: "file:README.md",
          surfaces: [
            {
              id: "file:README.md",
              kind: "file",
              relativePath: "README.md",
              revealLine: null,
              revealRequestId: 1,
            },
          ],
        },
      },
    });
    useRightPanelStore.setState(migrated);
    const state = (ref: typeof refA) =>
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ref);
    expect(state(refA).fileRoot).toBe("");

    useRightPanelStore.getState().reconcileFileSurfaces(refA, "/repo");
    expect(state(refA)).toEqual({
      isOpen: true,
      fileRoot: "/repo",
      activeSurfaceId: fileId("src/app.ts"),
      surfaces: [
        {
          id: fileId(""),
          kind: "file",
          ref: local(""),
          isFolder: true,
          revealLine: null,
          revealRequestId: 0,
          folderTrail: "/repo/apps/web",
        },
        {
          id: fileId("src/app.ts"),
          kind: "file",
          ref: local("src/app.ts"),
          revealLine: 4,
          revealRequestId: 2,
          folderTrail: "/repo/src/app.ts",
        },
        expect.objectContaining({
          id: "file:local:/tmp/notes.md",
          ref: { host: "local", path: "/tmp/notes.md" },
        }),
        expect.objectContaining({ id: "attachment:a" }),
      ],
    });

    // A thread without a folder can't resolve them
    useRightPanelStore.getState().reconcileFileSurfaces(refB, null);
    expect(state(refB).surfaces).toEqual([]);
    expect(state(refB).isOpen).toBe(false);
  });

  it("settles a file's line reveal only for the request that made it", () => {
    const fileSurface = () => {
      const surface = selectActiveRightPanelSurface(
        useRightPanelStore.getState().byThreadKey,
        refA,
      );
      if (surface?.kind !== "file") return expect.unreachable();
      return surface;
    };
    openFile(refA, "README.md", 12);
    const stale = fileSurface().revealRequestId;
    openFile(refA, "README.md", 30);

    useRightPanelStore.getState().settleFileReveal(refA, fileId("README.md"), stale);
    expect(fileSurface().revealLine).toBe(30);

    useRightPanelStore
      .getState()
      .settleFileReveal(refA, fileId("README.md"), fileSurface().revealRequestId);
    expect(fileSurface()).toMatchObject({ ref: local("README.md"), revealLine: null });
  });

  it("tracks one surface per pull request", () => {
    const first = { projectId: "project-a", repository: "pingdotgg/t3code", number: 4909 };
    const second = { projectId: "project-a", repository: "pingdotgg/t3code", number: 4910 };
    useRightPanelStore.getState().openPullRequest(refA, first);
    useRightPanelStore.getState().openPullRequest(refA, second);
    const url = "https://gitlab.example.com/pingdotgg/t3code/-/merge_requests/4909";
    useRightPanelStore.getState().openPullRequest(refA, { ...first, url });
    useRightPanelStore.getState().openPullRequest(refA, first);

    const state = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);
    expect(state.surfaces.map((surface) => surface.id)).toEqual([
      pullRequestSurfaceId(first),
      pullRequestSurfaceId(second),
    ]);
    expect(state.activeSurfaceId).toBe(pullRequestSurfaceId(first));
    expect(
      selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA),
    ).toMatchObject({ url });
    expect(state.surfaces[1]).not.toHaveProperty("url");
    expect(state.surfaces[0]).not.toHaveProperty("revealUrl");
  });

  it("tracks split panes and the active pane within a terminal surface", () => {
    useRightPanelStore.getState().openTerminal(refA, "term-1");
    useRightPanelStore.getState().splitTerminal(refA, "terminal:term-1", "term-2");

    expect(selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      id: "terminal:term-1",
      kind: "terminal",
      resourceId: "term-1",
      terminalIds: ["term-1", "term-2"],
      activeTerminalId: "term-2",
    });

    useRightPanelStore.getState().activateTerminal(refA, "terminal:term-1", "term-1");
    useRightPanelStore.getState().closeTerminal(refA, "terminal:term-1", "term-1");
    expect(selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      id: "terminal:term-1",
      kind: "terminal",
      resourceId: "term-1",
      terminalIds: ["term-2"],
      activeTerminalId: "term-2",
    });
  });

  it("closing the final terminal pane removes its surface and closes the panel", () => {
    useRightPanelStore.getState().openTerminal(refA, "term-1");
    useRightPanelStore.getState().closeTerminal(refA, "terminal:term-1", "term-1");

    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      isOpen: false,
      activeSurfaceId: null,
      surfaces: [],
    });
  });

  it("closing the active surface activates a neighboring surface", () => {
    useRightPanelStore.getState().openBrowser(refA, "tab-a");
    useRightPanelStore.getState().openTerminal(refA, "term-1");
    useRightPanelStore.getState().closeSurface(refA, "terminal:term-1");

    expect(selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA)?.id).toBe(
      "browser:tab-a",
    );
  });

  it("hides the panel when browser reconciliation removes its last session tab", () => {
    const store = useRightPanelStore.getState();
    store.openBrowser(refA, "tab-a");
    store.reconcileBrowserSurfaces(refA, []);
    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      isOpen: false,
      activeSurfaceId: null,
      surfaces: [],
    });

    store.openBrowser(refA, "tab-b");
    store.open(refA, "diff");
    store.reconcileBrowserSurfaces(refA, []);
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA),
    ).toMatchObject({ isOpen: true, activeSurfaceId: "diff" });
  });

  it("skips the store write when browser reconciliation changes nothing", () => {
    const store = useRightPanelStore.getState();
    store.openBrowser(refA, "tab-a");
    let writes = 0;
    const unsubscribe = useRightPanelStore.subscribe(() => {
      writes += 1;
    });
    store.reconcileBrowserSurfaces(refA, ["tab-a"]);
    store.reconcileBrowserSurfaces(refA, ["tab-a", "tab-hidden"], new Set(["tab-hidden"]));
    store.reconcileBrowserSurfaces(refB, []);
    unsubscribe();
    expect(writes).toBe(0);
  });

  it("skips the store write when file reconciliation changes nothing", () => {
    const store = useRightPanelStore.getState();
    store.open(refA, "diff");
    openFile(refA, "src/app.ts");
    let writes = 0;
    const unsubscribe = useRightPanelStore.subscribe(() => {
      writes += 1;
    });
    store.reconcileFileSurfaces(refA, ROOT);
    store.reconcileFileSurfaces(refA, "/worktrees/feature");
    store.reconcileFileSurfaces(refA, "/worktrees/feature");
    store.reconcileFileSurfaces(refB, ROOT);
    unsubscribe();
    expect(writes).toBe(1);
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA).surfaces.map(
        (surface) => surface.id,
      ),
    ).toEqual(["diff", "file:local:/worktrees/feature/src/app.ts"]);
  });

  it("drops panel terminals the server stopped listing, even behind another tab", () => {
    const store = useRightPanelStore.getState();
    store.openTerminal(refA, "term-1");
    store.splitTerminal(refA, "terminal:term-1", "term-2");
    store.openTerminal(refA, "term-3");
    store.openTerminal(refA, "term-4");
    store.open(refA, "diff");
    store.openTerminal(refB, "term-1");
    const revision = store.getUserActionRevision(refA);
    const state = () =>
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);
    const surfaceIds = () => state().surfaces.map((surface) => surface.id);

    // The first listing is a baseline; term-4 is not listed yet, as right after this client opens it.
    store.reconcileTerminalSurfaces(refA, ["term-1", "term-2", "term-3"], "manager-1");
    expect(surfaceIds()).toEqual(["terminal:term-1", "terminal:term-3", "terminal:term-4", "diff"]);

    // An unchanged listing, such as a summary update, writes nothing.
    const unchanged = useRightPanelStore.getState();
    store.reconcileTerminalSurfaces(refA, ["term-3", "term-2", "term-1", "other"], "manager-1");
    expect(useRightPanelStore.getState()).toBe(unchanged);

    // Another thread's listing, as while the user is away from this one, leaves it alone.
    store.reconcileTerminalSurfaces(refB, [], "manager-1");
    store.reconcileTerminalSurfaces(refA, ["term-1", "term-4"], "manager-1");
    expect(state()).toMatchObject({
      isOpen: true,
      activeSurfaceId: "diff",
      surfaces: [
        { id: "terminal:term-1", terminalIds: ["term-1"], activeTerminalId: "term-1" },
        { id: "terminal:term-4" },
        { id: "diff" },
      ],
    });

    // A different manager can list nothing before old sessions reattach.
    store.reconcileTerminalSurfaces(refA, [], "manager-2");
    expect(surfaceIds()).toEqual(["terminal:term-1", "terminal:term-4", "diff"]);
    store.reconcileTerminalSurfaces(refA, ["term-1", "term-4"], "manager-2");
    store.reconcileTerminalSurfaces(refA, [], "manager-2");
    expect(state()).toMatchObject({
      isOpen: true,
      activeSurfaceId: "diff",
      surfaces: [{ id: "diff" }],
    });
    expect(store.getUserActionRevision(refA)).toBe(revision);
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refB).surfaces,
    ).toMatchObject([{ id: "terminal:term-1" }]);
  });

  it("moves a surface to a new index and keeps it there through browser reconciliation", () => {
    const store = useRightPanelStore.getState();
    store.openTerminal(refA, "term-1");
    store.openBrowser(refA, "tab-a");
    store.open(refA, "diff");
    const revision = store.getUserActionRevision(refA);
    const surfaceIds = () =>
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA).surfaces.map(
        (surface) => surface.id,
      );

    store.moveSurface(refA, "browser:tab-a", 0);
    expect(surfaceIds()).toEqual(["browser:tab-a", "terminal:term-1", "diff"]);
    store.moveSurface(refA, "browser:tab-a", 2);
    expect(surfaceIds()).toEqual(["terminal:term-1", "diff", "browser:tab-a"]);
    store.moveSurface(refA, "browser:tab-a", 0);

    store.reconcileBrowserSurfaces(refA, ["tab-a", "tab-b"]);
    expect(surfaceIds()).toEqual(["browser:tab-a", "terminal:term-1", "diff", "browser:tab-b"]);
    store.moveSurfaces(refA, ["terminal:term-1", "diff"], "browser:tab-b");
    expect(surfaceIds()).toEqual(["browser:tab-a", "browser:tab-b", "terminal:term-1", "diff"]);
    store.moveSurfaces(refA, ["terminal:term-1", "diff"], "browser:tab-a");
    expect(surfaceIds()).toEqual(["terminal:term-1", "diff", "browser:tab-a", "browser:tab-b"]);
    expect(store.getUserActionRevision(refA)).toBe(revision);
  });

  it("promotes a moved preview file tab without altering unmoved previews", () => {
    const store = useRightPanelStore.getState();
    const state = () =>
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);
    store.open(refA, "diff");
    openFile(refA, "README.md");
    openFile(refA, "src/preview.ts", undefined, "preview");

    store.moveSurfaces(refA, ["diff"], fileId("README.md"));
    expect(state().surfaces.map((surface) => surface.id)).toEqual([
      fileId("README.md"),
      "diff",
      fileId("src/preview.ts"),
    ]);
    const stillPreview = state().surfaces.find(
      (surface) => surface.id === fileId("src/preview.ts"),
    );
    expect(stillPreview).toBeDefined();
    expect(isPreviewFileSurface(stillPreview!)).toBe(true);

    store.moveSurfaces(refA, [fileId("src/preview.ts")], fileId("src/preview.ts"));
    const afterNoop = state().surfaces.find((surface) => surface.id === fileId("src/preview.ts"));
    expect(afterNoop).toBeDefined();
    expect(isPreviewFileSurface(afterNoop!)).toBe(true);

    store.moveSurfaces(refA, [fileId("src/preview.ts")], fileId("README.md"));
    expect(state().surfaces.map((surface) => surface.id)).toEqual([
      fileId("src/preview.ts"),
      fileId("README.md"),
      "diff",
    ]);
    const promoted = state().surfaces.find((surface) => surface.id === fileId("src/preview.ts"));
    expect(promoted).toBeDefined();
    expect(promoted).not.toHaveProperty("tabMode");
    expect(isPreviewFileSurface(promoted!)).toBe(false);

    openFile(refA, "src/next.ts", undefined, "preview");
    expect(state().surfaces.map((surface) => surface.id)).toEqual([
      fileId("src/preview.ts"),
      fileId("README.md"),
      "diff",
      fileId("src/next.ts"),
    ]);
  });
});
