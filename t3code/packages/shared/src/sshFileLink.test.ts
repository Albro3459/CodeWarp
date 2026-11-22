import { describe, expect, it } from "vite-plus/test";

import { formatSshFileLink, readSshFileLink } from "./sshFileLink.ts";

const host = "ssh-3f9a2c41d0e87b55";

describe("formatSshFileLink", () => {
  it("encodes spaces, parentheses, ? and # in the path, and both halves of the label", () => {
    expect(formatSshFileLink({ host, path: "/etc/nginx/nginx.conf" }, "ubuntu@test-host")).toBe(
      `t3-ssh://ubuntu@test-host/etc/nginx/nginx.conf?host=${host}`,
    );
    expect(formatSshFileLink({ host, path: "/srv/My File (draft)#2?.md" }, "deploy bot@box")).toBe(
      `t3-ssh://deploy%20bot@box/srv/My%20File%20%28draft%29%232%3F.md?host=${host}`,
    );
    expect(formatSshFileLink({ host, path: "/a" }, "me@weird host/x")).toBe(
      `t3-ssh://me@weird%20host%2Fx/a?host=${host}`,
    );
  });

  it("names the host id when the label is unknown", () => {
    expect(formatSshFileLink({ host, path: "/etc/hosts" }, undefined)).toBe(
      `t3-ssh://${host}/etc/hosts?host=${host}`,
    );
  });
});

describe("readSshFileLink", () => {
  it.each([
    ["/etc/nginx/nginx.conf", "ubuntu@test-host"],
    ["/", "ubuntu@test-host"],
    ["/srv/My File (draft)#2?.md", "deploy bot@box"],
    ["/home/pi/100%/naïve.md", "pi@raspberrypi"],
    ["/a", "me@Box-Node.local"],
    ["/a", "a@b@c"],
    ["/etc/hosts", undefined],
  ])("reads back %j labeled %j", (path, label) => {
    expect(readSshFileLink(formatSshFileLink({ host, path }, label))).toEqual({
      host,
      path,
      label,
    });
  });

  it("leaves a fragment out of the path", () => {
    expect(readSshFileLink(`t3-ssh://ubuntu@test-host/etc/hosts?host=${host}#L12`)).toEqual({
      host,
      path: "/etc/hosts",
      label: "ubuntu@test-host",
    });
  });

  it.each([
    ["no host", "t3-ssh://ubuntu@test-host/etc/hosts", { host: null }],
    ["another scheme", "file:///etc/hosts", null],
    [
      "two hosts",
      `t3-ssh://ubuntu@test-host/etc/hosts?host=${host}&host=ssh-0000000000000001`,
      null,
    ],
    ["a broken escape", `t3-ssh://ubuntu@test-host/a%zz?host=${host}`, null],
  ])("reads %s", (_case, link, expected) => {
    const read = readSshFileLink(link);
    if (expected === null) expect(read).toBeNull();
    else expect(read).toMatchObject(expected);
  });
});
