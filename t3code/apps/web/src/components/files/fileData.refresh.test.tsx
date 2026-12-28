import { AuthFilesystemReadScope, type AuthSessionState } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type FileRef,
  FilesError,
  type FilesErrorReason,
  type FilesReadResult,
} from "@t3tools/contracts/files";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { Msg } from "gt-react";

const language = vi.hoisted(() => ({ locale: "en" }));
vi.mock("gt-react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("gt-react")>();
  return {
    ...actual,
    useMessages: () => (message: string | Msg) =>
      language.locale === "de" && message === "This environment is not connected."
        ? "Diese Umgebung ist nicht verbunden."
        : actual.mSource(message),
  };
});

const authorizationMocks = vi.hoisted(() => ({
  sessionAtom: null as Atom.Atom<
    AsyncResult.AsyncResult<Pick<AuthSessionState, "authenticated" | "scopes">, Error>
  > | null,
  phase: "connected" as "connected" | "offline",
}));

vi.mock("~/state/session", () => ({
  environmentSession: { sessionStateAtom: () => authorizationMocks.sessionAtom },
}));

vi.mock("~/state/presentation", () => ({
  useEnvironmentConnection: () => ({
    isReady: true,
    connection: { phase: authorizationMocks.phase, error: null },
  }),
}));

const filesMocks = vi.hoisted(() => ({
  list: vi.fn(),
  optimisticFile: vi.fn(),
  read: vi.fn(),
}));

const atomHooks = vi.hoisted(() => ({
  registry: null as {
    get(atom: object): unknown;
    refresh(atom: object): void;
  } | null,
}));

const reactHooks = vi.hoisted(() => {
  let cursor = 0;
  let refs: Array<{ current: unknown }> = [];
  const nextIndex = () => cursor++;

  return {
    beginRender() {
      cursor = 0;
    },
    reset() {
      cursor = 0;
      refs = [];
    },
    useCallback<A>(callback: A): A {
      nextIndex();
      return callback;
    },
    useEffect(effect: () => void): void {
      nextIndex();
      effect();
    },
    useRef<A>(initialValue: A): { current: A } {
      const index = nextIndex();
      refs[index] ??= { current: initialValue };
      return refs[index] as { current: A };
    },
  };
});

vi.mock("@effect/atom-react", () => ({
  useAtomRefresh: (atom: object) => () => {
    atomHooks.registry?.refresh(atom);
  },
  useAtomValue: (atom: object) => atomHooks.registry?.get(atom),
}));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useCallback: reactHooks.useCallback,
    useEffect: reactHooks.useEffect,
    useMemo: <A,>(factory: () => A) => factory(),
    useRef: reactHooks.useRef,
  };
});

vi.mock("~/state/files", () => ({
  filesEnvironment: filesMocks,
}));

vi.mock("~/state/queries", () => ({
  useDebouncedValue: <A,>(value: A) => value,
}));

import { useWorkspaceMutationRefresh } from "~/hooks/useWorkspaceMutationRefresh";
import type { OptimisticFile } from "@t3tools/client-runtime/state/files";
import { useFileQuery, useFolderListing } from "./fileData";

const environmentId = EnvironmentId.make("environment-1");
const ref: FileRef = { host: "local", path: "/repo/src/preview.ts" };

function deferred<A>() {
  let resolve!: (value: A) => void;
  const promise = new Promise<A>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

function file(contents: string): FilesReadResult {
  return { contents, version: "v1", byteLength: contents.length, truncated: false, writable: true };
}

async function flushEffects(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe("file query refresh", () => {
  beforeEach(() => {
    language.locale = "en";
    authorizationMocks.sessionAtom = Atom.make(
      AsyncResult.success({ authenticated: true, scopes: [AuthFilesystemReadScope] }),
    );
    authorizationMocks.phase = "connected";
    filesMocks.list.mockReset();
    filesMocks.optimisticFile.mockReset();
    filesMocks.read.mockReset();
    reactHooks.reset();
  });

  it("does not query or expose optimistic file contents without read permission", () => {
    authorizationMocks.sessionAtom = Atom.make(
      AsyncResult.success({ authenticated: true, scopes: [] }),
    );
    const registry = AtomRegistry.make();
    atomHooks.registry = registry;
    filesMocks.optimisticFile.mockReturnValue(Atom.make({ data: file("cached contents") }));
    try {
      const query = useFileQuery(environmentId, ref);
      expect(filesMocks.read).not.toHaveBeenCalled();
      expect(query.data).toBeNull();
      expect(query.error).toBe("This connection cannot read host files.");
      expect(query.isPending).toBe(false);
      const entries = useFolderListing(environmentId, { host: "local", path: "/repo" }, null);
      expect(filesMocks.list).not.toHaveBeenCalled();
      expect(entries.folder).toBeNull();
      expect(entries.error).toBe("This connection cannot read host files.");
      expect(entries.isPending).toBe(false);
    } finally {
      registry.dispose();
      atomHooks.registry = null;
    }
  });

  it("updates disconnected file and folder errors when the language changes", () => {
    authorizationMocks.sessionAtom = Atom.make(AsyncResult.initial());
    authorizationMocks.phase = "offline";
    const registry = AtomRegistry.make();
    atomHooks.registry = registry;
    filesMocks.optimisticFile.mockReturnValue(Atom.make(null));
    try {
      expect(useFileQuery(environmentId, ref).error).toBe("This environment is not connected.");
      expect(useFolderListing(environmentId, { host: "local", path: "/repo" }, null).error).toBe(
        "This environment is not connected.",
      );
      language.locale = "de";
      expect(useFileQuery(environmentId, ref).error).toBe("Diese Umgebung ist nicht verbunden.");
      expect(useFolderListing(environmentId, { host: "local", path: "/repo" }, null).error).toBe(
        "Diese Umgebung ist nicht verbunden.",
      );
    } finally {
      registry.dispose();
      atomHooks.registry = null;
    }
  });

  it("refetches a listing when the workspace mutation changes, not when it is first read", async () => {
    let fetches = 0;
    const listing = Atom.make(() => {
      fetches += 1;
      return AsyncResult.success({ folders: [] });
    }).pipe(Atom.keepAlive);
    filesMocks.list.mockReturnValue(listing);
    const registry = AtomRegistry.make();
    atomHooks.registry = registry;
    const read = (mutationId: string | null) =>
      useFolderListing(environmentId, { host: "local", path: "/repo/src" }, mutationId);

    try {
      read("mutation-1");
      read("mutation-1");
      expect(fetches).toBe(1);

      read("mutation-2");
      // The refetch runs after the render that read the new revision; a reader that is not
      // subscribed sees it on its next read.
      await Promise.resolve();
      read("mutation-2");
      expect(fetches).toBe(2);
    } finally {
      registry.dispose();
      atomHooks.registry = null;
    }
  });

  it("replaces an in-flight initial read when a workspace mutation arrives", async () => {
    const requests: Array<ReturnType<typeof deferred<FilesReadResult>>> = [];
    const readAtom = Atom.make(
      Effect.promise(() => {
        const request = deferred<FilesReadResult>();
        requests.push(request);
        return request.promise;
      }),
    ).pipe(Atom.swr({ staleTime: 30_000, revalidateOnMount: true }));
    const registry = AtomRegistry.make();
    const unmount = registry.mount(readAtom);
    filesMocks.read.mockReturnValue(readAtom);
    filesMocks.optimisticFile.mockReturnValue(Atom.make(null));
    atomHooks.registry = registry;
    let renderedContents: string | null = null;

    const render = (mutationId: string | null) => {
      reactHooks.beginRender();
      const query = useFileQuery(environmentId, ref);
      expect(query.readError).toBeNull();
      renderedContents = query.data?.contents ?? null;
      useWorkspaceMutationRefresh({
        mutationId,
        refresh: query.refresh,
        resourceKey: "file:environment-1:local:/repo/src/preview.ts",
      });
    };

    try {
      render(null);
      await flushEffects();
      expect(requests).toHaveLength(1);

      render("mutation-1");
      await flushEffects();
      expect(requests).toHaveLength(2);

      requests[1]!.resolve(file("fresh"));
      await flushEffects();
      render("mutation-1");
      expect(renderedContents).toBe("fresh");

      requests[0]!.resolve(file("stale"));
      await flushEffects();
      render("mutation-1");
      expect(renderedContents).toBe("fresh");
    } finally {
      unmount();
      registry.dispose();
      atomHooks.registry = null;
    }
  });

  it("confirms files from reads and preserves that identity until a definitive folder result", () => {
    const contents = file("# readme");
    const success = AsyncResult.success(contents);
    const failure = (reason: FilesErrorReason, cached = false) =>
      AsyncResult.failure(Cause.fail(new FilesError({ reason, path: ref.path })), {
        previousSuccess: cached ? Option.some(success) : Option.none(),
      });
    const states = [
      ["initial read", AsyncResult.initial(true), false, false, null],
      ["unknown path", failure("failed"), false, false, null],
      ["binary file", failure("binary"), true, false, null],
      ["read success", success, true, false, contents],
      ["pending refresh", AsyncResult.waiting(success), true, false, contents],
      ["transient refresh failure", failure("failed", true), true, false, contents],
      ["became a folder", failure("not-file", true), false, true, contents],
      // Its live editor would autosave the old contents back
      ["deleted or renamed", failure("missing", true), false, false, null],
      ["replaced by a binary file", failure("binary", true), true, false, null],
      ["grew too large", failure("too-large", true), false, false, null],
      ["no longer readable", failure("denied", true), false, false, null],
    ] as const;
    const readAtom = Atom.make<AsyncResult.AsyncResult<FilesReadResult, FilesError>>(
      AsyncResult.initial(true),
    );
    const registry = AtomRegistry.make();
    const unmount = registry.mount(readAtom);
    filesMocks.read.mockReturnValue(readAtom);
    filesMocks.optimisticFile.mockReturnValue(Atom.make(null));
    atomHooks.registry = registry;

    try {
      for (const [label, result, isFile, isNotFile, data] of states) {
        registry.set(readAtom, result);
        reactHooks.beginRender();
        const query = useFileQuery(environmentId, ref);
        expect(query.isFile, label).toBe(isFile);
        expect(query.isNotFile, label).toBe(isNotFile);
        expect(query.data, label).toBe(data);
        expect(query.isPending, label).toBe(result.waiting);
      }
    } finally {
      unmount();
      registry.dispose();
      atomHooks.registry = null;
    }
  });

  it("shows only a draft over a read the host refused or cut short, and says why", () => {
    const draft = file("my draft");
    const saved = file("saved");
    const large = { ...file("first MiB"), truncated: true };
    const failed = (reason: "denied" | "host-ended", previous: FilesReadResult, waiting = false) =>
      AsyncResult.failure<FilesReadResult, FilesError>(
        Cause.fail(new FilesError({ reason, path: ref.path })),
        { previousSuccess: Option.some(AsyncResult.success(previous)), waiting },
      );
    const denied = (waiting: boolean) => failed("denied", file("old text"), waiting);
    const readAtom = Atom.make<AsyncResult.AsyncResult<FilesReadResult, FilesError>>(denied(false));
    const overlayAtom = Atom.make<OptimisticFile | null>(null);
    const savedOverlay = { saved: true, data: saved, confirmingQuery: readAtom } as const;
    const cases = [
      [
        "a draft",
        denied(false),
        { saved: false, data: draft },
        draft,
        `Permission denied: ${ref.path}`,
      ],
      ["just-saved text", denied(false), savedOverlay, null, null],
      ["saved text while its read is asked again", denied(true), savedOverlay, saved, null],
      ["no overlay", denied(false), null, null, null],
      [
        "a draft over a large file",
        AsyncResult.success(large),
        { saved: false, data: draft },
        draft,
        `${ref.path} is too large to edit.`,
      ],
      ["a large file", AsyncResult.success(large), null, large, null],
      [
        "a draft over an ended session that last read a large file",
        failed("host-ended", large),
        { saved: false, data: draft },
        draft,
        null,
      ],
    ] as const;
    const registry = AtomRegistry.make();
    const unmount = registry.mount(readAtom);
    filesMocks.read.mockReturnValue(readAtom);
    filesMocks.optimisticFile.mockReturnValue(overlayAtom);
    atomHooks.registry = registry;

    try {
      for (const [label, read, overlay, data, draftRefusal] of cases) {
        registry.set(readAtom, read);
        registry.set(overlayAtom, overlay);
        reactHooks.beginRender();
        const query = useFileQuery(environmentId, ref);
        expect(query.data, label).toEqual(data);
        expect(query.draftRefusal?.message ?? null, label).toBe(draftRefusal);
      }
    } finally {
      unmount();
      registry.dispose();
      atomHooks.registry = null;
    }
  });
});
