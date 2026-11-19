// @effect-diagnostics nodeBuiltinImport:off -- runs the remote command through a real local shell, as sshd would
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { expect, it } from "@effect/vitest";

import { REMOTE_COMMAND, REMOTE_SCRIPT } from "./WarpSsh.ts";

it("leaves the file alone when a save arrives short", () => {
  const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-warp-ssh-"));
  try {
    const file = NodePath.join(folder, "notes.txt");
    NodeFS.writeFileSync(file, "Hello, World\n");
    const run = (data: string) =>
      NodeChildProcess.spawnSync("/bin/sh", ["-c", REMOTE_COMMAND], {
        input: REMOTE_SCRIPT + data,
        encoding: "utf8",
      }).stdout;
    const version = run(`read\n${file}\n`).split("\n")[0]!.slice("file ".length);

    expect(run(`write\n${file}\n${version}\n100\nHello`)).toBe("error short\n");
    expect(NodeFS.readFileSync(file, "utf8")).toBe("Hello, World\n");
    expect(NodeFS.readdirSync(folder)).toEqual(["notes.txt"]);
  } finally {
    NodeFS.rmSync(folder, { recursive: true });
  }
});
