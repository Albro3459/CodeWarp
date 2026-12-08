import { createMemoryHistory } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { type FileRef, WS_METHODS } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily; importing it here keeps its first transform out of the timeout.
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import {
  isPreviewFileSurface,
  selectThreadRightPanelState,
  useRightPanelStore,
} from "~/rightPanelStore";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  answerRpc,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { render } from "../../test/render";

// The socket is the only fake layer.
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});
vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

it("keeps a preview tab typed in when another file is previewed", async () => {
  // Wide enough for the docked right panel, as on a desktop window.
  await page.viewport(1600, 1000);
  const thread = threadWithHistory("thread-preview-edit", 1);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  // Writes stay unanswered, so the typed edit stays unsaved.
  using _read = answerRpc(WS_METHODS.filesRead, () =>
    Effect.succeed({
      contents: "first file\n",
      version: "v1",
      byteLength: 11,
      truncated: false,
      writable: true,
    }),
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  const first: FileRef = { host: "local", path: "/workspace/render/first.txt" };
  const second: FileRef = { host: "local", path: "/workspace/render/second.txt" };
  useRightPanelStore.getState().openFileRef(threadRef, first, { tabMode: "preview" });
  const editor = () =>
    [...document.querySelectorAll("*")]
      .map((element) => element.shadowRoot?.querySelector<HTMLElement>("[data-content]"))
      .find((content) => content != null);
  await expect.element(page.getByText("first file")).toBeVisible();
  expect(editor()?.textContent).toContain("first file");
  await userEvent.click(editor()!);
  await userEvent.keyboard("x");
  const surfaces = () =>
    selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, threadRef).surfaces;
  // The edit keeps the tab once its save is pending.
  await vi.waitFor(() => expect(surfaces().some(isPreviewFileSurface)).toBe(false));

  useRightPanelStore.getState().openFileRef(threadRef, second, { tabMode: "preview" });

  expect(
    surfaces().flatMap((surface) => (surface.kind === "file" ? [surface.ref?.path] : [])),
  ).toEqual([first.path, second.path]);
});
