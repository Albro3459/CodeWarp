import type {
  EnvironmentId,
  KeybindingCommand,
  KeybindingShortcut,
  ResolvedKeybindingsConfig,
} from "@t3tools/contracts";
import {
  EVENT_CODE_SHORTCUT_KEYS,
  isMacPlatform,
  US_SHIFTED_TO_UNSHIFTED_KEYS,
} from "@t3tools/shared/keybindings";
import { isAbsolutePath, workspaceRelativeFilePath } from "@t3tools/shared/path";

import { effectiveShortcutsForCommand } from "../../keybindings";
import type { RemoteFileHost } from "../../rightPanelStore";

// The iframe talks to the server that served this page, so a thread elsewhere would get a shell
// on the wrong machine, in a folder that does not exist there
export function warpDisabledReason(input: {
  readonly threadEnvironmentId: EnvironmentId | null;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly canOperateTerminal: boolean;
}): string | null {
  if (
    input.threadEnvironmentId === null ||
    input.threadEnvironmentId !== input.primaryEnvironmentId
  )
    return "Warp runs on the machine serving this page.";
  if (!input.canOperateTerminal) return "Warp needs terminal access on this environment.";
  return null;
}

const WARP_ROUTED_COMMANDS = [
  "rightPanel.toggle",
  "rightPanel.toggleMaximized",
  "sidebar.toggle",
  "workspace.focusNext",
  "workspace.focusPrevious",
  "view.reopenClosed",
] as const satisfies readonly KeybindingCommand[];

const SHIFTED_KEYS = new Map(
  [...US_SHIFTED_TO_UNSHIFTED_KEYS].map(([shifted, unshifted]) => [unshifted, shifted]),
);

/**
 * The host page's spec for a chord: letters and digits as their key code, other keys as the
 * event's key, which Shift changes. Null when the spec cannot hold the key ("+" splits it).
 */
function warpKeySpec(shortcut: KeybindingShortcut, platform: string): string | null {
  const mac = isMacPlatform(platform);
  const keepsKey = /^[a-z0-9`]$/.test(shortcut.key) || !shortcut.shiftKey;
  const key = keepsKey ? shortcut.key : (SHIFTED_KEYS.get(shortcut.key) ?? shortcut.key);
  if (key === "+") return null;
  return [
    (shortcut.metaKey || (shortcut.modKey && mac)) && "cmd",
    (shortcut.ctrlKey || (shortcut.modKey && !mac)) && "ctrl",
    shortcut.altKey && "alt",
    shortcut.shiftKey && "shift",
    key,
  ]
    .filter(Boolean)
    .join("+");
}

// Warp binds these itself: tabs, splits, the palette, panes, bookmarks, zoom, and Shift+T to reopen
// a closed session (a new tab off a Mac)
function isWarpChord(spec: string, platform: string): boolean {
  const mod = isMacPlatform(platform) ? "cmd" : "ctrl";
  const match = spec.match(new RegExp(`^${mod}\\+(shift\\+)?(.)$`));
  if (!match) return false;
  return match[1] ? /^[{}t]$/.test(match[2]!) : /^[ktwdpb[\]0-9=-]$/.test(match[2]!);
}

// Keys without Cmd or Alt (Ctrl counts off a Mac) belong to the shell and the programs in it:
// F6 renames in Midnight Commander, Ctrl+B is tmux's prefix
function leavesShellKeys(shortcut: KeybindingShortcut, platform: string): boolean {
  const mac = isMacPlatform(platform);
  return (
    shortcut.metaKey ||
    shortcut.altKey ||
    (shortcut.modKey && mac) ||
    (!mac && (shortcut.ctrlKey || shortcut.modKey))
  );
}

/** T3's chords to route back out of Warp, by the spec sent to the host page. */
export function warpRoutedShortcuts(
  keybindings: ResolvedKeybindingsConfig,
  platform: string,
): Map<string, KeybindingShortcut> {
  const routed = new Map<string, KeybindingShortcut>();
  for (const command of WARP_ROUTED_COMMANDS) {
    for (const shortcut of effectiveShortcutsForCommand(keybindings, command, { platform })) {
      if (!leavesShellKeys(shortcut, platform)) continue;
      const spec = warpKeySpec(shortcut, platform);
      if (spec !== null && !isWarpChord(spec, platform)) routed.set(spec, shortcut);
    }
  }
  return routed;
}

const KEY_CODES = new Map(
  Object.entries(EVENT_CODE_SHORTCUT_KEYS).map(([code, key]) => [key, code]),
);

/** A keydown T3's own shortcut handlers match like the real chord. */
export function warpRoutedKeyEvent(
  shortcut: KeybindingShortcut,
  platform: string,
): KeyboardEventInit {
  const mac = isMacPlatform(platform);
  const code = /^[a-z]$/.test(shortcut.key)
    ? `Key${shortcut.key.toUpperCase()}`
    : KEY_CODES.get(shortcut.key);
  return {
    key: shortcut.key,
    ...(code === undefined ? {} : { code }),
    metaKey: shortcut.metaKey || (shortcut.modKey && mac),
    ctrlKey: shortcut.ctrlKey || (shortcut.modKey && !mac),
    shiftKey: shortcut.shiftKey,
    altKey: shortcut.altKey,
    bubbles: true,
    cancelable: true,
  };
}

const MAX_FILE_PATH_LENGTH = 4096;

// Warp passes whatever digits it found, and some tools count from 0 (pylint's `a.py:1:0`)
const isLineNumber = (value: unknown): value is number | null =>
  value === null || (Number.isSafeInteger(value) && (value as number) >= 0);

// The folder holding a `/` or `\` separated path. A root is its own folder
function parentFolder(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  const separator = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  if (separator < 0) return path;
  const parent = trimmed.slice(0, separator + 1);
  return /^([A-Za-z]:)?[\\/]$/.test(parent) ? parent : parent.slice(0, -1);
}

/**
 * Where the file surface opens a path from Warp's page: workspace-relative inside the thread's
 * workspace, the host path elsewhere. Reveal opens the folder holding it. The path comes from
 * terminal output, so a malformed message gives null. T3 takes no column, so it is only checked
 */
export function warpFileTarget(
  message: unknown,
  workspaceRoot: string | null,
): { readonly path: string; readonly line: number | undefined } | null {
  if (typeof message !== "object" || message === null) return null;
  const { type, path, line, column } = message as Record<string, unknown>;
  if (type !== "warp-open-file" && type !== "warp-reveal-file") return null;
  if (typeof path !== "string" || path.length > MAX_FILE_PATH_LENGTH || !isAbsolutePath(path)) {
    return null;
  }
  if (type === "warp-reveal-file") {
    const folder = parentFolder(path);
    return { path: workspaceRelativeFilePath(folder, workspaceRoot) ?? folder, line: undefined };
  }
  if (!isLineNumber(line) || !isLineNumber(column)) return null;
  return {
    path: workspaceRelativeFilePath(path, workspaceRoot) ?? path,
    line: line !== null && line > 0 ? line : undefined,
  };
}

/**
 * A file or folder Cmd+clicked in a Warpified SSH session's output, which T3's server reads
 * through the session's SSH connection. The message carries terminal output and what the remote
 * shell reported, so a malformed one gives null. The server checks the socket itself
 */
export function warpRemoteFileTarget(message: unknown): {
  readonly remote: RemoteFileHost;
  readonly path: string;
  readonly line: number | undefined;
} | null {
  if (typeof message !== "object" || message === null) return null;
  const { type, remote, path, line } = message as Record<string, unknown>;
  if (type !== "warp-open-remote-file" || typeof remote !== "object" || remote === null) {
    return null;
  }
  const { socketPath, user, hostname } = remote as Record<string, unknown>;
  if (typeof socketPath !== "string" || typeof user !== "string" || typeof hostname !== "string") {
    return null;
  }
  if (
    typeof path !== "string" ||
    path.length > MAX_FILE_PATH_LENGTH ||
    !path.startsWith("/") ||
    !isLineNumber(line)
  ) {
    return null;
  }
  return {
    remote: { socketPath, user, hostname },
    path,
    line: line !== null && line > 0 ? line : undefined,
  };
}
