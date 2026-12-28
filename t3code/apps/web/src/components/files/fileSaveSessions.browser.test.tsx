import { render, fakeTimers } from "../../../test/render";
import { AuthFilesystemWriteScope, type AuthSessionState } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { StrictMode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

const { runAtomCommand, getUnsavedFile, sessionState } = vi.hoisted(() => ({
  runAtomCommand: vi.fn(),
  getUnsavedFile: vi.fn(),
  sessionState: { atom: null as unknown },
}));
vi.mock(import("@t3tools/client-runtime/state/runtime"), async (original) => ({
  ...(await original()),
  runAtomCommand: runAtomCommand as never,
}));
// The real session atom boots the connection runtime, whose endless discovery poll
// would keep vi.runAllTimersAsync from ever draining once its timers are faked.
vi.mock(import("~/state/session"), async (original) => {
  const actual = await original();
  const reactivity = await import("effect/reactivity");
  const sessionAtom = reactivity.Atom.make(reactivity.AsyncResult.initial<AuthSessionState>());
  sessionState.atom = sessionAtom;
  return {
    ...actual,
    environmentSession: { ...actual.environmentSession, sessionStateAtom: () => sessionAtom },
    readEnvironmentScope: () => true,
  };
});
// Reads would go through the connection runtime too
vi.mock(import("./fileData"), async (original) => ({
  ...(await original()),
  confirmFileQueryData: () => true,
  getFileData: () => null,
  getUnsavedFileContents: getUnsavedFile,
  refreshFile: () => {},
}));

import { appAtomRegistry } from "~/rpc/atomRegistry";

import {
  changeFile,
  fileSaveKey,
  type FileSaveTarget,
  pendingFileSavesAtom,
  useFileSaveSession,
} from "./fileSaveSessions";

const target: FileSaveTarget = {
  environmentId: EnvironmentId.make("file-save-sessions-browser"),
  ref: { host: "local", path: "/workspace/README.md" },
};

// The editor and rendered-markdown surfaces are different component types, so
// switching between them unmounts one session holder and mounts another.
function EditorSurface() {
  useFileSaveSession({ ...target });
  return <div>editor</div>;
}
function MarkdownSurface() {
  useFileSaveSession({ ...target });
  return <div>markdown</div>;
}

describe("file save sessions in React", () => {
  it("writes a pending draft once when the file switches surfaces under StrictMode", async () => {
    let finishWrite = () => {};
    runAtomCommand.mockReset().mockImplementation(
      () =>
        new Promise((resolve) => {
          finishWrite = () => resolve(AsyncResult.success({ version: "v2" }));
        }),
    );
    getUnsavedFile.mockReset().mockReturnValue(null);
    await using screen = await render(
      <StrictMode>
        <EditorSurface />
      </StrictMode>,
      { router: false }, // no routes involved; the surfaces are bare effect hosts
    );
    using _timers = fakeTimers();
    // An edit lands in the query cache, unconfirmed until its write settles.
    getUnsavedFile.mockReturnValue("draft");
    changeFile(target, "draft", "");

    await screen.rerender(
      <StrictMode>
        <MarkdownSurface />
      </StrictMode>,
    );
    finishWrite();
    getUnsavedFile.mockReturnValue(null);
    await vi.runAllTimersAsync();

    expect(runAtomCommand.mock.calls.map(([, , request]) => request)).toEqual([
      {
        environmentId: target.environmentId,
        input: { ref: target.ref, contents: "draft", expectedVersion: "" },
      },
    ]);
    expect(appAtomRegistry.get(pendingFileSavesAtom).has(fileSaveKey(target))).toBe(false);
  });

  it("writes a draft that failed while disconnected once the environment reconnects", async () => {
    const session = {
      authenticated: true,
      permissions: [AuthFilesystemWriteScope],
    } as unknown as AuthSessionState;
    const sessionAtom = sessionState.atom as Parameters<typeof appAtomRegistry.set>[0];
    appAtomRegistry.set(sessionAtom, AsyncResult.success(session));
    runAtomCommand
      .mockReset()
      .mockResolvedValueOnce(AsyncResult.failure(Cause.fail("host is not connected")))
      .mockResolvedValue(AsyncResult.success({ version: "v2" }));
    getUnsavedFile.mockReset().mockReturnValue(null);
    await using _screen = await render(<EditorSurface />, { router: false });
    using _timers = fakeTimers();

    // The socket is down, but the last session state still grants write access.
    appAtomRegistry.set(sessionAtom, AsyncResult.waiting(AsyncResult.success(session)));
    getUnsavedFile.mockReturnValue("- jam");
    changeFile(target, "- jam", "");
    await vi.runAllTimersAsync();
    expect(runAtomCommand).toHaveBeenCalledOnce();

    // Reconnecting fetches the same grant again; the unsaved draft must be written.
    appAtomRegistry.set(sessionAtom, AsyncResult.success(session));
    await vi.runAllTimersAsync();
    getUnsavedFile.mockReturnValue(null);

    expect(runAtomCommand.mock.calls.map(([, , request]) => request.input.contents)).toEqual([
      "- jam",
      "- jam",
    ]);
    expect(appAtomRegistry.get(pendingFileSavesAtom).has(fileSaveKey(target))).toBe(false);
  });

  it("saves typed text at once and asks when the page closes before the debounce", async () => {
    const save = Promise.withResolvers<unknown>();
    runAtomCommand.mockReset().mockReturnValue(save.promise);
    getUnsavedFile.mockReset().mockReturnValue(null);
    await using _screen = await render(<EditorSurface />, { router: false });
    using _timers = fakeTimers();
    getUnsavedFile.mockReturnValue("typed");
    changeFile(target, "typed", "");
    expect(runAtomCommand).not.toHaveBeenCalled();

    expect(window.dispatchEvent(new Event("beforeunload", { cancelable: true }))).toBe(false);
    expect(runAtomCommand).toHaveBeenCalledOnce();
    save.resolve(AsyncResult.success({ version: "v2" }));
    await vi.runAllTimersAsync();
    expect(appAtomRegistry.get(pendingFileSavesAtom).has(fileSaveKey(target))).toBe(false);
  });
});
