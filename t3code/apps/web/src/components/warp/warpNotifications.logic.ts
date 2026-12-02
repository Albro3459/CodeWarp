import type { ClientSettings } from "@t3tools/contracts/settings";

import { hasDesktopNotifications, hasNotificationSound } from "../../threadNotifications";

export type WarpNotifyKind = "long-running" | "needs-attention" | "shell";

export type WarpNotifyEvent = {
  readonly key: string;
  readonly paneId: string;
  readonly kind: WarpNotifyKind;
  readonly title: string;
  readonly body: string;
  /** The pane is in the active Warp tab of the thread Warp shows */
  readonly paneShown: boolean;
};

const MAX_KEY_LENGTH = 128;
const MAX_PANE_LENGTH = 64;
const MAX_TITLE_LENGTH = 256;
const MAX_BODY_LENGTH = 1024;

/** A `warp-notify` message from the frame, or null when it's malformed. Long text is cut. */
export function warpNotifyEvent(message: unknown): WarpNotifyEvent | null {
  if (typeof message !== "object" || message === null) return null;
  const { key, pane, kind, title, body, paneShown } = message as Record<string, unknown>;
  if (typeof key !== "string" || key.length === 0 || key.length > MAX_KEY_LENGTH) return null;
  if (typeof pane !== "string" || pane.length === 0 || pane.length > MAX_PANE_LENGTH) return null;
  if (kind !== "long-running" && kind !== "needs-attention" && kind !== "shell") return null;
  if (typeof title !== "string" || typeof body !== "string" || typeof paneShown !== "boolean") {
    return null;
  }
  return {
    key,
    paneId: pane,
    kind,
    title: title.slice(0, MAX_TITLE_LENGTH),
    body: body.slice(0, MAX_BODY_LENGTH),
    paneShown,
  };
}

export type WarpNotificationPlan = {
  readonly sound: "completion" | "input" | null;
  readonly show: "toast" | "system" | null;
};

/**
 * How T3 presents a Warp event. Looking means the page is visible and focused. `paneOnScreen`
 * means Warp is shown on the event's thread with the pane in its active tab.
 */
export function planWarpNotification(input: {
  readonly kind: WarpNotifyKind;
  readonly snoozed: boolean;
  readonly looking: boolean;
  readonly paneOnScreen: boolean;
  readonly mode: ClientSettings["notificationMode"];
  readonly inAppNotificationsEnabled: boolean;
  readonly permissionGranted: boolean;
}): WarpNotificationPlan {
  // Snooze holds back finished work but still lets a request for input through
  if (input.snoozed && input.kind !== "needs-attention") return { sound: null, show: null };
  if (input.looking && input.paneOnScreen) return { sound: null, show: null };
  const sound = !hasNotificationSound(input.mode)
    ? null
    : input.kind === "needs-attention"
      ? "input"
      : "completion";
  const system = hasDesktopNotifications(input.mode) && input.permissionGranted ? "system" : null;
  const show = input.looking && input.inAppNotificationsEnabled ? "toast" : system;
  return { sound, show };
}
