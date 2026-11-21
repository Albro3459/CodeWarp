import type { FileHost } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { fileRefreshRevision, liveHostWithLabel } from "./fileHosts.logic";

describe("fileRefreshRevision", () => {
  const triggers = { focusCount: 0, hostRevision: 0, settledRunId: "run-1" };

  it("follows workspace mutations on this machine", () => {
    expect(fileRefreshRevision("local", "mutation-1", triggers)).toBe("mutation-1");
    expect(fileRefreshRevision("local", "mutation-2", { ...triggers, focusCount: 3 })).toBe(
      "mutation-2",
    );
  });

  it("follows focus, the host's revision and finished turns over SSH, never workspace mutations", () => {
    const host = "ssh-0000000000000001";
    const base = fileRefreshRevision(host, "mutation-1", triggers);
    expect(fileRefreshRevision(host, "mutation-2", triggers)).toBe(base);
    expect(
      new Set([
        base,
        fileRefreshRevision(host, "mutation-1", { ...triggers, focusCount: 1 }),
        fileRefreshRevision(host, "mutation-1", { ...triggers, hostRevision: 1 }),
        fileRefreshRevision(host, "mutation-1", { ...triggers, settledRunId: "run-2" }),
      ]).size,
    ).toBe(4);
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
