import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { stubGlobal } from "../../../test/render";
import type { WarpNotifyEvent } from "./warpNotifications.logic";

const state = vi.hoisted(() => ({
  notify: null as ((event: WarpNotifyEvent) => void) | null,
  openPane: vi.fn(),
  badge: vi.fn(),
}));
vi.mock(import("./warpFrameHost"), async (original) => ({
  ...(await original()),
  setWarpNotifyHandler: (notify) => {
    state.notify = notify;
  },
  setWarpWindowFocusHandler: () => {},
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
  close = vi.fn();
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

it("gives each Windows notification for a pane its own tag and closes the previous one", () => {
  using _notification = stubGlobal("Notification", TestNotification);
  using _bridge = stubGlobal("desktopBridge", {
    getClientPlatform: () => "win32",
    setNotificationBadge: async ({ count }: { count: number }) => state.badge(count),
  });
  using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
  using _focus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
  using _windowFocus = vi.spyOn(window, "focus").mockImplementation(() => undefined);
  using _stop = { [Symbol.dispose]: startWarpNotifications() };
  using _pending = { [Symbol.dispose]: clearPendingNotifications };
  const event = (paneId: string): WarpNotifyEvent => ({
    key: "warp-key",
    paneId,
    kind: "long-running",
    title: "Command finished",
    body: "npm test",
    paneShown: false,
  });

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
});
