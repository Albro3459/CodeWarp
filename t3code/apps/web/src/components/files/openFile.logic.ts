import type { FileRef } from "@t3tools/contracts/files";
import { inferHomeFromCwd } from "@t3tools/shared/fileLinks";

import { joinFilePath, normalizeFilePath } from "./filePath";
import { isSshFileLink } from "@t3tools/shared/sshFileLink";

import { parseSshFileLink } from "./sshFileLink";

/**
 * The file a link, mention or path names: relative to the thread's `root`, absolute, `~/` in the
 * server's `home`, or a `t3-ssh://user@host/path?host=<id>` URL. Null when it can't name one, like
 * a relative path without a root
 */
export function resolveFileTarget(
  target: string,
  root: string | null,
  home?: string,
): FileRef | null {
  if (isSshFileLink(target)) return parseSshFileLink(target)?.ref ?? null;
  if (target.startsWith("/")) {
    const path = normalizeFilePath(target);
    return path === null ? null : { host: "local", path };
  }
  if (target === "~" || target.startsWith("~/")) {
    // Older servers send no home, so it follows the thread's folder as chat links do
    const base = home ?? (root === null ? undefined : inferHomeFromCwd(root));
    const path = base === undefined ? null : normalizeFilePath(joinFilePath(base, target.slice(2)));
    return path === null ? null : { host: "local", path };
  }
  if (root === null) return null;
  const path = normalizeFilePath(joinFilePath(root, target));
  return path === null ? null : { host: "local", path };
}
