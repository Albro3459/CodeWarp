import * as Atom from "effect/reactivity/Atom";

import { appAtomRegistry } from "~/rpc/atomRegistry";

import { refreshFile } from "../files/fileData";
import { openFileSaveTargets } from "../files/fileSaveSessions";
import { warpSettingsFileNameOf, type WarpSettingsFiles } from "./warpSettingsFile.logic";

// Set by the Warp page's `warp-ready`, undefined until then
const warpSettingsFilesAtom = Atom.make<WarpSettingsFiles | null | undefined>(undefined).pipe(
  Atom.keepAlive,
  Atom.withLabel("warp-settings-files"),
);

export function setWarpSettingsFiles(files: WarpSettingsFiles | null): void {
  appAtomRegistry.set(warpSettingsFilesAtom, files);
}

export function getWarpSettingsFiles(): WarpSettingsFiles | null {
  return appAtomRegistry.get(warpSettingsFilesAtom) ?? null;
}

/** Re-reads Warp's settings files open in a surface, so a buffer without edits shows Warp's change */
export function refreshWarpSettingsFiles(): void {
  const files = getWarpSettingsFiles();
  for (const { environmentId, ref } of openFileSaveTargets()) {
    if (ref.host === "local" && warpSettingsFileNameOf(files, ref.path) !== null) {
      refreshFile(environmentId, ref);
    }
  }
}
