import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import {
  isWarpSettingsFilePath,
  nextWarpSettingsFileEdit,
  parseWarpSettingsFiles,
  type WarpSettingsFileEdit,
  type WarpSettingsFileEvent,
  warpSettingsFileNameOf,
  type WarpSettingsSaveError,
  warpSettingsSaveFollowUp,
  warpSettingsSaveResult,
} from "./warpSettingsFile.logic";

const edited = (previous: string, contents: string): WarpSettingsFileEvent => ({
  type: "edited",
  previous,
  contents,
});
const saved = (contents: string): WarpSettingsFileEvent => ({ type: "saved", contents });

// The edit after the events is what the next save sends: `base` as `expected`, `latest` as the
// text. Failed saves change nothing, and a re-read shows up as the next edit's `previous`
describe("nextWarpSettingsFileEdit", () => {
  it.each<{ name: string; events: WarpSettingsFileEvent[]; edit: WarpSettingsFileEdit | null }>([
    {
      name: "a first edit starts from the text shown",
      events: [edited("a", "ab")],
      edit: { base: "a", latest: "ab" },
    },
    { name: "a save confirmed", events: [edited("a", "ab"), saved("ab")], edit: null },
    {
      name: "typing during a save",
      events: [edited("a", "ab"), edited("ab", "abc"), saved("ab")],
      edit: { base: "ab", latest: "abc" },
    },
    {
      name: "typing during a save that ends on the saved text",
      events: [edited("a", "ab"), edited("ab", "abc"), edited("abc", "ab"), saved("ab")],
      edit: null,
    },
    {
      name: "a Warp change re-read while the buffer is clean",
      events: [edited("w", "wx")],
      edit: { base: "w", latest: "wx" },
    },
    {
      name: "a re-read lands after a save",
      events: [edited("a", "ab"), saved("ab"), edited("w", "wx")],
      edit: { base: "w", latest: "wx" },
    },
    {
      // Warp's newer text may be in the read query, but the editor shows the save
      name: "the re-read after a save fails",
      events: [edited("a", "ab"), saved("ab"), edited("ab", "abc")],
      edit: { base: "ab", latest: "abc" },
    },
    {
      name: "Warp writes back the text from before a save",
      events: [edited("a", "ab"), saved("ab"), edited("a", "ax")],
      edit: { base: "a", latest: "ax" },
    },
    {
      // The save finds Warp's text and is refused
      name: "a Warp change while the buffer has edits",
      events: [edited("a", "ab"), edited("ab", "abc")],
      edit: { base: "a", latest: "abc" },
    },
    {
      name: "a conflict, then discard",
      events: [edited("a", "ab"), { type: "discarded", current: "w" }],
      edit: { base: "w", latest: "w" },
    },
    {
      name: "a conflict, then discard, then its save",
      events: [edited("a", "ab"), { type: "discarded", current: "w" }, saved("w")],
      edit: null,
    },
    {
      name: "a conflict, then overwrite",
      events: [
        edited("a", "ab"),
        edited("ab", "abc"),
        { type: "overwritten", current: "w", contents: "abc" },
      ],
      edit: { base: "w", latest: "abc" },
    },
    {
      name: "a conflict, then overwrite, then a save that started before the click",
      events: [
        edited("a", "ab"),
        edited("ab", "abc"),
        { type: "overwritten", current: "w", contents: "abc" },
        saved("ab"),
      ],
      edit: { base: "ab", latest: "abc" },
    },
    {
      name: "overwrite without edits",
      events: [{ type: "overwritten", current: "w", contents: "ab" }],
      edit: { base: "w", latest: "ab" },
    },
    {
      name: "invalid TOML, then a fix",
      events: [edited("a", "[x"), edited("[x", "[x]")],
      edit: { base: "a", latest: "[x]" },
    },
    {
      // The next save sends `a` and finds `ab`, which warpSettingsSaveFollowUp turns into saved("ab")
      name: "a save whose answer was lost, then more typing",
      events: [edited("a", "ab"), edited("ab", "abc")],
      edit: { base: "a", latest: "abc" },
    },
  ])("$name", ({ events, edit }) => {
    expect(events.reduce<WarpSettingsFileEdit | null>(nextWarpSettingsFileEdit, null)).toEqual(
      edit,
    );
  });
});

describe("warpSettingsSaveFollowUp", () => {
  const failed = (error: WarpSettingsSaveError) =>
    AsyncResult.failure<void, WarpSettingsSaveError>(Cause.fail(error));
  const lost = failed({ reason: "unanswered", message: "Couldn't reach the server." });
  it.each([
    { name: "a save confirmed", unanswered: ["ab"], result: AsyncResult.success(undefined) },
    { name: "a lost answer", unanswered: [], result: lost, next: ["abc"] },
    { name: "a second lost answer", unanswered: ["ab"], result: lost, next: ["ab", "abc"] },
    {
      name: "a conflict that finds the lost save",
      unanswered: ["ab"],
      result: failed({ reason: "conflict", current: "ab" }),
      landed: "ab",
    },
    {
      name: "a conflict that finds the older of two lost saves",
      unanswered: ["ab", "abd"],
      result: failed({ reason: "conflict", current: "ab" }),
      landed: "ab",
    },
    {
      name: "a conflict with other text",
      unanswered: ["ab"],
      result: failed({ reason: "conflict", current: "w" }),
    },
    {
      name: "a conflict without a lost save",
      unanswered: [],
      result: failed({ reason: "conflict", current: "ab" }),
    },
    {
      name: "invalid TOML",
      unanswered: ["ab"],
      result: failed({ reason: "invalid", message: "Invalid TOML at line 1" }),
    },
    {
      name: "a refusal that never read the file keeps the lost saves",
      unanswered: ["ab"],
      result: failed({ reason: "failed", message: "Your session expired. Sign in again to save." }),
      next: ["ab"],
    },
  ])("$name", ({ unanswered, result, next = [], landed = null }) => {
    expect(warpSettingsSaveFollowUp(unanswered, "abc", result)).toEqual({
      unanswered: next,
      landed,
    });
  });
});

describe("parseWarpSettingsFiles", () => {
  const files = { "settings.toml": "/a/settings.toml", "keybindings.yaml": "/a/keybindings.yaml" };
  it.each([
    { raw: files, parsed: files },
    { raw: { ...files, extra: 1 }, parsed: files },
    { raw: null, parsed: null },
    { raw: undefined, parsed: null },
    { raw: "/a/settings.toml", parsed: null },
    { raw: { "settings.toml": "/a/settings.toml" }, parsed: null },
    { raw: { ...files, "keybindings.yaml": 1 }, parsed: null },
  ])("parses $raw", ({ raw, parsed }) => {
    expect(parseWarpSettingsFiles(raw)).toEqual(parsed);
  });
});

describe("warpSettingsFileNameOf", () => {
  const files = {
    "settings.toml": "/Users/me/.t3/userdata/warp/settings/settings.toml",
    "keybindings.yaml": "/Users/me/.t3/userdata/warp/settings/keybindings.yaml",
  };
  it.each([
    { path: files["settings.toml"], name: "settings.toml" },
    { path: files["keybindings.yaml"], name: "keybindings.yaml" },
    { path: "/Users/me/.t3/dev/warp/settings/settings.toml", name: null },
    { path: "/Users/me/.t3/userdata/warp/settings/../settings/settings.toml", name: null },
    { path: "/Users/me/.t3/userdata/warp/settings/entries.json", name: null },
  ])("$path is $name", ({ path, name }) => {
    expect(warpSettingsFileNameOf(files, path)).toBe(name);
  });

  it("knows no files before the Warp page reports them", () => {
    expect(warpSettingsFileNameOf(null, files["settings.toml"])).toBeNull();
  });

  it.each([
    { path: files["settings.toml"], isMatch: true },
    { path: "/Users/me/.t3/dev/warp/settings/keybindings.yaml", isMatch: true },
    { path: "/Users/me/.t3/userdata/warp/settings/entries.json", isMatch: false },
    { path: "/Users/me/project/settings.toml", isMatch: false },
  ])("$path looks like a settings file: $isMatch", ({ path, isMatch }) => {
    expect(isWarpSettingsFilePath(path)).toBe(isMatch);
  });
});

describe("warpSettingsSaveResult", () => {
  it.each([
    { status: 204, body: "", error: null },
    {
      status: 200,
      body: "<html>Sign in</html>",
      error: {
        reason: "failed",
        message: "The server didn't save the file. Reload the page to retry.",
      },
    },
    {
      status: 409,
      body: JSON.stringify({ current: "[a]\n" }),
      error: { reason: "conflict", current: "[a]\n" },
    },
    {
      status: 422,
      body: JSON.stringify({ message: "Invalid TOML at line 1" }),
      error: { reason: "invalid", message: "Invalid TOML at line 1" },
    },
    { status: 409, body: "Conflict", error: { reason: "failed", message: "Conflict" } },
    { status: 409, body: "null", error: { reason: "failed", message: "null" } },
    { status: 422, body: "", error: { reason: "failed", message: "The server answered 422." } },
    {
      status: 401,
      body: '{"code":"missing_credential"}',
      error: { reason: "failed", message: "Your session expired. Sign in again to save." },
    },
    {
      status: 403,
      body: '{"code":"insufficient_scope"}',
      error: { reason: "failed", message: "This session can't change Warp's settings." },
    },
    {
      status: 404,
      body: "/tmp/settings.toml is not one of Warp's settings files on this server.",
      error: {
        reason: "failed",
        message: "/tmp/settings.toml is not one of Warp's settings files on this server.",
      },
    },
    { status: 502, body: "", error: { reason: "unanswered", message: "The server answered 502." } },
    {
      status: 500,
      body: "Couldn't save settings.toml",
      error: { reason: "unanswered", message: "Couldn't save settings.toml" },
    },
  ])("maps $status $body", ({ status, body, error }) => {
    const result = warpSettingsSaveResult(status, body);
    expect(result._tag === "Failure" ? Cause.squash(result.cause) : null).toEqual(error);
  });
});
