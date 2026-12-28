import { T, useGT } from "gt-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { FileHostId, FileRef } from "@t3tools/contracts/files";
import { inferHomeFromCwd } from "@t3tools/shared/fileLinks";
import { ServerIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "~/components/ui/menu";
import { Spinner } from "~/components/ui/spinner";
import { readEnvironmentHome } from "~/state/entities";

import { useFileHosts } from "./fileHosts";

/** Opens the home folder of this machine or of a live Warp SSH session */
export function FileHostPicker(props: {
  readonly environmentId: EnvironmentId;
  readonly host: FileHostId;
  readonly workspaceRoot: string | null;
  readonly onOpenFolder: (folder: FileRef, label?: string) => void;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const { canOperateTerminal, hosts, isPending, error } = useFileHosts(props.environmentId, open);
  if (!canOperateTerminal) return null;
  // Older servers send no home, so this machine's follows the thread's folder
  const localHome = () =>
    readEnvironmentHome(props.environmentId) ??
    (props.workspaceRoot === null
      ? "/"
      : (inferHomeFromCwd(props.workspaceRoot) ?? props.workspaceRoot));
  return (
    <Menu open={open} onOpenChange={setOpen}>
      <MenuTrigger
        render={
          <Button
            type="button"
            className="shrink-0"
            variant="ghost"
            size="icon-sm"
            aria-label={gt`Choose a machine`}
          />
        }
      >
        <ServerIcon className="size-3.5" />
      </MenuTrigger>
      <MenuPopup align="end" side="bottom">
        <MenuItem
          aria-current={props.host === "local" ? "true" : undefined}
          onClick={() => props.onOpenFolder({ host: "local", path: localHome() })}
        >
          <T>This machine</T>
        </MenuItem>
        {hosts.length > 0 || isPending || error ? <MenuSeparator /> : null}
        {hosts.map((host) => (
          <MenuItem
            key={host.id}
            aria-current={props.host === host.id ? "true" : undefined}
            onClick={() => props.onOpenFolder({ host: host.id, path: host.home }, host.label)}
          >
            <span className="min-w-0 flex-1 truncate">{host.label}</span>
          </MenuItem>
        ))}
        {isPending && hosts.length === 0 ? (
          <MenuItem disabled>
            <Spinner />
            <T>Finding SSH sessions…</T>
          </MenuItem>
        ) : error && hosts.length === 0 ? (
          <MenuItem disabled>{error}</MenuItem>
        ) : null}
      </MenuPopup>
    </Menu>
  );
}
