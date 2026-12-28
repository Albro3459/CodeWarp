import { FilesError } from "@t3tools/contracts/files";
import { describe, expect, it } from "vite-plus/test";

import {
  fileEditsWouldBeLost,
  type FileEdit,
  type FileEditEvent,
  fileSaveError,
  fileSaveFollowUp,
  type FileSaveError,
  nextFileEdit,
} from "./fileSaveState.logic";

const edited = (previous: string, contents: string, version = "v1"): FileEditEvent => ({
  type: "edited",
  previous,
  version,
  contents,
});
const saved = (contents: string, version: string): FileEditEvent => ({
  type: "saved",
  contents,
  version,
});

// The edit after the events is what the next save sends: `version` as `expectedVersion`, `latest`
// as the text. Failed saves change nothing, and a re-read shows up as the next edit's `previous`
describe("nextFileEdit", () => {
  it.each<{ name: string; events: FileEditEvent[]; edit: FileEdit | null }>([
    {
      name: "a first edit starts from the text and version shown",
      events: [edited("a", "ab")],
      edit: { base: "a", version: "v1", latest: "ab" },
    },
    { name: "a save confirmed", events: [edited("a", "ab"), saved("ab", "v2")], edit: null },
    {
      name: "typing during a save chains onto the saved version",
      events: [edited("a", "ab"), edited("ab", "abc"), saved("ab", "v2")],
      edit: { base: "ab", version: "v2", latest: "abc" },
    },
    {
      name: "saves chain their versions",
      events: [
        edited("a", "ab"),
        edited("ab", "abc"),
        saved("ab", "v2"),
        edited("abc", "abcd"),
        saved("abc", "v3"),
      ],
      edit: { base: "abc", version: "v3", latest: "abcd" },
    },
    {
      name: "typing during a save that ends on the saved text",
      events: [edited("a", "ab"), edited("ab", "abc"), edited("abc", "ab"), saved("ab", "v2")],
      edit: null,
    },
    {
      name: "a re-read lands after a save",
      events: [edited("a", "ab"), saved("ab", "v2"), edited("w", "wx", "v3")],
      edit: { base: "w", version: "v3", latest: "wx" },
    },
    {
      // The save finds the other text and is refused
      name: "a change on disk while the buffer has edits",
      events: [edited("a", "ab"), edited("ab", "abc")],
      edit: { base: "a", version: "v1", latest: "abc" },
    },
    {
      name: "a conflict, then save over it",
      events: [
        edited("a", "ab"),
        edited("ab", "abc"),
        { type: "overwritten", current: "w", version: "w1", contents: "abc" },
      ],
      edit: { base: "w", version: "w1", latest: "abc" },
    },
    {
      name: "a conflict, then save over it, then a save that started before the click",
      events: [
        edited("a", "ab"),
        edited("ab", "abc"),
        { type: "overwritten", current: "w", version: "w1", contents: "abc" },
        saved("ab", "v2"),
      ],
      edit: { base: "ab", version: "v2", latest: "abc" },
    },
    {
      name: "save over a file past the text cap",
      events: [
        edited("a", "ab"),
        { type: "overwritten", current: null, version: "w1", contents: "ab" },
      ],
      edit: { base: null, version: "w1", latest: "ab" },
    },
    {
      // The next save sends `ab` against v1 and finds `ab`, which fileSaveFollowUp turns into saved
      name: "a save whose answer was lost, then more typing",
      events: [edited("a", "ab"), edited("ab", "abc")],
      edit: { base: "a", version: "v1", latest: "abc" },
    },
  ])("$name", ({ events, edit }) => {
    expect(events.reduce<FileEdit | null>(nextFileEdit, null)).toEqual(edit);
  });
});

describe("fileSaveFollowUp", () => {
  const lost: FileSaveError = { reason: "unanswered", message: "Couldn't reach the server." };
  const conflict = (current: string | null): FileSaveError => ({
    reason: "conflict",
    current,
    version: "c1",
  });
  it.each<{
    name: string;
    unanswered: string[];
    error: FileSaveError | null;
    next?: string[];
    landed?: { contents: string; version: string } | null;
  }>([
    { name: "a save confirmed", unanswered: ["ab"], error: null },
    { name: "a lost answer", unanswered: [], error: lost, next: ["abc"] },
    { name: "a second lost answer", unanswered: ["ab"], error: lost, next: ["ab", "abc"] },
    {
      name: "a conflict that finds the lost save",
      unanswered: ["ab"],
      error: conflict("ab"),
      landed: { contents: "ab", version: "c1" },
    },
    {
      name: "a conflict that finds the older of two lost saves",
      unanswered: ["ab", "abd"],
      error: conflict("ab"),
      landed: { contents: "ab", version: "c1" },
    },
    { name: "a conflict with other text", unanswered: ["ab"], error: conflict("w") },
    { name: "a conflict past the text cap", unanswered: ["ab"], error: conflict(null) },
    { name: "a conflict without a lost save", unanswered: [], error: conflict("ab") },
    {
      name: "invalid TOML",
      unanswered: ["ab"],
      error: { reason: "invalid", message: "Invalid TOML at line 1" },
    },
    {
      name: "a refusal that never read the file keeps the lost saves",
      unanswered: ["ab"],
      error: { reason: "failed", message: "Permission denied" },
      next: ["ab"],
    },
  ])("$name", ({ unanswered, error, next = [], landed = null }) => {
    expect(fileSaveFollowUp(unanswered, "abc", error)).toEqual({ unanswered: next, landed });
  });
});

describe("fileSaveError", () => {
  it.each<{ cause: unknown; error: FileSaveError }>([
    {
      cause: new FilesError({ reason: "conflict", current: "w", version: "c1" }),
      error: { reason: "conflict", current: "w", version: "c1" },
    },
    {
      cause: new FilesError({ reason: "conflict", current: null, version: "c1" }),
      error: { reason: "conflict", current: null, version: "c1" },
    },
    {
      cause: new FilesError({ reason: "invalid", detail: "Invalid TOML at line 1" }),
      error: { reason: "invalid", message: "Invalid TOML at line 1" },
    },
    {
      cause: new FilesError({ reason: "denied", path: "/etc/hosts" }),
      error: { reason: "failed", message: "Permission denied: /etc/hosts" },
    },
    {
      cause: new Error("Socket closed"),
      error: { reason: "unanswered", message: "Socket closed" },
    },
  ])("maps $error.reason", ({ cause, error }) => {
    expect(fileSaveError(cause)).toEqual(error);
  });
});

describe("fileEditsWouldBeLost", () => {
  const data = { contents: "x", version: "v1", byteLength: 1, truncated: false, writable: true };

  it.each([
    ["a save still pending", new Set(["file"]), []],
    [
      "unsaved text on an ended host, with no save pending",
      new Set<string>(),
      [{ saved: false, data }],
    ],
  ] as const)("asks before leaving with %s", (_case, pending, overlays) => {
    expect(fileEditsWouldBeLost(pending, overlays)).toBe(true);
  });

  it.each([
    ["nothing open", new Set<string>(), []],
    ["only saved text waiting for its read", new Set<string>(), [{ saved: true, data }, null]],
  ] as const)("lets the page go with %s", (_case, pending, overlays) => {
    expect(fileEditsWouldBeLost(pending, overlays)).toBe(false);
  });
});
