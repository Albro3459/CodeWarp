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

import { effectiveShortcutsForCommand } from "../../keybindings";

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
