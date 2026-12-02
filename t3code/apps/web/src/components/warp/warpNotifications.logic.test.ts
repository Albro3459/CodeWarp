import { describe, expect, it } from "vite-plus/test";

import { planWarpNotification, warpNotifyEvent } from "./warpNotifications.logic";

describe("warpNotifyEvent", () => {
  const message = {
    type: "warp-notify",
    key: "thread-1",
    pane: "0a1b2c",
    kind: "long-running",
    title: "npm test",
    body: "42 passed",
    paneShown: false,
  };

  it("reads a valid message and cuts long text", () => {
    expect(warpNotifyEvent(message)).toEqual({
      key: "thread-1",
      paneId: "0a1b2c",
      kind: "long-running",
      title: "npm test",
      body: "42 passed",
      paneShown: false,
    });
    expect(warpNotifyEvent({ ...message, body: "x".repeat(5000) })?.body).toHaveLength(1024);
  });

  it.each([
    { key: 7 },
    { key: "" },
    { key: "k".repeat(129) },
    { pane: undefined },
    { pane: "p".repeat(65) },
    { kind: "agent" },
    { title: null },
    { paneShown: "yes" },
  ])("drops %o", (change) => {
    expect(warpNotifyEvent({ ...message, ...change })).toBeNull();
  });
});

describe("planWarpNotification", () => {
  const base = {
    kind: "long-running",
    snoozed: false,
    looking: true,
    paneOnScreen: false,
    mode: "notifications-and-sound",
    inAppNotificationsEnabled: true,
    permissionGranted: true,
  } as const;

  it.each([
    { case: "pane on screen", change: { paneOnScreen: true }, sound: null, show: null },
    {
      case: "pane on screen, not looking",
      change: { paneOnScreen: true, looking: false },
      sound: "completion",
      show: "system",
    },
    { case: "looking elsewhere", change: {}, sound: "completion", show: "toast" },
    {
      case: "looking elsewhere, no toasts",
      change: { inAppNotificationsEnabled: false },
      sound: "completion",
      show: "system",
    },
    {
      case: "looking elsewhere, no toasts or permission",
      change: { inAppNotificationsEnabled: false, permissionGranted: false },
      sound: "completion",
      show: null,
    },
    { case: "not looking", change: { looking: false }, sound: "completion", show: "system" },
    {
      case: "not looking, sound only",
      change: { looking: false, mode: "sound" },
      sound: "completion",
      show: null,
    },
    {
      case: "not looking, notifications only",
      change: { looking: false, mode: "notifications" },
      sound: null,
      show: "system",
    },
    { case: "off, looking elsewhere", change: { mode: "off" }, sound: null, show: "toast" },
    { case: "needs attention", change: { kind: "needs-attention" }, sound: "input", show: "toast" },
    { case: "snoozed command", change: { snoozed: true }, sound: null, show: null },
    { case: "snoozed shell", change: { snoozed: true, kind: "shell" }, sound: null, show: null },
    {
      case: "snoozed, needs attention",
      change: { snoozed: true, kind: "needs-attention" },
      sound: "input",
      show: "toast",
    },
  ] as const)("$case", ({ change, sound, show }) => {
    expect(planWarpNotification({ ...base, ...change })).toEqual({ sound, show });
  });
});
