import { RefreshIcon } from "~/components/ui/refresh-icon";
import { Spinner } from "~/components/ui/spinner";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type FileHostId, type FileRef, fileRefLabel } from "@t3tools/contracts/files";
import { ArrowLeftIcon, ChevronRightIcon } from "lucide-react";
import { T, useGT, Var } from "gt-react";
import { useState } from "react";

import { PierreEntryIcon } from "~/components/chat/PierreEntryIcon";
import {
  Menu,
  MenuGroup,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from "~/components/ui/menu";
import { useTheme } from "~/hooks/useTheme";
import { cn } from "~/lib/utils";

import { useFolderListing } from "./fileData";
import {
  type FileBreadcrumb,
  fileBasename,
  fileBreadcrumbs,
  joinFilePath,
  parentFilePath,
  relativeFilePath,
  sortFileEntries,
} from "./filePath";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { TooltipPath } from "~/components/ui/tooltip";

interface FileBreadcrumbsProps {
  readonly environmentId: EnvironmentId;
  readonly host: FileHostId;
  /** The SSH host's `user@hostname`, shown at `/` and in each crumb's tooltip */
  readonly hostLabel: string | undefined;
  /** False for a crumb that can be a file, so the path's read decides */
  readonly onNavigate: (path: string, isFolder: boolean) => void;
  readonly onOpenFile: (file: FileRef) => void;
  /** The file or folder shown */
  readonly path: string;
  /** Deepest visible path, including descendants retained after navigating up. */
  readonly trail: string;
  readonly workspaceMutationId: string | null;
}

function BreadcrumbLabel(props: {
  readonly current?: boolean;
  readonly label: string;
  readonly pathLabel: string;
}) {
  return (
    <SharedTooltipTrigger
      render={
        <span
          dir="ltr"
          className={cn(
            "block max-w-40 truncate rounded-sm px-0.5",
            props.current ? "font-medium text-foreground" : "text-muted-foreground",
          )}
        />
      }
      label={<TooltipPath>{props.pathLabel}</TooltipPath>}
    >
      {props.label}
    </SharedTooltipTrigger>
  );
}

function BreadcrumbMenuContent(props: {
  readonly currentFilePath: string;
  readonly directoryPath: string;
  readonly environmentId: EnvironmentId;
  readonly host: FileHostId;
  readonly onDirectoryChange: (path: string) => void;
  readonly onOpenChange: (open: boolean) => void;
  readonly onOpenFile: (file: FileRef) => void;
  readonly rootPath: string;
  readonly workspaceMutationId: string | null;
}) {
  const listing = useFolderListing(
    props.environmentId,
    { host: props.host, path: props.directoryPath },
    props.workspaceMutationId,
  );
  const { resolvedTheme } = useTheme();
  const folder = listing.folder?._tag === "listed" ? listing.folder : null;
  const entriesTruncated = folder?.truncated ?? false;
  const children = sortFileEntries(folder?.entries ?? []).map((entry) => ({
    ...entry,
    path: joinFilePath(props.directoryPath, entry.name),
  }));
  const directoryAvailable = folder !== null;
  const parentPath = parentFilePath(props.directoryPath);
  // The menu stays at or below the folder it opened from
  const canGoBack = parentPath !== null && relativeFilePath(parentPath, props.rootPath) !== null;

  return (
    <MenuPopup
      align="start"
      side="bottom"
      onKeyDown={(event) => {
        if (event.key !== "ArrowLeft" || !canGoBack || parentPath === null) return;
        event.preventDefault();
        event.stopPropagation();
        props.onDirectoryChange(parentPath);
      }}
    >
      {canGoBack && parentPath !== null ? (
        <>
          <MenuItem closeOnClick={false} onClick={() => props.onDirectoryChange(parentPath)}>
            <ArrowLeftIcon />
            <span className="truncate">
              <T>
                Back to <Var>{fileBasename(parentPath)}</Var>
              </T>
            </span>
          </MenuItem>
          <MenuSeparator />
        </>
      ) : null}
      <MenuGroup key={props.directoryPath}>
        {listing.isPending && listing.folder === null ? (
          <MenuItem disabled>
            <Spinner />
            <T>Loading folder…</T>
          </MenuItem>
        ) : listing.error && listing.folder === null ? (
          <MenuItem closeOnClick={false} onClick={listing.refresh}>
            <RefreshIcon refreshing={listing.isPending} />
            <span className="min-w-0 flex-1 truncate">
              <T>Retry loading folder</T>
            </span>
          </MenuItem>
        ) : !directoryAvailable ? (
          <MenuItem disabled>
            <T>This folder is no longer available.</T>
          </MenuItem>
        ) : children.length === 0 ? (
          <MenuItem disabled>
            <T>This folder is empty.</T>
          </MenuItem>
        ) : (
          <MenuRadioGroup
            value={props.currentFilePath}
            onValueChange={(path) => {
              props.onOpenChange(false);
              props.onOpenFile({ host: props.host, path });
            }}
          >
            {children.map((entry) => {
              const isCurrentFile = entry.kind === "file" && entry.path === props.currentFilePath;
              const row = (
                <>
                  <PierreEntryIcon pathValue={entry.path} kind={entry.kind} theme={resolvedTheme} />
                  <SharedTooltipTrigger
                    render={
                      <span
                        dir="ltr"
                        className={cn(
                          "min-w-0 flex-1 truncate",
                          entry.ignored && "text-muted-foreground",
                        )}
                      />
                    }
                    label={<TooltipPath>{entry.path}</TooltipPath>}
                    side="right"
                  >
                    {entry.name}
                  </SharedTooltipTrigger>
                </>
              );
              return entry.kind === "directory" ? (
                <MenuItem
                  key={entry.path}
                  closeOnClick={false}
                  onClick={() => props.onDirectoryChange(entry.path)}
                >
                  {row}
                  <ChevronRightIcon />
                </MenuItem>
              ) : (
                <MenuRadioItem
                  key={entry.path}
                  value={entry.path}
                  closeOnClick
                  aria-current={isCurrentFile ? "page" : undefined}
                >
                  <span className="flex min-w-0 items-center gap-2">{row}</span>
                </MenuRadioItem>
              );
            })}
          </MenuRadioGroup>
        )}
      </MenuGroup>
      {listing.error && listing.folder !== null ? (
        <>
          <MenuSeparator />
          <MenuItem closeOnClick={false} onClick={listing.refresh}>
            <RefreshIcon refreshing={listing.isPending} />
            <T>Refresh failed. Retry</T>
          </MenuItem>
        </>
      ) : null}
      {entriesTruncated ? (
        <>
          <MenuSeparator />
          <MenuItem disabled>
            <T>Some entries are not shown.</T>
          </MenuItem>
        </>
      ) : null}
    </MenuPopup>
  );
}

function FolderContentsMenu(props: FileBreadcrumbsProps & { readonly crumb: FileBreadcrumb }) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [directoryPath, setDirectoryPath] = useState(props.crumb.path);
  const [shownFor, setShownFor] = useState({ crumbPath: props.crumb.path, path: props.path });
  if (shownFor.crumbPath !== props.crumb.path || shownFor.path !== props.path) {
    setShownFor({ crumbPath: props.crumb.path, path: props.path });
    setOpen(false);
    setDirectoryPath(props.crumb.path);
  }

  const handleOpenChange = (nextOpen: boolean) => {
    setOpen(nextOpen);
    if (nextOpen) setDirectoryPath(props.crumb.path);
  };

  return (
    <Menu open={open} onOpenChange={handleOpenChange}>
      <MenuTrigger
        render={
          <button
            type="button"
            aria-label={gt`Browse ${{ folder: props.crumb.label }}`}
            className="relative mx-0.5 flex h-5 w-4 shrink-0 cursor-pointer items-center justify-center rounded-sm text-muted-foreground/60 outline-none pointer-coarse:after:absolute pointer-coarse:after:-inset-3 hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-popup-open:bg-accent data-popup-open:text-foreground"
          />
        }
      >
        <ChevronRightIcon className="size-3.5" />
      </MenuTrigger>
      {open ? (
        <BreadcrumbMenuContent
          currentFilePath={props.path}
          directoryPath={directoryPath}
          environmentId={props.environmentId}
          host={props.host}
          onDirectoryChange={setDirectoryPath}
          onOpenChange={handleOpenChange}
          onOpenFile={props.onOpenFile}
          rootPath={props.crumb.path}
          workspaceMutationId={props.workspaceMutationId}
        />
      ) : null}
    </Menu>
  );
}

function PathBreadcrumb(props: {
  readonly crumb: FileBreadcrumb;
  readonly pathLabel: string;
  /** Whether this crumb is below the current folder. */
  readonly descendant: boolean;
  readonly onNavigate: (path: string, isFolder: boolean) => void;
}) {
  return (
    <SharedTooltipTrigger
      render={
        <button
          type="button"
          onClick={() => props.onNavigate(props.crumb.path, props.crumb.isFolder === true)}
          className={cn(
            "relative block max-w-40 cursor-pointer rounded-sm px-0.5 text-left outline-none pointer-coarse:after:absolute pointer-coarse:after:inset-x-0 pointer-coarse:after:-inset-y-3 hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
            props.descendant ? "text-muted-foreground/70" : "text-muted-foreground",
          )}
        />
      }
      label={<TooltipPath>{props.pathLabel}</TooltipPath>}
    >
      <span dir="ltr" className="block truncate">
        {props.crumb.label}
      </span>
    </SharedTooltipTrigger>
  );
}

export function FileBreadcrumbs(props: FileBreadcrumbsProps) {
  const breadcrumbs = fileBreadcrumbs(props.trail, props.hostLabel);
  const pathLabel = (path: string) => fileRefLabel({ host: props.host, path }, props.hostLabel);
  const currentIndex = breadcrumbs.findIndex((crumb) => crumb.path === props.path);
  const gt = useGT();

  return (
    <nav aria-label={gt`File path`} className="flex h-full">
      <ol className="flex items-center">
        {breadcrumbs.map((crumb, index) => {
          const current = index === currentIndex;
          return (
            <li
              key={crumb.path}
              className="flex min-w-0 shrink-0 items-center"
              data-file-crumb
              data-current-file-crumb={current}
            >
              {current ? (
                <span aria-current="page">
                  <BreadcrumbLabel current label={crumb.label} pathLabel={pathLabel(crumb.path)} />
                </span>
              ) : (
                <PathBreadcrumb
                  crumb={crumb}
                  pathLabel={pathLabel(crumb.path)}
                  descendant={index > currentIndex}
                  onNavigate={props.onNavigate}
                />
              )}
              {index === breadcrumbs.length - 1 ? null : (
                <FolderContentsMenu {...props} crumb={crumb} />
              )}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
