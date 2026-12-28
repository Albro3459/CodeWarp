import { useAtomValue } from "@effect/atom-react";

import { fakeTimers, render } from "../../../test/render";
import type { AuthSessionState } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { FilesError } from "@t3tools/contracts/files";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

const { runAtomCommand } = vi.hoisted(() => ({ runAtomCommand: vi.fn() }));
vi.mock(import("@t3tools/client-runtime/state/runtime"), async (original) => ({
  ...(await original()),
  runAtomCommand: runAtomCommand as never,
}));
// The real session atom boots the connection runtime, whose endless discovery poll
// would keep vi.runAllTimersAsync from ever draining once its timers are faked.
vi.mock(import("~/state/session"), async (original) => {
  const actual = await original();
  const reactivity = await import("effect/reactivity");
  const signedOut = reactivity.Atom.make(reactivity.AsyncResult.initial<AuthSessionState>());
  return {
    ...actual,
    environmentSession: { ...actual.environmentSession, sessionStateAtom: () => signedOut },
    readEnvironmentScope: () => true,
  };
});
// Reads would go through the connection runtime too, so the file reads as "base" at v1
vi.mock(import("~/state/files"), async () => {
  const { AsyncResult: Result, Atom } = await import("effect/reactivity");
  const read = Atom.make(
    Result.success({
      contents: "base",
      version: "v1",
      byteLength: 4,
      truncated: false,
      writable: true,
    }),
  );
  const optimistic = Atom.family((_key: string) => Atom.make(null));
  return {
    filesEnvironment: {
      read: () => read,
      optimisticFile: (environmentId: string, ref: { host: string; path: string }) =>
        optimistic(`${environmentId}:${ref.host}:${ref.path}`),
      write: {},
    },
  } as never;
});

import { toastManager } from "~/components/ui/toast";
import { AppAtomRegistryProvider, appAtomRegistry } from "~/rpc/atomRegistry";

import { getUnsavedFileContents, optimisticFileAtom } from "./fileData";
import {
  changeFile,
  fileSaveKey,
  type FileSaveTarget,
  moveUnsavedFileEdits,
  pendingFileSavesAtom,
  useFileSaveSession,
} from "./fileSaveSessions";
import FileSaveStatus from "./FileSaveStatus";

const conflict = () =>
  AsyncResult.failure(
    Cause.fail(new FilesError({ reason: "conflict", current: "theirs", version: "v2" })),
  );

// Shows the file's text and version, as the panel does while the file is open
function FileText({ target }: { readonly target: FileSaveTarget }) {
  const shown = useAtomValue(optimisticFileAtom(target.environmentId, target.ref))?.data;
  return <span>{shown ? `${shown.contents}@${shown.version}` : "read"}</span>;
}

function SavingEditor({ target }: { readonly target: FileSaveTarget }) {
  useFileSaveSession(target);
  return (
    <>
      <FileSaveStatus target={target} draftRefusal={null} />
      <FileText target={target} />
    </>
  );
}

const Editor = ({ target }: { readonly target: FileSaveTarget }) => (
  <AppAtomRegistryProvider>
    <SavingEditor target={target} />
  </AppAtomRegistryProvider>
);

async function editIntoConflict(path: string) {
  const target: FileSaveTarget = {
    environmentId: EnvironmentId.make("file-save-status-browser"),
    ref: { host: "local", path },
  };
  runAtomCommand.mockReset().mockResolvedValueOnce(conflict());
  return target;
}

const writes = () =>
  runAtomCommand.mock.calls.map(([, , request]) => {
    const { contents, expectedVersion } = request.input;
    return { contents, expectedVersion };
  });

// Only the debounced saves run on fake timers: element assertions poll on real ones
async function settleSaves(run: () => unknown) {
  using _timers = fakeTimers();
  await run();
  await vi.runAllTimersAsync();
}

// A file panel shows the save status in every view, but only its editor holds a save session
function EditingSurface({ target }: { readonly target: FileSaveTarget }) {
  useFileSaveSession(target);
  return null;
}
const FilePanel = (props: {
  readonly target: FileSaveTarget;
  readonly view: "editor" | "table" | "hidden";
}) => (
  <AppAtomRegistryProvider>
    {props.view === "hidden" ? null : (
      <>
        <FileSaveStatus target={props.target} draftRefusal={null} />
        {props.view === "editor" ? <EditingSurface target={props.target} /> : null}
        <FileText target={props.target} />
      </>
    )}
  </AppAtomRegistryProvider>
);

const clickButton = (screen: { getByRole: typeof page.getByRole }, name: string) =>
  settleSaves(() => (screen.getByRole("button", { name }).element() as HTMLElement).click());

const pending = (target: FileSaveTarget) =>
  appAtomRegistry.get(pendingFileSavesAtom).has(fileSaveKey(target));

// A CSV's table has no editor, so the editor's last save fails as it closes
const views = ["editor", "table"] as const;

describe("FileSaveStatus", () => {
  it.each(views)(
    "saves the edits over a file that changed, against the version the conflict found, from the %s",
    async (view) => {
      const target = await editIntoConflict(`/repo/save-over-${view}.csv`);
      await using screen = await render(<FilePanel target={target} view="editor" />, {
        router: false, // no routes involved
      });
      await settleSaves(() => changeFile(target, "mine", "base"));
      await expect
        .element(screen.getByText("Not saved: this file changed since you started editing."))
        .toBeVisible();
      await settleSaves(() => screen.rerender(<FilePanel target={target} view={view} />));

      runAtomCommand.mockResolvedValueOnce(AsyncResult.success({ version: "v3" }));
      await clickButton(screen, "Save mine over it");

      expect(writes()).toEqual([
        { contents: "mine", expectedVersion: "v1" },
        { contents: "mine", expectedVersion: "v2" },
      ]);
      expect(pending(target)).toBe(false);
      await expect.element(screen.getByRole("status")).not.toBeInTheDocument();
      await expect.element(screen.getByText("mine@v3")).toBeVisible();

      // The next edit chains onto the version the save reported
      await screen.rerender(<FilePanel target={target} view="editor" />);
      runAtomCommand.mockResolvedValueOnce(AsyncResult.success({ version: "v4" }));
      await settleSaves(() => changeFile(target, "mine!", "mine"));
      expect(writes().at(-1)).toEqual({ contents: "mine!", expectedVersion: "v3" });
    },
  );

  it.each(views)(
    "drops the edits for the file's new text without writing again, from the %s",
    async (view) => {
      const target = await editIntoConflict(`/repo/discard-${view}.csv`);
      await using screen = await render(<FilePanel target={target} view="editor" />, {
        router: false, // no routes involved
      });
      await settleSaves(() => changeFile(target, "mine", "base"));
      await expect.element(screen.getByRole("button", { name: "Discard my edits" })).toBeVisible();
      await settleSaves(() => screen.rerender(<FilePanel target={target} view={view} />));

      await clickButton(screen, "Discard my edits");

      expect(writes()).toEqual([{ contents: "mine", expectedVersion: "v1" }]);
      expect(pending(target)).toBe(false);
      await expect.element(screen.getByRole("status")).not.toBeInTheDocument();
      await expect.element(screen.getByText("theirs@v2")).toBeVisible();
    },
  );

  it("writes a revert to the read's text when an unanswered save may have landed", async () => {
    const target: FileSaveTarget = {
      environmentId: EnvironmentId.make("file-save-status-browser"),
      ref: { host: "local", path: "/repo/lost-answer.md" },
    };
    runAtomCommand
      .mockReset()
      // The save of "edited" lands as v2, but its answer never comes back
      .mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("Socket closed"))))
      .mockResolvedValueOnce(
        AsyncResult.failure(
          Cause.fail(new FilesError({ reason: "conflict", current: "edited", version: "v2" })),
        ),
      )
      .mockResolvedValueOnce(AsyncResult.success({ version: "v3" }));
    await using _screen = await render(<Editor target={target} />, { router: false }); // no routes involved
    await settleSaves(() => changeFile(target, "edited", "base"));
    // Back to the text the file had when read
    await settleSaves(() => changeFile(target, "base", "edited"));

    expect(writes()).toEqual([
      { contents: "edited", expectedVersion: "v1" },
      { contents: "base", expectedVersion: "v1" },
      { contents: "base", expectedVersion: "v2" },
    ]);
  });

  // ChatView shows pending files of whichever thread is open, so pending belongs to the file
  it("clears a file's pending mark when its save settles after the editor closed", async () => {
    const target: FileSaveTarget = {
      environmentId: EnvironmentId.make("file-save-status-browser"),
      ref: { host: "local", path: "/repo/closed-editor.md" },
    };
    const key = fileSaveKey(target);
    runAtomCommand.mockReset().mockResolvedValueOnce(AsyncResult.success({ version: "v2" }));
    {
      await using _screen = await render(<Editor target={target} />, { router: false }); // no routes involved
      changeFile(target, "edited", "base");
      expect(appAtomRegistry.get(pendingFileSavesAtom).has(key)).toBe(true);
    }
    await settleSaves(() => {});

    expect(writes()).toEqual([{ contents: "edited", expectedVersion: "v1" }]);
    expect(appAtomRegistry.get(pendingFileSavesAtom).has(key)).toBe(false);
  });

  it.each([
    [
      "a worktree handoff",
      { host: "local", path: "/repo/wt/a.md" },
      { host: "local", path: "/repo/a.md" },
    ],
    [
      "an ended SSH session",
      { host: "ssh-0000000000000001", path: "/etc/nginx/nginx.conf" },
      { host: "ssh-0000000000000002", path: "/etc/nginx/nginx.conf" },
    ],
  ] as const)(
    "moves unsaved edits after %s as a draft on the version they started from",
    async (_move, from, to) => {
      const environmentId = EnvironmentId.make("file-save-status-browser");
      const before: FileSaveTarget = { environmentId, ref: from };
      const after: FileSaveTarget = { environmentId, ref: to };
      runAtomCommand.mockReset().mockResolvedValue(conflict());
      await using screen = await render(<Editor target={before} />, { router: false }); // no routes involved
      {
        using _timers = fakeTimers();
        changeFile(before, "mine", "base");
        moveUnsavedFileEdits(environmentId, before.ref, after.ref);
        await screen.rerender(<Editor target={after} />);
        await vi.runAllTimersAsync();
      }

      expect(runAtomCommand.mock.calls.map(([, , request]) => request.input)).toEqual([
        { ref: after.ref, contents: "mine", expectedVersion: "v1" },
      ]);
      await expect.element(screen.getByText("Discard my edits")).toBeVisible();
    },
  );

  it("saves a moved draft through the session already open on the target", async () => {
    const environmentId = EnvironmentId.make("file-save-status-browser");
    const before: FileSaveTarget = {
      environmentId,
      ref: { host: "ssh-0000000000000001", path: "/etc/open.conf" },
    };
    const after: FileSaveTarget = {
      environmentId,
      ref: { host: "ssh-0000000000000002", path: "/etc/open.conf" },
    };
    runAtomCommand.mockReset().mockResolvedValue(AsyncResult.success({ version: "v2" }));
    await using _screen = await render(
      <AppAtomRegistryProvider>
        <SavingEditor target={before} />
        <SavingEditor target={after} />
      </AppAtomRegistryProvider>,
      { router: false }, // no routes involved
    );
    {
      using _timers = fakeTimers();
      changeFile(before, "mine", "base");
      expect(moveUnsavedFileEdits(environmentId, before.ref, after.ref)).toBe(true);
      expect(appAtomRegistry.get(pendingFileSavesAtom).has(fileSaveKey(after))).toBe(true);
      await vi.runAllTimersAsync();
    }

    expect(runAtomCommand.mock.calls.map(([, , request]) => request.input)).toEqual([
      { ref: after.ref, contents: "mine", expectedVersion: "v1" },
    ]);
  });

  it("leaves the draft where it is when the target has unsaved edits of its own", async () => {
    const environmentId = EnvironmentId.make("file-save-status-browser");
    const before: FileSaveTarget = {
      environmentId,
      ref: { host: "ssh-0000000000000001", path: "/etc/busy.conf" },
    };
    const after: FileSaveTarget = {
      environmentId,
      ref: { host: "ssh-0000000000000002", path: "/etc/busy.conf" },
    };
    runAtomCommand
      .mockReset()
      .mockResolvedValue(AsyncResult.failure(Cause.fail(new Error("Offline"))));
    await using _screen = await render(
      <AppAtomRegistryProvider>
        <SavingEditor target={before} />
        <SavingEditor target={after} />
      </AppAtomRegistryProvider>,
      { router: false }, // no routes involved
    );
    using _timers = fakeTimers();
    changeFile(after, "theirs", "base");
    changeFile(before, "mine", "base");

    expect(moveUnsavedFileEdits(environmentId, before.ref, after.ref)).toBe(false);
    expect(getUnsavedFileContents(environmentId, before.ref)).toBe("mine");
    expect(getUnsavedFileContents(environmentId, after.ref)).toBe("theirs");
  });

  it("toasts a failed save only while its status is hidden, and closes the toast once it shows", async () => {
    using add = vi.spyOn(toastManager, "add");
    using close = vi.spyOn(toastManager, "close");
    const target = await editIntoConflict("/repo/views.csv");
    await using screen = await render(<FilePanel target={target} view="editor" />, {
      router: false, // no routes involved
    });
    await settleSaves(() => changeFile(target, "mine", "base"));
    await expect.element(screen.getByRole("button", { name: "Discard my edits" })).toBeVisible();

    // A CSV's table shows the conflict without an editor, so the editor's last save fails quietly
    await settleSaves(() => screen.rerender(<FilePanel target={target} view="table" />));
    expect(add).not.toHaveBeenCalled();

    // Switching the right panel to Warp hides the status, so the failure gets a toast
    await settleSaves(() => screen.rerender(<FilePanel target={target} view="editor" />));
    await settleSaves(() => screen.rerender(<FilePanel target={target} view="hidden" />));
    expect(add).toHaveBeenCalledOnce();

    await settleSaves(() => screen.rerender(<FilePanel target={target} view="editor" />));
    expect(close).toHaveBeenCalledWith(add.mock.results[0]!.value);
    expect(add).toHaveBeenCalledOnce();
    await expect.element(screen.getByRole("button", { name: "Discard my edits" })).toBeVisible();
  });
});
