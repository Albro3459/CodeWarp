import { type EnvironmentId, FilesError, type T3ProjectFile } from "@t3tools/contracts";
import { parseT3ProjectFile } from "@t3tools/shared/t3ProjectFile";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";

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

export async function readT3ProjectFile(
  environmentId: EnvironmentId,
  workspaceRoot: string,
  signal?: AbortSignal,
): Promise<T3ProjectFile | null> {
  await executeAtomQuery(
    appAtomRegistry,
    fileQueryAtom(environmentId, t3ProjectFileRef(workspaceRoot)),
    { reportDefect: false, reportFailure: false, signal },
  );
  return toT3ProjectFile(environmentId, workspaceRoot) ?? null;
}

/** The project's t3.json from an earlier read, or `undefined` when none has loaded yet. */
export function peekT3ProjectFile(
  environmentId: EnvironmentId,
  workspaceRoot: string,
): T3ProjectFile | null | undefined {
  return toT3ProjectFile(environmentId, workspaceRoot);
}
