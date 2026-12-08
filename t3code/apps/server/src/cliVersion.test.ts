import { CLI_NPM_BIN_NAME } from "@t3tools/shared/cliRelease";
import { afterEach, expect, it, vi } from "vite-plus/test";

import packageJson from "../package.json" with { type: "json" };
import { printCliVersion } from "./cliVersion.ts";

afterEach(() => {
  vi.unstubAllEnvs();
});

// SSH setup reuses an installed CLI only when this matches the name and version it expects
it("prints the CLI's name and version as Effect's --version does", () => {
  vi.stubEnv("NO_COLOR", "1");
  using output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  printCliVersion();
  expect(output).toHaveBeenCalledWith(`${CLI_NPM_BIN_NAME} v${packageJson.version}\n`);
});
