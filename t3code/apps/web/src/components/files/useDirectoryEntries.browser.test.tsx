import { RegistryContext } from "@effect/atom-react";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { FilesListResult } from "@t3tools/contracts/files";
import type { ProjectEntry } from "@t3tools/contracts/project";
import { useEffect } from "react";
import { act, render } from "../../../test/render";
import { expect, it, vi } from "vite-plus/test";

const { listFolders, mocks } = vi.hoisted(() => ({
  listFolders: vi.fn(),
  mocks: {
    reconnect: false,
    reachable: null as unknown as Atom.Writable<boolean>,
    connectedSession: null as unknown as Atom.Writable<number>,
  },
}));
vi.mock("~/connection/catalog", () => ({
  environmentCatalog: {
    sessionGenerationAtom: () => Atom.make((get) => get(mocks.connectedSession)),
  },
}));
vi.mock("./fileData", () => ({ listFolders }));

import { useDirectoryEntries } from "./useDirectoryEntries";

const ROOT = "/workspace";

const listed = (path: string, entries: readonly ProjectEntry[], truncated = false) => ({
  _tag: "listed" as const,
  path,
  entries: entries.map((entry) => ({
    name: entry.path.slice(entry.path.lastIndexOf("/") + 1),
    kind: entry.kind,
  })),
  truncated,
  writable: true,
});

function setup() {
  mocks.reconnect = false;
  mocks.reachable = Atom.make(false);
  mocks.connectedSession = Atom.make(1);
  let view!: ReturnType<typeof useDirectoryEntries>;
  /** One per request, with the folders it lists relative to the root */
  const calls: Array<{
    paths: readonly string[];
    limit: number | undefined;
    /** `truncated` names the folders whose listing stopped at the cap */
    resolve: (
      byPath: Readonly<Record<string, readonly ProjectEntry[]>>,
      truncated?: readonly string[],
    ) => void;
  }> = [];
  const inFlight = new Map<string, Promise<unknown>>();
  function HookProbe() {
    const result = useDirectoryEntries(EnvironmentId.make("files-test"), {
      host: "local",
      path: ROOT,
    });
    useEffect(() => {
      view = result;
    });
    return null;
  }

  /** Answers a one-folder request */
  async function settle(index: number, entries: readonly ProjectEntry[] = []) {
    const call = calls[index]!;
    expect(call.paths).toHaveLength(1);
    await act(async () => call.resolve({ [call.paths[0]!]: entries }));
  }

  listFolders.mockReset().mockImplementation((_environmentId, _host, paths: string[], limit) => {
    const relative = paths.map((path) => (path === ROOT ? "" : path.slice(ROOT.length + 1)));
    if (mocks.reconnect) {
      return Promise.resolve({
        joined: false,
        result: appAtomRegistry.get(mocks.reachable)
          ? AsyncResult.success({
              folders: [listed(paths[0]!, [{ path: "README.md", kind: "file" }])],
            } satisfies FilesListResult)
          : AsyncResult.failure(Cause.fail(new Error("Environment is reconnecting."))),
      });
    }
    const key = paths.join("\n");
    const pending = inFlight.get(key);
    if (pending) return pending.then((result) => ({ result, joined: true }));
    const request = new Promise((resolve) => {
      calls.push({
        paths: relative,
        limit,
        resolve: (byPath, truncated = []) =>
          resolve(
            AsyncResult.success({
              folders: paths.map((path, index) =>
                listed(path, byPath[relative[index]!] ?? [], truncated.includes(relative[index]!)),
              ),
            } satisfies FilesListResult),
          ),
      });
    }).finally(() => inFlight.delete(key));
    inFlight.set(key, request);
    return request.then((result) => ({ result, joined: false }));
  });
  return {
    Probe: () => (
      <RegistryContext.Provider value={appAtomRegistry}>
        <HookProbe />
      </RegistryContext.Provider>
    ),
    settle,
    calls,
    get view() {
      return view;
    },
  };
}

it("rescans mutations during both the initial listing and the follow-up", async () => {
  const state = setup();
  // The hook probe does not navigate.
  await using _screen = await render(<state.Probe />, { router: false });
  await act(async () => state.view.refresh());
  await state.settle(0);
  expect(state.calls).toHaveLength(2);
  await act(async () => {
    state.view.refresh();
    state.view.refresh();
  });
  await state.settle(1);
  expect(state.calls).toHaveLength(3);
  const entry = { path: "latest.txt", kind: "file" } as const;
  await state.settle(2, [entry]);
  expect(state.view.entries).toEqual([entry]);
  expect(state.view.isPending).toBe(false);

  const folder = { path: "src", kind: "directory" } as const;
  const child = { path: "src/new.ts", kind: "file" } as const;
  await act(async () => {
    void state.view.load("src");
  });
  await state.settle(3, [child]);
  await act(async () => {
    void state.view.load("", true);
  });
  await state.settle(4, [folder]);
  expect(state.view.entries).toEqual([folder, child]);
});

it("says when a folder stops at its cap, and lists more of it through refreshes", async () => {
  const state = setup();
  // The hook probe does not navigate.
  await using _screen = await render(<state.Probe />, { router: false });
  const first = { path: "a.txt", kind: "file" } as const;
  const second = { path: "b.txt", kind: "file" } as const;
  await act(async () => state.calls[0]!.resolve({ "": [first] }, [""]));
  expect(state.view.truncatedDirectories).toEqual([{ path: "", count: 1 }]);

  await act(async () => state.view.showMore(""));
  expect(state.calls.map((call) => call.limit)).toEqual([undefined, 10000]);
  await act(async () => state.calls[1]!.resolve({ "": [first, second] }));
  expect(state.view.entries).toEqual([first, second]);
  expect(state.view.truncatedDirectories).toEqual([]);

  await act(async () => state.view.refresh());
  expect(state.calls[2]!.limit).toBe(10000);
});

it("shares the follow-up promise and does not resolve callers before the final listing", async () => {
  const state = setup();
  // The hook probe does not navigate.
  await using _screen = await render(<state.Probe />, { router: false });
  let completed = false;
  const first = state.view.load("", true);
  const second = state.view.load("", true);
  expect(second).toBe(first);
  void first.then(() => {
    completed = true;
  });
  await state.settle(0);
  expect(completed).toBe(false);
  await state.settle(1);
  expect(completed).toBe(true);
});

it("lists every folder asked for in the same task in one request", async () => {
  const folders = Array.from({ length: 8 }, (_, index) => ({
    path: `folder-${index}`,
    kind: "directory" as const,
  }));
  const state = setup();
  // The hook probe does not navigate.
  await using _screen = await render(<state.Probe />, { router: false });
  await state.settle(0, folders);
  await act(async () => {
    for (const folder of folders) void state.view.load(folder.path);
  });
  expect(state.calls).toHaveLength(2);
  expect(state.calls[1]!.paths).toEqual(folders.map((folder) => folder.path));
  await act(async () => state.calls[1]!.resolve({}));

  // A refresh reads the root, and the folders on screen as their rows revalidate them
  await act(async () => {
    state.view.refresh();
    for (const folder of folders) state.view.revalidate(folder.path);
  });
  expect(state.calls).toHaveLength(3);
  expect(state.calls[2]!.paths).toEqual(["", ...folders.map((folder) => folder.path)]);
  await act(async () => state.calls[2]!.resolve({ "": folders }));

  // Folders read since the refresh are not stale, and a refresh alone reads only the root
  await act(async () => {
    for (const folder of folders) state.view.revalidate(folder.path);
  });
  expect(state.calls).toHaveLength(3);
  await act(async () => state.view.refresh());
  expect(state.calls).toHaveLength(4);
  expect(state.calls[3]!.paths).toEqual([""]);
  await act(async () => state.calls[3]!.resolve({ "": folders }));
  expect(state.view.isPending).toBe(false);
});

it("refreshes the root, and another folder only once one of its rows is on screen", async () => {
  const state = setup();
  // The hook probe does not navigate.
  await using _screen = await render(<state.Probe />, { router: false });
  const folders = ["src", "src/ui", "docs"].map((path) => ({ path, kind: "directory" as const }));
  const listing = (path: string) =>
    folders.filter((folder) => folder.path.slice(0, folder.path.lastIndexOf("/") + 1) === path);
  await state.settle(0, listing(""));
  await act(async () => {
    for (const folder of folders) void state.view.load(folder.path);
  });
  await act(async () => state.calls[1]!.resolve({ src: listing("src/") }));

  await act(async () => {
    state.view.refresh();
    state.view.refresh();
  });
  expect(state.calls.slice(2).map((call) => call.paths)).toEqual([[""]]);
  await act(async () => {
    state.view.revalidate("src/ui");
    state.view.revalidate("src/ui");
  });
  expect(state.calls.slice(2).map((call) => call.paths)).toEqual([[""], ["src/ui", "src"]]);
  await state.settle(2, listing(""));
  await act(async () => state.calls[3]!.resolve({ src: listing("src/") }));
  await state.settle(4, listing(""));
  expect(state.calls).toHaveLength(5); // The second refresh reads the root once more; `docs` is never read.
  expect(state.view.entries.map((entry) => entry.path)).toEqual(["src", "src/ui", "docs"]);
  expect(state.view.isPending).toBe(false);
});

it("forgets that a removed folder was stale", async () => {
  const state = setup();
  // The hook probe does not navigate.
  await using _screen = await render(<state.Probe />, { router: false });
  const folder = { path: "src", kind: "directory" } as const;
  await state.settle(0, [folder]);
  await act(async () => {
    void state.view.load("src");
  });
  await state.settle(1);

  await act(async () => state.view.refresh());
  await state.settle(2);
  await act(async () => state.view.refresh());
  await state.settle(3, [folder]);
  // The folder came back unopened, so its row on screen has nothing to read again.
  await act(async () => state.view.revalidate("src"));
  expect(state.calls).toHaveLength(4);
});

it("does not start a queued follow-up after unmount", async () => {
  const state = setup();
  // The hook probe does not navigate.
  await using screen = await render(<state.Probe />, { router: false });
  await act(async () => state.view.refresh());
  await screen.unmount();
  await state.settle(0);
  expect(state.calls).toHaveLength(1);
});

function ReconnectProbe() {
  const directory = useDirectoryEntries(EnvironmentId.make("env-files"), {
    host: "local",
    path: ROOT,
  });
  return (
    <output>{directory.error ?? directory.entries.map((entry) => entry.path).join(",")}</output>
  );
}

it("reads a folder that failed while unreachable again once a new session is up", async () => {
  setup();
  mocks.reconnect = true;
  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <ReconnectProbe />
    </RegistryContext.Provider>,
    // The hook probe does not navigate.
    { router: false },
  );
  await expect.element(screen.getByText("Environment is reconnecting.")).toBeInTheDocument();
  await act(() => {
    appAtomRegistry.set(mocks.reachable, true);
    appAtomRegistry.set(mocks.connectedSession, 2);
  });
  await expect.element(screen.getByText("README.md")).toBeInTheDocument();
});

it("drops a removed folder's answer and lists it again when it reappears", async () => {
  const state = setup();
  // The hook probe does not navigate.
  await using _screen = await render(<state.Probe />, { router: false });
  const folder = { path: "src", kind: "directory" } as const;
  await state.settle(0, [folder]);
  await act(async () => {
    void state.view.load("src");
  });
  await state.settle(1, [{ path: "src/old.ts", kind: "file" }]);

  await act(async () => {
    state.view.refresh();
    state.view.revalidate("src");
  });
  expect(state.calls[2]!.paths).toEqual(["", "src"]);
  await act(async () =>
    state.calls[2]!.resolve({ "": [], src: [{ path: "src/old.ts", kind: "file" }] }),
  );
  expect(state.view.entries).toEqual([]);

  await act(async () => state.view.refresh());
  await state.settle(3, [folder]);
  expect(state.view.entries).toEqual([folder]);
  await act(async () => {
    void state.view.load("src");
  });
  await state.settle(4, [{ path: "src/new.ts", kind: "file" }]);
  expect(state.view.entries).toEqual([folder, { path: "src/new.ts", kind: "file" }]);
  expect(state.view.isPending).toBe(false);
});

it("reads again the listings a new explorer joins that a closed one left pending", async () => {
  const state = setup();
  // The hook probe does not navigate.
  await using screen = await render(<state.Probe key="closed" />, { router: false });
  await act(async () => {
    void state.view.load("src");
  });
  await screen.rerender(<state.Probe key="reopened" />);
  await act(async () => {
    void state.view.load("src");
  });
  expect(state.calls.map((call) => call.paths)).toEqual([[""], ["src"]]);

  const folder = { path: "src", kind: "directory" } as const;
  const known = { path: "src/a.ts", kind: "file" } as const;
  const added = { path: "src/b.ts", kind: "file" } as const;
  await state.settle(0, [folder]);
  await state.settle(1, [known]);
  expect(state.calls.map((call) => call.paths)).toEqual([[""], ["src"], [""], ["src"]]);
  await state.settle(2, [folder]);
  await state.settle(3, [known, added]);
  expect(state.calls).toHaveLength(4);
  expect(state.view.entries).toEqual([folder, known, added]);
  expect(state.view.isPending).toBe(false);
});
