import type { FileHost } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { fileRefreshRevision, liveHostWithLabel, sshHostWrittenBy } from "./fileHosts.logic";

describe("fileRefreshRevision", () => {
  const triggers = { focusCount: 0, hostRevision: 0, settledRunId: "run-1" };

  it("follows workspace mutations on this machine", () => {
    expect(fileRefreshRevision("local", "mutation-1", triggers)).toEqual({
      read: "mutation-1",
      assets: "mutation-1",
    });
    expect(fileRefreshRevision("local", "mutation-2", { ...triggers, focusCount: 3 })).toEqual({
      read: "mutation-2",
      assets: "mutation-2",
    });
  });

  it("re-reads SSH text on focus, the host's revision and finished turns, never workspace mutations", () => {
    const host = "ssh-0000000000000001";
    const base = fileRefreshRevision(host, "mutation-1", triggers);
    expect(fileRefreshRevision(host, "mutation-2", triggers)).toEqual(base);
    const changed = [{ focusCount: 1 }, { hostRevision: 1 }, { settledRunId: "run-2" }].map(
      (change) => fileRefreshRevision(host, "mutation-1", { ...triggers, ...change }),
    );
    expect(new Set([base, ...changed].map((revision) => revision.read)).size).toBe(4);
    // Focus alone never reloads an SSH viewer's bytes
    expect(changed.map((revision) => revision.assets === base.assets)).toEqual([
      true,
      false,
      false,
    ]);
  });
});

describe("liveHostWithLabel", () => {
  const ended = { host: "ssh-0000000000000001", path: "/etc/hosts" } as const;
  const host = (id: string, label: string): FileHost => ({
    id: id as FileHost["id"],
    label,
    home: "/home/ubuntu",
  });

  it("finds another live session with the ended one's label", () => {
    const live = host("ssh-0000000000000003", "ubuntu@test-host");
    expect(
      liveHostWithLabel(
        [host("ssh-0000000000000002", "pi@raspberrypi"), live],
        ended,
        "ubuntu@test-host",
      ),
    ).toBe(live);
  });

  it.each([
    ["no label", [host("ssh-0000000000000003", "ubuntu@test-host")], undefined],
    ["only another label", [host("ssh-0000000000000003", "pi@raspberrypi")], "ubuntu@test-host"],
    [
      "only the ended host",
      [host("ssh-0000000000000001", "ubuntu@test-host")],
      "ubuntu@test-host",
    ],
  ])("offers nothing with %s", (_case, hosts, label) => {
    expect(liveHostWithLabel(hosts, ended, label)).toBeNull();
  });
});

describe("sshHostWrittenBy", () => {
  const host = "ssh-3f9a2c41d0e87b55";
  const write = (fields: Record<string, unknown>) => ({
    type: "dynamic_tool",
    status: "completed",
    toolName: "mcp__t3-code__t3_files_write",
    input: { path: "/etc/hosts", host, contents: "x", version: "v1" },
    ...fields,
  });

  it.each([
    ["a host and path", write({})],
    [
      "a t3-ssh link",
      write({ input: { path: `t3-ssh://ubuntu@test-host/etc/hosts?host=${host}` } }),
    ],
    ["another provider's prefix", write({ toolName: "t3-code.t3_files_write" })],
    [
      "Cursor's envelope",
      write({ input: { toolName: "t3_files_write", args: { path: "/a", host } } }),
    ],
  ])("finds the host from %s", (_case, item) => {
    expect(sshHostWrittenBy(item)).toBe(host);
  });

  it.each([
    ["a call still running", write({ status: "running" })],
    ["a read", write({ toolName: "mcp__t3-code__t3_files_read" })],
    ["another server's tool", write({ toolName: "mcp__other__t3_files_write" })],
    ["a command", { type: "command_execution", status: "completed" }],
    ["a local host", write({ input: { path: "/etc/hosts", host: "local" } })],
    ["no host", write({ input: { path: "/etc/hosts" } })],
  ])("ignores %s", (_case, item) => {
    expect(sshHostWrittenBy(item)).toBeNull();
  });
});
