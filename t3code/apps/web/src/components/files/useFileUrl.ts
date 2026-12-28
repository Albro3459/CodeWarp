import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { AuthFilesystemReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { FileRef } from "@t3tools/contracts/files";
import { useGT } from "gt-react";

import { resolveAssetUrl } from "~/assets/assetUrls";

import { assetEnvironment } from "~/state/assets";
import { readPreparedConnection, useEnvironmentScope } from "~/state/session";
import { useAtomQueryRunner } from "~/state/use-atom-query-runner";

import { hostFileResource } from "./fileData";

/**
 * Mints a URL that serves a file's bytes, on any host; null when this connection cannot read files.
 * A file on an SSH host also needs terminal access, which the server checks
 */
export function useFileUrl(environmentId: EnvironmentId | null) {
  const gt = useGT();
  const canReadFiles = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const createUrl = useAtomQueryRunner(assetEnvironment.createUrl, {
    reportFailure: false,
    refresh: true,
  });
  if (!canReadFiles || environmentId === null) return null;
  return async (ref: FileRef) => {
    const httpBaseUrl = readPreparedConnection(environmentId)?.httpBaseUrl;
    if (!httpBaseUrl) throw new Error(gt`Reconnect to the environment and try again.`);
    const result = await createUrl({
      environmentId,
      input: { resource: hostFileResource(ref, true) },
    });
    if (result._tag === "Failure") throw squashAtomCommandFailure(result);
    const url = resolveAssetUrl(httpBaseUrl, result.value.relativeUrl);
    if (!url) throw new Error(gt`The file could not be loaded. Try again.`);
    return url;
  };
}
