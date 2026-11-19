// @effect-diagnostics nodeBuiltinImport:off -- runs the remote command through a real local shell, as sshd would
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";

import { REMOTE_COMMAND, REMOTE_SCRIPT } from "./WarpSsh.ts";

// The script runs in whatever `sh` the remote has: macOS's is bash, Ubuntu's dash, Alpine's
// busybox. A folder first on PATH with an `sh` link picks one
const SH_VARIANTS = [
  { name: "the system sh", target: null },
  { name: "dash", target: "/bin/dash" },
  { name: "busybox", target: "/bin/busybox" },
].filter(({ target }) => target === null || NodeFS.existsSync(target));

const withFolder = (run: (folder: string) => void) => {
  const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-warp-ssh-"));
  try {
    run(folder);
  } finally {
    NodeFS.rmSync(folder, { recursive: true });
  }
};

describe.each(SH_VARIANTS)("the remote script in $name", ({ target }) => {
  const env = (folder: string) => {
    if (target === null) return process.env;
    const bin = NodePath.join(folder, "bin");
    NodeFS.mkdirSync(bin);
    NodeFS.symlinkSync(target, NodePath.join(bin, "sh"));
    return { ...process.env, PATH: `${bin}:${process.env.PATH}` };
  };

  it("leaves the file alone when a save arrives short", () =>
    withFolder((folder) => {
      const file = NodePath.join(folder, "notes.txt");
      NodeFS.writeFileSync(file, "Hello, World\n");
      const shEnv = env(folder);
      const run = (data: string) =>
        NodeChildProcess.spawnSync("/bin/sh", ["-c", REMOTE_COMMAND], {
          input: REMOTE_SCRIPT + data,
          encoding: "utf8",
          env: shEnv,
        }).stdout;
      const version = run(`read\n${file}\n`).split("\n")[0]!.slice("file ".length);

      expect(run(`write\n${file}\n${version}\n100\nHello`)).toBe("error short\n");
      expect(NodeFS.readFileSync(file, "utf8")).toBe("Hello, World\n");
      expect(NodeFS.readdirSync(folder).toSorted()).toEqual(
        target === null ? ["notes.txt"] : ["bin", "notes.txt"],
      );
    }));

  it("removes the staged copy when the channel closes before it answers", () =>
    withFolder((folder) => {
      const file = NodePath.join(folder, "notes.txt");
      NodeFS.writeFileSync(file, "Hello, World\n");
      // The reader is gone before the script answers, so the answer after staging dies of
      // SIGPIPE, as it would writing to a dropped SSH channel
      NodeChildProcess.spawnSync("/bin/sh", ["-c", `${REMOTE_COMMAND} | true`], {
        input: `${REMOTE_SCRIPT}write\n${file}\n1 1\n100\nHello`,
        env: env(folder),
      });

      expect(NodeFS.readFileSync(file, "utf8")).toBe("Hello, World\n");
      expect(NodeFS.readdirSync(folder).filter((name) => name.startsWith(".t3-warp-save"))).toEqual(
        [],
      );
    }));
});
