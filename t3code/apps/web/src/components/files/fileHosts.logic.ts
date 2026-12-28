import { type FileHost, FileHostId, type FileRef, isSshFileHost } from "@t3tools/contracts/files";
import { resolveT3McpToolDefinition } from "@t3tools/shared/t3McpToolPresentation";
import * as Schema from "effect/Schema";
import { msg } from "gt-react";
import type { MessageResolver } from "~/i18n/messages";

import { parseSshFileLink } from "./sshFileLink";

const isFileHostId = Schema.is(FileHostId);

/** What re-reads an SSH file or folder, since no workspace mutation covers another machine */
export interface SshRefreshTriggers {
  readonly focusCount: number;
  /** Bumped by the refresh button and by an agent's write to the host */
  readonly hostRevision: number;
  /** The thread's last finished turn */
  readonly settledRunId: string | null;
}

/**
 * The revisions an open file or folder re-reads under. Over SSH, focus re-reads text and listings,
 * which change nothing at the same version. Viewers that load bytes (HTML, images, video) reload
 * only on the host's revision or a finished turn, and otherwise on their own file revision
 */
export function fileRefreshRevision(
  host: FileHostId,
  workspaceMutationId: string | null,
  ssh: SshRefreshTriggers,
): { readonly read: string | null; readonly assets: string | null } {
  if (host === "local") return { read: workspaceMutationId, assets: workspaceMutationId };
  return {
    read: JSON.stringify([ssh.focusCount, ssh.hostRevision, ssh.settledRunId]),
    assets: JSON.stringify([ssh.hostRevision, ssh.settledRunId]),
  };
}

export const sshSessionEndedMessage = (label: string | undefined, resolve: MessageResolver) =>
  label === undefined
    ? resolve(msg("The SSH session to this host ended."))
    : resolve(msg`The SSH session to ${{ label }} ended.`);

/**
 * A live session to the machine an ended one reached, by its `user@hostname` and machine ID. Two
 * machines can share a label, so one without an ID matches nothing
 */
export function liveHostOnSameMachine(
  hosts: ReadonlyArray<FileHost>,
  ref: FileRef,
  label: string | undefined,
  machineId: string | undefined,
): FileHost | null {
  if (label === undefined || machineId === undefined || ref.host === "local") return null;
  return (
    hosts.find(
      (host) => host.id !== ref.host && host.label === label && host.machineId === machineId,
    ) ?? null
  );
}

const asRecord = (value: unknown) =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;

/**
 * The SSH host an agent's finished `t3_files_write` call saved to, from its `host` or the
 * `?host=` of a `t3-ssh://` path. Null for any other item
 */
export function sshHostWrittenBy(item: {
  readonly type: string;
  readonly status: string;
  readonly toolName?: string | null;
  readonly input?: unknown;
}): FileHostId | null {
  if (item.type !== "dynamic_tool" || item.status !== "completed") return null;
  if (resolveT3McpToolDefinition(item.toolName)?.summaryAction !== "files-write") return null;
  const raw = asRecord(item.input);
  // Cursor keeps the MCP envelope around the arguments
  const input = typeof raw?.toolName === "string" ? asRecord(raw.args) : raw;
  const host =
    typeof input?.host === "string"
      ? input.host
      : typeof input?.path === "string"
        ? parseSshFileLink(input.path)?.ref.host
        : undefined;
  return host !== undefined && isFileHostId(host) && isSshFileHost(host) ? host : null;
}

/** The finished SSH writes among a thread's rows, with the host each saved to */
export const selectSshFileWrites = (
  rows: ReadonlyArray<{
    readonly item: Parameters<typeof sshHostWrittenBy>[0] & { readonly id: string };
  }>,
) =>
  rows.flatMap(({ item }) => {
    const host = sshHostWrittenBy(item);
    return host === null ? [] : [{ id: item.id, host }];
  });
