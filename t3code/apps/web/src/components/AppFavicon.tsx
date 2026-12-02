import { useEffect } from "react";

import devFaviconUrl from "../../../../assets/dev/blueprint-web-favicon-32x32.png";
import nightlyFaviconUrl from "../../../../assets/nightly/nightly-web-favicon-32x32.png";
import { useEnvironmentIdentificationMode } from "../hooks/useSettings";
import { useSidebarStageBackdropVariant } from "./SidebarStageBackdrop";

// Read before an unread badge can replace it. threadNotifications keeps this element aside
// while the badge shows and puts it back after, so an href set meanwhile still applies
const faviconLink = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
const buildFaviconUrl = faviconLink?.href;

/** Matches the tab's icon to the sidebar artwork, or this build's own icon without artwork */
export function AppFavicon() {
  const variant = useSidebarStageBackdropVariant(useEnvironmentIdentificationMode());
  const href =
    variant === "dev" ? devFaviconUrl : variant === "nightly" ? nightlyFaviconUrl : buildFaviconUrl;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the favicon link lives in index.html outside React
  useEffect(() => {
    if (faviconLink && href) faviconLink.href = href;
  }, [href]);

  return null;
}
