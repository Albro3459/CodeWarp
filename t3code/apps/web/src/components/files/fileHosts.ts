import { useAtomValue } from "@effect/atom-react";
import { AuthTerminalOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { type FileHost, type FileHostId, fileRefLabel } from "@t3tools/contracts/files";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useEffect, useRef, useState } from "react";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useQuietThreadVisibleTurnItemsValue } from "~/state/entities";
import { filesEnvironment } from "~/state/files";
import { useEnvironmentQuery } from "~/state/query";
import { useEnvironmentScope } from "~/state/session";

import { fileRefreshRevision, selectSshFileWrites } from "./fileHosts.logic";
import { parseSshFileLink } from "./sshFileLink";

const ZERO_ATOM = Atom.make(0);

// Counts focus coming back from Warp's iframe too, where a file may have been edited with vim
const windowFocusCountAtom = Atom.make((get) => {
  const onFocus = () => get.setSelf(Option.getOrElse(get.self<number>(), () => 0) + 1);
  window.addEventListener("focus", onFocus);
  get.addFinalizer(() => window.removeEventListener("focus", onFocus));
  return 0;
}).pipe(Atom.keepAlive, Atom.withLabel("file-hosts:window-focus-count"));

const hostRevisionFamily = Atom.family((key: string) =>
  Atom.make(0).pipe(Atom.keepAlive, Atom.withLabel(`file-hosts:revision:${key}`)),
);

const hostRevisionAtom = (environmentId: EnvironmentId, host: FileHostId) =>
  hostRevisionFamily(JSON.stringify([environmentId, host]));

/** Re-reads every open file and folder on an SSH host, as after the refresh button or an agent's write there */
export function bumpFileHostRevision(environmentId: EnvironmentId, host: FileHostId): void {
  appAtomRegistry.update(hostRevisionAtom(environmentId, host), (revision) => revision + 1);
}

/**
 * The revisions a file or folder re-reads under: workspace mutations on this machine, and over SSH
 * `bumpFileHostRevision`, the end of the thread's turn and, for text and listings, window focus
 */
export function useFileRefreshRevision(
  environmentId: EnvironmentId,
  host: FileHostId | null,
  workspaceMutationId: string | null,
  settledRunId: string | null,
): { readonly read: string | null; readonly assets: string | null } {
  const isSsh = host !== null && host !== "local";
  const focusCount = useAtomValue(isSsh ? windowFocusCountAtom : ZERO_ATOM);
  const hostRevision = useAtomValue(isSsh ? hostRevisionAtom(environmentId, host) : ZERO_ATOM);
  // A turn starting clears the settled run, which must not re-read anything
  const [lastSettledRunId, setLastSettledRunId] = useState(settledRunId);
  if (settledRunId !== null && settledRunId !== lastSettledRunId) {
    setLastSettledRunId(settledRunId);
  }
  return host === null
    ? { read: workspaceMutationId, assets: workspaceMutationId }
    : fileRefreshRevision(host, workspaceMutationId, {
        focusCount,
        hostRevision,
        settledRunId: lastSettledRunId,
      });
}

/** Live Warp SSH sessions, for callers with terminal access */
export function useFileHosts(environmentId: EnvironmentId, enabled = true) {
  const canOperateTerminal = useEnvironmentScope(environmentId, AuthTerminalOperateScope);
  const result = useEnvironmentQuery(
    enabled && canOperateTerminal ? filesEnvironment.hosts({ environmentId, input: {} }) : null,
  );
  return {
    canOperateTerminal,
    hosts: result.data?.hosts ?? [],
    isPending: result.isPending,
    error: result.error,
    refresh: result.refresh,
  };
}

/** The live session, undefined on this machine or once the session ends */
export function useLiveFileHost(
  environmentId: EnvironmentId,
  host: FileHostId | null,
): FileHost | undefined {
  const { hosts } = useFileHosts(environmentId, host !== null && host !== "local");
  return host === null || host === "local" ? undefined : hosts.find((entry) => entry.id === host);
}

/** The live session from the last host list read, without asking the server */
export function cachedFileHost(
  environmentId: EnvironmentId,
  host: FileHostId,
): FileHost | undefined {
  const atom = filesEnvironment.hosts({ environmentId, input: {} });
  const key = Atom.isSerializable(atom) ? atom[Atom.SerializableTypeId].key : atom;
  // Reading an atom with no node would start a request
  if (!appAtomRegistry.getNodes().has(key)) return undefined;
  return Option.getOrUndefined(AsyncResult.value(appAtomRegistry.get(atom)))?.hosts.find(
    (entry) => entry.id === host,
  );
}

/**
 * `user@hostname:/path` for a `t3-ssh://` link, naming the live session when T3 knows it, since a
 * link's own label is only what its writer claimed. Other paths come back as given
 */
export function sshFileLinkHover(path: string, environmentId: EnvironmentId | null): string {
  const parsed = parseSshFileLink(path);
  if (parsed === null) return path;
  const live =
    environmentId === null ? undefined : cachedFileHost(environmentId, parsed.ref.host)?.label;
  return fileRefLabel(parsed.ref, live ?? parsed.label);
}

/** Re-reads an SSH host's open files and folders once an agent's `t3_files_write` there finishes */
export function useAgentFileWriteRefresh(
  environmentId: EnvironmentId,
  threadRef: ScopedThreadRef | null,
): void {
  const writes = useQuietThreadVisibleTurnItemsValue(threadRef, selectSshFileWrites);
  // Writes already in the thread when it opened changed nothing since its files were read
  const handledRef = useRef<Set<string> | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- bumps a host's revision atom, outside React, for each newly finished agent write
  useEffect(() => {
    const handled = handledRef.current;
    if (handled === null) {
      handledRef.current = new Set(writes.map((write) => write.id));
      return;
    }
    for (const write of writes) {
      if (handled.has(write.id)) continue;
      handled.add(write.id);
      bumpFileHostRevision(environmentId, write.host);
    }
  }, [environmentId, writes]);
}
