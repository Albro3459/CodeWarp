import type { EnvironmentId } from "@t3tools/contracts";
import {
  compileResolvedKeybindingsConfig,
  DEFAULT_RESOLVED_KEYBINDINGS,
} from "@t3tools/shared/keybindings";
import { describe, expect, it } from "vite-plus/test";

import { resolveShortcutCommand, type ShortcutEventLike } from "../../keybindings";
import { warpDisabledReason, warpRoutedKeyEvent, warpRoutedShortcuts } from "./warpSurface.logic";

const primary = "env-primary" as EnvironmentId;
const remote = "env-remote" as EnvironmentId;

describe("warpDisabledReason", () => {
  it.each([
    { thread: primary, primaryId: primary, canOperate: true, reason: null },
    {
      thread: remote,
      primaryId: primary,
      canOperate: true,
      reason: "Warp runs on the machine serving this page.",
    },
    {
      thread: primary,
      primaryId: null,
      canOperate: true,
      reason: "Warp runs on the machine serving this page.",
    },
    {
      thread: primary,
      primaryId: primary,
      canOperate: false,
      reason: "Warp needs terminal access on this environment.",
    },
  ])("$thread on $primaryId with terminal access $canOperate", (row) => {
    expect(
      warpDisabledReason({
        threadEnvironmentId: row.thread,
        primaryEnvironmentId: row.primaryId,
        canOperateTerminal: row.canOperate,
      }),
    ).toBe(row.reason);
  });
});

describe("warpRoutedShortcuts", () => {
  it("routes T3's default panel and focus chords on a Mac", () => {
    expect([...warpRoutedShortcuts(DEFAULT_RESOLVED_KEYBINDINGS, "MacIntel").keys()]).toEqual([
      "cmd+alt+b",
      "cmd+f6",
      "cmd+shift+f6",
    ]);
  });

  it("drops chords Warp binds, keys the shell needs and keys the host page cannot match", () => {
    const keybindings = compileResolvedKeybindingsConfig(
      [
        "mod+k",
        "mod+b",
        "f6",
        "mod+[",
        "mod+shift+]",
        "mod+7",
        "mod+=",
        "mod+shift+=",
        "mod+shift+/",
        "mod+shift+t",
        "ctrl+arrowleft",
        "mod+shift+k",
      ].map((key) => ({ key, command: "sidebar.toggle" })),
    );
    expect([...warpRoutedShortcuts(keybindings, "MacIntel").keys()]).toEqual([
      "cmd+shift+k",
      "cmd+shift+?",
    ]);
    expect([...warpRoutedShortcuts(keybindings, "Linux x86_64").keys()]).toEqual([
      "ctrl+shift+k",
      "ctrl+arrowleft",
      "ctrl+shift+?",
    ]);
  });

  it("rebuilds a keydown that T3 resolves to the routed command", () => {
    const keybindings = compileResolvedKeybindingsConfig([
      { key: "mod+shift+/", command: "sidebar.toggle" },
      { key: "mod+f6", command: "workspace.focusNext" },
    ]);
    const routed = warpRoutedShortcuts(keybindings, "MacIntel");
    expect(
      [...routed.values()].map((shortcut) =>
        resolveShortcutCommand(
          warpRoutedKeyEvent(shortcut, "MacIntel") as ShortcutEventLike,
          keybindings,
          { platform: "MacIntel" },
        ),
      ),
    ).toEqual(["sidebar.toggle", "workspace.focusNext"]);
  });
});
