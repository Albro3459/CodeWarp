import { FileHostId, type FileRef, isSshFileHost } from "@t3tools/contracts";
import { inferHomeFromCwd } from "@t3tools/shared/fileLinks";
import * as Schema from "effect/Schema";

import { joinFilePath, normalizeFilePath } from "./filePath";

const isFileHostId = Schema.is(FileHostId);

/**
 * The file a link, mention or path names: relative to the thread's `root`, absolute, `~/`, or a
 * `t3-ssh://user@host/path?host=<id>` URL. Null when it can't name one, like a relative path
 * without a root
 */
export function resolveFileTarget(target: string, root: string | null): FileRef | null {
  if (target.startsWith("t3-ssh://")) {
    let url: URL;
    try {
      url = new URL(target);
    } catch {
      return null;
    }
    const host = url.searchParams.get("host");
    let path: string | null;
    try {
      path = normalizeFilePath(decodeURIComponent(url.pathname));
    } catch {
      return null;
    }
    return host !== null && isFileHostId(host) && isSshFileHost(host) && path !== null
      ? { host, path }
      : null;
  }
  if (target.startsWith("/")) {
    const path = normalizeFilePath(target);
    return path === null ? null : { host: "local", path };
  }
  if (root === null) return null;
  // T3 has no home path from the server, so `~/` follows the thread's folder, as chat links do
  const home = target === "~" || target.startsWith("~/") ? inferHomeFromCwd(root) : null;
  if (home === undefined) return null;
  const path = normalizeFilePath(
    home === null ? joinFilePath(root, target) : joinFilePath(home, target.slice(2)),
  );
  return path === null ? null : { host: "local", path };
}

/** The `user@hostname` a `t3-ssh://` URL names, which keeps a tab's title once its session ends */
export function sshTargetLabel(target: string): string | undefined {
  if (!target.startsWith("t3-ssh://")) return undefined;
  try {
    const url = new URL(target);
    return url.username && url.hostname
      ? `${decodeURIComponent(url.username)}@${url.hostname}`
      : undefined;
  } catch {
    return undefined;
  }
}
