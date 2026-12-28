import { describe, expect, it } from "vite-plus/test";

import {
  fileBreadcrumbs,
  fileCopyPath,
  fileMentionPath,
  normalizeFilePath,
  parentFilePath,
  relativeFilePath,
  retainedBreadcrumbTrail,
  sortFileEntries,
  trailChildOf,
} from "./filePath";

describe("normalizeFilePath", () => {
  it.each([
    ["/", "/"],
    ["//", "/"],
    ["/a/./b//c/", "/a/b/c"],
    ["/a/b/../c", "/a/c"],
    ["/..", "/"],
    ["/a/../../b", "/b"],
    ["/a/ b ", "/a/ b "],
    ["a/b", null],
    ["~/a", null],
  ])("%j is %j", (path, normalized) => {
    expect(normalizeFilePath(path)).toBe(normalized);
  });
});

describe("parentFilePath", () => {
  it.each([
    ["/", null],
    ["/tmp", "/"],
    ["/tmp/a/b", "/tmp/a"],
  ])("of %j is %j", (path, parent) => {
    expect(parentFilePath(path)).toBe(parent);
  });
});

describe("relativeFilePath", () => {
  it.each([
    ["/repo/src/a.ts", "/repo", "src/a.ts"],
    ["/repo", "/repo", ""],
    ["/repo-old/a.ts", "/repo", null],
    ["/etc/hosts", "/", "etc/hosts"],
    ["/", "/", ""],
  ])("%j under %j is %j", (path, folder, relative) => {
    expect(relativeFilePath(path, folder)).toBe(relative);
  });
});

describe("fileBreadcrumbs", () => {
  it("runs from the filesystem root to the path, which may be a file", () => {
    expect(fileBreadcrumbs("/tmp/t3-cleanup/report.md")).toEqual([
      { label: "/", path: "/", isFolder: true },
      { label: "tmp", path: "/tmp", isFolder: true },
      { label: "t3-cleanup", path: "/tmp/t3-cleanup", isFolder: true },
      { label: "report.md", path: "/tmp/t3-cleanup/report.md" },
    ]);
    expect(fileBreadcrumbs("/")).toEqual([{ label: "/", path: "/", isFolder: true }]);
  });

  it("names an SSH host at its root", () => {
    expect(fileBreadcrumbs("/etc", "ubuntu@test-host")).toEqual([
      { label: "ubuntu@test-host:/", path: "/", isFolder: true },
      { label: "etc", path: "/etc" },
    ]);
  });
});

describe("retainedBreadcrumbTrail", () => {
  it.each([
    ["/repo/apps/web/src", "/repo/apps/web", "/repo/apps/web/src"],
    ["/repo/apps/web/src", "/", "/repo/apps/web/src"],
    ["/repo/apps/web/src", "/repo/apps/web/src", "/repo/apps/web/src"],
    ["/repo/apps/web/src", "/repo/apps/mobile", "/repo/apps/mobile"],
    ["/repo/src/lib", "/repo/src-old", "/repo/src-old"],
    ["/repo/apps/web", "/repo/apps/web/src/main.tsx", "/repo/apps/web/src/main.tsx"],
    [undefined, "/repo", "/repo"],
  ])("from trail %j to %j keeps %j", (trail, path, expected) => {
    expect(retainedBreadcrumbTrail(trail, path)).toBe(expected);
  });
});

describe("trailChildOf", () => {
  it.each([
    ["/repo", "/repo/apps/web/src", "apps"],
    ["/", "/repo/apps", "repo"],
    ["/repo/apps", "/repo/apps", null],
    ["/other", "/repo/apps", null],
  ])("in %j along %j is %j", (folder, trail, child) => {
    expect(trailChildOf(folder, trail)).toBe(child);
  });
});

describe("sortFileEntries", () => {
  it("lists folders first, then names with numbers in order", () => {
    expect(
      sortFileEntries([
        { name: "file10.ts", kind: "file" },
        { name: "lib", kind: "directory" },
        { name: "file2.ts", kind: "file" },
        { name: ".git", kind: "directory" },
      ] as const).map((entry) => entry.name),
    ).toEqual([".git", "lib", "file2.ts", "file10.ts"]);
  });
});

describe("fileMentionPath", () => {
  it.each([
    ["/repo/src/a.ts", "/repo", "src/a.ts"],
    ["/etc/hosts", "/repo", "/etc/hosts"],
    ["/repo", "/repo", "/repo"],
    ["/repo/a.ts", null, "/repo/a.ts"],
    ["/repo/~/notes.txt", "/repo", "./~/notes.txt"],
  ])("%j in %j is %j", (path, workspaceRoot, mention) => {
    expect(fileMentionPath(path, workspaceRoot)).toBe(mention);
  });
});

describe("fileCopyPath", () => {
  it.each([
    [{ host: "local", path: "/repo/src/a.ts" }, undefined, "/repo", "src/a.ts"],
    [{ host: "local", path: "/etc/hosts" }, undefined, "/repo", "/etc/hosts"],
    [
      { host: "ssh-3f9a2c41d0e87b55", path: "/etc/nginx" },
      "ubuntu@test-host",
      "/etc",
      "ubuntu@test-host:/etc/nginx",
    ],
    [
      { host: "ssh-3f9a2c41d0e87b55", path: "/etc/nginx" },
      undefined,
      null,
      "ssh-3f9a2c41d0e87b55:/etc/nginx",
    ],
  ] as const)("%j labeled %j in %j copies %j", (ref, label, workspaceRoot, copied) => {
    expect(fileCopyPath(ref, label, workspaceRoot)).toBe(copied);
  });
});
