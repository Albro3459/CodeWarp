import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { createContext } from "react";

import { openFile, type ResolvedFileTarget } from "./openFile";

type FileLinkOpener = (
  threadRef: ScopedThreadRef,
  target: string | ResolvedFileTarget,
  line: number | undefined,
) => void;

/** The side panel, unless the surface hosts the file dialog: a link elsewhere would open nothing. */
export const FileLinkOpenerContext = createContext<FileLinkOpener>((threadRef, target, line) => {
  openFile(threadRef, target, line);
});
