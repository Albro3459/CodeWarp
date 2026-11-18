// @effect-diagnostics nodeBuiltinImport:off -- Checks source assets before the CLI runtime loads.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { loadRepoEnv } from "./lib/public-config.ts";

const repo = process.argv[2];
if (!repo || !NodePath.isAbsolute(repo)) {
  throw new Error("Usage: node warp-preflight.ts /absolute/path/to/t3-code-warp [--cloud]");
}

try {
  if (process.argv[3] === "--cloud") {
    const env = loadRepoEnv({ repoRoot: NodePath.join(repo, "t3code") });
    const missing = [
      "T3CODE_RELAY_URL",
      "T3CODE_CLERK_PUBLISHABLE_KEY",
      "T3CODE_CLERK_CLI_OAUTH_CLIENT_ID",
    ].filter((name) => !env[name]?.trim());
    if (missing.length) {
      throw new Error(
        `T3 Connect publishing needs public configuration: ${missing.join(", ")}. ` +
          `Set these in the process environment or ${repo}/t3code/.env.local, then retry ./t3-publish.sh. ` +
          "Local serving and pairing work without it.",
      );
    }
  } else {
    for (const file of [
      "t3code/apps/web/dist/index.html",
      "warp/target/t3-bundle/current/assets/client/wasm/warp.js",
      "warp/target/t3-bundle/current/assets/client/wasm/warp_bg.wasm",
      "warp/target/t3-bundle/current/assets/client/wasm/warp_bg.wasm.br",
    ]) {
      const path = NodePath.join(repo, file);
      if (!NodeFS.existsSync(path) || !NodeFS.statSync(path).isFile() || NodeFS.statSync(path).size === 0) {
        const build = file.startsWith("t3code/")
          ? `cd "${repo}/t3code" && VITE_HTTP_URL= VITE_WS_URL= vp run --filter @t3tools/web build`
          : `build the --t3 Warp bundle in ${repo}/panelwarp (see CodeLaunch SETUP.md)`;
        throw new Error(`Missing or empty source asset: ${path}. Run: ${build}`);
      }
    }

    const serverPackageUrl = NodeURL.pathToFileURL(NodePath.join(repo, "t3code/apps/server/package.json"));
    const panelRequire = NodeModule.createRequire(NodePath.join(repo, "panelwarp/package.json"));
    for (const name of ["effect", "@effect/platform-node", "@t3tools/contracts", "@t3tools/shared"]) {
      try {
        const packagePath = NodeModule.findPackageJSON(name, serverPackageUrl);
        if (!packagePath || !NodeFS.existsSync(packagePath)) throw new Error("Package not installed");
      } catch {
        throw new Error(`Missing T3 dependency ${name}. Run: cd "${repo}/t3code" && vp i`);
      }
    }
    for (const name of ["ws", "smol-toml", "zod", "node-pty"]) {
      try {
        panelRequire(name);
      } catch (cause) {
        throw new Error(`Cannot load panelwarp dependency ${name} on Node ${process.versions.node}. Run: cd "${repo}/panelwarp" && npm install`, { cause });
      }
    }
    const nativePath = Object.keys(panelRequire.cache).find((path) => path.endsWith("/pty.node"));
    if (!nativePath) throw new Error("node-pty did not load its native pty.node addon");
    const helper = NodePath.join(NodePath.dirname(nativePath), "spawn-helper");
    try {
      NodeFS.accessSync(helper, NodeFS.constants.X_OK);
    } catch {
      throw new Error(
        `node-pty spawn helper is missing or not executable: ${helper}. ` +
          `If present, repair only this helper: chmod u+x "${helper}". Then rerun preflight.`,
      );
    }
  }
} catch (cause) {
  process.stderr.write(`${cause instanceof Error ? cause.message : String(cause)}\n`);
  process.exitCode = 1;
}
