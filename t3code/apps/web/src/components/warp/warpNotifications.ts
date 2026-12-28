import { threadKey } from "@t3tools/client-runtime/state/entities";
import { msg } from "gt-react";

import { getClientSettings } from "../../hooks/useSettings";
import type { MessageResolver } from "../../i18n/messages";
import { isWindowsPlatform } from "../../lib/utils";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readThreadShell } from "../../state/entities";
import { environmentThreadShells } from "../../state/threads";
import {
  clearNotificationsOnFocus,
  forgetNotification,
  hasNotificationSound,
  isMacDesktop,
  playNotificationSound,
  trackNotification,
  warpNotificationTag,
} from "../../threadNotifications";
import { isSnoozedForNotification } from "../ThreadNotificationCoordinator.logic";
import { toastManager } from "../ui/toast";
import {
  isWarpShowingThread,
  openWarpPane,
  setWarpNotifyHandler,
  setWarpWindowFocusHandler,
} from "./warpFrameHost";
import { planWarpNotification } from "./warpNotifications.logic";
import { resolveWarpKey } from "./warpOpenThread";

/** Presents Warp's command and shell events with T3's notification settings, sound and badge. */
export function startWarpNotifications(m: MessageResolver): () => void {
  let notificationSequence = 0;
  // The pane's latest system notification, so the next one replaces it even when it went untracked
  const shown = new Map<string, Notification>();
  setWarpNotifyHandler((event) => {
    const target = resolveWarpKey(event.key);
    if (!target) return;
    const { environmentId, threadId } = target.threadRef;
    const hidden = appAtomRegistry.get(environmentThreadShells.hiddenThreadKeysAtom);
    if (hidden.has(threadKey(target.threadRef))) return;
    const thread = target.kind === "server" ? readThreadShell(target.threadRef) : null;
    const { notificationMode: mode, inAppNotificationsEnabled } = getClientSettings();
    const looking = document.visibilityState === "visible" && document.hasFocus();
    const plan = planWarpNotification({
      kind: event.kind,
      snoozed: thread !== null && isSnoozedForNotification(thread, null, Date.now()),
      looking,
      paneOnScreen: event.paneShown && isWarpShowingThread(event.key),
      mode,
      inAppNotificationsEnabled,
      permissionGranted:
        typeof Notification !== "undefined" && Notification.permission === "granted",
    });
    if (plan.sound) {
      void playNotificationSound(plan.sound, () =>
        hasNotificationSound(getClientSettings().notificationMode),
      );
    }
    const body = [event.body, thread?.title].filter(Boolean).join(" · ");
    const open = () => openWarpPane(event.key, event.paneId);
    if (plan.show === "toast") {
      const toastId = toastManager.add({
        type: event.kind === "needs-attention" ? "warning" : "info",
        title: event.title,
        description: body,
        data: { hideCopyButton: true },
        actionProps: {
          children: m(msg("Open thread")),
          onClick: () => {
            toastManager.close(toastId);
            open();
          },
        },
      });
      return;
    }
    if (plan.show !== "system") return;
    const windows = isWindowsPlatform(navigator.platform);
    const tag = warpNotificationTag(environmentId, threadId, event.paneId);
    try {
      shown.get(tag)?.close();
      const notification = new Notification(event.title, {
        body,
        // Closing the previous banner must not withdraw its replacement with the same native ID
        tag: windows || isMacDesktop() ? `${tag}-${(notificationSequence += 1)}` : tag,
        silent: true,
        // Windows drops clicks after a toast moves into Notification Center
        requireInteraction: event.kind !== "needs-attention" && windows,
      });
      shown.set(tag, notification);
      const forget = () => {
        if (shown.get(tag) === notification) shown.delete(tag);
      };
      notification.addEventListener("close", forget);
      // The badge clears when the window gets focus, so one shown while looking would stay up
      if (!looking) {
        trackNotification({
          environmentId,
          threadId,
          notification,
          isDraft: target.kind === "draft",
          key: tag,
        });
      }
      notification.addEventListener("click", () => {
        notification.close();
        forget();
        forgetNotification(tag, notification);
        window.focus();
        open();
      });
    } catch {
      // Some browsers expose Notification but reject desktop presentation
    }
  });
  // Like a focus on T3's own window, it means the user is back
  setWarpWindowFocusHandler(clearNotificationsOnFocus);
  return () => {
    setWarpNotifyHandler(null);
    setWarpWindowFocusHandler(null);
  };
}
