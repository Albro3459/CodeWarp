import type { EnvironmentId } from "@t3tools/contracts";

import { useProjectPathSearch } from "~/state/queries";
import { m, type MessageResolver } from "~/i18n/messages";

/** Empty queries return frecency-ranked files without transferring the full workspace listing. */
export function useProjectFilePickerQuery(
  environmentId: EnvironmentId,
  cwd: string,
  query: string,
  limit: number,
  options?: { readonly imageOnly?: boolean },
  resolve: MessageResolver = m,
) {
  const search = useProjectPathSearch(
    {
      environmentId,
      cwd,
      query,
      kind: "file",
      ...(options?.imageOnly ? { imageOnly: true } : {}),
    },
    limit,
    { allowEmptyQuery: true },
    resolve,
  );

  return {
    // Kept entries answer the earlier query, so pickers must not open one while this is pending.
    entries: search.entries,
    error: search.error,
    isPending: search.isPending,
    matchedQuery: search.searchedQuery,
  };
}
