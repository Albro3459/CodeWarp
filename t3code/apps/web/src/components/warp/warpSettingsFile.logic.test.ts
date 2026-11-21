import { describe, expect, it } from "vite-plus/test";

import { parseWarpSettingsFiles, warpSettingsFileNameOf } from "./warpSettingsFile.logic";

describe("parseWarpSettingsFiles", () => {
  const files = { "settings.toml": "/a/settings.toml", "keybindings.yaml": "/a/keybindings.yaml" };
  it.each([
    { raw: files, parsed: files },
    { raw: { ...files, extra: 1 }, parsed: files },
    { raw: null, parsed: null },
    { raw: undefined, parsed: null },
    { raw: "/a/settings.toml", parsed: null },
    { raw: { "settings.toml": "/a/settings.toml" }, parsed: null },
    { raw: { ...files, "keybindings.yaml": 1 }, parsed: null },
  ])("parses $raw", ({ raw, parsed }) => {
    expect(parseWarpSettingsFiles(raw)).toEqual(parsed);
  });
});

describe("warpSettingsFileNameOf", () => {
  const files = {
    "settings.toml": "/Users/me/.t3/userdata/warp/settings/settings.toml",
    "keybindings.yaml": "/Users/me/.t3/userdata/warp/settings/keybindings.yaml",
  };
  it.each([
    { path: files["settings.toml"], name: "settings.toml" },
    { path: files["keybindings.yaml"], name: "keybindings.yaml" },
    { path: "/Users/me/.t3/dev/warp/settings/settings.toml", name: null },
    { path: "/Users/me/.t3/userdata/warp/settings/../settings/settings.toml", name: null },
    { path: "/Users/me/.t3/userdata/warp/settings/entries.json", name: null },
  ])("$path is $name", ({ path, name }) => {
    expect(warpSettingsFileNameOf(files, path)).toBe(name);
  });

  it("knows no files before the Warp page reports them", () => {
    expect(warpSettingsFileNameOf(null, files["settings.toml"])).toBeNull();
  });
});
