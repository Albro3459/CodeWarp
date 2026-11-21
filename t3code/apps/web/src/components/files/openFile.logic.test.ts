import { describe, expect, it } from "vite-plus/test";

import { resolveFileTarget, sshTargetLabel } from "./openFile.logic";

describe("resolveFileTarget", () => {
  it.each([
    ["src/app.ts", "/repo", { host: "local", path: "/repo/src/app.ts" }],
    ["./src/../README.md", "/repo", { host: "local", path: "/repo/README.md" }],
    [".", "/repo", { host: "local", path: "/repo" }],
    ["apps/", "/repo", { host: "local", path: "/repo/apps" }],
    ["/etc/hosts", "/repo", { host: "local", path: "/etc/hosts" }],
    ["/etc/hosts", null, { host: "local", path: "/etc/hosts" }],
    ["/tmp/../var/", null, { host: "local", path: "/var" }],
    ["~/.zshrc", "/Users/me/repo", { host: "local", path: "/Users/me/.zshrc" }],
    ["~", "/home/me/repo", { host: "local", path: "/home/me" }],
    // A folder literally named ~ inside the workspace is not the home folder
    ["~notes/a.md", "/repo", { host: "local", path: "/repo/~notes/a.md" }],
    [
      "t3-ssh://ubuntu@test-host/etc/nginx/nginx.conf?host=ssh-3f9a2c41d0e87b55",
      null,
      { host: "ssh-3f9a2c41d0e87b55", path: "/etc/nginx/nginx.conf" },
    ],
    [
      "t3-ssh://pi@raspberrypi/home/pi/my%20notes.md?host=ssh-0000000000000001",
      "/repo",
      { host: "ssh-0000000000000001", path: "/home/pi/my notes.md" },
    ],
  ])("%j against %j", (target, root, ref) => {
    expect(resolveFileTarget(target, root)).toEqual(ref);
  });

  it.each([
    ["src/app.ts", null],
    // No home to follow from a folder outside /Users and /home
    ["~/.zshrc", "/srv/repo"],
    ["t3-ssh://ubuntu@test-host/etc/hosts", null],
    ["t3-ssh://ubuntu@test-host/etc/hosts?host=local", null],
    ["t3-ssh://ubuntu@test-host/etc/hosts?host=ssh-nothex", null],
  ])("%j against %j names no file", (target, root) => {
    expect(resolveFileTarget(target, root)).toBeNull();
  });
});

describe("sshTargetLabel", () => {
  it.each([
    ["t3-ssh://ubuntu@test-host/etc/hosts?host=ssh-3f9a2c41d0e87b55", "ubuntu@test-host"],
    ["t3-ssh://test-host/etc/hosts?host=ssh-3f9a2c41d0e87b55", undefined],
    ["/etc/hosts", undefined],
  ])("%j is labeled %j", (target, label) => {
    expect(sshTargetLabel(target)).toBe(label);
  });
});
