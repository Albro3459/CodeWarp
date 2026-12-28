import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { FileRef } from "@t3tools/contracts/files";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const registryTasks = vi.hoisted(() => new Set<() => void>());

vi.mock("~/rpc/atomRegistry", async () => {
  const { AtomRegistry } = await import("effect/reactivity");
  return {
    appAtomRegistry: AtomRegistry.make({
      scheduleTask: (task) => {
        registryTasks.add(task);
        return () => {
          registryTasks.delete(task);
        };
      },
    }),
  };
});

import { appAtomRegistry } from "~/rpc/atomRegistry";
import {
  clearFileQueryData,
  confirmFileQueryData,
  getFileData,
  getUnsavedFileContents,
  optimisticFileAtom,
  setFileBaseVersion,
  setFileQueryData,
} from "./fileData";
import { FileSaveCoordinator } from "./fileSaveCoordinator";

const environmentId = EnvironmentId.make("environment-file-data-test");
const ref: FileRef = { host: "local", path: "/repo/convex.json" };
const optimisticFile = optimisticFileAtom(environmentId, ref);

function drainRegistryTasks(): void {
  while (registryTasks.size > 0) {
    const tasks = [...registryTasks];
    registryTasks.clear();
    for (const task of tasks) task();
  }
}

describe("file data overlay", () => {
  afterEach(() => {
    clearFileQueryData(environmentId, ref);
    drainRegistryTasks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("resumes an unsaved draft after closing the preview and restoring write access", async () => {
    vi.stubGlobal("window", {});
    vi.useFakeTimers();
    const closePreview = appAtomRegistry.mount(optimisticFile);
    let canWrite = true;
    const persist = vi.fn().mockResolvedValue(AsyncResult.success(undefined));
    const onPendingChange = vi.fn();
    const makeCoordinator = () =>
      new FileSaveCoordinator({
        debounceMs: 500,
        canPersist: () => canWrite,
        persist,
        onPendingChange,
        onConfirmed: (contents) => confirmFileQueryData(environmentId, ref, contents),
      });
    const initial = makeCoordinator();
    setFileQueryData(environmentId, ref, "unsaved draft");
    initial.change("unsaved draft");
    canWrite = false;
    initial.dispose();
    closePreview();
    await vi.runAllTimersAsync();
    drainRegistryTasks();

    expect(persist).not.toHaveBeenCalled();
    expect(onPendingChange).toHaveBeenLastCalledWith(true);
    const unsaved = getUnsavedFileContents(environmentId, ref);
    expect(unsaved).toBe("unsaved draft");

    canWrite = true;
    const reopened = makeCoordinator();
    reopened.change(unsaved!);
    await vi.advanceTimersByTimeAsync(500);

    expect(persist).toHaveBeenCalledOnce();
    expect(persist).toHaveBeenCalledWith("unsaved draft");
    expect(onPendingChange).toHaveBeenLastCalledWith(false);
    expect(getUnsavedFileContents(environmentId, ref)).toBeNull();
    reopened.dispose();
    drainRegistryTasks();
    // The saved overlay stays as long as the read it covers
    expect(appAtomRegistry.getNodes().has(optimisticFile)).toBe(true);
    await vi.runAllTimersAsync();
    expect(appAtomRegistry.getNodes().has(optimisticFile)).toBe(false);
  });

  it("keeps a reopened editor's newer draft pending when the old editor's write finishes", async () => {
    vi.stubGlobal("window", {});
    vi.useFakeTimers();
    let canWrite = true;
    const saved = AsyncResult.success(undefined);
    let finishFirstWrite!: (result: typeof saved) => void;
    const firstWrite = new Promise<typeof saved>((resolve) => {
      finishFirstWrite = resolve;
    });
    const persist = vi.fn().mockReturnValueOnce(firstWrite).mockResolvedValue(saved);
    const onPendingChange = vi.fn();
    const makeCoordinator = () =>
      new FileSaveCoordinator({
        debounceMs: 500,
        canPersist: () => canWrite,
        persist,
        onPendingChange,
        onConfirmed: (contents) => confirmFileQueryData(environmentId, ref, contents),
      });

    const initial = makeCoordinator();
    setFileQueryData(environmentId, ref, "first draft");
    initial.change("first draft");
    await vi.advanceTimersByTimeAsync(500);
    initial.dispose();

    const reopened = makeCoordinator();
    setFileQueryData(environmentId, ref, "newer draft");
    reopened.change("newer draft");
    canWrite = false;
    finishFirstWrite(saved);
    await vi.runAllTimersAsync();

    expect(persist).toHaveBeenCalledOnce();
    expect(onPendingChange).toHaveBeenLastCalledWith(true);
    expect(getUnsavedFileContents(environmentId, ref)).toBe("newer draft");

    canWrite = true;
    reopened.change("newer draft");
    await vi.advanceTimersByTimeAsync(500);
    expect(persist).toHaveBeenLastCalledWith("newer draft");
    expect(onPendingChange).toHaveBeenLastCalledWith(false);
    expect(getUnsavedFileContents(environmentId, ref)).toBeNull();
    reopened.dispose();
  });

  it("keeps the latest optimistic draft when an older write finishes", () => {
    vi.stubGlobal("window", {});
    setFileQueryData(environmentId, ref, '{"nodeVersion":"220"}');
    setFileQueryData(environmentId, ref, '{"nodeVersion":"22"}');

    expect(getFileData(environmentId, ref)?.contents).toBe('{"nodeVersion":"22"}');
    expect(confirmFileQueryData(environmentId, ref, '{"nodeVersion":"220"}')).toBe(false);
    expect(getFileData(environmentId, ref)?.contents).toBe('{"nodeVersion":"22"}');
    expect(confirmFileQueryData(environmentId, ref, '{"nodeVersion":"22"}')).toBe(true);
    drainRegistryTasks();
    // With no preview open, the saved overlay stays after its unsaved mount is released.
    expect(appAtomRegistry.get(optimisticFile)?.data.contents).toBe('{"nodeVersion":"22"}');
  });

  it("keeps unsaved text on the version each save reports", () => {
    vi.stubGlobal("window", {});
    setFileQueryData(environmentId, ref, "a");
    setFileBaseVersion(environmentId, ref, "v2");
    setFileQueryData(environmentId, ref, "ab");

    expect(getFileData(environmentId, ref)).toMatchObject({ contents: "ab", version: "v2" });
  });
});
