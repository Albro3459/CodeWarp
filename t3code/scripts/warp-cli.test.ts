// oxlint-disable effecttsgo/node-builtin-import -- Source launcher checks use isolated subprocesses.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { afterEach, expect, it } from "vite-plus/test";

const repoRoot = NodeURL.fileURLToPath(new URL("..", import.meta.url));
const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});

it("executes CLI help and local status with optional public config and a fresh base directory", () => {
  const fixture = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-warp-cli-"));
  temporaryDirectories.push(fixture);
  const scripts = NodePath.join(fixture, "scripts");
  NodeFS.mkdirSync(NodePath.join(scripts, "lib"), { recursive: true });
  NodeFS.cpSync(
    NodePath.join(repoRoot, "scripts/warp-cli.ts"),
    NodePath.join(scripts, "warp-cli.ts"),
  );
  NodeFS.cpSync(
    NodePath.join(repoRoot, "scripts/lib/public-config.ts"),
    NodePath.join(scripts, "lib/public-config.ts"),
  );
  NodeFS.writeFileSync(NodePath.join(fixture, "package.json"), '{"type":"module"}');
  NodeFS.symlinkSync(NodePath.join(repoRoot, "apps"), NodePath.join(fixture, "apps"));
  const env = {
    PATH: process.env.PATH,
    HOME: fixture,
    XDG_CACHE_HOME: NodePath.join(fixture, "cache"),
    NODE_COMPILE_CACHE: NodePath.join(fixture, "node-cache"),
    NO_COLOR: "1",
  };
  const run = (args: string[], base: string) =>
    NodeChildProcess.spawnSync(
      process.execPath,
      [NodePath.join(scripts, "warp-cli.ts"), ...args, "--base-dir", NodePath.join(fixture, base)],
      { cwd: fixture, env, encoding: "utf8", timeout: 30_000 },
    );

  const help = run(["--help"], "help-home");
  expect(help.status, help.stderr).toBe(0);
  expect(help.stdout).toContain("serve");
  const local = run(["status", "--json"], "local-home");
  expect(local.status, local.stderr).toBe(0);
  expect(JSON.parse(local.stdout)).toMatchObject({ connect: null });

  NodeFS.writeFileSync(
    NodePath.join(fixture, ".env"),
    "T3CODE_RELAY_URL=https://root.example.test\n",
  );
  NodeFS.writeFileSync(
    NodePath.join(fixture, ".env.local"),
    "VITE_T3CODE_RELAY_URL=https://local.example.test\nVITE_CLERK_PUBLISHABLE_KEY=pk_test_Zml4dHVyZS5leGFtcGxlLnRlc3Qk\nVITE_CLERK_CLI_OAUTH_CLIENT_ID=fixture-client\n",
  );
  const cloud = run(["connect", "status", "--json"], "cloud-home");
  expect(cloud.status, cloud.stderr).toBe(0);
  expect(JSON.parse(cloud.stdout)).toMatchObject({
    desired: false,
    revoked: false,
    authenticated: false,
    linked: false,
    relayUrl: null,
    linkMode: "managed",
    publishAgentActivity: false,
  });
});
