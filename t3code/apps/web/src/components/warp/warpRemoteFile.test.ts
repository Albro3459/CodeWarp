import type { EnvironmentId } from "@t3tools/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { appAtomRegistry } from "~/rpc/atomRegistry";

import { fileSaveKey } from "../files/fileSaveSessions";
import {
  getProjectFileContents,
  optimisticFileAtom,
  setProjectFileQueryData,
} from "../files/projectFilesQueryState";
import {
  discardWarpRemoteEditsHere,
  loadWarpRemoteFile,
  saveWarpRemoteEditsHere,
  warpRemoteFileSaveSessions,
  warpRemoteMovedAtom,
  warpRemoteSaveErrorAtom,
  warpRemoteSaveTarget,
} from "./warpRemoteFile";

// The session's scopes come from an HTTP fetch, like the SSH routes below
vi.mock("~/state/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/state/session")>()),
  readEnvironmentScope: () => true,
}));

const ENVIRONMENT = "env-1" as EnvironmentId;
const SOCKET_A = "/Users/me/.ssh/1";
const SOCKET_B = "/Users/me/.ssh/2";

type Host = {
  connection: string | null;
  files: Map<string, string>;
  writes: number;
  /** Holds reads until it resolves, like a slow link */
  slow: Promise<void> | null;
};

/** The SSH routes over two sockets, each to its own host, versioned by text like cksum */
function fakeServer() {
  const hosts = new Map<string, Host>([
    [SOCKET_A, { connection: "a1", files: new Map(), writes: 0, slow: null }],
    [SOCKET_B, { connection: "b1", files: new Map(), writes: 0, slow: null }],
  ]);
  const answer = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    const request = JSON.parse(String(init.body)) as Record<string, string>;
    const host = hosts.get(request.socketPath!)!;
    if (host.connection === null) {
      return answer(410, { reason: "ended", message: "The SSH session ended." });
    }
    const contents = host.files.get(request.path!)!;
    if (url === "/api/warp/ssh/read") {
      await host.slow;
      return answer(200, {
        kind: "file",
        contents,
        version: contents,
        connection: host.connection,
      });
    }
    if (request.connection !== host.connection) {
      return answer(412, { reason: "moved", message: "Read over an earlier SSH session." });
    }
    if (request.version !== contents) return answer(409, { version: contents, current: contents });
    host.files.set(request.path!, request.contents!);
    host.writes += 1;
    return answer(200, { version: request.contents });
  });
  return { hosts, fetch };
}

let server: ReturnType<typeof fakeServer>;
const cleanups: Array<() => void> = [];

beforeEach(() => {
  vi.useFakeTimers();
  server = fakeServer();
  vi.stubGlobal("fetch", server.fetch);
});

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** One remote file, `ubuntu@cloudlaunch:<path>` on both hosts, held open like its tab does */
function openFile(path: string, text: { a: string; b: string }) {
  server.hosts.get(SOCKET_A)!.files.set(path, text.a);
  server.hosts.get(SOCKET_B)!.files.set(path, text.b);
  const target = warpRemoteSaveTarget(
    ENVIRONMENT,
    { socketPath: SOCKET_A, user: "ubuntu", hostname: "cloudlaunch" },
    path,
  );
  cleanups.push(
    appAtomRegistry.mount(optimisticFileAtom(ENVIRONMENT, target.cwd, path)),
    warpRemoteFileSaveSessions.acquire(target, () => undefined),
  );
  const key = fileSaveKey(target);
  return {
    target,
    edit: async (contents: string) => {
      const previous = getProjectFileContents(ENVIRONMENT, target.cwd, path) ?? "";
      setProjectFileQueryData(ENVIRONMENT, target.cwd, path, contents);
      warpRemoteFileSaveSessions.change(target, contents, previous);
      await vi.advanceTimersByTimeAsync(600);
    },
    shown: () => getProjectFileContents(ENVIRONMENT, target.cwd, path),
    moved: () => appAtomRegistry.get(warpRemoteMovedAtom(key)),
    saveError: () => appAtomRegistry.get(warpRemoteSaveErrorAtom(key)),
    onHost: (socket: string) => server.hosts.get(socket)!.files.get(path),
  };
}

describe("remote file edits across SSH connections under one label", () => {
  it("wait for Save here before moving to a sibling host with the same name", async () => {
    const file = openFile("/etc/app.conf", { a: "base\n", b: "base\n" });
    await loadWarpRemoteFile(file.target, SOCKET_A);
    await file.edit("mine\n");
    expect(file.onHost(SOCKET_A)).toBe("mine\n");

    // A's session ends with an edit unsaved. B is byte-identical to A's last save
    server.hosts.get(SOCKET_A)!.connection = null;
    server.hosts.get(SOCKET_B)!.files.set("/etc/app.conf", "mine\n");
    await file.edit("mine, more\n");
    expect(file.saveError()).toMatchObject({ reason: "failed" });

    await loadWarpRemoteFile(file.target, SOCKET_B);
    await vi.advanceTimersByTimeAsync(600);
    expect(file.moved()).toMatchObject({ socketPath: SOCKET_B, connection: "b1" });
    expect(file.onHost(SOCKET_B)).toBe("mine\n");
    expect(file.shown()).toBe("mine, more\n");

    // An edit meanwhile still doesn't reach B
    await file.edit("mine, more again\n");
    expect(server.hosts.get(SOCKET_B)!.writes).toBe(0);

    saveWarpRemoteEditsHere(file.target, SOCKET_B);
    await vi.advanceTimersByTimeAsync(600);
    expect(file.moved()).toBeNull();
    expect(file.onHost(SOCKET_B)).toBe("mine, more again\n");
  });

  it("only act on a banner through the tab whose read raised it", async () => {
    const file = openFile("/etc/other.conf", { a: "base\n", b: "base\n" });
    // Thread 1's tab, over A, hits a conflict
    await loadWarpRemoteFile(file.target, SOCKET_A);
    server.hosts.get(SOCKET_A)!.files.set("/etc/other.conf", "theirs\n");
    await file.edit("mine\n");
    expect(file.saveError()).toMatchObject({ reason: "conflict" });

    // Thread 2's tab reads the same label over B and raises the banner
    await loadWarpRemoteFile(file.target, SOCKET_B);
    expect(file.moved()).toMatchObject({ socketPath: SOCKET_B });

    // Thread 1's buttons, clicked before its own read lands, read over A instead
    saveWarpRemoteEditsHere(file.target, SOCKET_A);
    await vi.advanceTimersByTimeAsync(0);
    expect(file.moved()).toBeNull();
    discardWarpRemoteEditsHere(file.target, SOCKET_A);
    await vi.advanceTimersByTimeAsync(0);
    expect(file.shown()).toBe("mine\n");

    // Its edits still never reach B, and the conflict over A still holds them
    await file.edit("mine, more\n");
    expect(server.hosts.get(SOCKET_B)!.writes).toBe(0);
    expect(file.onHost(SOCKET_A)).toBe("theirs\n");
    expect(file.saveError()).toMatchObject({ reason: "conflict" });
  });

  it("save only through the connection of the tab showing the file", async () => {
    const file = openFile("/etc/third.conf", { a: "base\n", b: "base\n" });
    await loadWarpRemoteFile(file.target, SOCKET_A);
    await file.edit("on a\n");
    expect(server.hosts.get(SOCKET_A)!.writes).toBe(1);

    // Another tab shows the file over B, whose session already ended, so its read never lands
    server.hosts.get(SOCKET_B)!.connection = null;
    await loadWarpRemoteFile(file.target, SOCKET_B);
    await file.edit("typed while B's tab shows it\n");
    expect(server.hosts.get(SOCKET_A)!.writes).toBe(1);
    expect(file.onHost(SOCKET_A)).toBe("on a\n");

    // Once B answers, the edits wait for its banner
    server.hosts.get(SOCKET_B)!.connection = "b2";
    await loadWarpRemoteFile(file.target, SOCKET_B);
    expect(file.moved()).toMatchObject({ socketPath: SOCKET_B, connection: "b2" });
    discardWarpRemoteEditsHere(file.target, SOCKET_B);
    await vi.advanceTimersByTimeAsync(600);
    expect(file.shown()).toBe("base\n");
    await file.edit("on b\n");
    expect(file.onHost(SOCKET_B)).toBe("on b\n");
    expect(file.onHost(SOCKET_A)).toBe("on a\n");
  });

  it("send edits again when their own connection reads after another tab refused them", async () => {
    const file = openFile("/etc/fourth.conf", { a: "base\n", b: "base\n" });
    await loadWarpRemoteFile(file.target, SOCKET_A);
    // Typed over A, then thread 2 shows the file over B before the save goes out
    setProjectFileQueryData(ENVIRONMENT, file.target.cwd, "/etc/fourth.conf", "mine\n");
    warpRemoteFileSaveSessions.change(file.target, "mine\n", "base\n");
    await loadWarpRemoteFile(file.target, SOCKET_B);
    await vi.advanceTimersByTimeAsync(600);
    expect(file.onHost(SOCKET_A)).toBe("base\n");

    // Back in thread 1, its read over A sends them
    await loadWarpRemoteFile(file.target, SOCKET_A);
    await vi.advanceTimersByTimeAsync(600);
    expect(file.moved()).toBeNull();
    expect(file.onHost(SOCKET_A)).toBe("mine\n");
    expect(server.hosts.get(SOCKET_B)!.writes).toBe(0);
  });

  it("drop a read that lands after a newer one from another tab", async () => {
    const file = openFile("/etc/fifth.conf", { a: "on a\n", b: "on b\n" });
    await loadWarpRemoteFile(file.target, SOCKET_A);
    let answer = () => {};
    server.hosts.get(SOCKET_A)!.slow = new Promise((resolve) => (answer = resolve));
    const slowRead = loadWarpRemoteFile(file.target, SOCKET_A);
    await loadWarpRemoteFile(file.target, SOCKET_B);
    answer();
    await slowRead;
    expect(file.shown()).toBe("on b\n");

    await file.edit("on b, edited\n");
    expect(file.onHost(SOCKET_B)).toBe("on b, edited\n");
    expect(file.onHost(SOCKET_A)).toBe("on a\n");
  });
});
