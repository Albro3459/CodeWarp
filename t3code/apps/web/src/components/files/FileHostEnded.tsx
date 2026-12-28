import { T, useMessages } from "gt-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { FileHost, FileRef } from "@t3tools/contracts/files";

import { Button } from "~/components/ui/button";
import { cn } from "~/lib/utils";

import { useWindowFocusRefresh } from "./fileData";
import { useFileHosts } from "./fileHosts";
import { liveHostOnSameMachine, sshSessionEndedMessage } from "./fileHosts.logic";

/**
 * Says a file's SSH session ended, and offers a live session to the same machine. Nothing moves to
 * another host without that click
 */
export function FileHostEnded(props: {
  readonly environmentId: EnvironmentId;
  readonly file: FileRef;
  readonly label: string | undefined;
  readonly machineId: string | undefined;
  /** Shown in the middle of an empty pane, or as a strip above contents still shown */
  readonly layout: "pane" | "strip";
  readonly onReopen?: ((host: FileHost) => void) | undefined;
}) {
  const m = useMessages();
  const { hosts, refresh } = useFileHosts(props.environmentId, props.onReopen !== undefined);
  // A new session in Warp shows up once T3 has focus again
  useWindowFocusRefresh(props.onReopen !== undefined, refresh);
  const live = props.onReopen
    ? liveHostOnSameMachine(hosts, props.file, props.label, props.machineId)
    : null;
  return (
    <div
      role="alert"
      className={cn(
        props.layout === "pane"
          ? "flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-center text-xs leading-relaxed"
          : "flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-warning/20 bg-warning-surface px-3 py-1.5 text-2xs text-warning-foreground",
      )}
    >
      <span className={props.layout === "strip" ? "min-w-0 flex-1" : "text-muted-foreground"}>
        {sshSessionEndedMessage(props.label, m)}
      </span>
      {live && props.onReopen ? (
        <Button
          variant={props.layout === "strip" ? "warning-outline" : "outline"}
          size={props.layout === "strip" ? "micro" : "sm"}
          onClick={() => props.onReopen?.(live)}
        >
          <T>Open in the current session</T>
        </Button>
      ) : null}
    </div>
  );
}
