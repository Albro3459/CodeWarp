import { FileHostId, type FileRef, fileRefLabel, isSshFileHost } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { fileMentionPath, normalizeFilePath } from "./filePath";

const SSH_FILE_LINK_PREFIX = "t3-ssh://";
const isFileHostId = Schema.is(FileHostId);

export const isSshFileLink = (value: string) => value.startsWith(SSH_FILE_LINK_PREFIX);

/**
 * How mentions, comments and agents name a file on an SSH host:
 * `t3-ssh://user@hostname/path?host=<id>`, as the server's `t3_files_*` tools write it. Parentheses
 * are encoded too, so the link works as a markdown destination
 */
export function sshFileLink(ref: FileRef, label: string | undefined): string {
  const authority = label ?? ref.host;
  const at = authority.indexOf("@");
  const encodedAuthority =
    at === -1
      ? authority
      : `${encodeURIComponent(authority.slice(0, at))}@${authority.slice(at + 1)}`;
  const encodedPath = ref.path
    .split("/")
    .map((segment) => encodeURIComponent(segment).replaceAll("(", "%28").replaceAll(")", "%29"))
    .join("/");
  return `${SSH_FILE_LINK_PREFIX}${encodedAuthority}${encodedPath}?host=${ref.host}`;
}

/** The file a `t3-ssh://` link names and its `user@hostname`, or null when it names none */
export function parseSshFileLink(
  link: string,
): { readonly ref: FileRef; readonly label: string | undefined } | null {
  if (!isSshFileLink(link)) return null;
  try {
    const url = new URL(link);
    const host = url.searchParams.get("host");
    const path = normalizeFilePath(decodeURIComponent(url.pathname));
    if (host === null || !isFileHostId(host) || !isSshFileHost(host) || path === null) return null;
    return {
      ref: { host, path },
      label:
        url.username && url.hostname
          ? `${decodeURIComponent(url.username)}@${url.hostname}`
          : undefined,
    };
  } catch {
    return null;
  }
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
    : sshFileLink(ref, hostLabel);
}
