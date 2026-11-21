import { describe, expect, it } from "vite-plus/test";

import { serializeComposerFileLink } from "@t3tools/shared/composerTrigger";

import {
  fileReferencePath,
  parseSshFileLink,
  sshFileLink,
  sshFileLinkDisplay,
} from "./sshFileLink";

describe("sshFileLink", () => {
  const host = "ssh-3f9a2c41d0e87b55";

  it("writes the link the server's t3_files_* tools write", () => {
    expect(sshFileLink({ host, path: "/etc/nginx/nginx.conf" }, "ubuntu@test-host")).toBe(
      "t3-ssh://ubuntu@test-host/etc/nginx/nginx.conf?host=ssh-3f9a2c41d0e87b55",
    );
    expect(sshFileLink({ host, path: "/srv/My File (draft)#2?.md" }, "deploy bot@box")).toBe(
      "t3-ssh://deploy%20bot@box/srv/My%20File%20%28draft%29%232%3F.md?host=ssh-3f9a2c41d0e87b55",
    );
  });

  it.each([
    ["/etc/nginx/nginx.conf", "ubuntu@test-host"],
    ["/", "ubuntu@test-host"],
    ["/srv/My File (draft)#2?.md", "deploy bot@box"],
    ["/home/pi/100%/naïve.md", "pi@raspberrypi"],
    ["/etc/hosts", undefined],
  ])("reads back %j on %j", (path, label) => {
    expect(parseSshFileLink(sshFileLink({ host, path }, label))).toEqual({
      ref: { host, path },
      label,
    });
  });

  it.each([
    "/etc/hosts",
    "t3-ssh://ubuntu@test-host/etc/hosts",
    "t3-ssh://ubuntu@test-host/etc/hosts?host=local",
    "t3-ssh://ubuntu@test-host/etc/hosts?host=ssh-nothex",
  ])("names no file for %j", (link) => {
    expect(parseSshFileLink(link)).toBeNull();
  });

  it("shows a link as user@hostname:/path", () => {
    expect(
      sshFileLinkDisplay(
        "t3-ssh://ubuntu@test-host/etc/my%20site.conf?host=ssh-3f9a2c41d0e87b55",
      ),
    ).toBe("ubuntu@test-host:/etc/my site.conf");
    expect(sshFileLinkDisplay("src/app.ts")).toBe("src/app.ts");
  });
});

describe("fileReferencePath", () => {
  it.each([
    [{ host: "local", path: "/repo/src/a.ts" }, undefined, "[a.ts](src/a.ts)"],
    [{ host: "local", path: "/etc/hosts" }, undefined, "[hosts](/etc/hosts)"],
    [
      { host: "ssh-3f9a2c41d0e87b55", path: "/etc/nginx/nginx.conf" },
      "ubuntu@test-host",
      "[nginx.conf](t3-ssh://ubuntu@test-host/etc/nginx/nginx.conf?host=ssh-3f9a2c41d0e87b55)",
    ],
    [
      { host: "ssh-3f9a2c41d0e87b55", path: "/srv/my site (old).conf" },
      "ubuntu@test-host",
      "[my site (old).conf](t3-ssh://ubuntu@test-host/srv/my%20site%20%28old%29.conf?host=ssh-3f9a2c41d0e87b55)",
    ],
  ] as const)("mentions %j as %j", (ref, label, mention) => {
    expect(serializeComposerFileLink(fileReferencePath(ref, label, "/repo"))).toBe(mention);
  });
});
