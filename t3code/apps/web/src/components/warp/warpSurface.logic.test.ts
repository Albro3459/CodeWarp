import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  compileResolvedKeybindingsConfig,
  DEFAULT_RESOLVED_KEYBINDINGS,
} from "@t3tools/shared/keybindings";
import { describe, expect, it } from "vite-plus/test";

import { resolveShortcutCommand, type ShortcutEventLike } from "../../keybindings";
import {
  warpDisabledReason,
  warpFileTarget,
  warpRemoteFileTarget,
  warpRoutedKeyEvent,
  warpRoutedShortcuts,
} from "./warpSurface.logic";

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
      "cmd+alt+e",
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

describe("warpFileTarget", () => {
  const open = (path: unknown, line: unknown = null, column: unknown = null) => ({
    type: "warp-open-file",
    path,
    line,
    column,
  });
  const reveal = (path: unknown) => ({ type: "warp-reveal-file", path });

  it.each([
    { message: open("/repo/src/a.ts", 12, 3), target: { path: "src/a.ts", line: 12 } },
    { message: open("/repo/src"), target: { path: "src", line: undefined } },
    { message: open("/repo"), target: { path: ".", line: undefined } },
    { message: open("/tmp/report.md", 1), target: { path: "/tmp/report.md", line: 1 } },
    { message: open("/repo/a.py", 1, 0), target: { path: "a.py", line: 1 } },
    { message: open("/repo/a.py", 0, 0), target: { path: "a.py", line: undefined } },
    { message: open("/repo/../x"), target: { path: "/repo/../x", line: undefined } },
    { message: reveal("/repo/src/a.ts"), target: { path: "src", line: undefined } },
    { message: reveal("/repo/a.ts"), target: { path: ".", line: undefined } },
    { message: reveal("/repo/src/"), target: { path: ".", line: undefined } },
    { message: reveal("/tmp/report.md"), target: { path: "/tmp", line: undefined } },
    { message: reveal("/tmp"), target: { path: "/", line: undefined } },
    { message: reveal("/"), target: { path: "/", line: undefined } },
    { message: reveal("C:\\work\\a.ts"), target: { path: "C:\\work", line: undefined } },
    { message: reveal("C:\\a.ts"), target: { path: "C:\\", line: undefined } },
  ])("$message.type $message.path", ({ message, target }) => {
    expect(warpFileTarget(message, "/repo")).toEqual(target);
  });

  it("opens the host path with no workspace", () => {
    expect(warpFileTarget(open("/repo/a.ts"), null)).toEqual({
      path: "/repo/a.ts",
      line: undefined,
    });
  });

  it.each([
    null,
    "warp-open-file",
    { type: "warp-open-url", path: "/repo/a.ts" },
    open("src/a.ts"),
    open("~/a.ts"),
    open(""),
    open(42),
    open(`/${"a".repeat(4096)}`),
    open("/repo/a.ts", -1),
    open("/repo/a.ts", 1.5),
    open("/repo/a.ts", "12"),
    { type: "warp-open-file", path: "/repo/a.ts" },
    open("/repo/a.ts", 1, -1),
    open("/repo/a.ts", 1, "3"),
    reveal("relative/a.ts"),
    reveal(null),
  ])("refuses %j", (message) => {
    expect(warpFileTarget(message, "/repo")).toBeNull();
  });
});

describe("warpRemoteFileTarget", () => {
  const host = "ssh-3f9a2c41d0e87b55";
  const open = (fields: Record<string, unknown>) => ({
    type: "warp-open-remote-file",
    host,
    label: "ubuntu@test-host",
    path: "/etc/nginx/nginx.conf",
    line: 12,
    column: 4,
    ...fields,
  });

  it("opens the path on the host at its line", () => {
    expect(warpRemoteFileTarget(open({}))).toEqual({
      ref: { host, path: "/etc/nginx/nginx.conf" },
      label: "ubuntu@test-host",
      line: 12,
    });
    expect(
      warpRemoteFileTarget(open({ path: "/etc/nginx/../hosts/", line: 0, column: null })),
    ).toEqual({ ref: { host, path: "/etc/hosts" }, label: "ubuntu@test-host", line: undefined });
  });

  it.each([
    null,
    { ...open({}), type: "warp-open-file" },
    open({ host: "local" }),
    open({ host: "ssh-nothex" }),
    open({ host: "/home/me/.ssh/1" }),
    open({ label: "" }),
    open({ label: 7 }),
    open({ label: "u".repeat(513) }),
    open({ path: "etc/hosts" }),
    open({ path: `/${"a".repeat(4096)}` }),
    open({ path: "/etc/\0hosts" }),
    open({ line: -1 }),
    open({ line: 1.5 }),
    open({ column: "4" }),
  ])("refuses %j", (message) => {
    expect(warpRemoteFileTarget(message)).toBeNull();
  });
});
