import { loadRepoEnv } from "./lib/public-config.ts";

Object.assign(process.env, loadRepoEnv());

// Resolve at runtime to keep the server graph outside the scripts' composite TypeScript project
const { runCliCommand } = (await import(
  new URL("../apps/server/src/binMain.ts", import.meta.url).href
)) as { runCliCommand: () => Promise<void> };
await runCliCommand();
