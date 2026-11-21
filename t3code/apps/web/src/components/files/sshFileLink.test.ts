import { describe, expect, it } from "vite-plus/test";

import { serializeComposerFileLink } from "@t3tools/shared/composerTrigger";

import { fileReferencePath, parseSshFileLink, sshFileLinkDisplay } from "./sshFileLink";

describe("parseSshFileLink", () => {
  const host = "ssh-3f9a2c41d0e87b55";

  it("reads the file and label a link names, normalizing its path", () => {
    expect(
      parseSshFileLink(`t3-ssh://ubuntu@test-host/etc/./nginx/../hosts?host=${host}`),
    ).toEqual({
      ref: { host, path: "/etc/hosts" },
      label: "ubuntu@test-host",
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
