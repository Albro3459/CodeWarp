import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ClientSettings } from "@t3tools/contracts/settings";
import { msg, type Msg } from "gt-react";

import completionUrl from "./assets/notification-completion.mp3";
import inputUrl from "./assets/notification-input.mp3";

type NotificationMode = ClientSettings["notificationMode"];
export const NOTIFICATION_MODE_LABELS = {
  off: msg({ context: "notification setting, no notifications or sound" })`Off`,
  notifications: msg("Notifications only"),
  sound: msg("Sound only"),
  "notifications-and-sound": msg("Notifications with sound"),
} satisfies Record<NotificationMode, string | Msg>;

export function hasNotificationSound(mode: NotificationMode) {
  return mode === "sound" || mode === "notifications-and-sound";
}

export function hasDesktopNotifications(mode: NotificationMode) {
  return mode === "notifications" || mode === "notifications-and-sound";
}

const TAG_HASH_OFFSET_BASIS = 0xcbf29ce484222325n;
const TAG_HASH_PRIME = 0x100000001b3n;
const TAG_HASH_MASK = 0xffffffffffffffffn;

function hashTag(key: string): string {
  let hash = TAG_HASH_OFFSET_BASIS;
  for (let index = 0; index < key.length; index += 1) {
    hash ^= BigInt(key.charCodeAt(index));
    hash = (hash * TAG_HASH_PRIME) & TAG_HASH_MASK;
  }
  return hash.toString(16).padStart(16, "0");
}

/** Windows drops toast notifications with the 73-character environment/thread tag. */
export function threadNotificationTag(environmentId: EnvironmentId, threadId: ThreadId): string {
  return hashTag(`${environmentId}:${threadId}`);
}

/** One tag per Warp pane, so it never replaces the thread's agent notification. */
export function warpNotificationTag(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  paneId: string,
): string {
  return hashTag(`warp:${environmentId}:${threadId}:${paneId}`);
}

export type PendingNotification = {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly notification: Notification;
  /** A draft's Warp notification. Drafts aren't in the server's thread list. */
  readonly isDraft?: boolean;
  /** Replaces the notification tracked under it. Defaults to the tag, which Windows makes unique per toast */
  readonly key?: string;
  /** The thread's last visit when it was shown, so a later visit from another client closes it */
  readonly visitedAtMs?: number;
};

// Unread system notifications by key, from agents and Warp, behind the favicon and dock badge
const pending = new Map<string, PendingNotification>();
// Keys the badge still counts. On macOS a notification outlives its badge
const badged = new Set<string>();

export const isMacDesktop = () => window.desktopBridge?.getClientPlatform() === "darwin";

export function forgetNotification(key: string, notification: Notification) {
  if (pending.get(key)?.notification !== notification) return;
  pending.delete(key);
  if (badged.delete(key)) setNotificationBadge(badged.size);
}

export function trackNotification(entry: PendingNotification) {
  const { notification } = entry;
  const key = entry.key ?? notification.tag;
  pending.get(key)?.notification.close();
  pending.set(key, entry);
  badged.add(key);
  setNotificationBadge(badged.size);
  if (isMacDesktop()) {
    notification.addEventListener("close", () => forgetNotification(key, notification));
  }
}

export function closePendingNotifications(
  shouldClose: (entry: PendingNotification, isBadged: boolean) => boolean,
) {
  const count = badged.size;
  for (const [key, entry] of pending) {
    if (!shouldClose(entry, badged.has(key))) continue;
    entry.notification.close();
    pending.delete(key);
    badged.delete(key);
  }
  if (count !== badged.size) setNotificationBadge(badged.size);
}

export function clearPendingNotifications() {
  for (const { notification } of pending.values()) notification.close();
  pending.clear();
  badged.clear();
  setNotificationBadge(0);
}

// macOS can focus T3 before Notification Center finishes delivery. Withdrawing then
// leaves an empty banner with no click target. Let the user open or dismiss it.
export function clearNotificationsOnFocus() {
  if (!isMacDesktop()) return clearPendingNotifications();
  badged.clear();
  setNotificationBadge(0);
}

let originalFavicon: HTMLLinkElement | undefined;
let badgeFavicon: HTMLLinkElement | undefined;

export function setNotificationBadge(count: number) {
  const bridge = window.desktopBridge;
  let image: string | null = null;
  if (count > 0 && (!bridge || bridge.getClientPlatform() === "win32")) {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 64;
    const context = canvas.getContext("2d");
    if (context) {
      context.fillStyle = "#e5484d";
      context.beginPath();
      context.arc(32, 32, 28, 0, Math.PI * 2);
      context.fill();
      context.fillStyle = "white";
      context.font = `600 ${count > 9 ? 30 : 40}px "Segoe UI", sans-serif`;
      context.textAlign = "center";
      context.textBaseline = "middle";
      context.fillText(count > 9 ? "9+" : String(count), 32, 34);
      image = canvas.toDataURL("image/png");
    }
  }
  if (!bridge) {
    if (image) {
      if (!badgeFavicon) {
        originalFavicon = document.querySelector<HTMLLinkElement>('link[rel="icon"]') ?? undefined;
        badgeFavicon = document.createElement("link");
        badgeFavicon.rel = "icon";
        badgeFavicon.type = "image/png";
        badgeFavicon.sizes.value = "64x64";
        originalFavicon?.remove();
        document.head.append(badgeFavicon);
      }
      badgeFavicon.href = image;
    } else if (badgeFavicon) {
      badgeFavicon.remove();
      badgeFavicon = undefined;
      if (originalFavicon) document.head.append(originalFavicon);
      originalFavicon = undefined;
    }
  }
  void bridge?.setNotificationBadge({ count, image }).catch(() => undefined);
}

let audioContext: AudioContext | undefined;
const buffers = new Map<string, Promise<AudioBuffer>>();
/** When each sound's current playback ends, on the audio context's clock. */
const playingUntil = new Map<string, number>();

function loadNotificationBuffer(context: AudioContext, url: string): Promise<AudioBuffer> {
  let buffer = buffers.get(url);
  if (!buffer) {
    buffer = fetch(url)
      .then((response) => response.arrayBuffer())
      .then((data) => context.decodeAudioData(data))
      .catch((error: unknown) => {
        buffers.delete(url);
        throw error;
      });
    buffers.set(url, buffer);
  }
  return buffer;
}

/** Called from a gesture so browsers allow later background playback. */
export function unlockNotificationAudio() {
  // Firefox's dom.webaudio.enabled=false removes AudioContext.
  if (typeof AudioContext === "undefined") return;
  const firstUnlock = audioContext === undefined;
  audioContext ??= new AudioContext();
  void audioContext.resume().catch(() => undefined);
  if (!firstUnlock) return;
  // Fetch and decode during interaction so the first alert is ready when the thread finishes.
  for (const url of [completionUrl, inputUrl]) {
    void loadNotificationBuffer(audioContext, url).catch(() => undefined);
  }
}

export async function playNotificationSound(
  kind: "completion" | "input",
  shouldPlay: () => boolean,
) {
  if (!audioContext || audioContext.state !== "running") return;
  const context = audioContext;
  const url = kind === "completion" ? completionUrl : inputUrl;
  try {
    const decoded = await loadNotificationBuffer(context, url);
    if (!shouldPlay() || context.state !== "running") return;
    // Coalesce same-sound bursts after decode to avoid clipping; input and completion alerts keep separate slots.
    if (context.currentTime < (playingUntil.get(url) ?? 0)) return;
    const source = context.createBufferSource();
    source.buffer = decoded;
    source.connect(context.destination);
    source.start();
    playingUntil.set(url, context.currentTime + decoded.duration);
  } catch {
    // A failed load is retried on the next alert.
  }
}
