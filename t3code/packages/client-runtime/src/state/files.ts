import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { FileRef, FilesReadResult } from "@t3tools/contracts/files";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "./runtime.ts";

/** Unsaved or just-saved text shown over the read query's answer */
export type OptimisticFile = {
  /** `version` is the file's version the text is based on, replaced by each saved write */
  readonly data: FilesReadResult;
} & (
  | { readonly saved: false }
  | {
      readonly saved: true;
      /** Only this query's next successful answer can replace the saved contents. */
      readonly confirmingQuery: Atom.Atom<unknown>;
    }
);

export const fileRefKey = (environmentId: EnvironmentId, ref: FileRef) =>
  JSON.stringify([environmentId, ref.host, ref.path]);

const FILE_CACHE_IDLE_TTL_MS = 5 * 60_000;

export function createFilesEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | SecureRandom.SecureRandom | R, E>,
) {
  const writeScheduler = createAtomCommandScheduler();
  const optimisticFileFamily = Atom.family((key: string) =>
    Atom.make<OptimisticFile | null>(null).pipe(
      // A saved overlay outlives a closed preview as long as the stale read it covers.
      Atom.setIdleTTL(FILE_CACHE_IDLE_TTL_MS),
      Atom.withLabel(`environment-data:files:optimistic-file:${key}`),
    ),
  );
  const read = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:files:read",
    tag: WS_METHODS.filesRead,
    staleTimeMs: 30_000,
    idleTtlMs: FILE_CACHE_IDLE_TTL_MS,
    onAnswer: (target, _value, registry): Effect.Effect<void> =>
      Effect.sync(() => {
        const atom = optimisticFileFamily(fileRefKey(target.environmentId, target.input.ref));
        const overlay = registry.get(atom);
        if (overlay?.saved && overlay.confirmingQuery === read(target)) registry.set(atom, null);
      }),
  });
  return {
    read,
    hosts: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:files:hosts",
      tag: WS_METHODS.filesHosts,
      staleTimeMs: 5_000,
    }),
    optimisticFile: (environmentId: EnvironmentId, ref: FileRef) =>
      optimisticFileFamily(fileRefKey(environmentId, ref)),
    list: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:files:list",
      tag: WS_METHODS.filesList,
      staleTimeMs: 30_000,
      idleTtlMs: 5 * 60_000,
    }),
    stat: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:files:stat",
      tag: WS_METHODS.filesStat,
      staleTimeMs: 15_000,
    }),
    searchNames: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:files:search-names",
      tag: WS_METHODS.filesSearchNames,
      staleTimeMs: 15_000,
    }),
    searchContents: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:files:search-contents",
      tag: WS_METHODS.filesSearchContents,
      staleTimeMs: 5_000,
      idleTtlMs: 60_000,
    }),
    write: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:files:write",
      tag: WS_METHODS.filesWrite,
      scheduler: writeScheduler,
      concurrency: {
        mode: "serial",
        key: ({ environmentId, input }) => fileRefKey(environmentId, input.ref),
      },
    }),
  };
}
