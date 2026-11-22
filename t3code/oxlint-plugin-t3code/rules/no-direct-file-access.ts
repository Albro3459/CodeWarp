import { defineRule } from "@oxlint/plugins";

const PROJECTS_STATE_SOURCE = /(?:^|\/)state\/projects$/u;
const FILE_ASSET_TAGS = new Set(["workspace-file", "media-file", "draft-workspace-file"]);

const MESSAGE =
  "The file panel reads and saves through components/files/fileData.ts, keyed by FileRef, so it works on any host. Use its reads, writes and hostFileResource instead.";

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow the file panel's viewers from reading project files or building file assets their own way.",
    },
  },
  create(context) {
    return {
      ImportDeclaration(node) {
        if (!PROJECTS_STATE_SOURCE.test(node.source.value)) return;
        for (const specifier of node.specifiers) {
          if (specifier.type !== "ImportSpecifier") continue;
          const imported =
            specifier.imported.type === "Identifier"
              ? specifier.imported.name
              : specifier.imported.value;
          if (imported === "projectEnvironment")
            context.report({ node: specifier, message: MESSAGE });
        }
      },
      Property(node) {
        const key =
          node.key.type === "Identifier"
            ? node.key.name
            : node.key.type === "Literal"
              ? node.key.value
              : null;
        // `"media-file" as const` wraps the literal
        const value =
          node.value.type === "TSAsExpression" || node.value.type === "TSSatisfiesExpression"
            ? node.value.expression
            : node.value;
        if (key !== "_tag" || value.type !== "Literal") return;
        if (typeof value.value === "string" && FILE_ASSET_TAGS.has(value.value)) {
          context.report({ node, message: MESSAGE });
        }
      },
    };
  },
});
