import { createFilesEnvironmentAtoms } from "@t3tools/client-runtime/state/files";

import { connectionAtomRuntime } from "../connection/runtime";

export const filesEnvironment = createFilesEnvironmentAtoms(connectionAtomRuntime);
