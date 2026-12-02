import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { DownloadIcon, CopyIcon, CheckIcon, Code2Icon, EyeIcon, Table2Icon } from "lucide-react";
import { msg, T, useGT, useMessages } from "gt-react";
import { m, type MessageResolver } from "~/i18n/messages";
import { namedClipboardTarget, useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { Spinner } from "~/components/ui/spinner";
import {
  type AssetResource,
  AuthPreviewOperateScope,
  type EditorId,
  type EnvironmentId,
  type FileHost,
  type FileRef,
  fileRefLabel,
  type ProjectId,
  type ResolvedKeybindingsConfig,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { filePreviewDelimiter } from "@t3tools/shared/delimitedPreview";
import { AuthFilesystemWriteScope, AuthTerminalOperateScope } from "@t3tools/contracts";
import {
  isWorkspaceAudioPreviewPath,
  isWorkspaceImagePreviewPath,
  isWorkspaceFontPreviewPath,
  isWorkspaceVideoPreviewPath,
  officePreviewKind,
  binaryPreviewKind,
} from "@t3tools/shared/filePreview";
import { useAtomMount, useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import {
  VirtualizedFile,
  type File as FileInstance,
  type FileContents,
  type PostRenderPhase,
  type SelectedLineRange,
} from "@pierre/diffs";
import {
  Editor,
  type EditorChangeEvent,
  type EditorFactory,
  type EditorOptions,
} from "@pierre/diffs/edit";
import { EditProvider, File, Virtualizer } from "@pierre/diffs/react";
import { DiffWorkerPoolProvider } from "../DiffWorkerPoolProvider";
import { useEditableAfterHighlight } from "./useEditableAfterHighlight";
import { useFilesystemReadAccess } from "~/state/filesystem";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { mediaFileReference } from "@t3tools/client-runtime/media-reference";
import { FolderTree, Globe2, WrapTextIcon } from "lucide-react";
import * as Schema from "effect/Schema";
import {
  lazy,
  Suspense,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type ComponentProps,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from "react";

import { isBrowserPreviewFile, openFileInPreview } from "~/browser/openFileInPreview";
import { useAssetUrlRefresh, useAssetUrlState } from "~/assets/assetUrls";
import { OpenInPicker } from "~/components/chat/OpenInPicker";
import { fileManagerActionForPath } from "~/components/chat/OpenInPicker.logic";
import { MediaVideoPlayer } from "~/components/media/MediaVideoPlayer";
import { MediaActions, type MediaActionSource } from "~/components/media/MediaActions";
import { useRemoteOpenState } from "~/remoteOpen";
import { useClientSettings } from "~/hooks/useSettings";
import { useTheme } from "~/hooks/useTheme";
import { useStableCallback } from "~/hooks/useStableCallback";
import { getLocalStorageItem, setLocalStorageItem, useLocalStorage } from "~/hooks/useLocalStorage";
import { resolveDiffThemeName } from "~/lib/diffRendering";
import { PREFERRED_HIGHLIGHTER } from "~/lib/syntaxHighlighting";
import { cn, isMacPlatform } from "~/lib/utils";
import { requestWorkspaceFocus } from "~/lib/workspaceFocus";
import type { ChatFileAttachment } from "~/types";
import { ScrollArea } from "~/components/ui/scroll-area";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { type DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { buildFileReviewComment, type ReviewCommentContext } from "~/reviewCommentContext";
import { assetEnvironment } from "~/state/assets";
import { usePreviewAvailable } from "~/browser/previewRuntime";
import { useEnvironmentHttpBaseUrl, usePrimaryEnvironmentId } from "~/state/environments";
import { hostEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { previewEnvironment } from "~/state/preview";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { useAtomQueryRunner } from "~/state/use-atom-query-runner";

import { AttachmentFilePreview } from "./AttachmentFilePreview";
import { AudioPreview } from "./AudioPreview";
import { BrowserDocumentFrame, isPdfPreviewFile } from "./BrowserDocumentFrame";
import { DelimitedTablePreview } from "./DelimitedTablePreview";
import { PreviewImage } from "./PreviewImage";
import FileBrowserPanel from "./FileBrowserPanel";
import { FileExplorerPane } from "./FileExplorerPane";
import { FileBreadcrumbs } from "./FileBreadcrumbs";
import {
  fileBasename,
  fileMentionPath,
  parentFilePath,
  relativeFilePath,
  retainedBreadcrumbTrail,
  trailChildOf,
} from "./filePath";
import { FileMarkdownPreview } from "./FileMarkdownPreview";
import {
  type FileCommentAnnotationEntry,
  type FileCommentAnnotationGroup,
  type FileCommentLineAnnotation,
  formatFileCommentRange,
  nextFileCommentId,
  normalizeFileCommentRange,
  remapFileCommentAnnotations,
  promptFileCommentEntries,
} from "./fileCommentAnnotations";
import { installFileEditorDismissal } from "./fileEditorDismissal";
import {
  FILE_LINK_REVEAL_ATTRIBUTE,
  FILE_LINK_REVEAL_UNSAFE_CSS,
  FILE_SURFACE_SUBHEADER_CLASS,
  FileSurfaceAction,
  FileSurfaceFailure,
  FileSurfaceLoading,
} from "./fileSurfaceChrome";
import SourceFilePreview from "./ReadOnlySourcePreview";
import LargeFilePreview from "./LargeFilePreview";
import { FULL_TEXT_MAX_BYTES } from "./largeTextProtocol";
import { resolveCenteredFileLineScrollTop } from "./fileLineReveal";
import { DiffCommentAnnotation } from "../diffs/DiffCommentAnnotation";
import { projectFileCacheKey } from "./fileContentRevision";
import { isMarkdownPreviewFile } from "./filePreviewMode";
import { setMarkdownTaskChecked } from "@t3tools/shared/markdownTaskEdits";
import { changeFile, moveUnsavedFileEdits, useFileSaveSession } from "./fileSaveSessions";
import { FileHostEnded } from "./FileHostEnded";
import { fileReferencePath } from "./sshFileLink";
import { FileHostPicker } from "./FileHostPicker";
import { useFileRefreshRevision, useLiveFileHostLabel } from "./fileHosts";
import FileSaveStatus from "./FileSaveStatus";
import { revisionedQuery } from "~/state/revisionedQuery";
import {
  fileQueryAtom,
  getFileData,
  hostFileResource,
  refreshFile,
  statPaths,
  useFileQuery,
  useWindowFocusRefresh,
} from "./fileData";

const NO_FILE_REVISION_ATOM = Atom.make(null);

interface FilePreviewPanelProps {
  environmentId: EnvironmentId;
  /** The thread's folder, null without one */
  workspaceRoot: string | null;
  projectId?: ProjectId | undefined;
  /** Null for an attachment */
  file: FileRef | null;
  /** The SSH host's `user@hostname` the tab kept */
  hostLabel: string | undefined;
  /** Known to be a folder before its read settles */
  isFolder: boolean;
  attachment?: ChatFileAttachment;
  threadRef: ScopedThreadRef;
  composerDraftTarget: ScopedThreadRef | DraftId;
  keybindings: ResolvedKeybindingsConfig;
  availableEditors: ReadonlyArray<EditorId>;
  openInShortcutEnabled: boolean;
  revealLine: number | null;
  revealRequestId: number;
  onOpenFile: (file: FileRef) => void;
  /** Moves the tab, or opens beside it with `keepSource`. A path not known as a folder reads first */
  onNavigate: (
    target: FileRef,
    options: {
      readonly isFolder: boolean;
      readonly folderTrail: string;
      readonly keepSource: boolean;
    },
  ) => void;
  onSearchInFolder: (folder: FileRef) => void;
  /** Keeps the live session's label on the tab */
  onHostLabel: (label: string) => void;
  /** Opens a folder from the host picker */
  onOpenHostFolder: (folder: FileRef, label?: string) => void;
  /** Moves the tab to the same path on a live session, after its own ended */
  onReopenOnHost: (file: FileRef, label: string) => void;
  /** Drops the tab's folder claim where it is, once its path turned out to be a file */
  onFolderIsFile: () => void;
  /** Retained descendant breadcrumb path after navigating up; see navigateFile. */
  folderTrail: string | undefined;
  selectedFilePending: boolean;
  workspaceMutationId: string | null;
  /** The thread's last finished turn, which re-reads SSH files */
  settledRunId: string | null;
}

const MermaidFilePreview = lazy(() =>
  import("./MermaidFilePreview").then((module) => ({ default: module.MermaidFilePreview })),
);

const FILE_EXPLORER_STORAGE_KEY = "t3code.fileExplorerOpen";
const RENDER_MARKDOWN_STORAGE_KEY = "t3code.renderMarkdown";
const RENDER_BROWSER_FILE_STORAGE_KEY = "t3code.renderBrowserFile";
const RENDER_TABLE_STORAGE_KEY = "t3code.renderTable";
type FilePostRender = <LAnnotation>(
  fileContainer: HTMLElement,
  instance: FileInstance<LAnnotation, undefined>,
  phase: PostRenderPhase,
) => void;

// Copying an SSH file's path names its host, and nothing resolves it against this machine's folders
function fileMediaReference(
  file: FileRef,
  workspaceRoot: string | null,
  hostLabel: string | undefined,
): NonNullable<MediaActionSource["reference"]> {
  return file.host === "local"
    ? mediaFileReference(file.path, workspaceRoot ?? undefined)
    : { kind: "file", path: fileRefLabel(file, hostLabel) };
}

function WorkspaceImagePreview(props: {
  readonly environmentId: EnvironmentId;
  readonly file: FileRef;
  readonly workspaceRoot: string | null;
  readonly hostLabel: string | undefined;
  readonly alt: string;
  readonly workspaceMutationId: string | null;
}) {
  const resource = hostFileResource(props.file);
  const assetUrl = useAssetUrlState(props.environmentId, resource);
  const revisionSuffix =
    props.workspaceMutationId === null
      ? ""
      : `${assetUrl._tag === "Success" && assetUrl.url.includes("?") ? "&" : "?"}workspace-revision=${encodeURIComponent(props.workspaceMutationId)}`;
  const imageUrl = assetUrl._tag === "Success" ? `${assetUrl.url}${revisionSuffix}` : null;
  const actionsSource: MediaActionSource = {
    kind: "image",
    name: props.alt,
    src: imageUrl,
    reference: fileMediaReference(props.file, props.workspaceRoot, props.hostLabel),
    asset: { environmentId: props.environmentId, resource },
  };

  if (assetUrl._tag === "Failure") {
    return (
      <MediaActions source={actionsSource}>
        <div className="flex min-h-0 flex-1 items-center justify-center px-6 text-center text-xs leading-relaxed text-destructive">
          <T>Unable to load workspace image.</T>
        </div>
      </MediaActions>
    );
  }

  return assetUrl._tag === "Success" && imageUrl !== null ? (
    <MediaActions source={actionsSource}>
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <PreviewImage key={imageUrl} src={imageUrl} name={props.alt} />
      </div>
    </MediaActions>
  ) : (
    <div className="flex min-h-0 flex-1 items-center justify-center text-muted-foreground">
      <Spinner size="lg" />
    </div>
  );
}

interface HtmlPreviewFrame {
  readonly revision: string | null;
  readonly url: string;
  /** When the loaded page's grant is about to expire and a fresh URL has to replace it. */
  readonly renewAt: number;
}

const HTML_PREVIEW_RENEW_BEFORE_EXPIRY_MS = 2 * 60_000;
// Grants last an hour. A client clock far from the server's would otherwise renew at once, forever.
const HTML_PREVIEW_MIN_GRANT_HOLD_MS = 3 * 60_000;
const HTML_PREVIEW_MAX_GRANT_HOLD_MS = 60 * 60_000;

const htmlPreviewFrame = (
  minted: { readonly revision: string | null; readonly url: string; readonly expiresAt: number },
  now: number,
): HtmlPreviewFrame => ({
  revision: minted.revision,
  url: minted.url,
  renewAt: Math.min(
    Math.max(
      minted.expiresAt - HTML_PREVIEW_RENEW_BEFORE_EXPIRY_MS,
      now + HTML_PREVIEW_MIN_GRANT_HOLD_MS,
    ),
    now + HTML_PREVIEW_MAX_GRANT_HOLD_MS,
  ),
});

export function WorkspaceBrowserPreview(props: {
  readonly environmentId: EnvironmentId;
  readonly file: FileRef;
  readonly title: string;
  readonly workspaceMutationId: string | null;
}) {
  const pdf = isPdfPreviewFile(props.file.path);
  const resource = hostFileResource(props.file);
  // Each workspace mutation re-mints the URL: a file outside the workspace is signed by its
  // inode, which an atomic replace changes.
  const assetUrl = useAssetUrlState(props.environmentId, resource, props.workspaceMutationId);
  const refreshAssetUrl = useAssetUrlRefresh(props.environmentId, resource);
  // Servers that report the file's revision let an unchanged page stay loaded; older ones only
  // offer the workspace mutation, which changes after every command.
  const fileRevision = assetUrl._tag === "Success" ? assetUrl.fileRevision : undefined;
  const latestRevision = fileRevision ?? props.workspaceMutationId;
  // The HTML frame keeps the URL it loaded, so it moves only once a re-minted URL has arrived.
  const [frame, setFrame] = useState<HtmlPreviewFrame | null>(null);
  const [endingGrant, setEndingGrant] = useState<string | null>(null);
  const grantEnding = frame !== null && endingGrant === frame.url;
  if (
    !pdf &&
    assetUrl._tag === "Success" &&
    (frame === null ||
      (!assetUrl.waiting &&
        (frame.revision !== latestRevision || (grantEnding && frame.url !== assetUrl.url))))
  ) {
    const { url, expiresAt } = assetUrl;
    setFrame(() => htmlPreviewFrame({ revision: latestRevision, url, expiresAt }, Date.now()));
  }
  const renewGrant = useEffectEvent((url: string) => {
    setEndingGrant(url);
    // A command may have minted the next URL already; otherwise ask for it.
    if (assetUrl._tag === "Success" && assetUrl.url === url) {
      void refreshAssetUrl().catch(() => undefined);
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mints a fresh URL shortly before the loaded page's grant expires
  useEffect(() => {
    if (frame === null) return;
    const timer = setTimeout(() => renewGrant(frame.url), frame.renewAt - Date.now());
    return () => clearTimeout(timer);
  }, [frame]);
  const revision = pdf ? latestRevision : (frame?.revision ?? latestRevision);
  const url =
    assetUrl._tag !== "Success" ? null : pdf ? assetUrl.url : (frame?.url ?? assetUrl.url);
  const revisionSuffix =
    revision === null
      ? ""
      : `${url?.includes("?") ? "&" : "?"}${fileRevision !== undefined ? "file" : "workspace"}-revision=${encodeURIComponent(revision)}`;

  if (assetUrl._tag === "Failure") {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center px-6 text-center text-xs leading-relaxed text-destructive">
        <T>Unable to load file preview.</T>
      </div>
    );
  }
  if (
    assetUrl._tag !== "Success" ||
    (pdf && assetUrl.fileRevision === undefined && assetUrl.waiting)
  ) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center text-muted-foreground">
        <Spinner size="lg" />
      </div>
    );
  }
  const documentId = `${props.environmentId}:${resource._tag}:${props.threadRef.threadId}:${props.absolutePath}`;
  return (
    <BrowserDocumentFrame
      src={`${assetUrl.url}${revisionSuffix}`}
      documentKey={`${props.environmentId}:${props.file.host}:${props.file.path}:${revision}`}
      documentId={`${props.environmentId}:${props.file.host}:${props.file.path}`}
      title={props.title}
      pdf={pdf}
      threadRef={props.threadRef}
      pdfActions={
        <WorkspacePdfSaveAction
          environmentId={props.environmentId}
          resource={resource}
          name={props.title}
        />
      }
    />
  );
}

function WorkspacePdfSaveAction(props: {
  readonly environmentId: EnvironmentId;
  readonly resource: AssetResource;
  readonly name: string;
}) {
  const gt = useGT();
  const [saving, setSaving] = useState(false);
  const refreshAssetUrl = useAssetUrlRefresh(props.environmentId, props.resource);
  return (
    <FileSurfaceAction
      label={saving ? gt("Preparing file…") : gt("Save file")}
      disabled={saving}
      onPress={() => {
        setSaving(true);
        void (async () => {
          const url = await refreshAssetUrl();
          if (!url) throw new Error(gt("Reconnect to the environment and try again."));
          const response = await fetch(url);
          if (!response.ok) throw new Error(gt("The file could not be loaded. Try again."));
          // Blob downloads keep desktop's custom app scheme from navigating to an external browser.
          const downloadUrl = URL.createObjectURL(await response.blob());
          setTimeout(() => URL.revokeObjectURL(downloadUrl), 30_000);
          const anchor = document.createElement("a");
          anchor.href = downloadUrl;
          anchor.download = props.name.split(/[\\/]/).at(-1) || props.name;
          anchor.click();
        })()
          .catch((cause: unknown) =>
            toastManager.add({
              type: "error",
              title: gt("Could not save file"),
              description: thrownErrorMessage(cause, m) ?? gt("Please try again."),
            }),
          )
          .finally(() => setSaving(false));
      }}
    >
      <DownloadIcon className="size-3.5" />
    </FileSurfaceAction>
  );
}

function WorkspaceVideoPreview(props: {
  readonly environmentId: EnvironmentId;
  readonly file: FileRef;
  readonly workspaceRoot: string | null;
  readonly hostLabel: string | undefined;
  readonly name: string;
  readonly workspaceMutationId: string | null;
}) {
  const resource = hostFileResource(props.file);
  // Each workspace mutation re-mints the URL, so an edited file loads its new bytes.
  const assetUrl = useAssetUrlState(
    props.environmentId,
    resource,
    props.workspaceMutationId ?? undefined,
  );
  const refreshAssetUrl = useAssetUrlRefresh(props.environmentId, resource);
  // Servers that report the file's revision let an unchanged file stay loaded; older ones
  // only offer the workspace mutation, which changes after every command. The revision also
  // goes in the URL, since two mints in the same millisecond sign identical URLs.
  const fileRevision = assetUrl._tag === "Success" ? assetUrl.fileRevision : undefined;
  const revision = fileRevision ?? props.workspaceMutationId;
  const revisionSuffix =
    revision === null
      ? ""
      : `${assetUrl._tag === "Success" && assetUrl.url.includes("?") ? "&" : "?"}${fileRevision !== undefined ? "file" : "workspace"}-revision=${encodeURIComponent(revision)}`;
  const latestUrl = assetUrl._tag === "Success" ? `${assetUrl.url}${revisionSuffix}` : null;

  return (
    <div className="flex min-h-0 flex-1 items-center justify-center overflow-hidden p-4">
      <MediaVideoPlayer
        src={latestUrl}
        sourceFailed={assetUrl._tag === "Failure"}
        label={props.name}
        revision={revision}
        preload="metadata"
        className="flex h-full min-h-0 w-full max-w-5xl items-center justify-center"
        videoClassName="aspect-auto max-h-full w-auto max-w-full"
        onRetry={refreshAssetUrl}
        actionsSource={{
          kind: "video",
          name: props.name,
          src: latestUrl,
          reference: fileMediaReference(props.file, props.workspaceRoot, props.hostLabel),
          asset: { environmentId: props.environmentId, resource },
        }}
      />
    </div>
  );
}

function WorkspaceAudioPreview(props: {
  readonly environmentId: EnvironmentId;
  readonly file: FileRef;
  readonly name: string;
  readonly workspaceMutationId: string | null;
}) {
  const gt = useGT();
  const resource = hostFileResource(props.file);
  const assetUrl = useAssetUrlState(
    props.environmentId,
    resource,
    props.workspaceMutationId ?? undefined,
  );
  const refreshAssetUrl = useAssetUrlRefresh(props.environmentId, resource);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const fileRevision = assetUrl._tag === "Success" ? assetUrl.fileRevision : undefined;
  const revision = fileRevision ?? props.workspaceMutationId;
  const revisionSuffix =
    revision === null
      ? ""
      : `${assetUrl._tag === "Success" && assetUrl.url.includes("?") ? "&" : "?"}${fileRevision !== undefined ? "file" : "workspace"}-revision=${encodeURIComponent(revision)}`;
  const url = assetUrl._tag === "Success" ? `${assetUrl.url}${revisionSuffix}` : null;
  if (assetUrl._tag === "Failure" || (url !== null && failedUrl === url)) {
    return (
      <FileSurfaceFailure
        message={gt("Unable to load audio.")}
        onRetry={() => {
          setFailedUrl(null);
          void refreshAssetUrl().catch(() => undefined);
        }}
      />
    );
  }
  if (url === null) return <FileSurfaceLoading />;
  return (
    <AudioPreview
      src={url}
      name={props.name}
      revision={revision}
      onError={() => setFailedUrl(url)}
    />
  );
}

function WorkspaceDocumentPreview(props: {
  readonly environmentId: EnvironmentId;
  readonly document: boolean;
  readonly file: FileRef;
  readonly name: string;
  readonly workspaceMutationId: string | null;
  readonly refreshRevision: number;
}) {
  const gt = useGT();
  const resource = hostFileResource(props.file, !props.document);
  const assetUrl = useAssetUrlState(
    props.environmentId,
    resource,
    props.workspaceMutationId ?? undefined,
  );
  const resolved =
    assetUrl._tag === "Success" ? (assetUrl.fileRevision ?? props.workspaceMutationId) : undefined;
  // A reconnect reports Loading and keeps the last revision, so the open file stays loaded;
  // a failure (say the file was deleted) remounts so the preview shows its error.
  const [shown, setShown] = useState(resolved);
  if (resolved !== undefined && resolved !== shown) setShown(resolved);
  const revision =
    assetUrl._tag === "Failure" ? `failure:${props.workspaceMutationId}` : (resolved ?? shown);
  // Waiting on the first revision keeps the preview from mounting twice when it opens.
  if (revision === undefined && assetUrl._tag === "Loading") {
    return <FileSurfaceLoading />;
  }
  return (
    <AttachmentFilePreview
      key={`${revision}:${props.refreshRevision}`}
      name={props.name}
      mimeType="application/octet-stream"
      sizeBytes={0}
      asset={{ environmentId: props.environmentId, resource }}
      origin={gt("File", { $context: "label for a file opened from the workspace" })}
    />
  );
}

function clampFileLine(contents: string, requestedLine: number): number {
  let lineCount = 1;
  for (let index = 0; index < contents.length; index += 1) {
    const character = contents.charCodeAt(index);
    if (character === 10) {
      lineCount += 1;
    } else if (character === 13) {
      lineCount += 1;
      if (contents.charCodeAt(index + 1) === 10) index += 1;
    }
  }
  return Math.min(Math.max(1, requestedLine), lineCount);
}

function updateFileLinkReveal(fileContainer: HTMLElement, line: number | null): void {
  const root = fileContainer.shadowRoot ?? fileContainer;
  for (const element of root.querySelectorAll<HTMLElement>(`[${FILE_LINK_REVEAL_ATTRIBUTE}]`)) {
    element.removeAttribute(FILE_LINK_REVEAL_ATTRIBUTE);
  }
  if (line === null) return;

  root
    .querySelector<HTMLElement>(`[data-line="${line}"]`)
    ?.setAttribute(FILE_LINK_REVEAL_ATTRIBUTE, "");
  root
    .querySelector<HTMLElement>(`[data-column-number="${line}"]`)
    ?.setAttribute(FILE_LINK_REVEAL_ATTRIBUTE, "");
}

const REVEAL_MAX_ATTEMPTS = 30;
/** Hold the reveal target against late focus/restoration scroll resets. */
const REVEAL_GUARD_FRAMES = 20;
const REVEAL_GUARD_TOLERANCE_PX = 2;

interface FileRevealState {
  frameId: number | null;
  cancelGuard: (() => void) | null;
  handledRequestId: number | null;
  latestRequestId: number | null;
  /** The path's code view offset when it last unmounted, restored when it is shown again. */
  scrollTop: number;
  scrollContainer: HTMLElement | null;
  restoreFrameId: number | null;
  /** Where CodeView settled on the revealed line, while the view is still there. */
  revealedScrollTop: number | null;
}

function useFileLineReveal(
  relativePath: string | null,
  revealLine: number | null,
  revealRequestId: number,
): (scroller: "virtualizer" | "codeView") => FilePostRender {
  const [revealStatesByPath] = useState(() => new Map<string, FileRevealState>());

  return (scroller) => (fileContainer, instance, phase) => {
    if (relativePath === null) return;

    const existingState = revealStatesByPath.get(relativePath);
    const state: FileRevealState = existingState ?? {
      frameId: null,
      cancelGuard: null,
      handledRequestId: null,
      latestRequestId: null,
      scrollTop: 0,
      scrollContainer: null,
      restoreFrameId: null,
      revealedScrollTop: null,
    };
    if (!existingState) revealStatesByPath.set(relativePath, state);

    const cancelPendingReveal = () => {
      if (state.frameId !== null) {
        cancelAnimationFrame(state.frameId);
        state.frameId = null;
      }
      state.cancelGuard?.();
      if (state.restoreFrameId !== null) {
        cancelAnimationFrame(state.restoreFrameId);
        state.restoreFrameId = null;
      }
    };

    const scrollContainer = fileContainer.closest<HTMLElement>(".file-preview-virtualizer");

    if (phase === "unmount") {
      // A view torn down before its restore ran never showed the saved offset, so keep it.
      const restorePending = state.restoreFrameId !== null;
      cancelPendingReveal();
      if (scrollContainer && !restorePending) state.scrollTop = scrollContainer.scrollTop;
      // A rebuilt CodeView estimates its line heights again, so a saved offset no longer points at
      // the line. Starting the worker pool rebuilds the viewer right after its first render.
      if (state.revealedScrollTop !== null && state.revealedScrollTop === state.scrollTop) {
        state.handledRequestId = null;
      }
      state.revealedScrollTop = null;
      state.scrollContainer = null;
      return;
    }

    const contents = instance.file?.contents;
    const targetLine =
      revealLine === null || contents === undefined ? null : clampFileLine(contents, revealLine);
    updateFileLinkReveal(fileContainer, targetLine);

    if (!(instance instanceof VirtualizedFile)) return;

    if (state.latestRequestId !== revealRequestId) {
      cancelPendingReveal();
      state.latestRequestId = revealRequestId;
      state.handledRequestId = null;
    }

    if (scrollContainer && state.scrollContainer !== scrollContainer) {
      state.scrollContainer = scrollContainer;
      const savedScrollTop = state.scrollTop;
      // A pending line reveal owns the scroll position.
      if (
        savedScrollTop > 0 &&
        (revealLine === null || state.handledRequestId === revealRequestId)
      ) {
        const restoreScroll = (attempt: number) => {
          state.restoreFrameId = requestAnimationFrame(() => {
            state.restoreFrameId = null;
            if (!scrollContainer.isConnected || scrollContainer.scrollTop !== 0) return;
            // Wait for the virtualizer to size the file so the offset is not clamped.
            const fits =
              scrollContainer.scrollHeight - scrollContainer.clientHeight >= savedScrollTop;
            if (fits || attempt >= REVEAL_MAX_ATTEMPTS) {
              scrollContainer.scrollTop = savedScrollTop;
              return;
            }
            restoreScroll(attempt + 1);
          });
        };
        restoreScroll(0);
      }
    }

    if (revealLine === null) {
      fileContainer.style.minHeight = "";
      return;
    }

    if (!scrollContainer) return;
    // CodeView's file element is the mounted window of rows, which the viewer sizes and places.
    if (scroller === "virtualizer") {
      fileContainer.style.minHeight = `${Math.ceil(
        Math.max(instance.height, scrollContainer.clientHeight),
      )}px`;
    }

    if (state.handledRequestId === revealRequestId || state.frameId !== null) {
      return;
    }

    const resolveScrollTarget = (line: number): number | null => {
      const linePosition = instance.getLinePosition(line);
      if (!linePosition) return null;

      const scrollContainerRect = scrollContainer.getBoundingClientRect();
      const fileTop =
        scrollContainer.scrollTop +
        fileContainer.getBoundingClientRect().top -
        scrollContainerRect.top;
      const root = fileContainer.shadowRoot ?? fileContainer;
      const renderedLineElement = root.querySelector<HTMLElement>(`[data-line="${line}"]`);
      const renderedLineRect = renderedLineElement?.getBoundingClientRect();

      return resolveCenteredFileLineScrollTop({
        scrollTop: scrollContainer.scrollTop,
        scrollHeight: scrollContainer.scrollHeight,
        viewportTop: scrollContainerRect.top,
        viewportHeight: scrollContainer.clientHeight,
        fileTop,
        estimatedLine: linePosition,
        ...(renderedLineRect && renderedLineRect.height > 0
          ? {
              renderedLine: {
                top: renderedLineRect.top,
                height: renderedLineRect.height,
              },
            }
          : {}),
      });
    };

    const guardScrollTarget = (line: number) => {
      let framesLeft = REVEAL_GUARD_FRAMES;
      let guardFrameId: number | null = null;
      const cancelGuard = () => {
        if (guardFrameId !== null) {
          cancelAnimationFrame(guardFrameId);
          guardFrameId = null;
        }
        scrollContainer.removeEventListener("wheel", cancelGuard);
        scrollContainer.removeEventListener("touchstart", cancelGuard);
        scrollContainer.removeEventListener("pointerdown", cancelGuard, true);
        window.removeEventListener("keydown", cancelGuard, true);
        if (state.cancelGuard === cancelGuard) state.cancelGuard = null;
      };
      scrollContainer.addEventListener("wheel", cancelGuard, { passive: true });
      scrollContainer.addEventListener("touchstart", cancelGuard, { passive: true });
      // Capture gutter pointer events before Pierre stops propagation so comments can cancel the reveal
      // guard.
      scrollContainer.addEventListener("pointerdown", cancelGuard, {
        passive: true,
        capture: true,
      });
      window.addEventListener("keydown", cancelGuard, true);
      const holdTarget = () => {
        guardFrameId = null;
        framesLeft -= 1;
        if (framesLeft <= 0 || !scrollContainer.isConnected) {
          cancelGuard();
          return;
        }
        // CodeView's file element holds only its mounted rows, so only a mounted row places the line.
        const targetTop =
          scroller === "codeView" &&
          !(fileContainer.shadowRoot ?? fileContainer).querySelector(`[data-line="${line}"]`)
            ? null
            : resolveScrollTarget(line);
        if (
          targetTop !== null &&
          Math.abs(scrollContainer.scrollTop - targetTop) > REVEAL_GUARD_TOLERANCE_PX
        ) {
          scrollContainer.scrollTop = targetTop;
        }
        if (scroller === "codeView") state.revealedScrollTop = scrollContainer.scrollTop;
        guardFrameId = requestAnimationFrame(holdTarget);
      };
      guardFrameId = requestAnimationFrame(holdTarget);
      state.cancelGuard = cancelGuard;
    };

    const scheduleReveal = (attempt: number) => {
      state.frameId = requestAnimationFrame(() => {
        state.frameId = null;
        if (state.latestRequestId !== revealRequestId || !fileContainer.isConnected) {
          return;
        }

        // Wait for contents and metrics; missing data would clamp fresh-mount reveals to line 1 and mark them
        // handled.
        const currentContents = instance.file?.contents;
        const line =
          currentContents === undefined ? null : clampFileLine(currentContents, revealLine);
        const targetTop = line === null ? null : resolveScrollTarget(line);
        if (line === null || targetTop === null) {
          if (attempt < REVEAL_MAX_ATTEMPTS) scheduleReveal(attempt + 1);
          return;
        }
        updateFileLinkReveal(fileContainer, line);

        state.handledRequestId = revealRequestId;
        if (scroller === "codeView") {
          // That window's geometry cannot place the line, so the viewer scrolls to it.
          // It centers its estimate of the line, and rows it mounts on arrival can still move it.
          instance.scrollToLine(line, "center", (result) => {
            if (result !== "settled") return;
            state.revealedScrollTop = scrollContainer.scrollTop;
            guardScrollTarget(line);
          });
          return;
        }
        scrollContainer.scrollTop = targetTop;
        guardScrollTarget(line);
      });
    };

    scheduleReveal(0);
  };
}

const EMPTY_REVIEW_COMMENTS: ReadonlyArray<ReviewCommentContext> = [];

const createFileEditor: EditorFactory<FileCommentAnnotationGroup, undefined> = (
  editorType,
  options,
  editStateKey,
) => new Editor(editorType, options, editStateKey);
type FileEditor = Editor<"file", FileCommentAnnotationGroup, undefined>;

function editableFileContents(
  environmentId: EnvironmentId,
  file: FileRef,
  name: string,
  contents: string,
): FileContents {
  return {
    name,
    contents,
    cacheKey: `editor:${environmentId}:${projectFileCacheKey(file.host, file.path, contents)}`,
  };
}

interface EditableFileSurfaceProps {
  environmentId: EnvironmentId;
  projectId?: ProjectId | undefined;
  file: FileRef;
  /** The file's name for its language */
  name: string;
  /** How line comments name the file, a `t3-ssh://` link on an SSH host */
  commentPath: string;
  composerDraftTarget: ScopedThreadRef | DraftId;
  contents: string;
  resolvedTheme: "light" | "dark";
  revealRequestId: number;
  wordWrap: boolean;
  onPostRender: FilePostRender;
  onEditorChange: (editor: FileEditor | null) => void;
}

interface FileSelectionOverride {
  revealRequestId: number;
  range: SelectedLineRange | null;
}

function EditableFileSurface({
  environmentId,
  projectId,
  file: fileRef,
  name,
  commentPath,
  composerDraftTarget,
  contents,
  resolvedTheme,
  revealRequestId,
  wordWrap,
  onPostRender,
  onEditorChange,
}: EditableFileSurfaceProps) {
  const messages = useMessages();
  const addReviewComment = useComposerDraftStore((store) => store.addReviewComment);
  const removeReviewComment = useComposerDraftStore((store) => store.removeReviewComment);
  const promptCommentIds = new Set(
    useComposerDraftStore(
      (store) =>
        store.getComposerDraft(composerDraftTarget)?.reviewComments ?? EMPTY_REVIEW_COMMENTS,
    ).map((comment) => comment.id),
  );
  const [lineAnnotations, setLineAnnotations] = useState<FileCommentLineAnnotation[]>([]);
  const [selectionOverride, setSelectionOverride] = useState<FileSelectionOverride | null>(null);
  const selectedRange =
    selectionOverride?.revealRequestId === revealRequestId ? selectionOverride.range : null;
  const setSelectedRange = (range: SelectedLineRange | null) => {
    setSelectionOverride({ revealRequestId, range });
  };
  const surfaceRef = useRef<HTMLDivElement>(null);
  const selectionFrameRef = useRef<number | null>(null);
  const saveTarget = { environmentId, ref: fileRef };
  useFileSaveSession(saveTarget);
  // Retain file identity for echoed editor changes; only external changes replace the editor's draft.
  const [externalFile, setExternalFile] = useState(() =>
    editableFileContents(environmentId, fileRef, name, contents),
  );
  const [editedContents, setEditedContents] = useState<string | null>(null);
  if (contents !== (editedContents ?? externalFile.contents)) {
    setExternalFile(editableFileContents(environmentId, fileRef, name, contents));
    setEditedContents(null);
  }
  const { ready: editable, onPostRender: onEditablePostRender } =
    useEditableAfterHighlight(externalFile);
  const editorRef = useRef<FileEditor | null>(null);
  const editorOptions: EditorOptions<"file", FileCommentAnnotationGroup, undefined> = {
    onAttach: (editor) => {
      editorRef.current = editor;
      onEditorChange(editor);
    },
    onComplete: () => {
      editorRef.current = null;
      onEditorChange(null);
    },
  };

  const handleEditChange = ({
    file,
    lineAnnotations: nextLineAnnotations,
  }: EditorChangeEvent<"file", FileCommentAnnotationGroup, undefined>) => {
    if (file.contents === getFileData(environmentId, fileRef)?.contents) return;
    setEditedContents(file.contents);
    changeFile(saveTarget, file.contents, editedContents ?? externalFile.contents);
    if (!nextLineAnnotations) return;
    const remapped = remapFileCommentAnnotations(nextLineAnnotations);
    // The editor hands back the array it was given until an edit moves an annotation.
    setLineAnnotations((current) => (current === nextLineAnnotations ? current : remapped));
    for (const annotation of remapped) {
      for (const entry of annotation.metadata.entries) {
        if (entry.kind !== "comment" || !promptCommentIds.has(entry.id)) continue;
        addReviewComment(
          composerDraftTarget,
          buildFileReviewComment({
            id: entry.id,
            filePath: commentPath,
            startLine: entry.startLine,
            endLine: entry.endLine,
            text: entry.text,
            contents: file.contents,
          }),
        );
      }
    }
  };

  const removeAnnotationEntry = (entryId: string) => {
    setSelectedRange(null);
    removeReviewComment(composerDraftTarget, entryId);
    setLineAnnotations((current) => {
      return current.flatMap((annotation) => {
        const entries = annotation.metadata.entries.filter((entry) => entry.id !== entryId);
        return entries.length > 0 ? [{ ...annotation, metadata: { entries } }] : [];
      });
    });
  };

  const submitAnnotationEntry = (entryId: string, text: string) => {
    setSelectedRange(null);
    const entry = lineAnnotations
      .flatMap((annotation) => annotation.metadata.entries)
      .find((candidate) => candidate.id === entryId);
    if (entry) {
      addReviewComment(
        composerDraftTarget,
        buildFileReviewComment({
          id: entry.id,
          filePath: commentPath,
          startLine: entry.startLine,
          endLine: entry.endLine,
          text,
          contents,
        }),
      );
    }
    setLineAnnotations((current) =>
      current.map((annotation) => ({
        ...annotation,
        metadata: {
          entries: annotation.metadata.entries.map((annotationEntry) =>
            annotationEntry.id === entryId
              ? { ...annotationEntry, kind: "comment", text }
              : annotationEntry,
          ),
        },
      })),
    );
  };

  const beginComment = (range: SelectedLineRange) => {
    editorRef.current?.setSelections([]);
    editorRef.current?.blur();
    const { startLine, endLine } = normalizeFileCommentRange(range);
    const draftEntry: FileCommentAnnotationEntry = {
      id: nextFileCommentId(),
      kind: "draft",
      startLine,
      endLine,
      text: "",
    };
    setLineAnnotations((current) => {
      const withoutDraft = current.flatMap((annotation) => {
        const entries = annotation.metadata.entries.filter((entry) => entry.kind !== "draft");
        return entries.length > 0 ? [{ ...annotation, metadata: { entries } }] : [];
      });
      const existingIndex = withoutDraft.findIndex(
        (annotation) => annotation.lineNumber === endLine,
      );
      if (existingIndex < 0) {
        return [
          ...withoutDraft,
          {
            lineNumber: endLine,
            metadata: { entries: [draftEntry] },
          },
        ];
      }
      return withoutDraft.map((annotation, index) =>
        index === existingIndex
          ? {
              ...annotation,
              metadata: { entries: [...annotation.metadata.entries, draftEntry] },
            }
          : annotation,
      );
    });
  };
  const hasOpenCommentForm = lineAnnotations.some((annotation) =>
    annotation.metadata.entries.some((entry) => entry.kind === "draft"),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- installs selection dismissal listeners on the editor surface DOM node
  useEffect(() => {
    const root = surfaceRef.current;
    if (!root) return;
    return installFileEditorDismissal({
      root,
      editor: { setSelections: (selections) => editorRef.current?.setSelections(selections) },
      isBlocked: () => hasOpenCommentForm,
      onDismiss: () => setSelectedRange(null),
    });
  }, [hasOpenCommentForm, setSelectedRange]);
  const handleLineSelectionEnd = (range: SelectedLineRange | null) => {
    setSelectedRange(range);
    if (range) {
      beginComment(range);
    }
  };

  const handlePostRender: FilePostRender = (fileContainer, instance, phase) => {
    onPostRender(fileContainer, instance, phase);
    onEditablePostRender(instance.file, phase);

    if (selectionFrameRef.current !== null) {
      cancelAnimationFrame(selectionFrameRef.current);
      selectionFrameRef.current = null;
    }
    if (phase === "unmount") return;

    selectionFrameRef.current = requestAnimationFrame(() => {
      selectionFrameRef.current = null;
      if (!fileContainer.isConnected) return;
      instance.setSelectedLines(selectedRange, { notify: false });
    });
  };

  return (
    <EditProvider createEditor={createFileEditor}>
      <div ref={surfaceRef} className="flex min-h-0 flex-1">
        <Virtualizer
          className="file-preview-virtualizer min-h-0 flex-1 overflow-auto"
          config={{
            overscrollSize: 600,
            intersectionObserverMargin: 1200,
          }}
        >
          <File<FileCommentAnnotationGroup>
            file={externalFile}
            edit={editable}
            editorOptions={editorOptions}
            onEditChange={handleEditChange}
            options={{
              disableFileHeader: true,
              enableGutterUtility: !hasOpenCommentForm,
              enableLineSelection: !hasOpenCommentForm,
              onGutterUtilityClick: setSelectedRange,
              onLineSelectionChange: setSelectedRange,
              onLineSelectionEnd: handleLineSelectionEnd,
              overflow: wordWrap ? "wrap" : "scroll",
              theme: resolveDiffThemeName(resolvedTheme),
              preferredHighlighter: PREFERRED_HIGHLIGHTER,
              themeType: resolvedTheme,
              unsafeCSS: FILE_LINK_REVEAL_UNSAFE_CSS,
              onPostRender: handlePostRender,
            }}
            selectedLines={selectedRange}
            lineAnnotations={lineAnnotations}
            renderAnnotation={(annotation) => {
              // Sent comments stay annotated so a failed send can restore them at remapped lines.
              const entries = promptFileCommentEntries(
                annotation.metadata.entries,
                promptCommentIds,
              );
              if (entries.length === 0) return null;
              return (
                <div className="py-1">
                  {entries.map((entry) => (
                    <DiffCommentAnnotation
                      key={entry.id}
                      environmentId={environmentId}
                      projectId={projectId}
                      ownerKey={JSON.stringify([
                        environmentId,
                        composerDraftTarget,
                        fileRef.host,
                        fileRef.path,
                        entry.id,
                      ])}
                      kind={entry.kind}
                      rangeLabel={formatFileCommentRange(entry.startLine, entry.endLine, messages)}
                      text={entry.text}
                      onCancel={() => removeAnnotationEntry(entry.id)}
                      onComment={(text) => submitAnnotationEntry(entry.id, text)}
                      onDelete={() => removeAnnotationEntry(entry.id)}
                    />
                  ))}
                </div>
              );
            }}
            className="min-h-full"
          />
        </Virtualizer>
      </div>
    </EditProvider>
  );
}

function selectRenderedContentOnSelectAll(event: ReactKeyboardEvent<HTMLElement>) {
  const mac = isMacPlatform(navigator.platform);
  const selectAll =
    event.key.toLowerCase() === "a" &&
    (mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey) &&
    !event.shiftKey &&
    !event.altKey;
  // React bubbles keys from portaled children (the image dialog) through this surface.
  if (
    !selectAll ||
    !(event.target instanceof Node) ||
    !event.currentTarget.contains(event.target)
  ) {
    return;
  }
  event.preventDefault();
  window.getSelection()?.selectAllChildren(event.currentTarget);
}

function RenderedMarkdownSurface({
  environmentId,
  file,
  workspaceRoot,
  hostLabel,
  contents,
  threadRef,
  workspaceMutationId,
  readOnly,
}: {
  environmentId: EnvironmentId;
  file: FileRef;
  workspaceRoot: string | null;
  hostLabel: string | undefined;
  contents: string;
  threadRef: ScopedThreadRef;
  readOnly: boolean;
  workspaceMutationId: string | null;
}) {
  const saveTarget = { environmentId, ref: file };
  useFileSaveSession(saveTarget);

  return (
    <ScrollArea className="min-h-0 flex-1" onKeyDown={selectRenderedContentOnSelectAll}>
      <FileMarkdownPreview
        text={contents}
        cwd={
          (file.host === "local" ? workspaceRoot : null) ?? parentFilePath(file.path) ?? file.path
        }
        relativePath={file.path}
        fileHost={file.host === "local" ? undefined : { host: file.host, label: hostLabel }}
        threadRef={threadRef}
        workspaceMutationId={workspaceMutationId}
        onTaskListChange={
          readOnly
            ? undefined
            : ({ markerOffset, checked }) => {
                const currentContents = getFileData(environmentId, file)?.contents ?? contents;
                const nextContents = setMarkdownTaskChecked(currentContents, markerOffset, checked);
                if (nextContents === currentContents) return;
                changeFile(saveTarget, nextContents, currentContents);
              }
        }
      />
    </ScrollArea>
  );
}

function renderedToggleLabel(
  mode: "markdown" | "mermaid" | "html" | "table",
  rendered: boolean,
  resolve: MessageResolver,
): string {
  if (mode === "mermaid")
    return rendered ? resolve(msg("Show Mermaid source")) : resolve(msg("Show rendered diagram"));
  if (mode === "markdown")
    return rendered ? resolve(msg("Show markdown source")) : resolve(msg("Show rendered markdown"));
  if (mode === "table") return rendered ? resolve(msg("Show source")) : resolve(msg("Show table"));
  return rendered ? resolve(msg("Show HTML source")) : resolve(msg("Show rendered page"));
}

function initialExplorerOpen(): boolean {
  try {
    return getLocalStorageItem(FILE_EXPLORER_STORAGE_KEY, Schema.Boolean) ?? true;
  } catch (error) {
    console.error(error);
    return true;
  }
}

export default function FilePreviewPanel({
  environmentId,
  workspaceRoot,
  projectId,
  file: requestedFile,
  isFolder: knownFolder,
  attachment,
  threadRef,
  composerDraftTarget,
  keybindings,
  availableEditors,
  openInShortcutEnabled,
  revealLine,
  revealRequestId,
  onOpenFile,
  onNavigate,
  onSearchInFolder,
  onOpenHostFolder,
  onReopenOnHost,
  onFolderIsFile,
  onHostLabel,
  folderTrail,
  selectedFilePending,
  workspaceMutationId: threadWorkspaceMutationId,
  settledRunId,
  hostLabel: tabHostLabel,
}: FilePreviewPanelProps) {
  const gt = useGT();
  const m = useMessages();
  const fileRef = attachment === undefined ? requestedFile : null;
  const isLocal = fileRef?.host === "local";
  const isSsh = fileRef !== null && !isLocal;
  const liveHostLabel = useLiveFileHostLabel(environmentId, fileRef?.host ?? null);
  const hostLabel = liveHostLabel ?? tabHostLabel;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- writes the live session's label to the persisted tab, so an ended session is matched by what T3 saw rather than what a link claimed
  useEffect(() => {
    if (liveHostLabel !== undefined && liveHostLabel !== tabHostLabel) onHostLabel(liveHostLabel);
  }, [liveHostLabel, tabHostLabel, onHostLabel]);
  const refreshRevision = useFileRefreshRevision(
    environmentId,
    fileRef?.host ?? null,
    threadWorkspaceMutationId,
    settledRunId,
  );
  // Text reads and listings re-read under `readRevision`; viewers that load bytes under this
  const workspaceMutationId = refreshRevision.assets;
  const readRevision = refreshRevision.read;
  // Chat mentions, comments and previews name a local file relative to the workspace inside it
  const displayPath = fileRef
    ? fileMentionPath(fileRef.path, isLocal ? workspaceRoot : null)
    : (attachment?.name ?? null);
  const insideWorkspace =
    isLocal && workspaceRoot !== null && relativeFilePath(fileRef.path, workspaceRoot) !== null;
  const { resolvedTheme } = useTheme();
  const defaultWordWrap = useClientSettings((settings) => settings.wordWrap);
  const [wordWrapOverride, setWordWrapOverride] = useState<boolean | null>(null);
  const wordWrap = wordWrapOverride ?? defaultWordWrap;
  const canOperatePreview = useEnvironmentScope(environmentId, AuthPreviewOperateScope);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const hostEnvironmentId = useAtomValue(hostEnvironmentIdAtom);
  const remoteOpenState = useRemoteOpenState(environmentId);
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const environmentHttpBaseUrl = useEnvironmentHttpBaseUrl(environmentId);
  const previewAvailable = usePreviewAvailable(environmentId);
  const createAssetUrl = useAtomQueryRunner(assetEnvironment.createUrl, {
    reportFailure: false,
    refresh: true,
  });
  const openPreview = useAtomCommand(previewEnvironment.open, {
    reportFailure: false,
  });
  const path = fileRef?.path ?? null;
  const isVideo = path !== null && isWorkspaceVideoPreviewPath(path);
  const isAudio = path !== null && !isVideo && isWorkspaceAudioPreviewPath(path);
  const isImage = path !== null && !isVideo && isWorkspaceImagePreviewPath(path);
  const isMedia = isImage || isVideo || isAudio;
  const isPdf = path !== null && isPdfPreviewFile(path);
  const isDocument =
    path !== null &&
    (binaryPreviewKind({ name: path }) !== null ||
      officePreviewKind({ name: path }) !== null ||
      isWorkspaceFontPreviewPath(path));
  const isHtml = path !== null && !isPdf && isBrowserPreviewFile(path);
  const fileAccess = useFilesystemReadAccess(environmentId, m);
  const { canReadFiles } = fileAccess;
  const canWriteFiles = useEnvironmentScope(environmentId, AuthFilesystemWriteScope);
  const canOperateTerminal = useEnvironmentScope(environmentId, AuthTerminalOperateScope);
  const file = useFileQuery(environmentId, fileRef, fileRef !== null && !knownFolder);
  const [fileRefreshRevision, setFileRefreshRevision] = useState(0);
  // A trail implies a folder before reads settle, preventing file-preview flashes while navigating up.
  const isFolder =
    fileRef !== null &&
    (knownFolder ||
      file.isNotFile ||
      (folderTrail !== undefined && file.data === null && file.error === null));
  const breadcrumbTrail = fileRef ? retainedBreadcrumbTrail(folderTrail, fileRef.path) : null;
  const hostEnded = isSsh && file.readError?.reason === "host-ended";
  // Viewers that load bytes keep their own failure, so the ended session shows above them
  const hostEndedPane = hostEnded && file.data === null && !isMedia && !isPdf && !isDocument;
  // Unsaved edits go along as a draft on the version they started from, so the first save there
  // runs the usual conflict check
  const reopenOnHost = (host: FileHost) => {
    if (fileRef === null) return;
    const moved = { host: host.id, path: fileRef.path };
    if (!moveUnsavedFileEdits(environmentId, fileRef, moved)) {
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: gt("Edits not moved"),
          description: gt("{file} has unsaved edits of its own. Save or discard them first.", {
            file: fileRefLabel(moved, host.label),
          }),
        }),
      );
      return;
    }
    onReopenOnHost(moved, host.label);
  };
  // A chat-linked folder reads as a file until its read settles, and revealing a
  // folder selects it in its parent instead of opening it, so reveal waits.
  const revealsInFileManager =
    !isFolder &&
    (file.data !== null || file.error !== null) &&
    serverConfig?.shellRevealInFileManager === true;
  // Everything preview-related keys off previewPath; a folder has no preview.
  const previewPath = isFolder ? null : displayPath;
  const [explorerOpen, setExplorerOpen] = useState(initialExplorerOpen);
  const showExplorer = fileRef !== null && (isFolder || explorerOpen);
  // A file inside the workspace shows the workspace's tree, any other its own folder's
  const explorerRoot: FileRef | null =
    fileRef === null
      ? null
      : isFolder
        ? fileRef
        : insideWorkspace && workspaceRoot !== null
          ? { host: "local", path: workspaceRoot }
          : { host: fileRef.host, path: parentFilePath(fileRef.path) ?? "/" };
  const [renderMarkdownPreferred, setRenderMarkdownPreferred] = useLocalStorage(
    RENDER_MARKDOWN_STORAGE_KEY,
    false,
    Schema.Boolean,
  );
  const [renderBrowserFilePreferred, setRenderBrowserFilePreferred] = useLocalStorage(
    RENDER_BROWSER_FILE_STORAGE_KEY,
    true,
    Schema.Boolean,
  );
  const [renderTablePreferred, setRenderTablePreferred] = useLocalStorage(
    RENDER_TABLE_STORAGE_KEY,
    true,
    Schema.Boolean,
  );
  // Reveal ids restart at one per file; pair with the path so dismissal cannot swallow another file's reveal.
  const [handledReveal, setHandledReveal] = useState<{ path: string; requestId: number } | null>(
    null,
  );
  const breadcrumbRef = useRef<HTMLDivElement>(null);
  const isMarkdown = previewPath ? isMarkdownPreviewFile(previewPath) : false;
  const isMermaid = previewPath !== null && /\.(mmd|mermaid)$/i.test(previewPath);
  const [renderMermaidPreferred, setRenderMermaidPreferred] = useLocalStorage(
    "t3code.renderMermaid",
    true,
    Schema.Boolean,
  );
  const tableDelimiter =
    previewPath && attachment === undefined ? filePreviewDelimiter({ name: previewPath }) : null;
  const revealHandled =
    revealLine === null ||
    (handledReveal?.path === path && handledReveal.requestId === revealRequestId);
  const renderMarkdown = isMarkdown && renderMarkdownPreferred && revealHandled;
  const renderMermaid = isMermaid && renderMermaidPreferred && revealHandled;
  const renderBrowserFile = isPdf || (isHtml && renderBrowserFilePreferred && revealHandled);
  const renderTable = tableDelimiter !== null && renderTablePreferred && revealHandled;
  const renderedMode = isMermaid
    ? ("mermaid" as const)
    : isMarkdown
      ? ("markdown" as const)
      : tableDelimiter
        ? ("table" as const)
        : isHtml
          ? ("html" as const)
          : null;
  const canToggleRendered =
    previewPath !== null &&
    attachment === undefined &&
    renderedMode !== null &&
    (!isMarkdown || markdownRenderable);
  const showsRawText =
    previewPath !== null &&
    file.data !== null &&
    !(isMarkdown && renderMarkdown) &&
    !renderMermaid &&
    !(tableDelimiter && renderTable) &&
    !renderBrowserFile &&
    !isDocument;
  // The server says whether this caller's save would be allowed
  const canSave = canWriteFiles && file.data?.writable === true;
  // Ready before the read settles, so panel focus can wait for the editor
  const mayOpenEditor =
    previewPath !== null &&
    canWriteFiles &&
    file.data?.writable !== false &&
    file.error === null &&
    !file.data?.truncated &&
    !isMedia &&
    !isDocument &&
    !renderBrowserFile &&
    !renderMermaid &&
    !(isMarkdown && renderMarkdown) &&
    !(tableDelimiter && renderTable);
  const copyableContents =
    previewPath !== null &&
    !isMedia &&
    !isDocument &&
    !isPdf &&
    file.data &&
    !file.data.truncated &&
    file.data.contents.length > 0
      ? file.data.contents
      : null;
  const showsLargeText =
    previewPath !== null &&
    attachment === undefined &&
    !isMedia &&
    !renderBrowserFile &&
    !isDocument &&
    !renderMermaid &&
    file.data?.truncated === true;
  const copyLargeText = useRef<(() => Promise<string>) | null>(null);
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    target: namedClipboardTarget(previewPath ?? ""),
    onError: (error) =>
      toastManager.add({
        type: "error",
        title: gt("Could not copy file"),
        description: error.message,
      }),
  });
  const contentFocusRef = useRef<HTMLDivElement>(null);
  const fileEditorRef = useRef<FileEditor | null>(null);
  const focusEditorFromContent = () => {
    const editor = fileEditorRef.current;
    if (!editor || document.activeElement !== contentFocusRef.current) return;
    // Without a caret the editor focuses with no selection, so no caret shows and typing
    // lands on whatever the browser selection held.
    const hasCaret = Boolean(editor.getViewState().selections?.length);
    editor.focus(
      hasCaret
        ? { preventScroll: true }
        : { preventScroll: true, lineNumber: revealLine ?? "first-visible" },
    );
  };
  const handleEditorChange = (editor: FileEditor | null) => {
    fileEditorRef.current = editor;
    focusEditorFromContent();
  };
  const handleEditorChangeStable = useStableCallback(handleEditorChange);
  const focusEditorOnTreeRowClickOrEnter = (event: {
    nativeEvent: Event;
    altKey: boolean;
    ctrlKey: boolean;
    metaKey: boolean;
    shiftKey: boolean;
  }) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const row = event.nativeEvent
      .composedPath()
      .find(
        (node): node is Element =>
          node instanceof Element && node.matches('[role="treeitem"][data-item-path]'),
      );
    const rowPath = row?.getAttribute("data-item-path");
    if (!rowPath || rowPath.endsWith("/")) return;
    requestWorkspaceFocus({ area: "panel", selector: "[data-file-content-focus]" });
  };
  const rendered = isMermaid
    ? renderMermaid
    : isMarkdown
      ? renderMarkdown
      : tableDelimiter
        ? renderTable
        : renderBrowserFile;
  const setRenderedPreferred = isMermaid
    ? setRenderMermaidPreferred
    : isMarkdown
      ? setRenderMarkdownPreferred
      : tableDelimiter
        ? setRenderTablePreferred
        : setRenderBrowserFilePreferred;
  const canOpenInBrowser =
    canOperatePreview &&
    previewPath !== null &&
    isLocal &&
    !isVideo &&
    previewAvailable &&
    isBrowserPreviewFile(previewPath);
  // Navigating up preserves the file tab and keeps the trail to find the way back down
  const navigateTo = (path: string, isTargetFolder: boolean) => {
    if (!fileRef) return;
    onNavigate(
      { host: fileRef.host, path },
      {
        isFolder: isTargetFolder,
        folderTrail: retainedBreadcrumbTrail(breadcrumbTrail ?? undefined, path),
        keepSource: !isFolder,
      },
    );
  };
  // Opening the file this tab shows again would only reset its line reveal
  const openFromExplorer = (file: FileRef) => {
    if (!isFolder && fileRef !== null && file.host === fileRef.host && file.path === fileRef.path) {
      return;
    }
    onOpenFile(file);
  };
  // A tab saved as a folder for a file only finds out by asking. A missing folder stays a folder
  const retryMissingFolder = () => {
    if (!fileRef) return;
    void statPaths(environmentId, fileRef.host, [fileRef.path]).then((result) => {
      if (result._tag === "Success" && result.value.kinds[0] === "file") onFolderIsFile();
    });
  };
  const explorerParent = explorerRoot === null ? null : parentFilePath(explorerRoot.path);
  const onFilePostRender = useFileLineReveal(path, revealLine, revealRequestId);
  const fileQuery = fileRef === null ? null : fileQueryAtom(environmentId, fileRef);
  // Mounting the file read under the workspace mutation id refetches it after each mutation.
  useAtomMount(
    canReadFiles &&
      fileQuery !== null &&
      // A tab known to be a folder never reads; media and documents load through their assets.
      // A link that read as a folder still re-reads, to see it become a file.
      !knownFolder &&
      (isFolder || (!isMedia && !isPdf && !isDocument)) &&
      !selectedFilePending
      ? revisionedQuery(fileQuery, readRevision)
      : NO_FILE_REVISION_ATOM,
  );
  // Strings, so the read runs once per file shown rather than per render's new ref
  const outsideHost = canReadFiles && !insideWorkspace && !knownFolder ? fileRef?.host : undefined;
  const outsidePath = outsideHost === undefined ? undefined : fileRef?.path;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a cached read of a file outside the workspace may predate a change no workspace mutation reported, as with Warp's settings
  useEffect(() => {
    if (outsideHost !== undefined && outsidePath !== undefined) {
      refreshFile(environmentId, { host: outsideHost, path: outsidePath });
    }
  }, [environmentId, outsideHost, outsidePath]);
  // No workspace mutation covers a file outside the workspace
  useWindowFocusRefresh(
    canReadFiles &&
      fileQuery !== null &&
      !insideWorkspace &&
      !isSsh &&
      !isFolder &&
      !isMedia &&
      !isPdf &&
      !isDocument &&
      !selectedFilePending,
    file.refresh,
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the breadcrumb DOM so the deepest and current crumbs are in view after commit
  useEffect(() => {
    const crumbs = breadcrumbRef.current?.querySelectorAll<HTMLElement>("[data-file-crumb]");
    // Show the deepest crumb when it fits, but never at the cost of the current one.
    crumbs?.[crumbs.length - 1]?.scrollIntoView({ block: "nearest", inline: "end" });
    breadcrumbRef.current
      ?.querySelector<HTMLElement>("[data-current-file-crumb='true']")
      ?.scrollIntoView({ block: "nearest", inline: "nearest" });
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- A new path or trail re-renders the crumbs, so the current one scrolls back into view.
  }, [path, breadcrumbTrail]);

  const toggleExplorer = () => {
    setExplorerOpen((current) => {
      const next = !current;
      try {
        setLocalStorageItem(FILE_EXPLORER_STORAGE_KEY, next, Schema.Boolean);
      } catch (error) {
        console.error(error);
      }
      return next;
    });
  };

  const handleOpenInBrowser = () => {
    if (!canReadFiles || !canOperatePreview || !isLocal || !environmentHttpBaseUrl) return;
    void (async () => {
      const result = await openFileInPreview({
        threadRef,
        filePath: fileRef.path,
        httpBaseUrl: environmentHttpBaseUrl,
        createAssetUrl,
        openPreview,
      });
      if (result._tag === "Success" || isAtomCommandInterrupted(result)) {
        return;
      }
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt("Unable to open file in browser"),
          description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
        }),
      );
    })();
  };

  if (attachment === undefined && !canReadFiles) {
    if (fileAccess.isPending) {
      return (
        <div className="flex min-h-0 flex-1 items-center justify-center gap-2 text-sm text-muted-foreground">
          <Spinner className="size-4" />
          <T>Checking file access...</T>
        </div>
      );
    }
    return (
      <div className="p-4 text-sm text-muted-foreground">
        {fileAccess.error ?? gt("This connection cannot read host files.")}
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-background">
      {fileRef !== null && breadcrumbTrail !== null ? (
        <div className={FILE_SURFACE_SUBHEADER_CLASS} data-surface-subheader>
          <ScrollArea
            radius="none"
            ref={breadcrumbRef}
            hideScrollbars
            scrollFade
            className="min-w-0 flex-1"
            data-file-breadcrumbs
          >
            <div className="flex h-full w-max min-w-full items-center text-xs">
              <FileBreadcrumbs
                environmentId={environmentId}
                host={fileRef.host}
                hostLabel={hostLabel}
                onNavigate={navigateTo}
                onOpenFile={onOpenFile}
                path={fileRef.path}
                trail={breadcrumbTrail}
                workspaceMutationId={readRevision}
              />
            </div>
          </ScrollArea>
          <FileHostPicker
            environmentId={environmentId}
            host={fileRef.host}
            workspaceRoot={workspaceRoot}
            onOpenFolder={onOpenHostFolder}
          />
          {isLocal &&
          (environmentId === primaryEnvironmentId ||
            environmentId === hostEnvironmentId ||
            remoteOpenState.mode !== "local-exec") ? (
            <OpenInPicker
              environmentId={environmentId}
              keybindings={keybindings}
              availableEditors={availableEditors}
              enableShortcut={openInShortcutEnabled}
              openInCwd={fileRef.path}
              openInCwdIsFile={file.isFile}
              compact
              fileManagerAction={fileManagerAction}
            />
          ) : null}
          {canToggleRendered && renderedMode ? (
            <FileSurfaceAction
              label={renderedToggleLabel(renderedMode, rendered, m)}
              pressed={rendered}
              onPress={() => {
                const pressed = !rendered;
                setRenderedPreferred(pressed);
                setHandledReveal(
                  pressed && path !== null ? { path, requestId: revealRequestId } : null,
                );
              }}
            >
              {rendered ? (
                <Code2Icon className="size-3.5" />
              ) : renderedMode === "table" ? (
                <Table2Icon className="size-3.5" />
              ) : (
                <EyeIcon className="size-3.5" />
              )}
            </FileSurfaceAction>
          ) : null}
          {showsRawText ? (
            <FileSurfaceAction
              label={wordWrap ? gt("Disable word wrap") : gt("Enable word wrap")}
              pressed={wordWrap}
              onPress={() => setWordWrapOverride(!wordWrap)}
            >
              <WrapTextIcon className="size-3.5" />
            </FileSurfaceAction>
          ) : null}
          {copyableContents !== null ? (
            <FileSurfaceAction
              label={isCopied ? gt("Copied") : gt("Copy contents")}
              onPress={() => copyToClipboard(copyableContents, undefined)}
            >
              {isCopied ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
            </FileSurfaceAction>
          ) : null}
          {showsLargeText && absolutePath && relativePath ? (
            <LargeFileActions
              environmentId={environmentId}
              threadRef={threadRef}
              absolutePath={absolutePath}
              draftCwd={draft ? cwd : null}
              name={relativePath}
              copyContents={copyLargeText}
            />
          ) : null}
          {canOpenInBrowser ? (
            <FileSurfaceAction
              label={gt("Open file in preview browser")}
              onPress={handleOpenInBrowser}
            >
              <Globe2 className="size-3.5" />
            </FileSurfaceAction>
          ) : null}
          {previewPath !== null ? (
            <FileSurfaceAction
              label={explorerOpen ? gt("Hide file explorer") : gt("Show file explorer")}
              pressed={explorerOpen}
              onPress={toggleExplorer}
            >
              <FolderTree className="size-3.5" />
            </FileSurfaceAction>
          ) : null}
        </div>
      ) : null}
      {previewPath && !attachment && !canWriteFiles && !fileAccess.isPending ? (
        <div className="shrink-0 border-b px-3 py-1.5 text-2xs text-muted-foreground">
          <T>Read-only connection. Unsaved edits are kept until write access returns.</T>
        </div>
      ) : previewPath &&
        canWriteFiles &&
        file.data?.writable === false &&
        !file.data.truncated &&
        !hostEnded ? (
        <div className="shrink-0 border-b px-3 py-1.5 text-2xs text-muted-foreground">
          {canOperateTerminal || insideWorkspace
            ? gt("Read-only: you can't save this file.")
            : gt("Read-only: saving outside a project needs terminal access on this connection.")}
        </div>
      ) : null}
      {hostEnded && !hostEndedPane ? (
        <FileHostEnded
          environmentId={environmentId}
          file={fileRef}
          label={hostLabel}
          layout="strip"
          onReopen={reopenOnHost}
        />
      ) : null}
      {fileRef !== null && !isFolder ? (
        <FileSaveStatus target={{ environmentId, ref: fileRef }} />
      ) : null}
      {previewPath &&
      attachment === undefined &&
      !isMedia &&
      !renderBrowserFile &&
      file.data?.truncated &&
      (isMarkdown || isMermaid || isHtml) ? (
        <div className="shrink-0 border-b border-warning/20 bg-warning-surface px-3 py-1.5 text-2xs text-warning-foreground">
          {gt(
            "{count, plural, one {Preview limited to the first 1 MB of a {formatted} byte file.} other {Preview limited to the first 1 MB of a {formatted} byte file.}}",
            { count: file.data.byteLength, formatted: file.data.byteLength.toLocaleString() },
          )}
        </div>
      ) : null}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <div
          className={cn(
            "min-w-0 flex-1 flex-col overflow-hidden",
            previewPath || attachment ? "flex" : "hidden",
          )}
        >
          {mayOpenEditor ? (
            // Panel focus lands here and passes to the editor once it attaches. sr-only keeps the
            // 1px box workspace focus needs, and clips it so clicks in the file never reach it.
            // The hand-off waits a microtask: workspace focus checks that focus stayed here.
            <div
              ref={contentFocusRef}
              tabIndex={-1}
              data-workspace-focus-default
              data-file-content-focus
              aria-label={gt("File contents")}
              className="sr-only"
              onFocus={() => queueMicrotask(focusEditorFromContent)}
            />
          ) : null}
          {attachment ? (
            <AttachmentFilePreview
              key={`${environmentId}:${attachment.id}`}
              name={attachment.name}
              mimeType={attachment.mimeType}
              sizeBytes={attachment.sizeBytes}
              asset={{ environmentId, attachmentId: attachment.id }}
              htmlRender={attachment.htmlRender === true}
              threadRef={threadRef}
            />
          ) : isFolder || fileRef === null || previewPath === null ? null : isVideo ? (
            <WorkspaceVideoPreview
              key={`${environmentId}:${fileRef.host}:${fileRef.path}`}
              environmentId={environmentId}
              file={fileRef}
              workspaceRoot={workspaceRoot}
              hostLabel={hostLabel}
              name={previewPath}
              workspaceMutationId={workspaceMutationId}
            />
          ) : isAudio ? (
            <WorkspaceAudioPreview
              key={`${environmentId}:${fileRef.host}:${fileRef.path}`}
              environmentId={environmentId}
              file={fileRef}
              name={previewPath}
              workspaceMutationId={workspaceMutationId}
            />
          ) : isImage ? (
            <WorkspaceImagePreview
              key={`${fileRef.host}:${fileRef.path}`}
              environmentId={environmentId}
              file={fileRef}
              workspaceRoot={workspaceRoot}
              hostLabel={hostLabel}
              alt={previewPath}
              workspaceMutationId={workspaceMutationId}
            />
          ) : renderBrowserFile ? (
            <WorkspaceBrowserPreview
              key={`${fileRef.host}:${fileRef.path}`}
              environmentId={environmentId}
              file={fileRef}
              title={previewPath}
              workspaceMutationId={workspaceMutationId}
            />
          ) : file.data?.truncated && !isDocument && !isMarkdown && !isMermaid && !isHtml ? (
            <WorkspaceLargeTextPreview
              key={`${fileRef.host}:${fileRef.path}:${renderTable}:${fileRefreshRevision}`}
              environmentId={environmentId}
              file={fileRef}
              name={previewPath}
              delimiter={renderTable ? tableDelimiter : null}
              markdownCwd={renderMarkdown ? cwd : null}
              copyContents={copyLargeText}
              preview={file.data?.contents ?? ""}
              sizeBytes={file.data?.byteLength ?? 0}
              onPostRender={fileLineReveal("codeView")}
              workspaceMutationId={workspaceMutationId}
              revealLine={revealLine}
              revealRequestId={revealRequestId}
              wordWrap={wordWrap}
            />
          ) : isDocument || file.readError?.reason === "binary" ? (
            <WorkspaceDocumentPreview
              key={`${environmentId}:${fileRef.host}:${fileRef.path}`}
              environmentId={environmentId}
              document={isDocument}
              file={fileRef}
              name={fileBasename(fileRef.path)}
              workspaceMutationId={workspaceMutationId}
              refreshRevision={fileRefreshRevision}
            />
          ) : hostEndedPane ? (
            <FileHostEnded
              environmentId={environmentId}
              file={fileRef}
              label={hostLabel}
              layout="pane"
              onReopen={reopenOnHost}
            />
          ) : file.error && file.data === null ? (
            <div
              role="alert"
              className="scrollbar-gutter-both flex min-h-0 flex-1 flex-col overflow-auto"
            >
              <div className="my-auto flex shrink-0 flex-col gap-3 px-6 py-6 text-center text-xs leading-relaxed">
                <p className="text-destructive">{file.error}</p>
                <p className="text-muted-foreground">
                  <T>Attempted path</T>
                  <code className="block break-all font-mono text-foreground select-all">
                    {fileRefLabel(fileRef, hostLabel)}
                  </code>
                </p>
              </div>
            </div>
          ) : file.data === null ? (
            <div className="flex min-h-0 flex-1 items-center justify-center text-muted-foreground">
              <Spinner size="lg" />
            </div>
          ) : renderMermaid ? (
            <Suspense fallback={<FileSurfaceLoading />}>
              <MermaidFilePreview text={file.data.contents} />
            </Suspense>
          ) : isMarkdown && renderMarkdown ? (
            <RenderedMarkdownSurface
              key={fileRef.path}
              environmentId={environmentId}
              file={fileRef}
              workspaceRoot={workspaceRoot}
              hostLabel={hostLabel}
              threadRef={threadRef}
              contents={file.data.contents}
              workspaceMutationId={workspaceMutationId}
              readOnly={file.data.truncated || !canSave}
            />
          ) : tableDelimiter && renderTable ? (
            <DelimitedTablePreview
              key={fileRef.path}
              name={previewPath}
              text={file.data.contents}
              delimiter={tableDelimiter}
            />
          ) : file.data.truncated || !canSave ? (
            <SourceFilePreview
              name={previewPath}
              text={file.data.contents}
              cacheKey={projectFileCacheKey(fileRef.host, fileRef.path, file.data.contents)}
              onPostRender={onFilePostRender}
              wordWrap={wordWrap}
            />
          ) : (
            <DiffWorkerPoolProvider>
              <EditableFileSurface
                key={`${fileRef.host}:${fileRef.path}:${resolvedTheme}`}
                environmentId={environmentId}
                projectId={projectId}
                file={fileRef}
                name={previewPath}
                commentPath={fileReferencePath(fileRef, hostLabel, workspaceRoot)}
                composerDraftTarget={composerDraftTarget}
                contents={file.data.contents}
                resolvedTheme={resolvedTheme}
                revealRequestId={revealRequestId}
                wordWrap={wordWrap}
                onPostRender={onFilePostRender}
                onEditorChange={handleEditorChangeStable}
              />
            </DiffWorkerPoolProvider>
          )}
        </div>
        {showExplorer && explorerRoot !== null ? (
          <FileExplorerPane resizable={Boolean(previewPath)}>
            <div
              className="contents"
              onClick={focusEditorOnTreeRowClickOrEnter}
              onKeyDown={(event) => {
                if (event.key === "Enter") focusEditorOnTreeRowClickOrEnter(event);
              }}
            >
              <FileBrowserPanel
                key={`${environmentId}:${explorerRoot.host}:${explorerRoot.path}`}
                environmentId={environmentId}
                root={explorerRoot}
                workspaceRoot={workspaceRoot}
                selectedPath={
                  isFolder
                    ? trailChildOf(explorerRoot.path, breadcrumbTrail ?? explorerRoot.path)
                    : fileRef === null
                      ? null
                      : relativeFilePath(fileRef.path, explorerRoot.path)
                }
                selectedPathRevealId={revealRequestId}
                onOpenFile={openFromExplorer}
                {...(explorerParent === null
                  ? {}
                  : { onNavigateUp: () => navigateTo(explorerParent, true) })}
                onSearchInFolder={onSearchInFolder}
                answersPanelFind={!previewPath}
                workspaceMutationId={insideWorkspace || isFolder || isSsh ? readRevision : null}
                hostLabel={hostLabel}
                {...(isFolder ? { onReopenOnHost: reopenOnHost } : {})}
                {...(knownFolder ? { onRetryMissingRoot: retryMissingFolder } : {})}
                {...(previewPath && !isMedia && !isPdf
                  ? {
                      onRefreshSelectedFile: () => {
                        if (!isDocument) file.refresh();
                        setFileRefreshRevision((value) => value + 1);
                      },
                    }
                  : {})}
              />
            </div>
          </FileExplorerPane>
        ) : null}
      </div>
    </div>
  );
}

// A draft has no thread yet, so its download is scoped to the draft's workspace instead.
function largeFileResource(
  threadRef: ScopedThreadRef,
  absolutePath: string,
  draftCwd: string | null,
): AssetResource {
  return draftCwd === null
    ? {
        _tag: "media-file",
        threadId: threadRef.threadId,
        path: absolutePath,
        disposition: "attachment",
      }
    : {
        _tag: "draft-workspace-file",
        cwd: draftCwd,
        path: absolutePath,
        disposition: "attachment",
      };
}

/** Copy and save for a file past the 1 MB preview, which the panel holds only in its viewer. */
function LargeFileActions(props: {
  environmentId: EnvironmentId;
  threadRef: ScopedThreadRef;
  absolutePath: string;
  draftCwd: string | null;
  name: string;
  copyContents: RefObject<(() => Promise<string>) | null>;
}) {
  const gt = useGT();
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    target: namedClipboardTarget(props.name),
  });
  const [saving, setSaving] = useState(false);
  const refreshAssetUrl = useAssetUrlRefresh(
    props.environmentId,
    largeFileResource(props.threadRef, props.absolutePath, props.draftCwd),
  );
  const showError = (cause: unknown) => {
    toastManager.add({
      type: "error",
      title: gt("Could not read file"),
      description: thrownErrorMessage(cause, m) ?? gt("Try again."),
    });
  };
  return (
    <>
      <FileSurfaceAction
        label={isCopied ? gt("Copied") : gt("Copy contents")}
        onPress={() => {
          const copy = props.copyContents.current;
          if (!copy) return;
          void copy()
            .then((text) => copyToClipboard(text, undefined))
            .catch(showError);
        }}
      >
        {isCopied ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
      </FileSurfaceAction>
      <FileSurfaceAction
        label={saving ? gt("Preparing file…") : gt("Save file")}
        disabled={saving}
        onPress={() => {
          setSaving(true);
          void (async () => {
            const url = await refreshAssetUrl();
            if (!url) throw new Error(gt("Reconnect to the environment and try again."));
            const response = await fetch(url);
            if (!response.ok) throw new Error(gt("The file could not be loaded. Try again."));
            const downloadUrl = URL.createObjectURL(await response.blob());
            setTimeout(() => URL.revokeObjectURL(downloadUrl), 30_000);
            const anchor = document.createElement("a");
            anchor.href = downloadUrl;
            anchor.download = props.name.split(/[\\/]/).at(-1) || props.name;
            anchor.click();
          })()
            .catch(showError)
            .finally(() => setSaving(false));
        }}
      >
        <DownloadIcon className="size-3.5" />
      </FileSurfaceAction>
    </>
  );
}

export function WorkspaceLargeTextPreview(props: {
  environmentId: EnvironmentId;
  file: FileRef;
  name: string;
  delimiter: "," | "\t" | null;
  /** Renders the file as Markdown resolving links against this workspace; null shows source. */
  markdownCwd: string | null;
  copyContents: RefObject<(() => Promise<string>) | null>;
  /** The first megabyte already read, shown until the whole file arrives. */
  preview: string;
  sizeBytes: number;
  onPostRender?: ComponentProps<typeof LargeFilePreview>["onPostRender"];
  workspaceMutationId: string | null;
  revealLine: number | null;
  revealRequestId: number;
  wordWrap: boolean;
}) {
  const gt = useGT();
  const resource = hostFileResource(props.file, true);
  const copyContents = useRef<(() => Promise<string>) | null>(null);
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    target: namedClipboardTarget(props.name),
  });
  const [saving, setSaving] = useState(false);
  const [revision, setRevision] = useState(0);
  const showError = (cause: unknown) => {
    toastManager.add({
      type: "error",
      title: gt("Could not read file"),
      description: thrownErrorMessage(cause, m) ?? gt("Try again."),
    });
  };
  // Each workspace mutation re-mints the URL, so an edited file loads its new bytes.
  const assetUrl = useAssetUrlState(
    props.environmentId,
    resource,
    props.workspaceMutationId ?? undefined,
  );
  const refreshAssetUrl = useAssetUrlRefresh(props.environmentId, resource);
  const contentRevision = JSON.stringify([
    props.environmentId,
    resource,
    assetUrl._tag === "Success" ? (assetUrl.fileRevision ?? props.workspaceMutationId) : null,
    revision,
  ]);
  const [loaded, setLoaded] = useState<{ revision: string; url: string } | null>(null);
  if (assetUrl._tag === "Success" && loaded?.revision !== contentRevision) {
    setLoaded({ revision: contentRevision, url: assetUrl.url });
  }
  if (assetUrl._tag === "Failure")
    return (
      <FileSurfaceFailure
        message={gt("Unable to load file preview.")}
        onRetry={() => {
          setRevision((value) => value + 1);
          void refreshAssetUrl().catch(showError);
        }}
      />
    );
  if (assetUrl._tag !== "Success" || loaded === null) return <FileSurfaceLoading />;
  const src = `${loaded.url}${loaded.url.includes("?") ? "&" : "?"}revision=${encodeURIComponent(loaded.revision)}`;
  const retry = () => {
    void refreshAssetUrl()
      .then(() => setRevision((value) => value + 1))
      .catch(showError);
  };
  return (
    <LargeFilePreview
      key={`${src}:${revision}`}
      src={src}
      name={props.name}
      preview={props.preview}
      sizeBytes={props.sizeBytes}
      delimiter={props.delimiter}
      markdownCwd={props.markdownCwd}
      threadRef={props.threadRef}
      workspaceMutationId={props.workspaceMutationId}
      copyContents={props.copyContents}
      onRetry={retry}
      onPostRender={props.onPostRender}
      revealLine={props.revealLine}
      revealRequestId={props.revealRequestId}
      wordWrap={props.wordWrap}
    />
  );
}
