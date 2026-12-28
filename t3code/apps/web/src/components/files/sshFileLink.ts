import { FileHostId, type FileRef, fileRefLabel, isSshFileHost } from "@t3tools/contracts/files";
import { formatSshFileLink, readSshFileLink } from "@t3tools/shared/sshFileLink";
import * as Schema from "effect/Schema";

import { fileMentionPath, normalizeFilePath } from "./filePath";

const isFileHostId = Schema.is(FileHostId);

/** The file a `t3-ssh://` link names and its `user@hostname`, or null when it names none */
export function parseSshFileLink(
  link: string,
): { readonly ref: FileRef; readonly label: string | undefined } | null {
  const read = readSshFileLink(link);
  if (
    read === null ||
    read.host === null ||
    !isFileHostId(read.host) ||
    !isSshFileHost(read.host)
  ) {
    return null;
  }
  const path = normalizeFilePath(read.path);
  return path === null ? null : { ref: { host: read.host, path }, label: read.label };
}

/** `user@hostname:/path` for a `t3-ssh://` link, else the path as given */
export function sshFileLinkDisplay(path: string): string {
  const parsed = parseSshFileLink(path);
  return parsed ? fileRefLabel(parsed.ref, parsed.label) : path;
}

/**
 * How chat mentions and comments name a file: relative inside the workspace, absolute elsewhere on
 * this machine, and a `t3-ssh://` link on an SSH host
 */
export function fileReferencePath(
  ref: FileRef,
  hostLabel: string | undefined,
  workspaceRoot: string | null,
): string {
  return ref.host === "local"
    ? fileMentionPath(ref.path, workspaceRoot)
    : formatSshFileLink(ref, hostLabel);
}
