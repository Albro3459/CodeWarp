import { DEFAULT_THEMES, preloadHighlighter } from "@pierre/diffs";
import {
  EnvironmentId,
  type FileHost,
  type FileRef,
  FilesError,
  type FilesReadResult,
  ThreadId,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { StrictMode, type ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { act, fakeTimers, render } from "../../../test/render";
import appCss from "~/index.css?inline";
import { isMacPlatform } from "~/lib/utils";
import {
  createWorkspaceFocusController,
  startWorkspaceFocus,
  workspaceAreaProps,
} from "~/lib/workspaceFocus";

const state = vi.hoisted(() => ({
  file: null as FilesReadResult | null,
  optimistic: null as FilesReadResult | null,
  readError: null as import("@t3tools/contracts").FilesError | null,
  hosts: [] as FileHost[],
  moveEdits: vi.fn(),
  writeFile: vi.fn(),
  assetUrl: { _tag: "Loading" } as import("~/assets/assetUrls").AssetUrlState,
  mintUrl: vi.fn<() => Promise<string | null>>(),
  browserAssetMints: 0,
  openedBrowserUrls: [] as string[],
  statKind: "missing" as import("@t3tools/contracts").FileStatKind,
  statPaths: vi.fn(),
}));

vi.mock(import("@t3tools/client-runtime/state/runtime"), async (original) => ({
  ...(await original()),
  runAtomCommand: ((_registry: unknown, _command: unknown, request: unknown) =>
    state.writeFile(request)) as never,
}));
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: () => true,
  useEnvironmentScope: () => true,
}));
vi.mock(import("~/state/filesystem"), async (original) => ({
  ...(await original()),
  useFilesystemReadAccess: () => ({ canReadFiles: true, isPending: false, error: null }),
}));
vi.mock(import("~/state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => state.writeFile) as never,
}));
vi.mock(import("~/state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const noConfig = Atom.make(null);
  return {
    ...actual,
    serverEnvironment: { ...actual.serverEnvironment, configValueAtom: (() => noConfig) as never },
  };
});
vi.mock(import("~/remoteOpen"), async (original) => ({
  ...(await original()),
  useRemoteOpenState: () => ({ mode: "local-exec" }) as never,
  useRemoteOpenResolution: () => ({ state: { mode: "local-exec" }, isResolved: true }) as never,
}));
vi.mock(import("~/hooks/useTheme"), async (original) => ({
  ...(await original()),
  useTheme: () => ({ resolvedTheme: "dark" }) as never,
}));
vi.mock(import("~/hooks/useWorkspaceMutationRefresh"), () => ({
  useWorkspaceMutationRefresh: vi.fn(),
}));
vi.mock(import("~/assets/assetUrls"), async (original) => ({
  ...(await original()),
  useAssetUrlRefresh: () => state.mintUrl,
  useAssetUrlState: () => state.assetUrl,
}));
vi.mock(import("~/browser/previewRuntime"), async (original) => ({
  ...(await original()),
  usePreviewAvailable: () => true,
}));
vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useEnvironmentHttpBaseUrl: () => "http://environment.test",
}));
vi.mock(import("~/state/assets"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const Effect = await import("effect/Effect");
  // Like the real query family, a minted URL stays cached until the atom is refreshed.
  const createUrl = Atom.family((_key: string) =>
    Atom.make(
      Effect.sync(() => ({
        relativeUrl: `/api/assets/mint-${++state.browserAssetMints}/page.html`,
        expiresAt: Number.MAX_SAFE_INTEGER,
      })),
    ).pipe(Atom.keepAlive),
  );
  return {
    ...actual,
    assetEnvironment: {
      ...actual.assetEnvironment,
      createUrl: ((target: { input: { resource: { path: string } } }) =>
        createUrl(target.input.resource.path)) as never,
    },
  };
});
vi.mock(import("~/browser/openFileInPreview"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    openFileInPreview: (async (input: Parameters<typeof actual.openFileInPreview>[0]) => {
      const result = await input.createAssetUrl({
        environmentId: input.threadRef.environmentId,
        input: {
          resource: {
            _tag: "workspace-file",
            threadId: input.threadRef.threadId,
            path: input.filePath,
          },
        },
      });
      if (result._tag === "Success") state.openedBrowserUrls.push(result.value.relativeUrl);
      return AsyncResult.success(undefined);
    }) as never,
  };
});
// The Word engine compiles a large WebAssembly bundle; these tests only need the URL it loads.
vi.mock(import("./OfficeFilePreview"), () => ({
  OfficeFilePreview: ({ src }: { src: string }) => <div data-testid="office-preview">{src}</div>,
}));
vi.mock(import("./FileBreadcrumbs"), () => ({ FileBreadcrumbs: () => <></> }));
vi.mock(import("./FileBrowserPanel"), () => ({
  default: (props: {
    root: FileRef;
    onOpenFile: (file: FileRef) => void;
    onRetryMissingRoot?: (() => void) | undefined;
  }) => (
    <div role="tree">
      <button type="button" role="treeitem" data-item-path="src/">
        src
      </button>
      {["server.ts", "client.ts"].map((name) => (
        <button
          key={name}
          type="button"
          role="treeitem"
          data-item-path={name}
          onClick={() =>
            props.onOpenFile({ host: props.root.host, path: `${props.root.path}/${name}` })
          }
        >
          {name}
        </button>
      ))}
      {props.onRetryMissingRoot ? (
        <button type="button" onClick={props.onRetryMissingRoot}>
          Retry missing root
        </button>
      ) : null}
    </div>
  ),
}));
vi.mock(import("./fileHosts"), async (original) => ({
  ...(await original()),
  useFileHosts: () => ({
    canOperateTerminal: true,
    hosts: state.hosts,
    isPending: false,
    error: null,
    refresh: vi.fn(),
  }),
  useLiveFileHostLabel: (_environmentId, host) =>
    state.hosts.find((entry) => entry.id === host)?.label,
}));
vi.mock(import("./fileSaveSessions"), async (original) => ({
  ...(await original()),
  moveUnsavedFileEdits: state.moveEdits,
}));
vi.mock(import("../DiffWorkerPoolProvider"), () => ({
  DiffWorkerPoolProvider: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));
vi.mock(import("./fileData"), async (original) => ({
  ...(await original()),
  useFileQuery: () => ({
    data: state.file,
    error: state.readError?.message ?? null,
    isPending: false,
    readError: state.readError,
    isNotFile: false,
    isFile: state.file !== null,
    refresh: vi.fn(),
  }),
  getFileData: () => state.optimistic ?? state.file,
  getUnsavedFileContents: () => null,
  setFileQueryData: (_environmentId, _ref, contents) => {
    state.optimistic = {
      contents,
      version: state.file?.version ?? "",
      truncated: false,
      byteLength: contents.length,
      writable: true,
    };
  },
  confirmFileQueryData: () => true,
  refreshFile: () => {},
  statPaths: state.statPaths as never,
}));

import FilePreviewPanel from "./FilePreviewPanel";

const environmentId = EnvironmentId.make("markdown-preview-test");
const threadRef = { environmentId, threadId: ThreadId.make("thread") };
function setup() {
  const keys = ["t3code.fileExplorerOpen", "t3code.renderMarkdown"];
  const previous = keys.map((key) => localStorage.getItem(key));
  localStorage.setItem(keys[0]!, "false");
  localStorage.setItem(keys[1]!, "true");
  state.file = null;
  state.optimistic = null;
  state.readError = null;
  state.hosts = [];
  state.moveEdits.mockReset().mockReturnValue(true);
  state.assetUrl = { _tag: "Loading" };
  state.openedBrowserUrls = [];
  let mints = 0;
  state.mintUrl.mockReset().mockImplementation(async () => `/assets/report.docx?mint=${++mints}`);
  state.writeFile.mockReset().mockResolvedValue(AsyncResult.success({ version: "v2" }));
  state.statKind = "missing";
  state.statPaths
    .mockReset()
    .mockImplementation(async () => AsyncResult.success({ kinds: [state.statKind] }));
  return {
    [Symbol.dispose]() {
      for (const [index, key] of keys.entries()) {
        const value = previous[index];
        if (value == null) localStorage.removeItem(key);
        else localStorage.setItem(key, value);
      }
    },
  };
}

function markdownPreview(truncated: boolean, contents = "- [ ] Keep the rest of this file\n") {
  state.file = {
    contents,
    version: "v1",
    byteLength: truncated ? 1_200_000 : contents.length,
    truncated,
    writable: true,
  };
  return filePreview("tasks.md");
}

function filePreview(
  relativePath: string,
  workspaceMutationId: string | null = null,
  ssh?: {
    readonly file: FileRef;
    readonly label: string;
    readonly onReopenOnHost: (file: FileRef, label: string) => void;
    readonly onHostLabel?: (label: string) => void;
  },
  tab?: {
    readonly isFolder?: boolean;
    readonly onOpenFile?: (file: FileRef) => void;
    readonly onFolderIsFile?: () => void;
  },
) {
  return (
    <FilePreviewPanel
      environmentId={environmentId}
      workspaceRoot="/workspace"
      file={ssh?.file ?? { host: "local", path: `/workspace/${relativePath}` }}
      hostLabel={ssh?.label}
      isFolder={tab?.isFolder ?? false}
      threadRef={threadRef}
      composerDraftTarget={threadRef}
      keybindings={[]}
      availableEditors={[]}
      openInShortcutEnabled={false}
      revealLine={null}
      revealRequestId={0}
      onOpenFile={tab?.onOpenFile ?? vi.fn()}
      onNavigate={vi.fn()}
      onSearchInFolder={vi.fn()}
      onOpenHostFolder={vi.fn()}
      onHostLabel={ssh?.onHostLabel ?? vi.fn()}
      onReopenOnHost={ssh?.onReopenOnHost ?? vi.fn()}
      onFolderIsFile={tab?.onFolderIsFile ?? vi.fn()}
      folderTrail={undefined}
      selectedFilePending={false}
      workspaceMutationId={workspaceMutationId}
      settledRunId={null}
    />
  );
}

function documentPreview(workspaceMutationId: string, fileRevision: string) {
  state.file = null;
  state.assetUrl = {
    _tag: "Success",
    url: "/assets/report.docx",
    expiresAt: Number.MAX_SAFE_INTEGER,
    fileRevision,
  };
  return filePreview("report.docx", workspaceMutationId);
}

function deepActiveElement() {
  let active = document.activeElement;
  while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
  return active;
}

describe("source file focus", () => {
  it("hands panel focus to the file's editor, which owns mod+f", async () => {
    using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const panel = () => (
      <div {...workspaceAreaProps("panel", 1, "Workspace panel")}>
        <div data-right-panel-surface-content>{filePreview("server.ts")}</div>
      </div>
    );
    const editorHasFocus = () => expect(deepActiveElement()?.matches("[data-content]")).toBe(true);

    await using screen = await render(panel());
    const focus = createWorkspaceFocusController(document);
    using _focus = { [Symbol.dispose]: focus.dispose };
    expect(focus.focus("panel")).toBe(true);
    state.file = {
      contents: "const server = 1;\n",
      version: "v1",
      byteLength: 18,
      truncated: false,
      writable: true,
    };
    await screen.rerender(panel());
    await vi.waitFor(editorHasFocus);
    await userEvent.keyboard("x");
    await vi.waitFor(() => expect(deepActiveElement()?.textContent).toContain("xconst server"));

    (deepActiveElement() as HTMLElement).blur();
    expect(focus.focus("panel", false)).toBe(true);
    await vi.waitFor(editorHasFocus);
    await userEvent.keyboard(
      isMacPlatform(navigator.platform) ? "{Meta>}f{/Meta}" : "{Control>}f{/Control}",
    );
    await vi.waitFor(() => expect(deepActiveElement()).toBeInstanceOf(HTMLInputElement));

    const findField = deepActiveElement() as HTMLInputElement;
    await userEvent.keyboard("server");
    findField.blur();
    expect(focus.focus("panel", false)).toBe(true);
    await vi.waitFor(editorHasFocus);
    const editor = deepActiveElement() as HTMLElement;
    await userEvent.keyboard("ab");
    await vi.waitFor(() => expect(editor.textContent).toContain("xabconst server"));
    expect(findField.value).toBe("server");
    editorHasFocus();
  });

  it("focuses the editor when a file row is clicked or activated with Enter", async () => {
    using _settings = setup();
    localStorage.setItem("t3code.fileExplorerOpen", "true");
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    state.file = {
      contents: "const server = 1;\n",
      version: "v1",
      byteLength: 18,
      truncated: false,
      writable: true,
    };
    await using screen = await render(
      <div {...workspaceAreaProps("panel", 1, "Workspace panel")} style={{ width: 900 }}>
        <div data-right-panel-surface-content>{filePreview("server.ts")}</div>
      </div>,
    );
    using _focus = {
      [Symbol.dispose]: startWorkspaceFocus({ subscribe: () => () => {} } as never),
    };
    const editorHasFocus = () => expect(deepActiveElement()?.matches("[data-content]")).toBe(true);
    // The explorer measures its parent row; a wrapper without a box would cap it at the minimum.
    await expect
      .element(screen.getByRole("separator", { name: "Resize file explorer" }))
      .toHaveAttribute("aria-valuemax", "560");
    const folderRow = screen.getByRole("treeitem", { name: "src" });
    const fileRow = screen.getByRole("treeitem", { name: "server.ts" });

    (folderRow.element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    expect(document.activeElement).toBe(folderRow.element());

    await userEvent.click(fileRow);
    await vi.waitFor(editorHasFocus);

    (fileRow.element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(editorHasFocus);
  });
});

describe("file explorer", () => {
  it("opens other files and leaves the one the tab shows alone", async () => {
    using _settings = setup();
    localStorage.setItem("t3code.fileExplorerOpen", "true");
    const onOpenFile = vi.fn();
    await using screen = await render(filePreview("server.ts", null, undefined, { onOpenFile }));

    await userEvent.click(screen.getByRole("treeitem", { name: "server.ts" }));
    expect(onOpenFile).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("treeitem", { name: "client.ts" }));
    expect(onOpenFile).toHaveBeenCalledWith({ host: "local", path: "/workspace/client.ts" });
  });

  it("drops a folder tab's claim on Retry only when its path is a file", async () => {
    using _settings = setup();
    const onFolderIsFile = vi.fn();
    await using screen = await render(
      filePreview("README.md", null, undefined, { isFolder: true, onFolderIsFile }),
    );
    const retry = screen.getByRole("button", { name: "Retry missing root" });

    // A folder that's gone for now stays a folder tab
    await userEvent.click(retry);
    expect(state.statPaths).toHaveBeenCalledTimes(1);
    await state.statPaths.mock.results[0]!.value;
    expect(onFolderIsFile).not.toHaveBeenCalled();

    state.statKind = "file";
    await userEvent.click(retry);
    expect(state.statPaths).toHaveBeenCalledTimes(2);
    await state.statPaths.mock.results[1]!.value;
    expect(onFolderIsFile).toHaveBeenCalledTimes(1);
    expect(state.statPaths).toHaveBeenLastCalledWith(environmentId, "local", [
      "/workspace/README.md",
    ]);
  });
});

describe("source file scroll", () => {
  it("returns a file tab to where it was scrolled after another file was shown", async () => {
    using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const sourceFile = (relativePath: string, lines: number) => {
      const contents = Array.from({ length: lines }, (_, i) => `const line${i} = ${i};`).join("\n");
      state.file = {
        contents,
        version: "v1",
        byteLength: contents.length,
        truncated: false,
        writable: true,
      };
      // The app mounts under StrictMode, whose remount must not wipe the saved offset.
      return (
        <StrictMode>
          <div style={{ height: 400, display: "flex", flexDirection: "column" }}>
            {filePreview(relativePath)}
          </div>
        </StrictMode>
      );
    };
    const scroller = () => document.querySelector<HTMLElement>(".file-preview-virtualizer");

    await using screen = await render(sourceFile("a.ts", 2000));
    await vi.waitFor(() => expect(scroller()?.scrollHeight).toBeGreaterThan(5000));
    scroller()!.scrollTop = 4200;
    await vi.waitFor(() => expect(scroller()?.scrollTop).toBe(4200));

    await screen.rerender(sourceFile("b.ts", 1500));
    await vi.waitFor(() => expect(scroller()?.scrollTop).toBe(0));
    await screen.rerender(sourceFile("a.ts", 2000));

    await vi.waitFor(() => expect(scroller()?.scrollTop).toBe(4200));
  });
});

describe("rendered Markdown task saves", () => {
  it("keeps a truncated read read-only without queuing a replacement", async () => {
    using _settings = setup();
    await using screen = await render(markdownPreview(true));
    using _timers = fakeTimers();
    const checkbox = screen.container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(checkbox).not.toBeNull();
    expect(checkbox.disabled).toBe(true);
    expect(checkbox.readOnly).toBe(true);
    await act(async () => checkbox.click());
    await vi.advanceTimersByTimeAsync(500);
    expect(checkbox.checked).toBe(false);
    expect(state.optimistic).toBeNull();
    expect(state.writeFile).not.toHaveBeenCalled();
  });

  it("still toggles and saves tasks from a complete read", async () => {
    using _settings = setup();
    await using screen = await render(markdownPreview(false));
    using _timers = fakeTimers();
    const checkbox = screen.container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(checkbox).not.toBeNull();
    expect(checkbox.disabled).toBe(false);
    await act(async () => checkbox.click());
    await vi.advanceTimersByTimeAsync(500);
    expect(state.writeFile).toHaveBeenCalledExactlyOnceWith({
      environmentId,
      input: {
        ref: { host: "local", path: "/workspace/tasks.md" },
        contents: "- [x] Keep the rest of this file\n",
        expectedVersion: "v1",
      },
    });
  });
});

describe("ended SSH sessions", () => {
  const ended: FileRef = { host: "ssh-0000000000000001", path: "/etc/nginx/nginx.conf" };
  const live: FileHost = {
    id: "ssh-0000000000000002",
    label: "ubuntu@test-host",
    home: "/home/ubuntu",
  };

  it("keeps unsaved edits in view and moves them only when asked", async () => {
    using _settings = setup();
    state.file = {
      contents: "mine",
      version: "v1",
      byteLength: 4,
      truncated: false,
      writable: true,
    };
    state.readError = new FilesError({ reason: "host-ended" });
    state.hosts = [{ ...live, id: "ssh-0000000000000003", label: "pi@raspberrypi" }, live];
    const onReopenOnHost = vi.fn();
    await using screen = await render(
      filePreview("nginx.conf", null, { file: ended, label: "ubuntu@test-host", onReopenOnHost }),
    );

    await expect
      .element(screen.getByText("The SSH session to ubuntu@test-host ended."))
      .toBeVisible();
    expect(state.moveEdits).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Open in the current session" }));

    const moved = { host: live.id, path: ended.path };
    expect(state.moveEdits).toHaveBeenCalledExactlyOnceWith(environmentId, ended, moved);
    expect(onReopenOnHost).toHaveBeenCalledExactlyOnceWith(moved, "ubuntu@test-host");
  });

  it("stays on the ended tab when the live session has unsaved edits of its own", async () => {
    using _settings = setup();
    state.file = {
      contents: "mine",
      version: "v1",
      byteLength: 4,
      truncated: false,
      writable: true,
    };
    state.readError = new FilesError({ reason: "host-ended" });
    state.hosts = [live];
    state.moveEdits.mockReturnValue(false);
    const onReopenOnHost = vi.fn();
    await using screen = await render(
      filePreview("nginx.conf", null, { file: ended, label: "ubuntu@test-host", onReopenOnHost }),
    );

    await userEvent.click(screen.getByRole("button", { name: "Open in the current session" }));

    expect(state.moveEdits).toHaveBeenCalledOnce();
    expect(onReopenOnHost).not.toHaveBeenCalled();
  });

  it("keeps the live session's label on the tab over the one its link claimed", async () => {
    using _settings = setup();
    state.file = { contents: "x", version: "v1", byteLength: 1, truncated: false, writable: true };
    state.hosts = [{ id: ended.host, label: "ubuntu@staging", home: "/home/ubuntu" }];
    const onHostLabel = vi.fn();
    await using _screen = await render(
      filePreview("nginx.conf", null, {
        file: ended,
        label: "root@prod",
        onReopenOnHost: vi.fn(),
        onHostLabel,
      }),
    );

    await vi.waitFor(() => expect(onHostLabel).toHaveBeenCalledWith("ubuntu@staging"));
  });

  it("offers nothing when no live session reaches the same machine", async () => {
    using _settings = setup();
    state.readError = new FilesError({ reason: "host-ended" });
    state.hosts = [{ ...live, label: "pi@raspberrypi" }];
    await using screen = await render(
      filePreview("nginx.conf", null, {
        file: ended,
        label: "ubuntu@test-host",
        onReopenOnHost: vi.fn(),
      }),
    );

    await expect
      .element(screen.getByText("The SSH session to ubuntu@test-host ended."))
      .toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Open in the current session" }))
      .not.toBeInTheDocument();
  });
});

describe("workspace document previews", () => {
  it("keeps an unchanged document loaded when another workspace change lands", async () => {
    using _settings = setup();
    await using screen = await render(documentPreview("mutation-1", "revision-1"));
    const preview = screen.getByTestId("office-preview");
    await expect.element(preview).toHaveTextContent("/assets/report.docx?mint=1");
    const loaded = preview.element();

    await screen.rerender(documentPreview("mutation-2", "revision-1"));

    expect(state.mintUrl, "an unchanged document re-minted its URL").toHaveBeenCalledOnce();
    expect(screen.container.contains(loaded), "an unchanged document was remounted").toBe(true);
  });

  it("keeps an unchanged document mounted while its revision check reloads", async () => {
    using _settings = setup();
    await using screen = await render(documentPreview("mutation-1", "revision-1"));
    const preview = screen.getByTestId("office-preview");
    await expect.element(preview).toHaveTextContent("/assets/report.docx?mint=1");
    const loaded = preview.element();

    state.assetUrl = { _tag: "Loading" };
    await screen.rerender(filePreview("report.docx", "mutation-1"));
    await screen.rerender(documentPreview("mutation-1", "revision-1"));

    expect(
      state.mintUrl,
      "a reloading revision check re-minted the document URL",
    ).toHaveBeenCalledOnce();
    expect(
      screen.container.contains(loaded),
      "a reloading revision check remounted the document",
    ).toBe(true);
  });

  it("reloads the document when its URL can no longer be minted", async () => {
    using _settings = setup();
    await using screen = await render(documentPreview("mutation-1", "revision-1"));
    const preview = screen.getByTestId("office-preview");
    await expect.element(preview).toHaveTextContent("/assets/report.docx?mint=1");

    state.assetUrl = { _tag: "Failure" };
    await screen.rerender(filePreview("report.docx", "mutation-2"));

    await expect.element(preview).toHaveTextContent("/assets/report.docx?mint=2");
  });

  it("loads the new bytes when the document itself changes", async () => {
    using _settings = setup();
    await using screen = await render(documentPreview("mutation-1", "revision-1"));
    const preview = screen.getByTestId("office-preview");
    await expect.element(preview).toHaveTextContent("/assets/report.docx?mint=1");

    await screen.rerender(documentPreview("mutation-2", "revision-2"));

    await expect.element(preview).toHaveTextContent("/assets/report.docx?mint=2");
  });
});

describe("open file in preview browser", () => {
  it("mints a fresh asset URL on every click so the browser cannot reuse cached bytes", async () => {
    using _settings = setup();
    state.file = {
      version: "page-v1",
      writable: true,
      contents: "<h1>page</h1>",
      byteLength: 13,
      truncated: false,
    };
    await using screen = await render(filePreview("page.html"));
    const button = screen.getByRole("button", { name: "Open file in preview browser" });

    await userEvent.click(button);
    await vi.waitFor(() => expect(state.openedBrowserUrls).toHaveLength(1));
    await userEvent.click(button);
    await vi.waitFor(() => expect(state.openedBrowserUrls).toHaveLength(2));

    expect(state.openedBrowserUrls[1], "the second click reused the first signed URL").not.toBe(
      state.openedBrowserUrls[0],
    );
  });
});

describe("rendered Markdown select all", () => {
  it("selects only the rendered file, including after a task toggle", async () => {
    using _settings = setup();
    await using screen = await render(
      <>
        <p>Transcript text from the chat thread.</p>
        {markdownPreview(false, "- [ ] Task item\n\nRendered file body.\n")}
      </>,
    );
    const expectFileOnlySelection = async () => {
      await userEvent.keyboard(
        isMacPlatform(navigator.platform) ? "{Meta>}a{/Meta}" : "{Control>}a{/Control}",
      );
      const selection = window.getSelection()?.toString() ?? "";
      expect(selection).toContain("Rendered file body.");
      expect(selection).not.toContain("Transcript text from the chat thread.");
    };

    await userEvent.click(screen.getByText("Rendered file body."));
    await expectFileOnlySelection();
    // A toggled checkbox keeps focus on an input inside the preview.
    await userEvent.click(screen.getByRole("checkbox"));
    await expectFileOnlySelection();
  });
});
