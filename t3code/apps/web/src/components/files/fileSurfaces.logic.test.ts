import { describe, expect, it } from "vite-plus/test";

import type { RightPanelSurface } from "~/rightPanelStore";

import {
  legacyFileSurface,
  rebaseFilePath,
  rebaseFileSurfaces,
  RELATIVE_FILE_ROOT,
} from "./fileSurfaces.logic";

describe("rebaseFilePath", () => {
  it.each([
    ["/repo/src/a.ts", "/repo", "/wt/feature", "/wt/feature/src/a.ts"],
    ["/repo", "/repo", "/wt/feature", "/wt/feature"],
    ["/repo-old/a.ts", "/repo", "/wt/feature", null],
    ["/etc/hosts", "/repo", "/wt/feature", null],
    ["/repo/~/a.ts", "/repo", "/wt", "/wt/~/a.ts"],
    // A worktree inside the project: what's already in it stays
    ["/repo/wt/a.ts", "/repo", "/repo/wt", null],
    ["/repo/src/a.ts", "/repo", "/repo/wt", "/repo/wt/src/a.ts"],
    ["/repo/wt/a.ts", "/repo/wt", "/repo", "/repo/a.ts"],
    // Saved before tabs held absolute paths
    ["src/a.ts", RELATIVE_FILE_ROOT, "/repo", "/repo/src/a.ts"],
    ["", RELATIVE_FILE_ROOT, "/repo", "/repo"],
    ["~/.zshrc", RELATIVE_FILE_ROOT, "/home/me/repo", "/home/me/.zshrc"],
    ["~/.zshrc", RELATIVE_FILE_ROOT, "/Users/me/repo", "/Users/me/.zshrc"],
    ["/etc/hosts", RELATIVE_FILE_ROOT, "/repo", null],
  ])("%j from %j to %j is %j", (path, from, to, rebased) => {
    expect(rebaseFilePath(path, from, to)).toBe(rebased);
  });
});

describe("rebaseFileSurfaces", () => {
  it("moves local tabs and trails under the old folder, and nothing else", () => {
    const surfaces: RightPanelSurface[] = [
      {
        id: "file:local:/repo/src",
        kind: "file",
        ref: { host: "local", path: "/repo/src" },
        isFolder: true,
        revealLine: null,
        revealRequestId: 1,
        folderTrail: "/repo/src/lib",
      },
      {
        id: "file:local:/tmp/notes.md",
        kind: "file",
        ref: { host: "local", path: "/tmp/notes.md" },
        revealLine: 3,
        revealRequestId: 1,
      },
      {
        id: "file:ssh-0000000000000001:/repo/a.ts",
        kind: "file",
        ref: { host: "ssh-0000000000000001", path: "/repo/a.ts" },
        revealLine: null,
        revealRequestId: 1,
      },
      { id: "diff", kind: "diff" },
    ];
    expect(rebaseFileSurfaces(surfaces, "/repo", "/wt")).toEqual([
      {
        id: "file:local:/wt/src",
        kind: "file",
        ref: { host: "local", path: "/wt/src" },
        isFolder: true,
        revealLine: null,
        revealRequestId: 1,
        folderTrail: "/wt/src/lib",
      },
      surfaces[1],
      surfaces[2],
      surfaces[3],
    ]);
  });
});

describe("rebaseFileSurfaces duplicates", () => {
  it("keeps one tab per file when a moved tab lands on one already open", () => {
    const tab = (path: string): RightPanelSurface => ({
      id: `file:local:${path}`,
      kind: "file",
      ref: { host: "local", path },
      revealLine: null,
      revealRequestId: 1,
    });
    expect(
      rebaseFileSurfaces([tab("/wt/x"), tab("/repo/x"), tab("/wt/y")], "/wt", "/repo").map(
        (surface) => surface.id,
      ),
    ).toEqual(["file:local:/repo/x", "file:local:/repo/y"]);
  });
});

describe("legacyFileSurface", () => {
  it.each([
    [
      { id: "file:src/a.ts", kind: "file", relativePath: "src/a.ts", folderTrail: "src/a.ts" },
      {
        id: "file:local:src/a.ts",
        kind: "file",
        ref: { host: "local", path: "src/a.ts" },
        revealLine: null,
        revealRequestId: 0,
        folderTrail: "src/a.ts",
      },
    ],
    [
      { id: "files", kind: "files", folderTrail: "apps/web" },
      {
        id: "file:local:",
        kind: "file",
        ref: { host: "local", path: "" },
        isFolder: true,
        revealLine: null,
        revealRequestId: 0,
        folderTrail: "apps/web",
      },
    ],
    [
      { id: "file:/tmp//a/../b.md", kind: "file", relativePath: "/tmp//a/../b.md" },
      {
        id: "file:local:/tmp/b.md",
        kind: "file",
        ref: { host: "local", path: "/tmp/b.md" },
        revealLine: null,
        revealRequestId: 0,
      },
    ],
  ])("converts %j", (surface, converted) => {
    expect(legacyFileSurface(surface)).toEqual(converted);
  });

  it.each([
    { kind: "file", relativePath: "C:\\Temp\\a.md" },
    { kind: "file", relativePath: "report.pdf", attachment: { id: "a" } },
    { kind: "file", ref: { host: "local", path: "/a" } },
    { kind: "diff" },
  ])("leaves %j", (surface) => {
    expect(legacyFileSurface(surface)).toBeNull();
  });
});
