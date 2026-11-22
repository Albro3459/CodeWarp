/**
 * `t3-ssh://user@hostname/path?host=<id>`: how mentions, comments, agent replies and the
 * `t3_files_*` tools name a file on a Warp SSH host. The label in the authority is for people; the
 * `host` id picks the session
 */

const SSH_FILE_LINK_PREFIX = "t3-ssh://";

export const isSshFileLink = (value: string) => value.startsWith(SSH_FILE_LINK_PREFIX);

// Parentheses too, so the link works as a markdown destination
const encodeLinkPart = (part: string) =>
  encodeURIComponent(part).replaceAll("(", "%28").replaceAll(")", "%29");

/** The link for `path` on `host`, labeled `user@hostname`, or the host id when the label is unknown */
export function formatSshFileLink(
  target: { readonly host: string; readonly path: string },
  label: string | undefined,
): string {
  const at = label?.lastIndexOf("@") ?? -1;
  const authority =
    label === undefined
      ? target.host
      : at === -1
        ? encodeLinkPart(label)
        : `${encodeLinkPart(label.slice(0, at))}@${encodeLinkPart(label.slice(at + 1))}`;
  const path = target.path.split("/").map(encodeLinkPart).join("/");
  return `${SSH_FILE_LINK_PREFIX}${authority}${path}?host=${encodeURIComponent(target.host)}`;
}

/**
 * What a link names, unchecked: the decoded path, its `host` (null without one) and label. Null
 * for anything that isn't one link with at most one `host`. A `#fragment` isn't part of the path
 */
export function readSshFileLink(link: string): {
  readonly host: string | null;
  readonly path: string;
  readonly label: string | undefined;
} | null {
  if (!isSshFileLink(link)) return null;
  try {
    const url = new URL(link);
    const hosts = url.searchParams.getAll("host");
    if (hosts.length > 1) return null;
    const user = decodeURIComponent(url.username);
    const hostname = decodeURIComponent(url.hostname);
    return {
      host: hosts[0] ?? null,
      path: decodeURIComponent(url.pathname),
      label: user && hostname ? `${user}@${hostname}` : undefined,
    };
  } catch {
    return null;
  }
}
