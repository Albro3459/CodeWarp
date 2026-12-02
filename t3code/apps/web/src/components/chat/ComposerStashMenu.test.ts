import {
  formatComposerContextReference,
  toComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import { describe, expect, it } from "vite-plus/test";

import { stashEntrySnippet } from "./ComposerStashMenu";

const entry = (prompt: string) => ({
  id: "stash-1",
  createdAt: "2026-10-01T00:00:00.000Z",
  prompt,
  attachments: [],
  droppedImageNames: [],
});

describe("stashEntrySnippet", () => {
  it("cuts a long prompt on a whole character with no space before the ellipsis", () => {
    expect(stashEntrySnippet(entry(`${"a".repeat(89)}😀 and more`))).toBe(`${"a".repeat(89)}…`);
    expect(stashEntrySnippet(entry(`${"a".repeat(88)}😀 and more`))).toBe(`${"a".repeat(88)}😀…`);
    expect(stashEntrySnippet(entry(`${"a".repeat(89)} word`))).toBe(`${"a".repeat(89)}…`);
  });

  it("shows context chips by their label", () => {
    const file = formatComposerContextReference({
      kind: "file",
      contextId: toComposerContextId("readme"),
      label: "README.md",
    });
    expect(stashEntrySnippet(entry(`Summarize ${file} please`))).toBe("Summarize README.md please");
  });

  it("uses the filename from a previously stashed SSH comment", () => {
    const contextId = toComposerContextId("comment");
    const label = "notes%20draft.txt?host=ssh-example L2";
    const comment = formatComposerContextReference({ kind: "review-comment", contextId, label });

    expect(
      stashEntrySnippet({
        ...entry(`Check ${comment} please`),
        records: [
          {
            version: 1,
            kind: "review-comment",
            contextId,
            label,
            sectionId: "file",
            sectionTitle: "File comment",
            filePath: "t3-ssh://ssh-example/notes%20draft.txt?host=ssh-example",
            startIndex: 1,
            endIndex: 1,
            rangeLabel: "L2",
            text: "Check this line",
            diff: "",
          },
        ],
      }),
    ).toBe("Check notes draft.txt L2 please");
  });
});
