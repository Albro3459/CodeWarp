import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { threadContextRecord } from "@t3tools/shared/composerContextReferences";
import { EnvironmentId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts";
import { Profiler } from "react";
import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";
import { formatAssistantCitationForComposer } from "../../composer-logic";
import { DraftId, EMPTY_THREAD_DRAFT, useComposerDraftStore } from "../../composerDraftStore";
import { useWarpDraftList } from "../warp/warpDrafts";
import { SidebarDraftBlock, useSidebarDrafts } from "./SidebarDraftBlock";

const NO_TERMINAL_LABELS: ReadonlyMap<string, string> = new Map();

function DraftBlock(props: {
  routeDraftId?: string | null;
  terminalLabels?: ReadonlyMap<string, string>;
}) {
  const routeDraftId = props.routeDraftId ?? null;
  const terminalLabels = props.terminalLabels ?? NO_TERMINAL_LABELS;
  const { draftIds, routeDraftComposer } = useSidebarDrafts(null, routeDraftId, terminalLabels);
  return (
    <SidebarDraftBlock
      draftIds={draftIds}
      routeDraftComposer={routeDraftComposer}
      terminalLabels={terminalLabels}
      jumpLabelByDraftId={null}
      projectByKey={new Map()}
      projectDisplayNameByKey={new Map()}
      routeDraftId={routeDraftId}
      onNavigateToDraft={vi.fn()}
      onDraftContextMenu={vi.fn()}
    />
  );
}

it("keeps draft previews current through edits, promotion and removal", async () => {
  const initial = useComposerDraftStore.getState();
  using _store = {
    [Symbol.dispose]: () => useComposerDraftStore.setState(initial, true),
  };
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
  });
  const environmentId = EnvironmentId.make("draft-preview-environment");
  const projectRef = scopeProjectRef(environmentId, ProjectId.make("draft-preview-project"));
  const draftId = DraftId.make("draft-preview");
  const threadId = ThreadId.make("draft-preview-thread");
  const onRender = vi.fn();
  await using screen = await render(
    <Profiler id="draft-block" onRender={onRender}>
      <ul>
        <DraftBlock />
      </ul>
    </Profiler>,
  );
  const row = screen.getByTestId("sidebar-draft-row");
  await expect.element(row).not.toBeInTheDocument();

  await act(() => {
    initial.setProjectDraftThreadId(projectRef, draftId, { threadId });
    initial.setPrompt(draftId, "First draft preview");
  });
  await expect.element(row).toHaveAccessibleName("First draft preview, Unsent draft");

  const rendersBeforeOtherComposer = onRender.mock.calls.length;
  await act(() =>
    initial.setPrompt(scopeThreadRef(environmentId, ThreadId.make("other")), "Other composer"),
  );
  expect(onRender).toHaveBeenCalledTimes(rendersBeforeOtherComposer);
  await act(() => initial.setPrompt(draftId, "Updated draft preview"));
  await expect.element(row).toHaveAccessibleName("Updated draft preview, Unsent draft");

  const quote = "Cache the parsed config per worktree.";
  const citation = formatAssistantCitationForComposer({
    version: 1,
    environmentId,
    threadId: ThreadId.make("source-thread"),
    messageId: MessageId.make("source-message"),
    text: quote,
    start: 0,
    end: quote.length,
    prefix: "",
    suffix: "",
  });
  await act(() => initial.setPrompt(draftId, `${citation}Why per worktree?`));
  await expect.element(row).toHaveAccessibleName(`${quote} Why per worktree?, Unsent draft`);

  await act(() => initial.markDraftThreadPromoting(draftId));
  await expect.element(row).not.toBeInTheDocument();
  await act(() => initial.clearDraftThread(draftId));

  const nextDraftId = DraftId.make("next-draft-preview");
  await act(() => {
    initial.setProjectDraftThreadId(projectRef, nextDraftId, { threadId: ThreadId.make("next") });
    initial.setPrompt(nextDraftId, "Next draft preview");
  });
  await expect.element(row).toHaveAccessibleName("Next draft preview, Unsent draft");
  await act(() => initial.clearDraftThread(nextDraftId));
  await expect.element(row).not.toBeInTheDocument();
});

it("lists empty drafts by terminal label while their terminal exists, active or not", async () => {
  const initial = useComposerDraftStore.getState();
  using _store = {
    [Symbol.dispose]: () => useComposerDraftStore.setState(initial, true),
  };
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
  });
  const environmentId = EnvironmentId.make("draft-terminal-environment");
  const terminalDraftId = DraftId.make("draft-with-terminal");
  initial.setProjectDraftThreadId(
    scopeProjectRef(environmentId, ProjectId.make("terminal-project")),
    terminalDraftId,
    { threadId: ThreadId.make("terminal-thread") },
  );
  initial.setProjectDraftThreadId(
    scopeProjectRef(environmentId, ProjectId.make("idle-project")),
    DraftId.make("draft-without-terminal"),
    { threadId: ThreadId.make("idle-thread") },
  );

  const terminalLabels = new Map([[`${environmentId}:terminal-thread`, "dev"]]);
  const block = (routeDraftId: string | null) => (
    <ul>
      <DraftBlock routeDraftId={routeDraftId} terminalLabels={terminalLabels} />
    </ul>
  );
  await using screen = await render(block(terminalDraftId));
  const rows = screen.getByTestId("sidebar-draft-row");
  await expect.element(rows).toHaveAccessibleName("dev, Unsent draft");
  expect(rows.elements()).toHaveLength(1);

  await screen.rerender(block(null));
  await expect.element(rows).toHaveAccessibleName("dev, Unsent draft");
  expect(rows.elements()).toHaveLength(1);
});

it("lists an empty draft with Warp shells on this page", async () => {
  const initial = useComposerDraftStore.getState();
  using _store = {
    [Symbol.dispose]: () => useComposerDraftStore.setState(initial, true),
  };
  using _warp = {
    [Symbol.dispose]: () => useWarpDraftList.setState({ threadIds: new Set() }),
  };
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
  });
  const environmentId = EnvironmentId.make("warp-draft-environment");
  const projectRef = scopeProjectRef(environmentId, ProjectId.make("warp-draft-project"));
  const threadId = ThreadId.make("warp-draft-thread");
  useWarpDraftList.setState({ threadIds: new Set([threadId]) });
  initial.setProjectDraftThreadId(projectRef, DraftId.make("warp-draft"), { threadId });
  initial.setProjectDraftThreadId(projectRef, DraftId.make("warp-next-draft"), {
    threadId: ThreadId.make("warp-next-draft-thread"),
  });
  await using screen = await render(
    <ul>
      <DraftBlock />
    </ul>,
  );
  const row = screen.getByTestId("sidebar-draft-row");
  await expect.element(row).toHaveAccessibleName("Empty draft, Unsent draft");

  // Contexts count as attachments, so a draft holding only one doesn't read as empty
  const context = threadContextRecord(
    scopeThreadRef(environmentId, ThreadId.make("warp-context-thread")),
    "Context",
  );
  await act(() =>
    useComposerDraftStore.setState((state) => ({
      draftsByThreadKey: {
        ...state.draftsByThreadKey,
        "warp-draft": { ...EMPTY_THREAD_DRAFT, threadContexts: [context] },
      },
    })),
  );
  await expect.element(row).toHaveAccessibleName("1 attachment, Unsent draft");

  await act(() =>
    useComposerDraftStore.setState((state) => ({
      draftsByThreadKey: { ...state.draftsByThreadKey, "warp-draft": EMPTY_THREAD_DRAFT },
    })),
  );
  await act(() => useWarpDraftList.setState({ threadIds: new Set() }));
  await expect.element(row).not.toBeInTheDocument();
});

it("gives the open draft a row once Warp shows it", async () => {
  const initial = useComposerDraftStore.getState();
  using _store = {
    [Symbol.dispose]: () => useComposerDraftStore.setState(initial, true),
  };
  using _warp = {
    [Symbol.dispose]: () => useWarpDraftList.setState({ threadIds: new Set() }),
  };
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
  });
  const projectRef = scopeProjectRef(
    EnvironmentId.make("open-draft-environment"),
    ProjectId.make("open-draft-project"),
  );
  const threadId = ThreadId.make("open-draft-thread");
  initial.setProjectDraftThreadId(projectRef, DraftId.make("open-draft"), { threadId });
  await using screen = await render(
    <ul>
      <DraftBlock routeDraftId="open-draft" />
    </ul>,
  );
  const row = screen.getByTestId("sidebar-draft-row");
  await expect.element(row).not.toBeInTheDocument();

  await act(() => useWarpDraftList.setState({ threadIds: new Set([threadId]) }));
  await expect.element(row).toHaveAccessibleName("Empty draft, Unsent draft");
  await expect.element(row).toHaveAttribute("aria-current", "page");
});
