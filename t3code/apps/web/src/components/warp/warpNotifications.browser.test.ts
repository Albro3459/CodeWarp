import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { mSource } from "gt-react";
import { expect, it, vi } from "vite-plus/test";

import { stubGlobal } from "../../../test/render";
import type { WarpNotifyEvent } from "./warpNotifications.logic";

const state = vi.hoisted(() => ({
  notify: null as ((event: WarpNotifyEvent) => void) | null,
  windowFocus: null as (() => void) | null,
  openPane: vi.fn(),
  badge: vi.fn(),
}));
vi.mock(import("./warpFrameHost"), async (original) => ({
  ...(await original()),
  setWarpNotifyHandler: (notify) => {
    state.notify = notify;
  },
  setWarpWindowFocusHandler: (focus) => {
    state.windowFocus = focus;
  },
  isWarpShowingThread: () => false,
  openWarpPane: state.openPane,
}));
vi.mock(import("./warpOpenThread"), async (original) => ({
  ...(await original()),
  resolveWarpKey: () => ({
    kind: "draft",
    threadRef: { environmentId: EnvironmentId.make("one"), threadId: ThreadId.make("thread") },
    draftId: "draft" as never,
  }),
}));
vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  getClientSettings: (() => ({
    notificationMode: "notifications",
    inAppNotificationsEnabled: false,
  })) as never,
}));

import { clearPendingNotifications } from "../../threadNotifications";
import { startWarpNotifications } from "./warpNotifications";

class TestNotification extends EventTarget {
  static permission = "granted";
  static sent: TestNotification[] = [];
  // Browsers fire close after close() returns
  close = vi.fn(() => queueMicrotask(() => this.dispatchEvent(new Event("close"))));
  get tag() {
    return this.options.tag ?? "";
  }
  constructor(
    readonly title: string,
    readonly options: NotificationOptions,
  ) {
    super();
    TestNotification.sent.push(this);
  }
}

function startFixture(platform: "Win32" | "MacIntel") {
  TestNotification.sent = [];
  state.badge.mockClear();
  state.openPane.mockClear();
  const fixture = new DisposableStack();
  fixture.use(stubGlobal("Notification", TestNotification));
  fixture.use(
    stubGlobal("desktopBridge", {
      getClientPlatform: () => (platform === "Win32" ? "win32" : "darwin"),
      setNotificationBadge: async ({ count }: { count: number }) => state.badge(count),
    }),
  );
  fixture.use(vi.spyOn(navigator, "platform", "get").mockReturnValue(platform));
  fixture.use(vi.spyOn(window, "focus").mockImplementation(() => undefined));
  fixture.defer(startWarpNotifications(mSource));
  fixture.defer(clearPendingNotifications);
  return fixture;
}

const event = (paneId: string): WarpNotifyEvent => ({
  key: "warp-key",
  paneId,
  kind: "long-running",
  title: "Command finished",
  body: "npm test",
  paneShown: false,
});

it.each(["Win32", "MacIntel"] as const)(
  "gives each %s notification for a pane its own tag and closes the previous one",
  (platform) => {
    using _fixture = startFixture(platform);
    using _focus = vi.spyOn(document, "hasFocus").mockReturnValue(false);

    state.notify!(event("pane-1"));
    state.notify!(event("pane-1"));
    const [first, second] = TestNotification.sent;
    expect(second!.tag).not.toBe(first!.tag);
    expect(first!.close).toHaveBeenCalled();
    expect(state.badge).toHaveBeenLastCalledWith(1);

    state.notify!(event("pane-2"));
    expect(second!.close).not.toHaveBeenCalled();
    expect(state.badge).toHaveBeenLastCalledWith(2);

    second!.dispatchEvent(new Event("click"));
    expect(second!.close).toHaveBeenCalled();
    expect(state.openPane).toHaveBeenCalledWith("warp-key", "pane-1");
  },
);

it("clears the badge when Warp's window gets focus, and leaves macOS notifications up", () => {
  using _fixture = startFixture("MacIntel");
  using _focus = vi.spyOn(document, "hasFocus").mockReturnValue(false);

  state.notify!(event("pane-1"));
  expect(state.badge).toHaveBeenLastCalledWith(1);
  state.windowFocus!();
  expect(state.badge).toHaveBeenLastCalledWith(0);
  expect(TestNotification.sent[0]!.close).not.toHaveBeenCalled();
});

it("closes a pane's Windows notifications shown while T3 is focused", () => {
  using _fixture = startFixture("Win32");
  using focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);

  state.notify!(event("pane-1"));
  state.notify!(event("pane-1"));
  focus.mockReturnValue(false);
  state.notify!(event("pane-1"));
  const [first, second, third] = TestNotification.sent;
  expect(first!.close).toHaveBeenCalled();
  expect(second!.close).toHaveBeenCalled();
  expect(third!.close).not.toHaveBeenCalled();
  expect(state.badge).toHaveBeenLastCalledWith(1);
});

it("still closes a pane's newest notification after an older one's close event arrives", async () => {
  using _fixture = startFixture("Win32");
  using _focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);

  state.notify!(event("pane-1"));
  state.notify!(event("pane-1"));
  await Promise.resolve();
  state.notify!(event("pane-1"));
  const [, second] = TestNotification.sent;
  expect(second!.close).toHaveBeenCalled();
});
