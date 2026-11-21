import { describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/no-direct-file-access", {
  filename: "apps/web/src/components/files/Example.tsx",
});

describe("t3code/no-direct-file-access", () => {
  rule.valid(
    "allows the file data module and other project state",
    `
      import { hostFileResource, useFileQuery } from "./fileData";
      import { environmentProjects } from "~/state/projects";

      const resource = hostFileResource(file);
      const isWorkspace = resource._tag === "workspace-file";
    `,
  );

  rule.invalid(
    "reports project file atoms",
    `import { projectEnvironment } from "~/state/projects";`,
  );

  rule.invalid(
    "reports project file atoms through a relative path",
    `import { environmentProjects, projectEnvironment } from "../../state/projects";`,
  );

  rule.invalid(
    "reports a workspace file asset built in place",
    `const resource = { _tag: "workspace-file", threadId, path };`,
  );

  rule.invalid(
    "reports a host media asset built in place",
    `const resource = { _tag: "media-file" as const, threadId, path, disposition: "attachment" };`,
  );
});
