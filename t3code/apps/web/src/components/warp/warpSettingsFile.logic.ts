export type WarpSettingsFileName = "settings.toml" | "keybindings.yaml";

/** The server's own settings files by name, as its Warp page reports them */
export type WarpSettingsFiles = Record<WarpSettingsFileName, string>;

/** The `settingsFiles` of a `warp-ready` message, or null when it has none */
export function parseWarpSettingsFiles(raw: unknown): WarpSettingsFiles | null {
  if (typeof raw !== "object" || raw === null) return null;
  const files = raw as Partial<Record<WarpSettingsFileName, unknown>>;
  const settings = files["settings.toml"];
  const keybindings = files["keybindings.yaml"];
  return typeof settings === "string" && typeof keybindings === "string"
    ? { "settings.toml": settings, "keybindings.yaml": keybindings }
    : null;
}

export function warpSettingsFileNameOf(
  files: WarpSettingsFiles | null,
  path: string,
): WarpSettingsFileName | null {
  if (files === null) return null;
  if (files["settings.toml"] === path) return "settings.toml";
  if (files["keybindings.yaml"] === path) return "keybindings.yaml";
  return null;
}
