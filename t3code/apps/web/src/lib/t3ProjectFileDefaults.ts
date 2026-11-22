import type { EnvironmentId, T3ProjectFile } from "@t3tools/contracts";
import { parseT3ProjectFile } from "@t3tools/shared/t3ProjectFile";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";

import {
  fileQueryAtom,
  optimisticFileAtom,
  t3ProjectFileContents,
  t3ProjectFileRef,
} from "~/components/files/fileData";
import { appAtomRegistry } from "~/rpc/atomRegistry";

export async function readT3ProjectFile(
  environmentId: EnvironmentId,
  workspaceRoot: string,
): Promise<T3ProjectFile | null> {
  const ref = t3ProjectFileRef(workspaceRoot);
  const query = fileQueryAtom(environmentId, ref);
  await executeAtomQuery(appAtomRegistry, query, { reportDefect: false, reportFailure: false });
  const contents = t3ProjectFileContents(
    appAtomRegistry.get(query),
    appAtomRegistry.get(optimisticFileAtom(environmentId, ref))?.data ?? null,
  );
  return contents === null ? null : parseT3ProjectFile(contents);
}
