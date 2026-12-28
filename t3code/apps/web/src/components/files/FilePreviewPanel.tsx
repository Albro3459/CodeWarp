import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { type FileTabMode, useRightPanelStore } from "~/rightPanelStore";
import { fileSurfaceId } from "./fileSurfaces.logic";
import {
  DownloadIcon,
  CopyIcon,
  CheckIcon,
  Code2Icon,
  EyeIcon,
  QuoteIcon,
  Table2Icon,
} from "lucide-react";
import { msg, T, useGT, useMessages, plural, part } from "gt-react";
import { shortcutLabelForCommand } from "~/keybindings";
import { type MessageResolver } from "~/i18n/messages";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { namedClipboardTarget, useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { Spinner } from "~/components/ui/spinner";
import type { AssetResource } from "@t3tools/contracts/assets";
import {
  AuthPreviewOperateScope,
  AuthFilesystemWriteScope,
  AuthTerminalOperateScope,
} from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { EditorId } from "@t3tools/contracts/editor";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { type FileHost, type FileRef, fileRefLabel } from "@t3tools/contracts/files";
import type { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import { filePreviewDelimiter } from "@t3tools/shared/delimitedPreview";
import {
  isWorkspaceAudioPreviewPath,
  isWorkspaceImagePreviewPath,
  isWorkspaceFontPreviewPath,
  isWorkspaceVideoPreviewPath,
  officePreviewKind,
  binaryPreviewKind,
} from "@t3tools/shared/filePreview";
import { useAtomMount, useAtomValue } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";
import {
  uniformLineEndings,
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
  useContext,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
  type RefObject,
} from "react";

import { isBrowserPreviewFile, openFileInPreview } from "~/browser/openFileInPreview";
import { useAssetUrlRefresh } from "~/assets/assetUrls";
import { useOpenAssetUrlState } from "~/assets/openAssetUrl";
import { clientHostEnvironmentAtom } from "~/state/clientHostEnvironment";
import { dismissChatOverlaysIn } from "~/components/chat/dismissChatOverlaysIn";
import { OpenInPicker } from "~/components/chat/OpenInPicker";
import { fileManagerActionForPath } from "~/components/chat/OpenInPicker.logic";
import { MediaVideoPlayer } from "~/components/media/MediaVideoPlayer";
import { MediaActions, type MediaActionSource } from "~/components/media/MediaActions";
import { useRemoteOpenState } from "~/remoteOpen";
import { useClientSettings } from "~/hooks/useSettings";
import { useTheme } from "~/hooks/useTheme";
import { useStableCallback } from "~/hooks/useStableCallback";
import { getLocalStorageItem, setLocalStorageItem, useLocalStorage } from "~/hooks/useLocalStorage";
import { useDiffThemeName } from "~/lib/diffRendering";
import { observeResize } from "~/lib/observeResize";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { PREFERRED_HIGHLIGHTER } from "~/lib/syntaxHighlighting";
import { cn } from "~/lib/utils";
import { requestWorkspaceFocus } from "~/lib/workspaceFocus";
import type { ChatFileAttachment } from "~/types";
import { ScrollArea } from "~/components/ui/scroll-area";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { type DraftId, useComposerDraftStore } from "~/composerDraftStore";
import {
  buildFileReviewComment,
  fileLineRange,
  type ReviewCommentContext,
} from "~/reviewCommentContext";
import { assetEnvironment } from "~/state/assets";
import { useFileDownload } from "./useFileDownload";
import { usePreviewAvailable } from "~/browser/previewRuntime";
import { useEnvironmentHttpBaseUrl, usePrimaryEnvironmentId } from "~/state/environments";
import { hostEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { previewEnvironment } from "~/state/preview";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { useAtomQueryRunner } from "~/state/use-atom-query-runner";

import type { AttachPreviewFile } from "../media/mediaContent";
import { AttachmentFilePreview } from "./AttachmentFilePreview";
import { AudioPreview, browserCanPlayAudio } from "./AudioPreview";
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
import { ChunkedMarkdown } from "./ChunkedMarkdown";
import { markdownPieces } from "./markdownPieces";
import { createPositionMemory, PreviewPositionKey, previewPositionKey } from "./previewPosition";
import {
  type FileCommentAnnotationEntry,
  type FileCommentAnnotationGroup,
  type FileCommentLineAnnotation,
  formatFileCommentRange,
  nextFileCommentId,
  normalizeFileCommentRange,
  remapFileCommentAnnotations,
  promptFileCommentEntries,
  restoreFileCommentAnnotations,
} from "./fileCommentAnnotations";
import { clearFileEditorNativeSelection, installFileEditorDismissal } from "./fileEditorDismissal";
import {
  FILE_LINK_REVEAL_ATTRIBUTE,
  FILE_LINK_REVEAL_UNSAFE_CSS,
  FILE_SURFACE_SUBHEADER_CLASS,
  FileSurfaceAction,
  FileSurfaceFailure,
  FileSurfaceLoading,
} from "./fileSurfaceChrome";
import SourceFilePreview, { type ReadOnlySourceQuoteSelection } from "./ReadOnlySourcePreview";
import {
  type FileLineSelectionRange,
  FileSelectionToolbar,
  hasNonCollapsedEditorSelection,
  type ResolvedFileSelection,
  resolveEditorSelectedLineRange,
  resolveMountedLineSelectionPlacement,
  resolveVisibleSelectionPlacement,
} from "./FileSelectionToolbar";
import LargeFilePreview from "./LargeFilePreview";
import { countLineBreaks } from "./fullFileText";
import { FULL_TEXT_MAX_BYTES } from "./largeTextProtocol";
import { resolveCenteredFileLineScrollTop } from "./fileLineReveal";
import { DiffCommentAnnotation } from "../diffs/DiffCommentAnnotation";
import { useLongLineNotes } from "../diffs/StyledDiffCodeView";
import { projectFileCacheKey } from "./fileContentRevision";
import {
  isMarkdownPreviewFile,
  RENDER_MARKDOWN_IN_DIALOG_STORAGE_KEY,
  RENDER_MARKDOWN_STORAGE_KEY,
} from "./filePreviewMode";
import { setMarkdownTaskChecked } from "@t3tools/shared/markdownTaskEdits";
import { changeFile, moveUnsavedFileEdits, useFileSaveSession } from "./fileSaveSessions";
import { FileHostEnded } from "./FileHostEnded";
import { fileReferencePath } from "./sshFileLink";
import { FileHostPicker } from "./FileHostPicker";
import { useFileRefreshRevision, useLiveFileHost } from "./fileHosts";
import FileSaveStatus from "./FileSaveStatus";
import { revisionedQuery } from "@t3tools/client-runtime/state/revisionedQuery";
import {
  fileQueryAtom,
  fileRefEquals,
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
  /** The SSH host's machine ID the tab kept */
  hostMachineId: string | undefined;
  /** Known to be a folder before its read settles */
  isFolder: boolean;
  attachment?: ChatFileAttachment;
  /**
   * Documents whose previews stay mounted while the panel shows another file, in a stable order.
   * The right panel keeps the Office documents of its recent tabs this way.
   */
  keptDocuments?: ReadonlyArray<FileRef> | undefined;
  onAttachFile?: AttachPreviewFile | undefined;
  threadRef: ScopedThreadRef;
  /** Shown over the chat to read one file: Markdown opens rendered and the explorer closed. */
  dialog?: boolean;
  composerDraftTarget: ScopedThreadRef | DraftId;
  keybindings: ResolvedKeybindingsConfig;
  availableEditors: ReadonlyArray<EditorId>;
  openInShortcutEnabled: boolean;
  revealLine: number | null;
  revealRequestId: number;
  onSettleReveal?: ((file: FileRef, revealRequestId: number) => void) | undefined;
  /** "preview" opens a tab the next preview replaces */
  onOpenFile: (file: FileRef, tabMode?: FileTabMode) => void;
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
  /** Keeps the live session's label and machine ID on the tab */
  onLiveHost: (host: FileHost) => void;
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
  readonly refreshRevision: number;
}) {
  // Large files on this machine load without asking, as SSH files don't
  const isLocalFile =
    useAtomValue(clientHostEnvironmentAtom(props.environmentId)) && props.file.host === "local";
  const reference = fileMediaReference(props.file, props.workspaceRoot, props.hostLabel);
  const resource = hostFileResource(props.file);
  // A local file's grant is pinned to its inode, so a replacement needs a new one.
  const assetRevision = withRefreshRevision(props.workspaceMutationId, props.refreshRevision);
  const { assetUrl } = useOpenAssetUrlState(props.environmentId, resource, assetRevision);
  const fileRevision = assetUrl._tag === "Success" ? assetUrl.fileRevision : undefined;
  // An explicit refresh must retry a failed image even when the file hasn't changed.
  const revision = withRefreshRevision(
    fileRevision ?? props.workspaceMutationId,
    props.refreshRevision,
  );
  const revisionSuffix =
    revision === null
      ? ""
      : `${assetUrl._tag === "Success" && assetUrl.url.includes("?") ? "&" : "?"}${fileRevision !== undefined ? "file" : "workspace"}-revision=${encodeURIComponent(revision)}`;
  const imageUrl = assetUrl._tag === "Success" ? `${assetUrl.url}${revisionSuffix}` : null;
  const actionsSource: MediaActionSource = {
    kind: "image",
    name: props.alt,
    src: imageUrl,
    reference,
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
        <PreviewImage key={imageUrl} src={imageUrl} name={props.alt} isLocalFile={isLocalFile} />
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
  /** The reconnect it was loaded after: a frame does not tell a cut or failed page from a whole one. */
  readonly reconnects: number;
  /** When the loaded page's grant is about to expire and a fresh URL has to replace it. */
  readonly renewAt: number;
}

const HTML_PREVIEW_RENEW_BEFORE_EXPIRY_MS = 2 * 60_000;
// Grants last an hour. A client clock far from the server's would otherwise renew at once, forever.
const HTML_PREVIEW_MIN_GRANT_HOLD_MS = 3 * 60_000;
const HTML_PREVIEW_MAX_GRANT_HOLD_MS = 60 * 60_000;

const htmlPreviewFrame = (
  minted: {
    readonly revision: string | null;
    readonly url: string;
    readonly reconnects: number;
    readonly expiresAt: number;
  },
  now: number,
): HtmlPreviewFrame => ({
  revision: minted.revision,
  url: minted.url,
  reconnects: minted.reconnects,
  renewAt: Math.min(
    Math.max(
      minted.expiresAt - HTML_PREVIEW_RENEW_BEFORE_EXPIRY_MS,
      now + HTML_PREVIEW_MIN_GRANT_HOLD_MS,
    ),
    now + HTML_PREVIEW_MAX_GRANT_HOLD_MS,
  ),
});

function withRefreshRevision(
  workspaceMutationId: string | null,
  refreshRevision: number,
): string | null {
  if (refreshRevision === 0) return workspaceMutationId;
  return workspaceMutationId === null
    ? `refresh:${refreshRevision}`
    : `${workspaceMutationId}:refresh:${refreshRevision}`;
}

export function WorkspaceBrowserPreview(props: {
  readonly environmentId: EnvironmentId;
  readonly file: FileRef;
  readonly threadRef: ScopedThreadRef;
  readonly title: string;
  readonly workspaceMutationId: string | null;
  readonly refreshRevision?: number;
  readonly hideSave?: boolean;
}) {
  const messages = useMessages();
  const isLocalFile =
    useAtomValue(clientHostEnvironmentAtom(props.environmentId)) && props.file.host === "local";
  const pdf = isPdfPreviewFile(props.file.path);
  const resource = hostFileResource(props.file);
  const refreshRevision = props.refreshRevision ?? 0;
  const assetRevision = withRefreshRevision(props.workspaceMutationId, refreshRevision);
  // Each workspace mutation or manual refresh re-mints the URL: a file outside the workspace is
  // signed by its inode, which an atomic replace changes.
  const { assetUrl, reconnects } = useOpenAssetUrlState(
    props.environmentId,
    resource,
    assetRevision,
  );
  const refreshAssetUrl = useAssetUrlRefresh(props.environmentId, resource);
  // The file's revision, which covers the CSS and scripts a page loaded, lets an unchanged page
  // stay loaded through workspace changes. Refresh always reloads it
  const fileRevision = assetUrl._tag === "Success" ? assetUrl.fileRevision : undefined;
  const latestRevision =
    fileRevision === undefined ? assetRevision : withRefreshRevision(fileRevision, refreshRevision);
  // The HTML frame keeps the URL it loaded, so it moves only once a re-minted URL has arrived.
  const [frame, setFrame] = useState<HtmlPreviewFrame | null>(null);
  const [endingGrant, setEndingGrant] = useState<string | null>(null);
  const grantEnding = frame !== null && endingGrant === frame.url;
  if (
    !pdf &&
    assetUrl._tag === "Success" &&
    (frame === null ||
      (!assetUrl.waiting &&
        (frame.revision !== latestRevision ||
          frame.reconnects !== reconnects ||
          (grantEnding && frame.url !== assetUrl.url))))
  ) {
    const { url, expiresAt } = assetUrl;
    setFrame(() =>
      htmlPreviewFrame({ revision: latestRevision, url, reconnects, expiresAt }, Date.now()),
    );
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
      <FileSurfaceFailure
        message={messages(msg("This file is unavailable."))}
        onRetry={() => void refreshAssetUrl().catch(() => undefined)}
      />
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
  const documentId = `${props.environmentId}:${props.file.host}:${props.file.path}`;
  return (
    <BrowserDocumentFrame
      src={`${url}${revisionSuffix}`}
      documentKey={`${documentId}:${revision}${pdf ? "" : `:${frame?.renewAt}:${frame?.reconnects}`}`}
      documentId={documentId}
      reconnects={reconnects}
      title={props.title}
      pdf={pdf}
      isLocalFile={isLocalFile}
      threadRef={props.threadRef}
      pdfActions={
        props.hideSave ? null : (
          <WorkspaceFileSaveAction
            environmentId={props.environmentId}
            resource={resource}
            name={props.title}
          />
        )
      }
    />
  );
}

function WorkspaceFileSaveAction(props: {
  readonly environmentId: EnvironmentId;
  readonly resource: AssetResource;
  readonly name: string;
}) {
  const m = useMessages();
  const gt = useGT();
  const [saving, setSaving] = useState(false);
  const refreshAssetUrl = useAssetUrlRefresh(props.environmentId, props.resource);
  return (
    <FileSurfaceAction
      label={saving ? gt`Preparing file…` : gt`Save file`}
      disabled={saving}
      onPress={() => {
        setSaving(true);
        void (async () => {
          const url = await refreshAssetUrl();
          if (!url) throw new Error(gt`Reconnect to the environment and try again.`);
          const response = await fetch(url);
          if (!response.ok) throw new Error(gt`The file could not be loaded. Try again.`);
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
              title: gt`Could not save file`,
              description: thrownErrorMessage(cause, m) ?? gt`Please try again.`,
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
  const { assetUrl } = useOpenAssetUrlState(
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
  const { assetUrl } = useOpenAssetUrlState(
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
        message={gt`Unable to load audio.`}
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
  readonly sourceOnly: boolean;
  readonly name: string;
  readonly workspaceMutationId: string | null;
  readonly refreshRevision: number;
  readonly actionsTarget: HTMLElement | null | undefined;
  readonly hideSave: boolean;
}) {
  const gt = useGT();
  const resource = hostFileResource(props.file, !props.document);
  const { assetUrl } = useOpenAssetUrlState(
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
      origin={gt({ context: "label for a file opened from the workspace" })`File`}
      sourceOnly={props.sourceOnly}
      actionsTarget={props.actionsTarget}
      hideSave={props.hideSave}
    />
  );
}

/**
 * A document preview that stays mounted, at the size it had, while the panel shows another
 * file. Hidden, it keeps the revision it last showed, so it reloads only once it is read again.
 */
function KeptWorkspaceDocument(props: {
  readonly shown: boolean;
  readonly workspaceMutationId: string | null;
  readonly refreshRevision: number;
  readonly children: (revision: {
    readonly workspaceMutationId: string | null;
    readonly refreshRevision: number;
  }) => ReactNode;
}) {
  const live = {
    workspaceMutationId: props.workspaceMutationId,
    refreshRevision: props.refreshRevision,
  };
  const [latest, setLatest] = useState(live);
  if (
    props.shown &&
    (latest.workspaceMutationId !== live.workspaceMutationId ||
      latest.refreshRevision !== live.refreshRevision)
  ) {
    setLatest(live);
  }
  return (
    <div
      inert={!props.shown}
      className={
        props.shown
          ? "contents"
          : "pointer-events-none invisible absolute inset-0 flex flex-col overflow-hidden"
      }
    >
      {props.children(props.shown ? live : latest)}
    </div>
  );
}

/** Clamps to the file's last line; null while a file still loading has not reached the line. */
function resolveRevealLine(contents: string | undefined, line: number | null, complete = true) {
  if (line === null || contents === undefined) return null;
  // A loading file's trailing line break ends its last line; the next one has not arrived.
  const trim = complete ? 0 : contents.endsWith("\r\n") ? 2 : /[\r\n]$/.test(contents) ? 1 : 0;
  const end = contents.length - trim;
  let lineCount = 1;
  for (let index = 0; index < end && lineCount < line; index += 1) {
    const character = contents.charCodeAt(index);
    if (character === 10) {
      lineCount += 1;
    } else if (character === 13) {
      lineCount += 1;
      if (contents.charCodeAt(index + 1) === 10) index += 1;
    }
  }
  return lineCount >= line ? Math.max(1, line) : complete ? lineCount : null;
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
  /** Where the view settled on the revealed line, while it is still there. */
  revealedScrollTop: number | null;
}

const codeScrollPositions = createPositionMemory<{
  scrollTop: number;
  handledRequestId: number | null;
}>();

function useFileLineReveal(
  relativePath: string | null,
  positionKey: string | null,
  revealLine: number | null,
  revealRequestId: number,
): (scroller: "virtualizer" | "codeView", complete?: boolean) => FilePostRender {
  const [revealStatesByPath] = useState(() => new Map<string, FileRevealState>());

  return (scroller, complete) => (fileContainer, instance, phase) => {
    if (relativePath === null) return;

    const stateKey = positionKey ?? relativePath;
    const existingState = revealStatesByPath.get(stateKey);
    const saved = existingState ? undefined : codeScrollPositions.get(positionKey);
    const state: FileRevealState = existingState ?? {
      frameId: null,
      cancelGuard: null,
      handledRequestId: saved?.handledRequestId ?? null,
      latestRequestId: saved?.handledRequestId ?? null,
      scrollTop: saved?.scrollTop ?? 0,
      scrollContainer: null,
      restoreFrameId: null,
      revealedScrollTop: null,
    };
    if (!existingState) revealStatesByPath.set(stateKey, state);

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
      // A rebuilt view estimates its line heights again, so a saved offset no longer points at
      // the line. Starting the worker pool rebuilds the viewer right after its first render.
      if (state.revealedScrollTop !== null && state.revealedScrollTop === state.scrollTop) {
        state.handledRequestId = null;
      }
      codeScrollPositions.set(positionKey, {
        scrollTop: state.scrollTop,
        handledRequestId: state.handledRequestId,
      });
      state.revealedScrollTop = null;
      state.scrollContainer = null;
      return;
    }

    const contents = instance.file?.contents;
    const targetLine = resolveRevealLine(contents, revealLine, complete);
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
    if (targetLine === null && contents !== undefined && complete === false) return;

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
      const view = scrollContainer.ownerDocument.defaultView ?? window;
      const cancelGuard = () => {
        if (guardFrameId !== null) {
          cancelAnimationFrame(guardFrameId);
          guardFrameId = null;
        }
        scrollContainer.removeEventListener("wheel", cancelGuard);
        scrollContainer.removeEventListener("touchstart", cancelGuard);
        scrollContainer.removeEventListener("pointerdown", cancelGuard, true);
        view.removeEventListener("keydown", cancelGuard, true);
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
      view.addEventListener("keydown", cancelGuard, true);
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
        state.revealedScrollTop = scrollContainer.scrollTop;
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
        const line = resolveRevealLine(currentContents, revealLine, complete);
        if (line === null && currentContents !== undefined && complete === false) return;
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
        state.revealedScrollTop = scrollContainer.scrollTop;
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

function WorkspaceSourcePreview({
  file,
  text,
  ...props
}: Omit<ComponentProps<typeof SourceFilePreview>, "cacheKey"> & { file: FileRef }) {
  const cacheKey = projectFileCacheKey(file.host, file.path, text);
  return <SourceFilePreview {...props} text={text} cacheKey={cacheKey} />;
}

interface EditableFileSurfaceProps {
  environmentId: EnvironmentId;
  projectId?: ProjectId | undefined;
  file: FileRef;
  hostLabel: string | undefined;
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
  hostLabel,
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
  const diffThemeName = useDiffThemeName(resolvedTheme);
  const view = useOwnerWindow();
  const gt = useGT();
  const messages = useMessages();
  const addReviewComment = useComposerDraftStore((store) => store.addReviewComment);
  const removeReviewComment = useComposerDraftStore((store) => store.removeReviewComment);
  const reviewComments = useComposerDraftStore(
    (store) => store.getComposerDraft(composerDraftTarget)?.reviewComments ?? EMPTY_REVIEW_COMMENTS,
  );
  const promptCommentIds = new Set(reviewComments.map((comment) => comment.id));
  const [lineAnnotations, setLineAnnotations] = useState<FileCommentLineAnnotation[]>(() =>
    restoreFileCommentAnnotations(reviewComments, commentPath, contents),
  );
  const [selectionOverride, setSelectionOverride] = useState<FileSelectionOverride | null>(null);
  const selectedRange =
    selectionOverride?.revealRequestId === revealRequestId ? selectionOverride.range : null;
  const setSelectedRange = (range: SelectedLineRange | null) => {
    setSelectionOverride({ revealRequestId, range });
  };
  const surfaceRef = useRef<HTMLDivElement | null>(null);
  const toolbarElementRef = useRef<HTMLDivElement | null>(null);
  const [selectionDismissRevision, setSelectionDismissRevision] = useState(0);
  const [scrollContainer, setScrollContainer] = useState<HTMLElement | null>(null);
  const setSurfaceElement = (node: HTMLDivElement | null) => {
    surfaceRef.current = node;
    setScrollContainer(node?.querySelector<HTMLElement>(".file-preview-virtualizer") ?? null);
  };
  const selectionFrameRef = useRef<number | null>(null);
  const saveTarget = { environmentId, ref: fileRef, hostLabel };
  useFileSaveSession(saveTarget);
  // Retain file identity for echoed editor changes; only external changes replace the editor's draft.
  const [externalFile, setExternalFile] = useState(() =>
    editableFileContents(environmentId, fileRef, name, contents),
  );
  const [editedContents, setEditedContents] = useState<string | null>(null);
  if (contents !== (editedContents ?? externalFile.contents)) {
    setExternalFile(editableFileContents(environmentId, fileRef, name, contents));
    setEditedContents(null);
    // A reload from disk can remove the line a comment draft sits on; the draft would stay
    // hidden yet keep line selection and the comment button off for the whole file.
    const lastLine = Math.max(0, ...lineAnnotations.map((annotation) => annotation.lineNumber));
    const linesBefore = fileLineRange(editedContents ?? externalFile.contents, 1, lastLine);
    const linesAfter = fileLineRange(contents, 1, lastLine);
    // The next edit requotes a comment from its lines, so one whose lines the reload changed is
    // dropped. The composer is no guide here: it lacks the comment while a send is in flight.
    const isStale = (entry: FileCommentAnnotationEntry) => {
      if (entry.endLine > linesAfter.length) return true;
      if (entry.kind === "draft") return false;
      const start = entry.startLine - 1;
      return linesBefore
        .slice(start, entry.endLine)
        .some((line, index) => line !== linesAfter[start + index]);
    };
    if (lineAnnotations.some((annotation) => annotation.metadata.entries.some(isStale))) {
      setLineAnnotations(
        lineAnnotations.flatMap((annotation) => {
          const entries = annotation.metadata.entries.filter((entry) => !isStale(entry));
          return entries.length > 0 ? [{ ...annotation, metadata: { entries } }] : [];
        }),
      );
    }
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

  const editorBaseline = uniformLineEndings(externalFile.contents);
  const handleEditChange = ({
    file,
    editor,
    lineAnnotations: nextLineAnnotations,
  }: EditorChangeEvent<"file", FileCommentAnnotationGroup, undefined>) => {
    // The editor uses one line ending throughout. Undoing back to the loaded text must
    // restore the original line endings, including mixed ones.
    const atBaseline = file.contents === editorBaseline;
    if (editedContents === null && atBaseline) {
      // A reload is an undoable edit that would autosave the previous file over it.
      editor.getEditState()?.document?.clearHistory();
      return;
    }
    const nextContents = atBaseline ? externalFile.contents : file.contents;
    if (nextContents === getFileData(environmentId, fileRef)?.contents) return;
    setEditedContents(nextContents);
    changeFile(saveTarget, nextContents, editedContents ?? externalFile.contents);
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
            contents: nextContents,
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

  const currentContents = () =>
    editorRef.current?.getText() ?? editedContents ?? externalFile.contents;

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
          contents: currentContents(),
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

  const quoteAnnotationEntry = (entryId: string, text: string) => {
    if (text.trim().length > 0) {
      submitAnnotationEntry(entryId, text);
      return;
    }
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
          text: "",
          contents: currentContents(),
        }),
      );
    }
    setLineAnnotations((current) =>
      current.flatMap((annotation) => {
        const entries = annotation.metadata.entries.filter(
          (annotationEntry) => annotationEntry.id !== entryId,
        );
        return entries.length > 0 ? [{ ...annotation, metadata: { entries } }] : [];
      }),
    );
    if (entry) {
      dismissChatOverlaysIn(view);
    }
  };

  const beginComment = (range: SelectedLineRange) => {
    editorRef.current?.setSelections([]);
    editorRef.current?.blur();
    clearFileEditorNativeSelection(surfaceRef.current);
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
      isIgnoredTarget: (event) =>
        toolbarElementRef.current !== null &&
        event.composedPath().includes(toolbarElementRef.current),
      onDismiss: () => {
        setSelectedRange(null);
        if (
          toolbarElementRef.current !== null ||
          hasNonCollapsedEditorSelection(editorRef.current?.getViewState().selections)
        ) {
          setSelectionDismissRevision((value) => value + 1);
        }
      },
    });
  }, [hasOpenCommentForm, setSelectedRange]);
  const resolveEditorSelection = (): ResolvedFileSelection | null => {
    const editor = editorRef.current;
    if (!editor || !scrollContainer) return null;
    const selections = editor.getViewState().selections;
    if (!hasNonCollapsedEditorSelection(selections)) return null;
    const text = currentContents();
    const lineCount = countLineBreaks(text) + 1;
    const range = resolveEditorSelectedLineRange(selections, lineCount);
    if (!range) return null;
    const shadowRoot = scrollContainer.querySelector("diffs-container")?.shadowRoot;
    if (!shadowRoot) return null;
    const bounds = scrollContainer.getBoundingClientRect();
    const overlayRects = Array.from(
      shadowRoot.querySelectorAll<HTMLElement>("[data-selection-range]"),
    ).map((element) => element.getBoundingClientRect());
    const placement =
      resolveVisibleSelectionPlacement(bounds, overlayRects) ??
      resolveMountedLineSelectionPlacement(shadowRoot, bounds, range);
    return placement ? { range, placement } : null;
  };
  const quoteSelectedRange = ({ startLine, endLine }: FileLineSelectionRange) => {
    addReviewComment(
      composerDraftTarget,
      buildFileReviewComment({
        id: nextFileCommentId(),
        filePath: commentPath,
        startLine,
        endLine,
        text: "",
        contents: currentContents(),
      }),
    );
    editorRef.current?.setSelections([]);
    surfaceRef.current?.ownerDocument.defaultView?.getSelection()?.removeAllRanges();
  };
  const commentSelectedRange = ({ startLine, endLine }: FileLineSelectionRange) => {
    const range: SelectedLineRange = { start: startLine, end: endLine };
    setSelectedRange(range);
    beginComment(range);
  };
  const handleLineSelectionEnd = (range: SelectedLineRange | null) => {
    setSelectedRange(range);
    if (range) {
      beginComment(range);
    }
  };

  const noteLongLines = useLongLineNotes();
  const handlePostRender: FilePostRender = (fileContainer, instance, phase) => {
    noteLongLines(fileContainer);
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
      <div ref={setSurfaceElement} className="flex min-h-0 flex-1">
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
              theme: diffThemeName,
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
                      {...(entry.kind === "draft"
                        ? {
                            secondaryAction: {
                              label: gt({
                                context: "verb, quotes selected code into the prompt",
                              })`Quote`,
                              icon: <QuoteIcon className="size-3" aria-hidden="true" />,
                              allowEmpty: true,
                              onAction: (text: string) => quoteAnnotationEntry(entry.id, text),
                            },
                          }
                        : {})}
                    />
                  ))}
                </div>
              );
            }}
            className="min-h-full"
          />
        </Virtualizer>
        <FileSelectionToolbar
          container={scrollContainer}
          disabled={hasOpenCommentForm}
          resetKey={`${externalFile.cacheKey}:${selectionDismissRevision}`}
          watchKeyboard
          toolbarElementRef={toolbarElementRef}
          resolveSelection={resolveEditorSelection}
          onQuote={quoteSelectedRange}
          onComment={commentSelectedRange}
        />
      </div>
    </EditProvider>
  );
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
  const saveTarget = { environmentId, ref: file, hostLabel };
  useFileSaveSession(saveTarget);
  const math = useClientSettings((settings) => settings.mathRenderingEnabled);

  const onTaskListChange = readOnly
    ? undefined
    : ({ markerOffset, checked }: { readonly markerOffset: number; readonly checked: boolean }) => {
        const currentContents = getFileData(environmentId, file)?.contents ?? contents;
        const nextContents = setMarkdownTaskChecked(currentContents, markerOffset, checked);
        if (nextContents === currentContents) return;
        changeFile(saveTarget, nextContents, currentContents);
      };

  return (
    <ChunkedMarkdown
      text={contents}
      pieces={markdownPieces(contents, math)}
      cwd={markdownCwd(file, workspaceRoot)}
      relativePath={file.path}
      fileHost={markdownFileHost(file, hostLabel)}
      threadRef={threadRef}
      workspaceMutationId={workspaceMutationId}
      onTaskListChange={onTaskListChange}
    />
  );
}

/** Links in a local file resolve against the workspace, and in an SSH file beside it */
function markdownCwd(file: FileRef, workspaceRoot: string | null): string {
  return (file.host === "local" ? workspaceRoot : null) ?? parentFilePath(file.path) ?? file.path;
}

function markdownFileHost(file: FileRef, hostLabel: string | undefined) {
  return file.host === "local" ? undefined : { host: file.host, label: hostLabel };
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

export default function FilePreviewPanel(props: FilePreviewPanelProps) {
  const positionKey =
    props.attachment === undefined && props.file !== null
      ? previewPositionKey(
          props.environmentId,
          props.threadRef.threadId,
          props.file.host,
          props.workspaceRoot ?? "",
          props.file.path,
        )
      : null;
  return (
    <PreviewPositionKey value={positionKey}>
      <FilePreviewPanelContent {...props} />
    </PreviewPositionKey>
  );
}

function FilePreviewPanelContent({
  environmentId,
  workspaceRoot,
  projectId,
  file: requestedFile,
  isFolder: knownFolder,
  attachment,
  keptDocuments = [],
  onAttachFile,
  threadRef,
  dialog = false,
  composerDraftTarget,
  keybindings,
  availableEditors,
  openInShortcutEnabled,
  revealLine,
  revealRequestId,
  onSettleReveal,
  onOpenFile,
  onNavigate,
  onSearchInFolder,
  onOpenHostFolder,
  onReopenOnHost,
  onFolderIsFile,
  onLiveHost,
  folderTrail,
  selectedFilePending,
  workspaceMutationId: threadWorkspaceMutationId,
  settledRunId,
  hostLabel: tabHostLabel,
  hostMachineId: tabMachineId,
}: FilePreviewPanelProps) {
  const addReviewComment = useComposerDraftStore((store) => store.addReviewComment);
  const quoteReadOnlySelection = (filePath: string, selection: ReadOnlySourceQuoteSelection) => {
    addReviewComment(
      composerDraftTarget,
      buildFileReviewComment({
        id: nextFileCommentId(),
        filePath,
        startLine: selection.startLine,
        endLine: selection.endLine,
        text: "",
        contents: selection.contents,
      }),
    );
  };
  const gt = useGT();
  const sizeFormat = new Intl.NumberFormat(useFormattingLocale());
  const m = useMessages();
  const fileRef = attachment === undefined ? requestedFile : null;
  const isLocal = fileRef?.host === "local";
  const isSsh = fileRef !== null && !isLocal;
  const liveHost = useLiveFileHost(environmentId, fileRef?.host ?? null);
  const hostLabel = liveHost?.label ?? tabHostLabel;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- writes the live session's label and machine ID to the persisted tab, so an ended session is matched by what T3 saw rather than what a link claimed
  useEffect(() => {
    if (
      liveHost !== undefined &&
      (liveHost.label !== tabHostLabel || liveHost.machineId !== tabMachineId)
    ) {
      onLiveHost(liveHost);
    }
  }, [liveHost, tabHostLabel, tabMachineId, onLiveHost]);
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
  const canRevealInFileManager = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.shellRevealInFileManager === true,
  );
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
  const isAudioPath = path !== null && !isVideo && isWorkspaceAudioPreviewPath(path);
  const isAudio = isAudioPath && browserCanPlayAudio({ name: path });
  const isImage = path !== null && !isVideo && isWorkspaceImagePreviewPath(path);
  const isMedia = isImage || isVideo || isAudio;
  const isPdf = path !== null && isPdfPreviewFile(path);
  const isDocument =
    path !== null &&
    ((isAudioPath && !isAudio) ||
      binaryPreviewKind({ name: path }) !== null ||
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
          title: gt`Edits not moved`,
          description: gt`${{ file: fileRefLabel(moved, host.label) }} has unsaved edits of its own. Save or discard them first.`,
        }),
      );
      return;
    }
    onReopenOnHost(moved, host.label);
  };
  // A chat-linked folder reads as a file until its read settles, and a trail only implies a folder.
  const fileManagerAction = fileManagerActionForPath({
    isFolder: knownFolder || file.isNotFile,
    isSettled: file.data !== null || file.error !== null,
    canReveal: canRevealInFileManager,
  });
  // Everything preview-related keys off previewPath; a folder has no preview.
  const previewPath = isFolder ? null : displayPath;
  const [explorerOpen, setExplorerOpen] = useState(() => !dialog && initialExplorerOpen());
  const [selectedFiles, setSelectedFiles] = useState<readonly FileRef[]>([]);
  const [savingFiles, setSavingFiles] = useState<readonly FileRef[] | null>(null);
  const [documentActionsSlot, setDocumentActionsSlot] = useState<HTMLElement | null>(null);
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
    dialog ? RENDER_MARKDOWN_IN_DIALOG_STORAGE_KEY : RENDER_MARKDOWN_STORAGE_KEY,
    dialog,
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
  const markdownRenderable = isMarkdown && (file.data?.byteLength ?? 0) <= FULL_TEXT_MAX_BYTES;
  const renderMarkdown = markdownRenderable && renderMarkdownPreferred && revealHandled;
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
  // Document and binary file previews render their own actions, including the rendered toggle.
  const rendersDocumentPreview =
    !isMedia &&
    !renderBrowserFile &&
    (isDocument || (file.readError?.reason === "binary" && file.data === null));
  const canToggleRendered =
    previewPath !== null &&
    attachment === undefined &&
    renderedMode !== null &&
    // HTML keeps it: it swaps in the browser preview, which the document preview cannot.
    (isHtml || !rendersDocumentPreview) &&
    (!isMarkdown || markdownRenderable);
  const showsRawText =
    previewPath !== null &&
    !isMedia &&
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
    (file.error === null || file.draftRefusal !== null) &&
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
  const [copiedPath, setCopiedPath] = useState<string | null>(null);
  const { copyToClipboard, isCopied: hasCopied } = useCopyToClipboard<string>({
    target: namedClipboardTarget(previewPath ?? ""),
    onCopy: setCopiedPath,
    onError: (error) =>
      toastManager.add({
        type: "error",
        title: gt`Could not copy file`,
        description: thrownErrorMessage(error, m) ?? error.message,
      }),
  });
  const isCopied = hasCopied && copiedPath === previewPath;
  const contentFocusRef = useRef<HTMLDivElement>(null);
  const fileEditorRef = useRef<FileEditor | null>(null);
  const focusEditorFromContent = () => {
    const editor = fileEditorRef.current;
    const content = contentFocusRef.current;
    if (!editor || content === null || content.ownerDocument.activeElement !== content) return;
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
    requestWorkspaceFocus(
      { area: "panel", selector: "[data-file-content-focus]" },
      row?.ownerDocument,
    );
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
  // An SSH link can't say its path is a folder, so the dialog learns it from the read
  const dialogFolder = dialog && file.isNotFile ? path : null;
  const openFolderFromDialog = useEffectEvent((folder: string) => navigateTo(folder, true));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- folders open in the panel, and only the settled read tells this path is one
  useEffect(() => {
    if (dialogFolder !== null) openFolderFromDialog(dialogFolder);
  }, [dialogFolder]);
  // Opening the file this tab shows again would only reset its line reveal, so a double click
  // only keeps its preview tab
  const openFromExplorer = (file: FileRef, tabMode?: FileTabMode) => {
    if (!isFolder && fileRef !== null && file.host === fileRef.host && file.path === fileRef.path) {
      if (tabMode === "kept" && !dialog)
        useRightPanelStore.getState().keepFile(threadRef, fileSurfaceId(file));
      return;
    }
    onOpenFile(file, tabMode);
  };
  // A tab saved as a folder for a file only finds out by asking. A missing folder stays a folder
  const retryMissingFolder = () => {
    if (!fileRef) return;
    void statPaths(environmentId, fileRef.host, [fileRef.path]).then((result) => {
      if (result._tag === "Success" && result.value.kinds[0] === "file") onFolderIsFile();
    });
  };
  const explorerParent = explorerRoot === null ? null : parentFilePath(explorerRoot.path);
  const downloadFile = useFileDownload(environmentId);
  // PDFs, large text, and binary or document files render their own Save button.
  const rendersOwnSave = isPdf || showsLargeText || rendersDocumentPreview;
  const count = selectedFiles.length;
  const savesSelection = downloadFile !== null && count > (previewPath === null ? 0 : 1);
  const handleSave = savesSelection
    ? () => downloadFile(selectedFiles)
    : downloadFile && previewPath !== null && fileRef !== null && !rendersOwnSave
      ? () => downloadFile(fileRef)
      : null;
  const positionKey = useContext(PreviewPositionKey);
  const fileLineReveal = useFileLineReveal(path, positionKey, revealLine, revealRequestId);
  const fileQuery = fileRef === null ? null : fileQueryAtom(environmentId, fileRef);
  // Mounting the file read under the workspace mutation id refetches it after each mutation.
  useAtomMount(
    canReadFiles &&
      fileQuery !== null &&
      // A tab known to be a folder never reads; media and documents load through their assets.
      // A link that read as a folder still re-reads, to see it become a file.
      !knownFolder &&
      (isFolder || (!isMedia && !isPdf && !isDocument)) &&
      // Refresh re-reads an SSH file only through this revision, which its own saves never move
      (isSsh || !selectedFilePending)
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

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the breadcrumb DOM so the deepest and current crumbs are in view after commit and when it narrows
  useEffect(() => {
    const breadcrumbs = breadcrumbRef.current;
    if (!breadcrumbs) return;
    const current = () =>
      breadcrumbs.querySelector<HTMLElement>("[data-current-file-crumb='true']");
    const crumbs = breadcrumbs.querySelectorAll<HTMLElement>("[data-file-crumb]");
    // Show the deepest crumb when it fits, but never at the cost of the current one.
    crumbs[crumbs.length - 1]?.scrollIntoView({ block: "nearest", inline: "end" });
    current()?.scrollIntoView({ block: "nearest", inline: "nearest" });
    // Toolbar actions that appear once the file loads narrow the breadcrumbs; only a shrink
    // that clips a current crumb the user could see scrolls, so widening keeps their place.
    let width = breadcrumbs.getBoundingClientRect().width;
    return observeResize(breadcrumbs, () => {
      const bounds = breadcrumbs.getBoundingClientRect();
      const element = current();
      const crumb = element?.getBoundingClientRect();
      if (
        crumb &&
        bounds.width < width &&
        crumb.left >= bounds.left - 1 &&
        crumb.right <= bounds.left + width + 1 &&
        crumb.right > bounds.right + 1
      ) {
        element?.scrollIntoView({ block: "nearest", inline: "nearest" });
      }
      width = bounds.width;
    });
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- A new path or trail re-renders the crumbs, and read access mounts them, so the current one scrolls back into view.
  }, [path, breadcrumbTrail, canReadFiles]);

  const toggleExplorer = () => {
    setExplorerOpen((current) => {
      const next = !current;
      if (dialog) return next;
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
          title: gt`Unable to open file in browser`,
          description: thrownErrorMessage(error, m) ?? gt`An error occurred.`,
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
        {fileAccess.error ?? gt`This connection cannot read host files.`}
      </div>
    );
  }

  const showsHeader = fileRef !== null && breadcrumbTrail !== null;
  const showsKeptDocument =
    !isFolder &&
    fileRef !== null &&
    keptDocuments.some((document) => fileRefEquals(document, fileRef));
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-background">
      {showsHeader ? (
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
              openFavoriteEditorShortcutLabel={shortcutLabelForCommand(
                keybindings,
                "editor.openFavorite",
              )}
              availableEditors={availableEditors}
              enableShortcut={openInShortcutEnabled}
              openInCwd={fileRef.path}
              openInCwdIsFile={file.isFile}
              compact
              fileManagerAction={fileManagerAction}
            />
          ) : null}
          {showsRawText ? (
            <FileSurfaceAction
              label={wordWrap ? gt`Disable word wrap` : gt`Enable word wrap`}
              pressed={wordWrap}
              onPress={() => setWordWrapOverride(!wordWrap)}
            >
              <WrapTextIcon className="size-3.5" />
            </FileSurfaceAction>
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
                // The local flag resets on remount; settle the stored reveal so the choice sticks.
                if (pressed && fileRef !== null) {
                  if (onSettleReveal) {
                    onSettleReveal(fileRef, revealRequestId);
                  } else if (!dialog) {
                    useRightPanelStore
                      .getState()
                      .settleFileReveal(threadRef, fileSurfaceId(fileRef), revealRequestId);
                  }
                }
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
          {copyableContents !== null && previewPath !== null ? (
            <FileSurfaceAction
              label={isCopied ? gt`Copied` : gt`Copy contents`}
              onPress={() => copyToClipboard(copyableContents, previewPath)}
            >
              {isCopied ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
            </FileSurfaceAction>
          ) : null}
          {showsLargeText && fileRef ? (
            <LargeFileActions
              environmentId={environmentId}
              file={fileRef}
              name={previewPath}
              copyContents={copyLargeText}
              hideSave={savesSelection}
            />
          ) : null}
          {canOpenInBrowser ? (
            <FileSurfaceAction
              label={gt`Open file in preview browser`}
              onPress={handleOpenInBrowser}
            >
              <Globe2 className="size-3.5" />
            </FileSurfaceAction>
          ) : null}
          {handleSave ? (
            <FileSurfaceAction
              label={
                savesSelection
                  ? gt`${plural({ count }, { one: part`Save ${{ count }} file`, other: part`Save ${{ count }} files` })}`
                  : gt`Save file`
              }
              disabled={savesSelection && savingFiles === selectedFiles}
              focusableWhenDisabled
              onPress={() => {
                setSavingFiles(selectedFiles);
                void handleSave().finally(() =>
                  setSavingFiles((files) => (files === selectedFiles ? null : files)),
                );
              }}
            >
              <DownloadIcon className="size-3.5" />
            </FileSurfaceAction>
          ) : null}
          {/* Document previews render their actions here instead of a second header row. */}
          <div ref={setDocumentActionsSlot} className="contents" />
          {previewPath !== null ? (
            <FileSurfaceAction
              label={explorerOpen ? gt`Hide file explorer` : gt`Show file explorer`}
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
            ? gt`Read-only: you can't save this file.`
            : gt`Read-only: saving outside a project needs terminal access on this connection.`}
        </div>
      ) : null}
      {hostEnded && !hostEndedPane ? (
        <FileHostEnded
          environmentId={environmentId}
          file={fileRef}
          label={hostLabel}
          machineId={tabMachineId}
          layout="strip"
          onReopen={reopenOnHost}
        />
      ) : null}
      {fileRef !== null && !isFolder ? (
        <FileSaveStatus
          target={{ environmentId, ref: fileRef, hostLabel }}
          draftRefusal={file.draftRefusal}
        />
      ) : null}
      {previewPath &&
      attachment === undefined &&
      !isMedia &&
      !renderBrowserFile &&
      file.data?.truncated &&
      renderMermaid ? (
        <div className="shrink-0 border-b border-warning/20 bg-warning-surface px-3 py-1.5 text-2xs text-warning-foreground">
          {gt`${plural(
            { count: file.data.byteLength },
            {
              one: part`Preview limited to the first 1 MB of a ${{ formatted: sizeFormat.format(file.data.byteLength) }} byte file.`,
              other: part`Preview limited to the first 1 MB of a ${{ formatted: sizeFormat.format(file.data.byteLength) }} byte file.`,
            },
          )}`}
        </div>
      ) : null}
      <div
        className={cn(
          "flex min-h-0 flex-1 overflow-hidden",
          keptDocuments.length > 0 && "relative",
        )}
      >
        <div
          className={cn(
            "min-w-0 flex-1 flex-col overflow-hidden",
            previewPath || attachment
              ? "flex"
              : keptDocuments.length > 0
                ? // Kept documents need a laid-out box while the explorer has the panel.
                  "pointer-events-none invisible absolute inset-0 flex"
                : "hidden",
            keptDocuments.length > 0 && previewPath && "relative",
          )}
        >
          {keptDocuments.map((document) => {
            const shown = !isFolder && fileRef !== null && fileRefEquals(document, fileRef);
            return (
              <KeptWorkspaceDocument
                key={fileSurfaceId(document)}
                shown={shown}
                workspaceMutationId={workspaceMutationId}
                refreshRevision={fileRefreshRevision}
              >
                {(revision) => (
                  <WorkspaceDocumentPreview
                    key={`${environmentId}:${threadRef.threadId}:${fileSurfaceId(document)}`}
                    environmentId={environmentId}
                    document
                    sourceOnly={false}
                    file={document}
                    name={fileBasename(document.path)}
                    workspaceMutationId={revision.workspaceMutationId}
                    refreshRevision={revision.refreshRevision}
                    // Only the shown document draws its actions in the panel's header.
                    actionsTarget={showsHeader ? (shown ? documentActionsSlot : null) : undefined}
                    hideSave={savesSelection}
                  />
                )}
              </KeptWorkspaceDocument>
            );
          })}
          {mayOpenEditor ? (
            // Panel focus lands here and passes to the editor once it attaches. sr-only keeps the
            // 1px box workspace focus needs, and clips it so clicks in the file never reach it.
            // The hand-off waits a microtask: workspace focus checks that focus stayed here.
            <div
              ref={contentFocusRef}
              tabIndex={-1}
              data-workspace-focus-default
              data-file-content-focus
              aria-label={gt`File contents`}
              className="sr-only"
              onFocus={() => queueMicrotask(focusEditorFromContent)}
            />
          ) : null}
          {showsKeptDocument ? null : attachment ? (
            <AttachmentFilePreview
              key={`${environmentId}:${attachment.id}`}
              name={attachment.name}
              mimeType={attachment.mimeType}
              sizeBytes={attachment.sizeBytes}
              asset={{ environmentId, attachmentId: attachment.id }}
              htmlRender={attachment.htmlRender === true}
              onAttachFile={onAttachFile}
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
              workspaceMutationId={withRefreshRevision(workspaceMutationId, fileRefreshRevision)}
            />
          ) : isAudio ? (
            <WorkspaceAudioPreview
              key={`${environmentId}:${fileRef.host}:${fileRef.path}`}
              environmentId={environmentId}
              file={fileRef}
              name={previewPath}
              workspaceMutationId={withRefreshRevision(workspaceMutationId, fileRefreshRevision)}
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
              refreshRevision={fileRefreshRevision}
            />
          ) : renderBrowserFile ? (
            <WorkspaceBrowserPreview
              key={`${fileRef.host}:${fileRef.path}`}
              environmentId={environmentId}
              file={fileRef}
              threadRef={threadRef}
              title={previewPath}
              workspaceMutationId={workspaceMutationId}
              refreshRevision={fileRefreshRevision}
              hideSave={savesSelection}
            />
          ) : showsLargeText ? (
            <WorkspaceLargeTextPreview
              key={`${threadRef.threadId}:${fileRef.host}:${fileRef.path}:${renderTable}:${renderMarkdown}:${fileRefreshRevision}`}
              environmentId={environmentId}
              file={fileRef}
              threadRef={threadRef}
              name={previewPath}
              delimiter={renderTable ? tableDelimiter : null}
              markdownCwd={renderMarkdown ? markdownCwd(fileRef, workspaceRoot) : null}
              fileHost={markdownFileHost(fileRef, hostLabel)}
              copyContents={copyLargeText}
              preview={file.data?.contents ?? ""}
              sizeBytes={file.data?.byteLength ?? 0}
              onPostRender={(complete) => fileLineReveal("codeView", complete)}
              workspaceMutationId={workspaceMutationId}
              refreshRevision={fileRefreshRevision}
              revealLine={revealLine}
              revealRequestId={revealRequestId}
              wordWrap={wordWrap}
              onQuoteSelection={(selection) =>
                quoteReadOnlySelection(
                  fileReferencePath(fileRef, hostLabel, workspaceRoot),
                  selection,
                )
              }
            />
          ) : rendersDocumentPreview ? (
            <WorkspaceDocumentPreview
              key={`${environmentId}:${threadRef.threadId}:${fileRef.host}:${fileRef.path}`}
              environmentId={environmentId}
              document={isDocument}
              // The panel's toggle already chose source over its own browser preview.
              sourceOnly={isHtml}
              file={fileRef}
              name={fileBasename(fileRef.path)}
              workspaceMutationId={workspaceMutationId}
              refreshRevision={fileRefreshRevision}
              actionsTarget={showsHeader ? documentActionsSlot : undefined}
              hideSave={savesSelection}
            />
          ) : hostEndedPane ? (
            <FileHostEnded
              environmentId={environmentId}
              file={fileRef}
              label={hostLabel}
              machineId={tabMachineId}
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
              // A refresh re-mints embedded images too; their cached URLs keep the old bytes.
              workspaceMutationId={withRefreshRevision(workspaceMutationId, fileRefreshRevision)}
              readOnly={file.data.truncated || !canSave}
            />
          ) : tableDelimiter && renderTable ? (
            <DelimitedTablePreview
              key={`${threadRef.threadId}:${fileRef.host}:${fileRef.path}`}
              name={previewPath}
              text={file.data.contents}
              truncated={file.data.truncated}
              delimiter={tableDelimiter}
            />
          ) : file.data.truncated || !canSave ? (
            <WorkspaceSourcePreview
              key={`${threadRef.threadId}:${fileRef.host}:${fileRef.path}`}
              file={fileRef}
              name={previewPath}
              text={file.data.contents}
              onPostRender={fileLineReveal("codeView")}
              wordWrap={wordWrap}
              onQuoteSelection={(selection) =>
                quoteReadOnlySelection(
                  fileReferencePath(fileRef, hostLabel, workspaceRoot),
                  selection,
                )
              }
            />
          ) : (
            <DiffWorkerPoolProvider>
              <EditableFileSurface
                key={`${threadRef.threadId}:${fileRef.host}:${fileRef.path}:${resolvedTheme}`}
                environmentId={environmentId}
                projectId={projectId}
                file={fileRef}
                hostLabel={hostLabel}
                name={previewPath}
                commentPath={fileReferencePath(fileRef, hostLabel, workspaceRoot)}
                composerDraftTarget={composerDraftTarget}
                contents={file.data.contents}
                resolvedTheme={resolvedTheme}
                revealRequestId={revealRequestId}
                wordWrap={wordWrap}
                onPostRender={fileLineReveal("virtualizer")}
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
                onOpenFilePreview={(file) => {
                  setRenderMarkdownPreferred(true);
                  openFromExplorer(file);
                }}
                {...(explorerParent === null
                  ? {}
                  : { onNavigateUp: () => navigateTo(explorerParent, true) })}
                onSearchInFolder={onSearchInFolder}
                onSelectedFilesChange={setSelectedFiles}
                answersPanelFind={!previewPath}
                workspaceMutationId={insideWorkspace || isFolder || isSsh ? readRevision : null}
                hostLabel={hostLabel}
                hostMachineId={tabMachineId}
                {...(isFolder ? { onReopenOnHost: reopenOnHost } : {})}
                {...(knownFolder ? { onRetryMissingRoot: retryMissingFolder } : {})}
                {...(previewPath
                  ? {
                      onRefreshSelectedFile: () => {
                        if (!isDocument && !isPdf && !isMedia) file.refresh();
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

/** Copy and save for a file past the 1 MB preview, which the panel holds only in its viewer. */
function LargeFileActions(props: {
  environmentId: EnvironmentId;
  file: FileRef;
  name: string;
  copyContents: RefObject<(() => Promise<string>) | null>;
  hideSave: boolean;
}) {
  const m = useMessages();
  const gt = useGT();
  const [copiedPath, setCopiedPath] = useState<string | null>(null);
  const { copyToClipboard, isCopied: hasCopied } = useCopyToClipboard<string>({
    target: namedClipboardTarget(props.name),
    onCopy: setCopiedPath,
    onError: (error) =>
      toastManager.add({
        type: "error",
        title: gt`Could not copy file`,
        description: thrownErrorMessage(error, m) ?? error.message,
      }),
  });
  const isCopied = hasCopied && copiedPath === props.file.path;
  const showError = (cause: unknown) => {
    toastManager.add({
      type: "error",
      title: gt`Could not read file`,
      description: thrownErrorMessage(cause, m) ?? gt`Try again.`,
    });
  };
  return (
    <>
      <FileSurfaceAction
        label={isCopied ? gt`Copied` : gt`Copy contents`}
        onPress={() => {
          const copy = props.copyContents.current;
          if (!copy) return;
          const path = props.file.path;
          void copy()
            .then((text) => copyToClipboard(text, path))
            .catch(showError);
        }}
      >
        {isCopied ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
      </FileSurfaceAction>
      {props.hideSave ? null : (
        <WorkspaceFileSaveAction
          environmentId={props.environmentId}
          resource={hostFileResource(props.file, true)}
          name={props.name}
        />
      )}
    </>
  );
}

export function WorkspaceLargeTextPreview(props: {
  environmentId: EnvironmentId;
  file: FileRef;
  threadRef: ScopedThreadRef;
  name: string;
  delimiter: "," | "\t" | null;
  /** Renders the file as Markdown resolving links against this workspace; null shows source. */
  markdownCwd: string | null;
  fileHost?: ComponentProps<typeof LargeFilePreview>["fileHost"];
  copyContents: RefObject<(() => Promise<string>) | null>;
  /** The first megabyte already read, shown until the whole file arrives. */
  preview: string;
  sizeBytes: number;
  onPostRender?: ComponentProps<typeof LargeFilePreview>["onPostRender"];
  workspaceMutationId: string | null;
  refreshRevision?: number;
  revealLine: number | null;
  revealRequestId: number;
  wordWrap: boolean;
  onQuoteSelection?: (selection: ReadOnlySourceQuoteSelection) => void;
}) {
  const m = useMessages();
  const isLocalFile =
    useAtomValue(clientHostEnvironmentAtom(props.environmentId)) && props.file.host === "local";
  const resource = hostFileResource(props.file, true);
  const gt = useGT();
  const [revision, setRevision] = useState(0);
  const showError = (cause: unknown) => {
    toastManager.add({
      type: "error",
      title: gt`Could not read file`,
      description: thrownErrorMessage(cause, m) ?? gt`Try again.`,
    });
  };
  // Each workspace mutation or manual refresh re-mints the file's URL and its embedded images' URLs.
  const assetRevision = withRefreshRevision(props.workspaceMutationId, props.refreshRevision ?? 0);
  const { assetUrl, reconnects } = useOpenAssetUrlState(
    props.environmentId,
    resource,
    assetRevision,
  );
  const refreshAssetUrl = useAssetUrlRefresh(props.environmentId, resource);
  const contentRevision = JSON.stringify([
    props.environmentId,
    resource,
    assetUrl._tag === "Success" ? (assetUrl.fileRevision ?? props.workspaceMutationId) : null,
    revision,
    props.refreshRevision ?? 0,
  ]);
  const [loaded, setLoaded] = useState<{
    revision: string;
    url: string;
    reconnects: number;
  } | null>(null);
  const [finishedUrl, setFinishedUrl] = useState<string | null>(null);
  if (
    assetUrl._tag === "Success" &&
    !assetUrl.waiting &&
    (loaded?.revision !== contentRevision ||
      (loaded.reconnects !== reconnects && loaded.url !== finishedUrl))
  ) {
    setLoaded({ revision: contentRevision, url: assetUrl.url, reconnects });
  }
  if (assetUrl._tag === "Failure")
    return (
      <FileSurfaceFailure
        message={gt`Unable to load file preview.`}
        onRetry={() => {
          setRevision((value) => value + 1);
          void refreshAssetUrl().catch(showError);
        }}
      />
    );
  if (assetUrl._tag !== "Success" || loaded === null) return <FileSurfaceLoading />;
  // An unchanged file keeps its URL through a reconnect, so the count is what loads it again.
  const src = `${loaded.url}${loaded.url.includes("?") ? "&" : "?"}revision=${encodeURIComponent(`${loaded.revision}:${loaded.reconnects}`)}`;
  const retry = () => {
    void refreshAssetUrl()
      .then(() => setRevision((value) => value + 1))
      .catch(showError);
  };
  return (
    <LargeFilePreview
      key={`${src}:${revision}`}
      src={src}
      onLoad={() => setFinishedUrl(loaded.url)}
      name={props.name}
      preview={props.preview}
      sizeBytes={props.sizeBytes}
      delimiter={props.delimiter}
      markdownCwd={props.markdownCwd}
      fileHost={props.fileHost}
      threadRef={props.threadRef}
      isLocalFile={isLocalFile}
      workspaceMutationId={assetRevision}
      copyContents={props.copyContents}
      onRetry={retry}
      onPostRender={props.onPostRender}
      revealLine={props.revealLine}
      revealRequestId={props.revealRequestId}
      wordWrap={props.wordWrap}
      {...(props.onQuoteSelection ? { onQuoteSelection: props.onQuoteSelection } : {})}
    />
  );
}
