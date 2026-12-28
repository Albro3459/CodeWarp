import { PositiveInt } from "@t3tools/contracts/baseSchemas";
import { FileHostId, FilePath, FilesErrorReason } from "@t3tools/contracts/files";
import { clampedPositiveInt, OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as Files from "../../../files/Files.ts";
import * as SshHosts from "../../../files/SshHosts.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const FilesToolHost = Schema.Struct({
  host: FileHostId,
  /** `user@hostname` */
  label: Schema.String,
  home: FilePath,
});

export class FilesToolError extends Schema.TaggedError<FilesToolError>()("FilesToolError", {
  reason: FilesErrorReason,
  message: Schema.String,
  /** A conflict's current text, null past the 1 MiB text cap */
  current: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** A conflict's current version */
  version: Schema.optionalKey(Schema.String),
  /** For `host-ended`: live sessions with the ended one's label, or all of them when it's unknown */
  hosts: Schema.optionalKey(Schema.Array(FilesToolHost)),
}) {}

const shared = {
  failure: Schema.Union([FilesToolError, OrchestratorMcpFailure]),
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    Files.Files,
    SshHosts.SshHosts,
  ],
};

const target = {
  path: Schema.String.annotate({
    description: "A `t3-ssh://` link, or an absolute path with `host`.",
  }),
  // Checked by the handler, which names `local` in its refusal
  host: Schema.optionalKey(
    Schema.String.annotate({ description: "From `t3_files_hosts`. Overrides a link's `host`." }),
  ),
};

const readOnly = <T extends Tool.Any>(tool: T) =>
  tool
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, true)
    .annotate(Tool.OpenWorld, true)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients) as T;

const FilesHostsTool = readOnly(
  Tool.make("t3_files_hosts", {
    ...shared,
    description:
      "List the SSH sessions the user has open in Warp: `host` id, `user@hostname` label and home folder. The `t3_files_*` tools reach files on these hosts.",
    success: Schema.Struct({ hosts: Schema.Array(FilesToolHost) }),
  }),
);

const FilesListTool = readOnly(
  Tool.make("t3_files_list", {
    ...shared,
    description: "List a folder on an SSH host the user opened in Warp. Folder names end in `/`.",
    parameters: Schema.Struct(target),
    success: Schema.Struct({ entries: Schema.Array(Schema.String), truncated: Schema.Boolean }),
  }),
);

const FilesReadTool = readOnly(
  Tool.make("t3_files_read", {
    ...shared,
    description:
      "Read a text file on an SSH host the user opened in Warp. A `t3-ssh://` link in the conversation names such a file: pass it as `path`. Returns the `version` `t3_files_write` needs and a `url` to link the file. For files on this machine, use your own tools.",
    parameters: Schema.Struct(target),
    success: Schema.Struct({
      url: Schema.String,
      contents: Schema.String,
      version: Schema.String,
      /** Past the 1 MiB text cap, which also makes it read-only */
      truncated: Schema.Boolean,
      writable: Schema.Boolean,
    }),
  }),
);

const FilesSearchTool = readOnly(
  Tool.make("t3_files_search", {
    ...shared,
    description:
      "Search under a folder on an SSH host the user opened in Warp: lines containing `query`, or with `names`, file and folder names.",
    parameters: Schema.Struct({
      ...target,
      query: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(256)),
      names: Schema.optionalKey(Schema.Boolean),
      regex: Schema.optionalKey(Schema.Boolean),
      caseSensitive: Schema.optionalKey(Schema.Boolean),
      limit: Schema.optionalKey(clampedPositiveInt(200)),
    }),
    success: Schema.Struct({
      matches: Schema.Array(
        Schema.Struct({
          path: Schema.String,
          line: Schema.optionalKey(PositiveInt),
          text: Schema.optionalKey(Schema.String),
        }),
      ),
      truncated: Schema.Boolean,
    }),
  }),
);

const FilesWriteTool = Tool.make("t3_files_write", {
  ...shared,
  description:
    "Replace a text file's contents on an SSH host the user opened in Warp. Read it with `t3_files_read` first and pass its `version`. If the file changed since, nothing is written and the answer has its `current` text and `version`. Full-access threads only.",
  parameters: Schema.Struct({
    ...target,
    contents: Schema.String,
    version: Schema.String,
  }),
  success: Schema.Struct({ url: Schema.String, version: Schema.String }),
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const FilesToolkit = Toolkit.make(
  FilesHostsTool,
  FilesListTool,
  FilesReadTool,
  FilesSearchTool,
  FilesWriteTool,
);
