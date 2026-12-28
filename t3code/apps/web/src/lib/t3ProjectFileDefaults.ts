import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { FilesError } from "@t3tools/contracts/files";
import type { T3ProjectFile } from "@t3tools/contracts/t3ProjectFile";
import { parseT3ProjectFile } from "@t3tools/shared/t3ProjectFile";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import {
  fileQueryAtom,
  optimisticFileAtom,
  t3ProjectFileContents,
  t3ProjectFileRef,
} from "~/components/files/fileData";
import { appAtomRegistry } from "~/rpc/atomRegistry";

const isFilesError = Schema.is(FilesError);

function toT3ProjectFile(
  environmentId: EnvironmentId,
  workspaceRoot: string,
): T3ProjectFile | null | undefined {
  const ref = t3ProjectFileRef(workspaceRoot);
  const result = appAtomRegistry.get(fileQueryAtom(environmentId, ref));
  const optimistic = appAtomRegistry.get(optimisticFileAtom(environmentId, ref))?.data ?? null;
  if (optimistic === null && !AsyncResult.isSuccess(result)) {
    // The files layer reads a missing t3.json as a failure, which still answers the question
    if (result._tag !== "Failure") return undefined;
    const cause = Cause.squash(result.cause);
    return isFilesError(cause) && cause.reason === "missing" ? null : undefined;
  }
  const contents = t3ProjectFileContents(result, optimistic);
  return contents === null ? null : parseT3ProjectFile(contents);
}

// Matches the destination read bound used when a draft changes project or machine.
const REFRESH_WAIT_MS = 5_000;

export async function readT3ProjectFile(
  environmentId: EnvironmentId,
  workspaceRoot: string,
  signal?: AbortSignal,
): Promise<T3ProjectFile | null> {
  // A refresh that fails, or stalls on a reconnecting host, keeps the last file read.
  const query = fileQueryAtom(environmentId, t3ProjectFileRef(workspaceRoot));
  const current = appAtomRegistry.get(query);
  const lastRead = toT3ProjectFile(environmentId, workspaceRoot);
  const refreshWait = AbortSignal.timeout(REFRESH_WAIT_MS);
  await executeAtomQuery(appAtomRegistry, query, {
    // This read settles on a cached failure and unmounts before revalidate-on-mount can retry it.
    refresh: AsyncResult.isFailure(current) && !current.waiting,
    reportDefect: false,
    reportFailure: false,
    signal:
      lastRead === undefined
        ? signal
        : AbortSignal.any(signal ? [signal, refreshWait] : [refreshWait]),
  });
  const read = toT3ProjectFile(environmentId, workspaceRoot);
  return (read === undefined ? lastRead : read) ?? null;
}

/** The project's settled t3.json, or `undefined` while none has loaded or a refresh is in flight. */
export function peekT3ProjectFile(
  environmentId: EnvironmentId,
  workspaceRoot: string,
): T3ProjectFile | null | undefined {
  const result = appAtomRegistry.get(fileQueryAtom(environmentId, t3ProjectFileRef(workspaceRoot)));
  return result.waiting ? undefined : toT3ProjectFile(environmentId, workspaceRoot);
}
