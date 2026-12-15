// oxlint-disable effecttsgo/node-builtin-import -- Tests exercise root env file precedence directly.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { loadRepoEnv } from "./public-config.ts";

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});

describe("loadRepoEnv", () => {
  it("resolves conflicting aliases by source before canonical name", () => {
    const repoRoot = makeTemporaryDirectory();
    NodeFS.writeFileSync(
      NodePath.join(repoRoot, ".env"),
      "T3CODE_RELAY_URL=https://root.example.test\nT3CODE_CLERK_PUBLISHABLE_KEY=pk_root\nT3CODE_CLERK_CLI_OAUTH_CLIENT_ID=oauth_root\n",
    );
    NodeFS.writeFileSync(
      NodePath.join(repoRoot, ".env.local"),
      "VITE_T3CODE_RELAY_URL=https://local.example.test\nEXPO_PUBLIC_CLERK_PUBLISHABLE_KEY=pk_local\nVITE_CLERK_CLI_OAUTH_CLIENT_ID=oauth_local\nVITE_HTTP_URL=http://localhost:1234\nVITE_WS_URL=ws://localhost:1234\n",
    );
    expect(loadRepoEnv({ baseEnv: {}, repoRoot })).toMatchObject({
      T3CODE_RELAY_URL: "https://local.example.test",
      VITE_T3CODE_RELAY_URL: "https://local.example.test",
      T3CODE_CLERK_PUBLISHABLE_KEY: "pk_local",
      VITE_CLERK_PUBLISHABLE_KEY: "pk_local",
      EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY: "pk_local",
      T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: "oauth_local",
    });
    expect(
      loadRepoEnv({
        repoRoot,
        baseEnv: {
          VITE_T3CODE_RELAY_URL: "https://process.example.test",
          VITE_CLERK_PUBLISHABLE_KEY: "pk_process",
          VITE_CLERK_CLI_OAUTH_CLIENT_ID: "oauth_process",
          VITE_HTTP_URL: "",
          VITE_WS_URL: "",
        },
      }),
    ).toMatchObject({
      T3CODE_RELAY_URL: "https://process.example.test",
      VITE_T3CODE_RELAY_URL: "https://process.example.test",
      T3CODE_CLERK_PUBLISHABLE_KEY: "pk_process",
      EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY: "pk_process",
      T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: "oauth_process",
      VITE_HTTP_URL: "",
      VITE_WS_URL: "",
    });
  });

  it("prefers the canonical alias within a source and ignores blank public values", () => {
    const repoRoot = makeTemporaryDirectory();
    NodeFS.writeFileSync(
      NodePath.join(repoRoot, ".env"),
      "VITE_T3CODE_RELAY_URL=https://root.example.test\n",
    );
    expect(
      loadRepoEnv({
        repoRoot,
        baseEnv: {
          T3CODE_RELAY_URL: " https://canonical.example.test ",
          VITE_T3CODE_RELAY_URL: "https://alias.example.test",
        },
      }).VITE_T3CODE_RELAY_URL,
    ).toBe("https://canonical.example.test");
    expect(loadRepoEnv({ repoRoot, baseEnv: { T3CODE_RELAY_URL: " " } }).T3CODE_RELAY_URL).toBe(
      "https://root.example.test",
    );
  });

  it("applies process, root local, and root precedence in that order", () => {
    const repoRoot = makeTemporaryDirectory();
    NodeFS.writeFileSync(
      NodePath.join(repoRoot, ".env"),
      "T3CODE_CLERK_PUBLISHABLE_KEY=pk_root\nT3CODE_CLERK_JWT_TEMPLATE=template_root\nT3CODE_CLERK_CLI_OAUTH_CLIENT_ID=oauth_root\nT3CODE_RELAY_URL=https://root.example.test\n",
    );
    NodeFS.writeFileSync(
      NodePath.join(repoRoot, ".env.local"),
      "T3CODE_CLERK_PUBLISHABLE_KEY=pk_local\nT3CODE_CLERK_JWT_TEMPLATE=template_local\nT3CODE_CLERK_CLI_OAUTH_CLIENT_ID=oauth_local\nT3CODE_RELAY_URL=https://local.example.test\n",
    );

    expect(loadRepoEnv({ baseEnv: {}, repoRoot }).T3CODE_RELAY_URL).toBe(
      "https://local.example.test",
    );
    expect(
      loadRepoEnv({
        baseEnv: {
          T3CODE_CLERK_PUBLISHABLE_KEY: "pk_ci",
          T3CODE_CLERK_JWT_TEMPLATE: "template_ci",
          T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: "oauth_ci",
          T3CODE_RELAY_URL: "https://ci.example.test",
        },
        repoRoot,
      }),
    ).toMatchObject({
      T3CODE_CLERK_PUBLISHABLE_KEY: "pk_ci",
      T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: "oauth_ci",
      VITE_CLERK_PUBLISHABLE_KEY: "pk_ci",
      EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY: "pk_ci",
      T3CODE_CLERK_JWT_TEMPLATE: "template_ci",
      VITE_CLERK_JWT_TEMPLATE: "template_ci",
      EXPO_PUBLIC_CLERK_JWT_TEMPLATE: "template_ci",
      T3CODE_RELAY_URL: "https://ci.example.test",
      VITE_T3CODE_RELAY_URL: "https://ci.example.test",
    });
  });
});

function makeTemporaryDirectory() {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3code-public-config-"));
  temporaryDirectories.push(directory);
  return directory;
}
