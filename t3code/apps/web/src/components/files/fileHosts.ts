import { useAtomValue } from "@effect/atom-react";
import { AuthTerminalOperateScope, type EnvironmentId, type FileHostId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";
import { useState } from "react";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { filesEnvironment } from "~/state/files";
import { useEnvironmentQuery } from "~/state/query";
import { useEnvironmentScope } from "~/state/session";

import { fileRefreshRevision } from "./fileHosts.logic";

const ZERO_ATOM = Atom.make(0);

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
 * The revision a file or folder re-reads under: workspace mutations on this machine, and over SSH
 * window focus, `bumpFileHostRevision` and the end of the thread's turn
 */
export function useFileRefreshRevision(
  environmentId: EnvironmentId,
  host: FileHostId | null,
  workspaceMutationId: string | null,
  settledRunId: string | null,
): string | null {
  const isSsh = host !== null && host !== "local";
  const focusCount = useAtomValue(isSsh ? windowFocusCountAtom : ZERO_ATOM);
  const hostRevision = useAtomValue(isSsh ? hostRevisionAtom(environmentId, host) : ZERO_ATOM);
  // A turn starting clears the settled run, which must not re-read anything
  const [lastSettledRunId, setLastSettledRunId] = useState(settledRunId);
  if (settledRunId !== null && settledRunId !== lastSettledRunId) {
    setLastSettledRunId(settledRunId);
  }
  return host === null
    ? workspaceMutationId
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

/** `user@hostname` for an SSH host: the tab's own, else the live session's */
export function useFileHostLabel(
  environmentId: EnvironmentId,
  host: FileHostId | null,
  label: string | undefined,
): string | undefined {
  const { hosts } = useFileHosts(
    environmentId,
    host !== null && host !== "local" && label === undefined,
  );
  if (host === null || host === "local") return undefined;
  return label ?? hosts.find((entry) => entry.id === host)?.label;
}
