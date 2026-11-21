import type { FileRef } from "@t3tools/contracts";
import { inferHomeFromCwd } from "@t3tools/shared/fileLinks";

import { joinFilePath, normalizeFilePath } from "./filePath";
import { isSshFileLink } from "@t3tools/shared/sshFileLink";

import { parseSshFileLink } from "./sshFileLink";

/**
 * The file a link, mention or path names: relative to the thread's `root`, absolute, `~/`, or a
 * `t3-ssh://user@host/path?host=<id>` URL. Null when it can't name one, like a relative path
 * without a root
 */
export function resolveFileTarget(target: string, root: string | null): FileRef | null {
  if (isSshFileLink(target)) return parseSshFileLink(target)?.ref ?? null;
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
