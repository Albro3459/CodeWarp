import { describe, expect, it } from "vite-plus/test";

import {
  warpRemoteChild,
  warpRemoteEditsOnRead,
  warpRemoteParent,
  warpRemoteReadResult,
  warpRemoteSaveResult,
} from "./warpRemoteFile.logic";

const json = (value: unknown) => JSON.stringify(value);
const ended = {
  reason: "ended",
  message: "The SSH session ended. Open the file again from a live one.",
};

describe("warpRemoteReadResult", () => {
  it.each([
    {
      status: 200,
      body: json({
        kind: "file",
        contents: "Hello, World\n",
        version: "1133148800 13",
        connection: "16777232:4242:1795100000000",
      }),
      result: {
        kind: "file",
        contents: "Hello, World\n",
        version: "1133148800 13",
        connection: "16777232:4242:1795100000000",
      },
    },
    {
      status: 200,
      body: json({ kind: "folder", entries: [{ name: "hello.txt", isDir: false }] }),
      result: { kind: "folder", entries: [{ name: "hello.txt", isDir: false }] },
    },
    { status: 410, body: json(ended), result: { kind: "error", ...ended } },
    {
      status: 403,
      body: "Forbidden",
      result: {
        kind: "error",
        reason: "failed",
        message: "This connection can't use the terminal on this environment.",
      },
    },
    {
      status: 200,
      body: json({ kind: "file", contents: 1 }),
      result: { kind: "error", reason: "failed", message: "The server answered 200." },
    },
  ])("$status $body", ({ status, body, result }) => {
    expect(warpRemoteReadResult(status, body)).toEqual(result);
  });
});

describe("warpRemoteSaveResult", () => {
  it.each([
    { status: 200, body: json({ version: "2 4" }), result: { kind: "saved", version: "2 4" } },
    {
      status: 409,
      body: json({ version: "3 5", current: "Theirs" }),
      result: { kind: "conflict", version: "3 5", current: "Theirs" },
    },
    {
      status: 409,
      body: json({ version: "3 5", current: null }),
      result: { kind: "conflict", version: "3 5", current: null },
    },
    { status: 410, body: json(ended), result: { kind: "error", ...ended } },
    {
      status: 413,
      body: "The file is larger than 5 MiB",
      result: { kind: "error", reason: "failed", message: "The file is larger than 5 MiB." },
    },
  ])("$status $body", ({ status, body, result }) => {
    expect(warpRemoteSaveResult(status, body)).toEqual(result);
  });
});

it("walks remote folders", () => {
  expect(warpRemoteParent("/tmp/links/hello.txt")).toBe("/tmp/links");
  expect(warpRemoteParent("/tmp")).toBe("/");
  expect(warpRemoteParent("/")).toBeNull();
  expect(warpRemoteChild("/", "tmp")).toBe("/tmp");
  expect(warpRemoteChild("/tmp", "a b")).toBe("/tmp/a b");
});

describe("warpRemoteEditsOnRead", () => {
  it.each([
    { base: "1:1:1", read: "1:2:2", hasEdits: false, plan: "show" },
    { base: null, read: "1:2:2", hasEdits: false, plan: "show" },
    { base: "1:1:1", read: "1:1:1", hasEdits: true, plan: "keep" },
    // The same user@hostname over another connection, like a sibling host built from one image,
    // also through the same socket path from the same Warp pane
    { base: "1:1:1", read: "1:2:2", hasEdits: true, plan: "confirm" },
    { base: null, read: "1:2:2", hasEdits: true, plan: "confirm" },
  ] as const)("$base then $read with edits $hasEdits", ({ base, read, hasEdits, plan }) => {
    expect(warpRemoteEditsOnRead(base, read, hasEdits)).toBe(plan);
  });
});
