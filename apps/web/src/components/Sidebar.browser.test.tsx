import appCss from "../index.css?inline";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import * as ThreadUndo from "@t3tools/client-runtime/state/thread-undo";
import * as shelfHooks from "../state/olderSettledShelf";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  IssueTrackerKind,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { resolveSidebarRowLayout } from "./sidebar/sidebarRowLayout";
import { compileResolvedKeybindingsConfig, isMacPlatform } from "@t3tools/shared/keybindings";
import { AsyncResult } from "effect/reactivity";
import { derivePhysicalProjectKey } from "@t3tools/client-runtime/state/project-grouping";
import * as Schema from "effect/Schema";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { useState } from "react";

import { act, fakeTimers, render, stubGlobal } from "../../test/render";
import { openCommandPalette } from "../commandPaletteBus";
import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import { makeThreadFixture } from "../test-fixtures";
import { useHandleNewThread } from "../hooks/useHandleNewThread";
import {
  removeLocalStorageItem,
  setLocalStorageItem,
  writeLocalStorageValue,
} from "../hooks/useLocalStorage";
import { useNowMinute } from "../hooks/useNowMinute";
import { __setClientSettingsForTests, getClientSettings } from "../hooks/useSettings";
import { useThreadActions } from "../hooks/useThreadActions";
import { useThreadRouteTarget } from "../hooks/useThreadRouteTarget";
import { I18nProvider } from "../i18n/I18nProvider";
import {
  readEnvironmentServerConfigLoaded,
  readThreadShell,
  useProjects,
  useQuietThreadShells,
  useServerConfigs,
} from "../state/entities";
import { projectFaviconUrlAtom } from "../state/assets";
import { useEnvironmentIdentities } from "../state/environments";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { useThreadRunningTerminalIds } from "../state/terminalSessions";
import { useTerminalUiStateStore } from "../terminalUiStateStore";
import { useThreadSelectionStore } from "../threadSelectionStore";
import { useUiStateStore } from "../uiStateStore";
import { readLocalApi } from "../localApi";
import type { Project } from "../types";
import Sidebar from "./Sidebar";
import { THREAD_JUMP_HINT_SHOW_DELAY_MS } from "./Sidebar.logic";
import { shortcutLabelForCommand } from "../keybindings";
import {
  CLIENT_FOLDERS_ENABLED_KEY,
  CLIENT_RAIL_SELECTED_KEY,
  SIDEBAR_INBOX_ID,
} from "./sidebar/clientFolders";
import {
  CLIENT_FOLDER_ORDER_KEY,
  SidebarClientFolderOrder,
  sidebarRepositoryOrderId,
} from "./sidebar/clientFolderOrder";
import { SortableThreadRow } from "./sidebar/SidebarThreadRow";
import { SidebarProvider } from "./ui/sidebar";

vi.mock(import("../state/olderSettledShelf"), async (original) => {
  const actual = await original();
  return { ...actual, useOlderSettledShelf: vi.fn(actual.useOlderSettledShelf) };
});
vi.mock("../state/assets", { spy: true });
vi.mock("../state/entities", { spy: true });
vi.mock("../state/environments", { spy: true });
vi.mock("../hooks/useHandleNewThread", { spy: true });
vi.mock("../hooks/useNowMinute", { spy: true });
vi.mock("../hooks/useThreadRouteTarget", { spy: true });
vi.mock("../hooks/useThreadActions", { spy: true });
vi.mock("./sidebar/SidebarThreadRow", { spy: true });
vi.mock("../state/session", { spy: true });
vi.mock("../state/use-orchestration-command", { spy: true });
vi.mock("../localApi", { spy: true });
vi.mock("../state/terminalSessions", { spy: true });
vi.mock(import("../state/server"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig } = await import("@t3tools/shared/keybindings");
  // The desktop defaults: holding Mod alone already matches a thread jump.
  const keybindings = compileResolvedKeybindingsConfig([
    { key: "mod+1", command: "thread.jump.1" },
    { key: "mod+2", command: "thread.jump.2" },
    { key: "mod+shift+[", command: "thread.previous" },
  ]);
  return { ...(await original()), primaryServerKeybindingsAtom: Atom.make(keybindings) };
});
vi.mock("../commandPaletteBus", () => ({
  openCommandPalette: vi.fn(),
  isCommandPaletteOpen: () => false,
}));
vi.mock("./sidebar/SidebarChrome", () => ({
  SidebarChromeHeader: () => null,
  SidebarChromeFooter: () => null,
}));

function project(id: string): Project {
  return {
    id: ProjectId.make(id),
    environmentId: EnvironmentId.make("local"),
    title: id,
    workspaceRoot: `/projects/${id}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
  };
}

describe("sidebar header new thread", () => {
  it.each([
    { mode: "normal", count: 2, shift: false, picker: true },
    { mode: "boring", count: 1, shift: false, picker: false },
  ] as const)("$mode sidebar, $count projects, shift=$shift: picker=$picker", async (scenario) => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      boringSidebarEnabled: scenario.mode === "boring",
    });
    const projects = [project("active"), project("idle")].slice(0, scenario.count);
    const currentProjectRef = {
      environmentId: projects[0]!.environmentId,
      projectId: projects[0]!.id,
    };
    const startThread = vi.fn().mockResolvedValue(null);
    vi.mocked(useProjects).mockReturnValue(projects);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: currentProjectRef,
      defaultProjectFallbackReady: true,
      handleNewThread: startThread,
      routeDraftId: null,
      routeThreadRef: null,
    });
    vi.mocked(openCommandPalette).mockClear();
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    await userEvent.click(screen.getByRole("button", { name: "New thread", exact: true }), {
      modifiers: scenario.shift ? ["Shift"] : [],
    });

    if (scenario.picker) {
      expect(openCommandPalette).toHaveBeenCalledExactlyOnceWith({ open: "new-thread-in" });
      expect(startThread).not.toHaveBeenCalled();
    } else {
      expect(openCommandPalette).not.toHaveBeenCalled();
      expect(startThread).toHaveBeenCalledExactlyOnceWith(currentProjectRef);
    }
  });
});

// regression: #38623 unsent drafts are listed above threads but mod+1..9 skipped them
describe("sidebar numbered jumps", () => {
  it("numbers the unsent draft at the top before the threads below it", async () => {
    const initial = useComposerDraftStore.getState();
    using stack = new DisposableStack();
    stack.defer(() => useComposerDraftStore.setState(initial, true));
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    const web = project("web");
    vi.mocked(useProjects).mockReturnValue([web]);
    const thread = threadShell(web.id, 0);
    vi.mocked(useQuietThreadShells).mockReturnValue([thread]);
    const threadRef = scopeThreadRef(thread.environmentId, thread.id);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: null,
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn(),
      routeDraftId: null,
      routeThreadRef: threadRef,
    });
    const draftId = DraftId.make("unsent-draft");
    initial.setProjectDraftThreadId(scopeProjectRef(web.environmentId, web.id), draftId, {
      threadId: ThreadId.make("unsent-draft-thread"),
      createdAt: "2026-01-02T00:00:00.000Z",
    });
    initial.setPrompt(draftId, "Unsent prompt");

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const draftRow = screen.getByTestId("sidebar-draft-row");
    await expect.element(draftRow).toBeInTheDocument();
    await expect.element(screen.getByText("Thread 0").first()).toBeInTheDocument();
    await userEvent.keyboard("{Control>}");
    await expect.element(screen.getByText("Ctrl+1")).toBeVisible();
    await expect.element(draftRow.getByText("Ctrl+1")).toBeVisible();
    await expect.element(screen.getByText("Ctrl+2")).toBeVisible();
    await userEvent.keyboard("{/Control}");

    // Previous thread from the open thread steps up to the draft above it.
    await userEvent.keyboard("{Control>}{Shift>}{BracketLeft}{/Shift}{/Control}");
    await vi.waitFor(() =>
      expect(screen.router!.state.location.pathname).toBe(`/draft/${draftId}`),
    );
    await userEvent.keyboard("{Control>}2{/Control}");
    await vi.waitFor(() =>
      expect(screen.router!.state.location.pathname).not.toBe(`/draft/${draftId}`),
    );
    await userEvent.keyboard("{Control>}1{/Control}");
    await vi.waitFor(() =>
      expect(screen.router!.state.location.pathname).toBe(`/draft/${draftId}`),
    );
  });
});

function threadShell(projectId: ProjectId, index: number): EnvironmentThreadShell {
  return makeThreadFixture({
    environmentId: EnvironmentId.make("local"),
    id: ThreadId.make(`thread-${index}`),
    projectId,
    title: `Thread ${index}`,
  });
}

describe("sidebar render isolation", () => {
  // regression: #33100 Cmd+J re-rendered every sidebar row, which took hundreds of ms with many threads
  it("does not re-render thread rows when a quick Mod shortcut opens and focuses the terminal", async () => {
    using stack = new DisposableStack();
    const activeProject = project("active");
    const threads = Array.from({ length: 5 }, (_, index) => threadShell(activeProject.id, index));
    const routeThreadRef: ScopedThreadRef = {
      environmentId: activeProject.environmentId,
      threadId: threads[0]!.id,
    };
    threads.unshift(threadShell(activeProject.id, 100));
    // A real wall-clock minute tick mid-test re-renders every row and reads as a leak.
    vi.mocked(useNowMinute).mockReturnValue("2026-01-01T00:00");
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: routeThreadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef,
    });
    const terminal = document.createElement("div");
    terminal.dataset.terminalOwner = "drawer";
    const terminalInput = document.createElement("textarea");
    terminal.append(terminalInput);
    document.body.append(terminal);
    stack.defer(() => terminal.remove());
    stack.defer(() => useTerminalUiStateStore.getState().setTerminalOpen(routeThreadRef, false));
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    await expect.element(screen.getByText("Thread 4").first()).toBeInTheDocument();
    const rowRenders = () => vi.mocked(SortableThreadRow).mock.calls.length;

    using _timers = fakeTimers();
    const modifier = isMacPlatform(navigator.platform) ? "Meta" : "Control";
    const beforeShortcut = rowRenders();
    await userEvent.keyboard(`{${modifier}>}`);
    await act(() => useTerminalUiStateStore.getState().setTerminalOpen(routeThreadRef, true));
    await act(() => terminalInput.focus());
    await userEvent.keyboard(`{/${modifier}}`);
    await act(() => terminalInput.blur());
    expect(
      rowRenders() - beforeShortcut,
      "thread rows re-rendered while opening the terminal with a quick Mod shortcut",
    ).toBe(0);

    const jumpLabelsSince = (start: number) =>
      vi
        .mocked(SortableThreadRow)
        .mock.calls.slice(start)
        .map(([props]) => props.jumpLabel)
        .filter((label) => label !== null);
    const beforeHold = rowRenders();
    await userEvent.keyboard(`{${modifier}>}`);
    await act(() => vi.advanceTimersByTime(THREAD_JUMP_HINT_SHOW_DELAY_MS));
    expect(jumpLabelsSince(beforeHold), "holding Mod showed no jump hints").toHaveLength(2);
    expect(rowRenders() - beforeHold, "rows without a jump hint re-rendered").toBe(2);
    const beforeRelease = rowRenders();
    await userEvent.keyboard(`{/${modifier}}`);
    expect(rowRenders()).toBeGreaterThan(beforeRelease);
    expect(jumpLabelsSince(beforeRelease)).toEqual([]);
  });

  it("virtualizes a large projects menu, isolates thread rows, and defers offscreen and flyby favicons", async () => {
    using stack = new DisposableStack();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());

    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, sidebarProjectSortOrder: "manual" });

    const previousScopeKeys = useUiStateStore.getState().sidebarProjectScopeKeys;
    useUiStateStore.getState().setSidebarProjectScopeKeys([]);
    stack.defer(() => useUiStateStore.getState().setSidebarProjectScopeKeys(previousScopeKeys));

    const projects = Array.from({ length: 120 }, (_, index) =>
      project(`project-${String(index).padStart(3, "0")}`),
    );
    const threads = Array.from({ length: 4 }, (_, index) => threadShell(projects[0]!.id, index));
    const routeThreadRef: ScopedThreadRef = {
      environmentId: projects[0]!.environmentId,
      threadId: threads[0]!.id,
    };

    vi.mocked(useNowMinute).mockReturnValue("2026-01-01T00:00");
    vi.mocked(useProjects).mockReturnValue(projects);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: routeThreadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: projects[0]!.environmentId,
        projectId: projects[0]!.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef,
    });
    vi.mocked(projectFaviconUrlAtom).mockClear();
    stack.defer(() => {
      vi.mocked(useNowMinute).mockReset();
      vi.mocked(useProjects).mockReset();
      vi.mocked(useQuietThreadShells).mockReset();
      vi.mocked(useThreadRouteTarget).mockReset();
      vi.mocked(useHandleNewThread).mockReset();
    });

    await using screen = await render(
      <SidebarProvider>
        <div className="flex h-[640px] w-72 min-w-0 flex-col overflow-hidden">
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </div>
      </SidebarProvider>,
    );
    await expect.element(screen.getByText("Thread 3").first()).toBeInTheDocument();

    const requestedMenuProjectCwds = () =>
      new Set(
        vi
          .mocked(projectFaviconUrlAtom)
          .mock.calls.map(([target]) => target.cwd)
          .filter((cwd) => cwd !== projects[0]!.workspaceRoot),
      );
    expect(requestedMenuProjectCwds().size).toBe(0);

    const rowRenders = () => vi.mocked(SortableThreadRow).mock.calls.length;
    const beforeOpen = rowRenders();
    await userEvent.click(screen.getByRole("combobox", { name: "Projects", exact: true }));
    const searchInput = page.getByPlaceholder("Search projects...");
    await expect.element(searchInput).toBeVisible();

    await vi.waitFor(() => {
      const items = document.querySelectorAll('[data-slot="combobox-item"]');
      expect(items.length).toBeGreaterThan(0);
      expect(items.length).toBeLessThan(35);
      expect(requestedMenuProjectCwds().size).toBeGreaterThan(0);
    });
    expect(rowRenders() - beforeOpen, "opening Projects menu re-rendered thread rows").toBe(0);

    const mountedOnOpen = document.querySelectorAll('[data-slot="combobox-item"]');
    expect(mountedOnOpen[0]?.getAttribute("aria-setsize")).toBe("122");
    expect(requestedMenuProjectCwds().size).toBeLessThan(mountedOnOpen.length);

    // Highlight an early option via keyboard before manually scrolling far away;
    // aria-activedescendant must keep resolving to that same mounted option.
    const searchInputEl = searchInput.element() as HTMLInputElement;
    await userEvent.keyboard("{ArrowDown}");
    let activeIdBeforeScroll = "";
    await vi.waitFor(() => {
      const activeId = searchInputEl.getAttribute("aria-activedescendant");
      expect(activeId).toBeTruthy();
      const activeOption = document.getElementById(activeId!);
      expect(activeOption?.textContent).toContain("project-000");
      activeIdBeforeScroll = activeId!;
    });

    // Jumping past middle rows settles on the destination without fetching skipped rows.
    const listRoot = document.querySelector<HTMLElement>('[data-slot="combobox-list"]')!;
    const scrollEl = Array.from(listRoot.querySelectorAll<HTMLElement>("*")).find(
      (element) => element.scrollHeight > element.clientHeight,
    )!;
    await act(() => {
      scrollEl.scrollTop = 960;
      scrollEl.dispatchEvent(new Event("scroll"));
      scrollEl.scrollTop = 2560;
      scrollEl.dispatchEvent(new Event("scroll"));
    });

    await vi.waitFor(() => {
      const hasDeepLoaded = Array.from(requestedMenuProjectCwds()).some((cwd) => {
        const match = /^\/projects\/project-(\d+)$/.exec(cwd);
        return match !== null && Number(match[1]) >= 65;
      });
      expect(hasDeepLoaded).toBe(true);
    });
    expect(requestedMenuProjectCwds().has("/projects/project-030")).toBe(false);
    expect(searchInputEl.getAttribute("aria-activedescendant")).toBe(activeIdBeforeScroll);
    const activeOptionAfterScroll = document.getElementById(activeIdBeforeScroll);
    expect(activeOptionAfterScroll).not.toBeNull();
    expect(activeOptionAfterScroll?.textContent).toContain("project-000");
    // Only the active row stays pinned offscreen; neighboring top rows still unmount.
    expect(
      Array.from(document.querySelectorAll('[data-slot="combobox-item"]')).some((item) =>
        item.textContent?.includes("project-002"),
      ),
    ).toBe(false);

    // Search stays isolated from thread rows, commits via Enter, and deep reopen skips row 0..5.
    const beforeSearch = rowRenders();
    await userEvent.type(searchInput, "project-095");
    await expect.element(page.getByText("project-095")).toBeVisible();
    expect(rowRenders() - beforeSearch, "searching projects re-rendered thread rows").toBe(0);
    await userEvent.keyboard("{Enter}");
    await expect.element(searchInput).not.toBeInTheDocument();
    expect(useUiStateStore.getState().sidebarProjectScopeKeys).toEqual([
      "local:/projects/project-095",
    ]);

    vi.mocked(projectFaviconUrlAtom).mockClear();
    await userEvent.click(screen.getByRole("combobox", { name: "Projects: project-095" }));
    const reopenedSearch = page.getByPlaceholder("Search projects...");
    await expect.element(page.getByText("project-095")).toBeVisible();
    await vi.waitFor(() => expect(requestedMenuProjectCwds().size).toBeGreaterThan(0));
    expect(requestedMenuProjectCwds().has("/projects/project-002")).toBe(false);

    await userEvent.type(reopenedSearch, "project-001");
    await expect.element(page.getByText("project-001")).toBeVisible();
    await userEvent.clear(reopenedSearch);
    await expect.element(page.getByText("project-095")).toBeVisible();

    await userEvent.keyboard("{ArrowDown}{Shift>}{Enter}{/Shift}");
    await vi.waitFor(() =>
      expect(useUiStateStore.getState().sidebarProjectScopeKeys).toEqual([
        "local:/projects/project-095",
        "local:/projects/project-096",
      ]),
    );
    await expect.element(reopenedSearch).toBeVisible();
  });

  it("only re-renders affected thread rows when switching threads", async () => {
    // Keep visibility subscriptions fixed while counting route-driven renders.
    using _observer = stubGlobal("IntersectionObserver", undefined);
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, sidebarWorkingShelfEnabled: false });

    const activeProject = project("active");
    const threads = ["aa", "ba", "ca", "da"].map((activeOrderKey, index) => ({
      ...threadShell(activeProject.id, index),
      activeOrderKey,
    }));
    const keys = threads.map((thread) =>
      scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
    );
    const settledThread = threads[1]!;
    const selection = useThreadSelectionStore.getState();
    selection.clearSelection();
    stack.defer(() => selection.clearSelection());
    stack.defer(() => ThreadUndo.invalidate("settle", keys[1]!));

    const settle = vi.fn().mockResolvedValue(AsyncResult.success(undefined));
    vi.mocked(useNowMinute).mockReturnValue("2026-01-01T00:00");
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReset();
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [
          activeProject.environmentId,
          { environment: { capabilities: {} } } as unknown as EnvironmentServerConfig,
        ],
      ]),
    );
    vi.mocked(readEnvironmentServerConfigLoaded).mockReturnValue(true);
    vi.mocked(useOrchestrationCommand).mockReturnValue(settle);
    vi.mocked(readThreadShell).mockImplementation((ref) =>
      ref.threadId === settledThread.id && settle.mock.calls.length > 0
        ? { ...settledThread, settledOverride: "settled", settledAt: settledThread.createdAt }
        : (threads.find((thread) => thread.id === ref.threadId) ?? null),
    );
    stack.defer(() => {
      vi.mocked(useNowMinute).mockReset();
      vi.mocked(useProjects).mockReset();
      vi.mocked(useQuietThreadShells).mockReset();
      vi.mocked(useServerConfigs).mockReset();
      vi.mocked(readEnvironmentServerConfigLoaded).mockReset();
      vi.mocked(useOrchestrationCommand).mockReset();
      vi.mocked(readThreadShell).mockReset();
    });

    const root = createRootRoute({
      component: () => (
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </SidebarProvider>
      ),
    });
    const router = createRouter({
      routeTree: root.addChildren([
        createRoute({ getParentRoute: () => root, path: "/" }),
        createRoute({ getParentRoute: () => root, path: "/$environmentId/$threadId" }),
      ]),
      history: createMemoryHistory({ initialEntries: ["/local/thread-0"] }),
      disableGlobalCatchBoundary: true,
    });
    vi.mocked(useThreadRunningTerminalIds).mockClear();
    await using screen = await render(
      <I18nProvider>
        <RouterProvider router={router} />
      </I18nProvider>,
      {
        // The sidebar needs real route params for each navigation.
        router: false,
      },
    );
    const row = (index: number) =>
      page.elementLocator(screen.container.querySelector(`[data-sidebar-row="${keys[index]}"]`)!);
    const unaffectedRowRenders = () =>
      vi.mocked(useThreadRunningTerminalIds).mock.calls.filter(([ref]) => {
        return ref.threadId === threads[2]!.id || ref.threadId === threads[3]!.id;
      }).length;
    await expect.element(row(0)).toHaveAttribute("aria-current", "page");
    const beforeSwitch = unaffectedRowRenders();
    expect(beforeSwitch).toBeGreaterThan(0);

    await userEvent.click(screen.getByText("Thread 1", { exact: true }));
    await expect.element(row(1)).toHaveAttribute("aria-current", "page");
    expect(unaffectedRowRenders() - beforeSwitch, "unaffected row renders").toBe(0);

    const modifier = isMacPlatform(navigator.platform) ? "Meta" : "Control";
    await userEvent.click(screen.getByText("Thread 3", { exact: true }), { modifiers: [modifier] });
    expect(useThreadSelectionStore.getState().selectedThreadKeys).toEqual(
      new Set([keys[1], keys[3]]),
    );
    expect(router.state.location.pathname).toBe("/local/thread-1");

    await act(() => selection.clearSelection());
    await userEvent.click(row(1).getByRole("button", { name: "Settle thread", exact: true }));
    expect(settle).toHaveBeenCalledExactlyOnceWith({
      environmentId: settledThread.environmentId,
      input: { threadId: settledThread.id },
    });
    await expect.element(row(2)).toHaveAttribute("aria-current", "page");
  });
});

describe("sidebar settle sweep", () => {
  // regression: #53960 dragging off the Settle button into the chat pane settled every row the cursor's y crossed
  it("settles nothing when the press is released outside the sidebar", async () => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, sidebarWorkingShelfEnabled: false });

    const activeProject = project("active");
    const threads = ["aa", "ba", "ca", "da"].map((activeOrderKey, index) => ({
      ...threadShell(activeProject.id, index),
      activeOrderKey,
    }));
    const keys = threads.map((thread) =>
      scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
    );
    stack.defer(() => {
      for (const key of keys) ThreadUndo.invalidate("settle", key);
    });
    const settle = vi.fn().mockResolvedValue(AsyncResult.success(undefined));
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [
          activeProject.environmentId,
          { environment: { capabilities: {} } } as unknown as EnvironmentServerConfig,
        ],
      ]),
    );
    vi.mocked(readEnvironmentServerConfigLoaded).mockReturnValue(true);
    vi.mocked(useOrchestrationCommand).mockReturnValue(settle);
    stack.defer(() => {
      vi.mocked(useProjects).mockReset();
      vi.mocked(useQuietThreadShells).mockReset();
      vi.mocked(useServerConfigs).mockReset();
      vi.mocked(readEnvironmentServerConfigLoaded).mockReset();
      vi.mocked(useOrchestrationCommand).mockReset();
    });

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
      { router: "/" },
    );
    const rowAt = (index: number) =>
      screen.container.querySelector<HTMLElement>(`[data-sidebar-row="${keys[index]}"]`)!;
    await expect.element(page.elementLocator(rowAt(3))).toBeInTheDocument();
    const button = rowAt(0).querySelector<HTMLElement>('button[aria-label="Settle thread"]')!;
    const start = button.getBoundingClientRect();
    const outsideX = rowAt(0).getBoundingClientRect().right + 400;
    const pointer = (type: string, x: number, y: number, buttons: number) =>
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        isPrimary: true,
        pointerId: 1,
        button: 0,
        buttons,
        clientX: x,
        clientY: y,
      });

    await act(() => {
      button.dispatchEvent(pointer("pointerdown", start.x + 4, start.y + 4, 1));
      document.dispatchEvent(pointer("pointermove", outsideX, start.y + 4, 1));
      const below = rowAt(2).getBoundingClientRect();
      document.dispatchEvent(pointer("pointermove", outsideX, below.y + 10, 1));
      document.dispatchEvent(pointer("pointerup", outsideX, below.y + 10, 0));
    });

    expect(settle).not.toHaveBeenCalled();
  });
});

describe("sidebar thread click", () => {
  // regression: #40715 macOS counts quick clicks on different rows, so the next row got detail 2 and was ignored
  it("opens another thread when the click arrives with a double-click count", async () => {
    const activeProject = project("active");
    const threads = [threadShell(activeProject.id, 0), threadShell(activeProject.id, 1)];
    const routeThreadRef: ScopedThreadRef = {
      environmentId: activeProject.environmentId,
      threadId: threads[0]!.id,
    };
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: routeThreadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef,
    });
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
      { router: "/local/thread-0" },
    );
    const navigate = vi.spyOn(screen.router!, "navigate").mockResolvedValue(undefined);

    const openRow = screen.getByText("Thread 0").first().element();
    await act(() => {
      openRow.dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true, detail: 2 }),
      );
    });
    expect(navigate).not.toHaveBeenCalled();

    const row = screen.getByText("Thread 1").first().element();
    await act(() => {
      row.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 2 }));
    });

    expect(navigate).toHaveBeenCalledWith(
      expect.objectContaining({ params: expect.objectContaining({ threadId: "thread-1" }) }),
    );
  });
});

describe("sidebar settled pagination", () => {
  it("retries a failed page without revealing another one", async () => {
    // Threads below `loaded` are listed; a page past them fails while `failing` is set.
    let loaded = 0;
    let failing = false;
    const originalShelf = vi.mocked(shelfHooks.useOlderSettledShelf).getMockImplementation()!;
    using _shelf = vi.spyOn(shelfHooks, "useOlderSettledShelf").mockImplementation((input) => {
      const [, setVersion] = useState(0);
      if (!failing) loaded = Math.max(loaded, input.visibleCount);
      return {
        ...originalShelf(input),
        isListed: (thread) => Number(thread.id.split("-")[1]) < loaded,
        failed: input.visibleCount > loaded,
        retry: () => {
          if (input.visibleCount <= loaded) return;
          failing = false;
          setVersion((version) => version + 1);
        },
      };
    });
    const activeProject = project("active");
    const threads = Array.from({ length: 70 }, (_, index) =>
      makeThreadFixture({
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
        id: ThreadId.make(`settled-${String(index).padStart(2, "0")}`),
        title: `Settled thread ${index}`,
        settledOverride: "settled",
        settledAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [
          activeProject.environmentId,
          {
            scratchWorkspaceRoot: null,
            shellThreadFamilies: false,
          } as unknown as EnvironmentServerConfig,
        ],
      ]),
    );
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const shelf = screen.container.querySelector<HTMLElement>(
      '[data-sidebar-row="shelf:settled"]',
    )!;
    if (shelf.getAttribute("aria-expanded") === "false") await act(() => shelf.click());
    const settledRows = () =>
      screen.container.querySelectorAll(
        '[data-sidebar-parent="shelf:settled"][data-sidebar-row]:not([data-sidebar-row="settled:more"])',
      ).length;
    const retryButton = screen.getByRole("button", {
      name: "Could not load older threads. Retry",
      exact: true,
    });
    const moreButton = screen.getByRole("button", { name: /^Show \d+ more$/ });

    await expect.element(moreButton).toBeInTheDocument();
    expect(settledRows()).toBe(10);

    failing = true;
    await act(() => (moreButton.element() as HTMLButtonElement).click());
    await expect.element(retryButton).toBeInTheDocument();
    expect(settledRows()).toBe(10);
    await act(() => (retryButton.element() as HTMLButtonElement).click());
    await expect.element(moreButton).toBeInTheDocument();
    expect(settledRows()).toBe(35);
  });
});

async function useDesktopViewport() {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(1280, 800);
  return { [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height) };
}

/** Elements that poke out of the card, which would paint over the card next to it. */
function overflowingParts(card: HTMLElement) {
  const box = card.getBoundingClientRect();
  return [...card.querySelectorAll<HTMLElement>("*")].flatMap((node) => {
    const rect = node.getBoundingClientRect();
    const past = Math.max(
      rect.right - box.right,
      box.left - rect.left,
      rect.bottom - box.bottom,
      box.top - rect.top,
    );
    return rect.width > 0 && rect.height > 0 && past > 0.5
      ? [`${Math.round(past)}px ${node.outerHTML.slice(0, 60)}`]
      : [];
  });
}

describe("sidebar thread card layout", () => {
  const states = ["plain", "long", "linked", "working", "pinned"] as const;
  const RUNNING_TERMINALS = ["term-1"];
  // Heights per thread state, in the order above, including the li's py-0.5.
  it.each([
    { name: "default", layout: {}, heights: [82, 82, 82, 82, 82] },
    // Heights are measured back at the 16px default, so the card must scale with its contents.
    {
      name: "default, 20px interface font",
      layout: {},
      fontSize: 20,
      heights: [82, 82, 82, 82, 82],
    },
    {
      name: "everything on one line",
      layout: {
        top: [
          "projectIcon",
          "projectName",
          "title",
          "branch",
          "terminals",
          "pullRequest",
          "issues",
          "agents",
          "spacer",
          "time",
        ],
        middle: [],
        bottom: [],
        hidden: ["environment"],
      },
      heights: [40, 40, 40, 40, 40],
    },
    {
      name: "fixed height",
      layout: {
        top: ["projectIcon", "projectName", "spacer"],
        middle: ["title"],
        bottom: ["branch", "spacer", "agents"],
        // An older layout that kept only one line still means a fixed height.
        keep: ["bottom"],
      },
      heights: [82, 82, 82, 82, 82],
    },
    {
      // A kept line with nothing on it still folds.
      name: "fixed height, title on top, empty middle",
      layout: {
        top: ["projectIcon", "title", "time"],
        middle: [],
        bottom: ["branch", "spacer", "pullRequest", "agents"],
        hidden: ["projectName", "terminals", "issues"],
        keep: ["middle", "bottom"],
      },
      heights: [58, 58, 58, 58, 58],
    },
    {
      name: "fixed height with only the title",
      layout: {
        top: [],
        middle: ["title"],
        bottom: [],
        hidden: [
          "projectIcon",
          "projectName",
          "branch",
          "agents",
          "environment",
          "terminals",
          "subagents",
          "pullRequest",
          "issues",
        ],
        keep: ["middle", "bottom"],
      },
      heights: [64, 64, 64, 64, 64],
    },
    {
      name: "fixed height with only agents under the title",
      layout: {
        top: ["projectIcon", "projectName"],
        middle: ["title"],
        bottom: ["spacer", "agents"],
        hidden: ["branch", "terminals", "pullRequest", "issues", "time"],
        keep: ["middle", "bottom"],
      },
      heights: [82, 82, 82, 82, 82],
    },
    {
      // The time keeps a sparse card's last line, so that line never folds.
      name: "time on the bottom line",
      layout: {
        top: ["projectIcon", "projectName"],
        middle: ["title"],
        bottom: ["branch", "spacer", "time"],
      },
      heights: [82, 82, 82, 82, 82],
    },
    {
      // Under Fit, only the long title takes a second line; the hint stays at one line.
      name: "title wrapping onto two lines",
      layout: { middle: ["title:wrap"] },
      heights: [82, 102, 82, 82, 82],
      reserved: [82, 82, 82, 82, 82],
    },
    {
      // Same height reserves the second line on every card.
      name: "title wrapping, same height",
      layout: { middle: ["title:wrap"], keep: ["middle", "bottom"] },
      heights: [102, 102, 102, 102, 102],
    },
    {
      // On the top line hover controls narrow the title, so it reserves both lines to not jump.
      name: "title wrapping on the top line",
      layout: {
        top: ["projectIcon", "title:wrap", "time"],
        middle: [],
        bottom: ["environment:wide", "spacer", "pullRequest", "agents"],
        hidden: ["projectName"],
      },
      heights: [78, 78, 78, 78, 78],
    },
    {
      // With the time hidden, a status still shows, at the end of the top line.
      name: "time hidden",
      layout: {
        top: ["projectIcon", "projectName", "spacer"],
        middle: ["title"],
        bottom: ["branch", "spacer", "terminals", "pullRequest", "issues", "agents"],
        hidden: ["time"],
      },
      heights: [82, 82, 82, 82, 82],
    },
    {
      // A time that ends the top line sits in the status slot, even after agents fold into it.
      name: "title on top, agents folding into its line",
      layout: {
        top: ["projectIcon", "title", "time"],
        middle: [],
        bottom: ["branch", "agents"],
        hidden: ["projectName", "terminals", "pullRequest", "issues", "environment"],
      },
      heights: [40, 58, 58, 58, 58],
    },
    {
      name: "compact forms",
      layout: {
        top: ["projectIcon", "projectName", "branch:compact", "spacer", "time"],
        middle: ["title", "environment:compact"],
        bottom: ["terminals", "pullRequest", "issues", "spacer", "agents"],
      },
      heights: [64, 64, 82, 64, 64],
    },
    {
      name: "empty middle, title on the bottom line",
      layout: {
        top: ["projectIcon", "projectName", "spacer", "time"],
        middle: [],
        bottom: ["title", "branch", "pullRequest", "issues", "agents"],
      },
      heights: [62, 62, 62, 62, 62],
    },
    // Threads on two machines show the environment; the long thread lives on the second one.
    {
      name: "two environments, wide environment on the bottom line",
      layout: {
        top: ["projectIcon", "projectName", "spacer", "time"],
        middle: ["title"],
        bottom: ["environment:wide", "branch", "spacer", "pullRequest", "issues", "agents"],
      },
      heights: [82, 82, 82, 82, 82],
      environments: 2,
    },
    {
      name: "two environments, wide environment crowding the title's line",
      layout: {
        top: ["projectIcon", "title", "environment:wide", "spacer", "time"],
        middle: [],
        bottom: ["branch", "spacer", "pullRequest", "agents"],
      },
      heights: [40, 58, 58, 58, 58],
      environments: 2,
    },
  ])("$name: every card fits the height it reserves", async (row) => {
    const { layout, heights } = row;
    const environments = "environments" in row ? row.environments : 1;
    const scale = ("fontSize" in row ? row.fontSize : 16) / 16;
    await using _viewport = await useDesktopViewport();
    using stack = new DisposableStack();
    const root = document.documentElement;
    const previousFontSize = root.style.fontSize;
    root.style.fontSize = `${16 * scale}px`;
    stack.defer(() => {
      root.style.fontSize = previousFontSize;
    });
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, sidebarRowLayout: layout });
    const shortProject = project("web");
    const longName = "a-project-name-long-enough-to-crowd-any-line-it-is-placed-on";
    const remoteId = EnvironmentId.make("remote");
    const remoteLabel = "Studio Mac mini in the back office";
    const longProject = {
      ...project("long"),
      title: longName,
      ...(environments === 2 && { environmentId: remoteId }),
    };
    const environmentId = shortProject.environmentId;
    vi.mocked(useEnvironmentIdentities).mockReturnValue([
      { environmentId, label: "This Mac" },
      ...(environments === 2 ? [{ environmentId: remoteId, label: remoteLabel }] : []),
    ]);
    stack.defer(() => vi.mocked(useEnvironmentIdentities).mockRestore());
    const thread = (state: (typeof states)[number]) =>
      makeThreadFixture({
        environmentId: state === "long" ? longProject.environmentId : environmentId,
        id: ThreadId.make(`thread-${state}`),
        projectId: state === "long" ? longProject.id : shortProject.id,
        title:
          state === "long"
            ? "A thread title long enough that it can never fit on one sidebar line at all"
            : `Thread ${state}`,
        branch:
          state === "long"
            ? "feature/a-branch-name-long-enough-to-crowd-the-line-it-sits-on-too"
            : state === "plain"
              ? null
              : "fix/login",
        pinnedAt: state === "pinned" ? "2026-01-01T00:00:00.000Z" : null,
        ...(state === "working" && {
          runtime: {
            status: "running" as const,
            activeRunId: null,
            providerInstanceId: ProviderInstanceId.make("codex"),
            providerName: "Codex",
            lastError: null,
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        }),
        ...(state === "linked" && {
          pullRequests: [
            {
              host: "github.com",
              repository: "pingdotgg/t3code",
              number: 4242,
              url: "https://github.com/pingdotgg/t3code/pull/4242",
              source: "manual" as const,
              linkedAt: "2026-01-01T00:00:00.000Z",
              snapshot: null,
              stack: null,
            },
          ],
          issues: [
            {
              tracker: IssueTrackerKind.make("linear"),
              host: "linear.app",
              scope: "example",
              key: "ABCDE-1234",
              projectId: shortProject.id,
              url: "https://linear.app/example/issue/ABCDE-1234",
              source: "manual" as const,
              linkedAt: "2026-01-01T00:00:00.000Z",
              displayKey: "ABCDE-1234",
              title: "Login redirect loops",
            },
          ],
        }),
      });
    vi.mocked(useThreadRunningTerminalIds).mockImplementation(({ threadId }) =>
      threadId === ThreadId.make("thread-linked") ? RUNNING_TERMINALS : [],
    );
    stack.defer(() => vi.mocked(useThreadRunningTerminalIds).mockRestore());
    // A server config is what lets rows show linked pull requests and issues.
    const serverConfig = {
      environment: { capabilities: {} },
    } as unknown as EnvironmentServerConfig;
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [environmentId, serverConfig],
        [remoteId, serverConfig],
      ]),
    );
    vi.mocked(useProjects).mockReturnValue([shortProject, longProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(states.map(thread));
    vi.mocked(useThreadRouteTarget).mockReturnValue(null);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: { environmentId, projectId: shortProject.id },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: null,
    });
    await using screen = await render(
      <SidebarProvider>
        {/* The app sidebar's width, so crowded lines have to fit it. */}
        <div className="flex w-64 min-w-0 flex-col overflow-hidden">
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </div>
      </SidebarProvider>,
    );
    const working = screen.getByRole("button", { name: "Working 1" });
    if (working.element().getAttribute("aria-expanded") !== "true") await userEvent.click(working);
    for (const state of states) {
      await expect.element(screen.getByText(thread(state).title).first()).toBeVisible();
    }
    if (!("hidden" in layout && layout.hidden.includes("pullRequest"))) {
      await expect.element(screen.getByRole("link", { name: /PR #4242/ })).toBeInTheDocument();
    }
    for (const [index, state] of states.entries()) {
      const item = screen.container.querySelector<HTMLElement>(
        `[data-thread-item$="thread-${state}"]`,
      )!;
      const card = item.querySelector<HTMLElement>("[data-testid=sidebar-row-card] > div")!;
      const reserved =
        Number.parseFloat(getComputedStyle(item).containIntrinsicSize.replace("auto ", "")) / scale;
      expect(Math.round(item.getBoundingClientRect().height / scale), state).toBe(heights[index]);
      expect(reserved + 4, `${state} reserved`).toBe(
        ("reserved" in row ? row.reserved : heights)[index],
      );
      expect(overflowingParts(card), state).toEqual([]);
      const issueKey = card.querySelector<HTMLElement>(
        '[aria-label^="Issue ABCDE-1234"] span > span',
      );
      if (issueKey) {
        const button = issueKey.closest("button")!;
        const siblings = [...button.parentElement!.children].filter((child) => child !== button);
        // Past its old 64px cap (78px with the icon) the key takes only room the line's other
        // text leaves over.
        const grown = button.getBoundingClientRect().width / scale - 78;
        const clippedText = siblings.filter(
          (child) =>
            child.classList.contains("basis-0") &&
            [child, ...child.querySelectorAll("*")].some(
              (node) => node.scrollWidth > node.clientWidth,
            ),
        );
        if (clippedText.length > 0)
          expect(grown, `${state}: issue key took a label's room`).toBeLessThan(1.5);
        // And it is clipped only when it got at least the spacers' share of that room.
        if (issueKey.scrollWidth > issueKey.clientWidth) {
          const freeRoom = siblings
            .filter((child) => child.classList.contains("flex-1"))
            .reduce((sum, child) => sum + child.getBoundingClientRect().width / scale, 0);
          expect(freeRoom, `${state}: issue key clipped beside free room`).toBeLessThanOrEqual(
            Math.max(grown, 0) + 1,
          );
        }
      }
      if ("top" in layout && layout.top.at(-1) === "time") {
        const inlineTime = card.querySelector(":scope > div:first-child > .tabular-nums");
        expect(inlineTime, `${state}: time outside the status slot`).toBeNull();
      }
      if (state === "working") {
        // The status takes the time's place: on its line, or the top line when the time is hidden.
        const timeLine =
          (["middle", "bottom"] as const).find(
            (line) =>
              line in layout && (layout as Record<string, string[]>)[line]!.includes("time"),
          ) ?? "top";
        const walker = document.createTreeWalker(card, NodeFilter.SHOW_TEXT);
        let working: Node | null = null;
        while (working === null && walker.nextNode()) {
          if (walker.currentNode.textContent === "Working") working = walker.currentNode;
        }
        const lines = [...card.children];
        const statusLine = lines.findIndex((line) => line.contains(working));
        expect(statusLine, "working: line holding the status").toBe(
          timeLine === "top" ? 0 : timeLine === "bottom" ? lines.length - 1 : 1,
        );
      }
      // The environment shows wherever the layout places it, as on main, even with one machine.
      const resolved = resolveSidebarRowLayout(layout);
      const placesEnvironment = (["top", "middle", "bottom"] as const).some((line) =>
        resolved[line].some((token) => token.id === "environment"),
      );
      const environmentLabel = state === "long" && environments === 2 ? remoteLabel : "This Mac";
      const showsEnvironment =
        card.querySelector(`[aria-label="${environmentLabel}"]`) !== null ||
        card.textContent?.includes(environmentLabel) === true;
      expect(showsEnvironment, `${state}: environment shown`).toBe(placesEnvironment);
      const title = screen.getByText(thread(state).title, { exact: true }).first().element();
      expect(title.getBoundingClientRect().width, state).toBeGreaterThan(0);
      // Hover swaps the status label for the row's controls.
      await userEvent.hover(card);
      expect(overflowingParts(card), `${state} hovered`).toEqual([]);
    }
  });

  it("shows the running subagents badge on a Working thread with no pending background tasks", async () => {
    await using _viewport = await useDesktopViewport();
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    const proj = project("t3code");
    const workingWithSubagents = makeThreadFixture({
      environmentId: proj.environmentId,
      id: ThreadId.make("thread-working-subagents"),
      projectId: proj.id,
      title: "J: Three-Tier Telemetry Privacy Audit",
      runtime: {
        status: "running",
        activeRunId: RunId.make("run-active"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerName: "codex",
        lastError: null,
        updatedAt: "2026-06-20T00:05:00.000Z",
      },
      latestRun: {
        runId: RunId.make("run-active"),
        status: "running",
        requestedAt: "2026-06-20T00:00:00.000Z",
        startedAt: "2026-06-20T00:00:00.000Z",
        completedAt: null,
        assistantMessageId: null,
      },
      pendingBackgroundTasks: [],
      runningSubagentCount: 4,
    });
    const workingWithoutSubagents = makeThreadFixture({
      environmentId: proj.environmentId,
      id: ThreadId.make("thread-working-solo"),
      projectId: proj.id,
      title: "Solo working thread",
      runtime: {
        status: "running",
        activeRunId: RunId.make("run-solo"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerName: "codex",
        lastError: null,
        updatedAt: "2026-06-20T00:05:00.000Z",
      },
      latestRun: {
        runId: RunId.make("run-solo"),
        status: "running",
        requestedAt: "2026-06-20T00:00:00.000Z",
        startedAt: "2026-06-20T00:00:00.000Z",
        completedAt: null,
        assistantMessageId: null,
      },
      pendingBackgroundTasks: [],
    });

    vi.mocked(useProjects).mockReturnValue([proj]);
    vi.mocked(useQuietThreadShells).mockReturnValue([
      workingWithSubagents,
      workingWithoutSubagents,
    ]);
    vi.mocked(useThreadRouteTarget).mockReturnValue(null);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: { environmentId: proj.environmentId, projectId: proj.id },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: null,
    });

    await using screen = await render(
      <SidebarProvider>
        <div className="flex w-64 min-w-0 flex-col overflow-hidden">
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </div>
      </SidebarProvider>,
    );

    const workingToggle = screen.getByRole("button", { name: /^Working\s*2$/ });
    if (workingToggle.element().getAttribute("aria-expanded") !== "true") {
      await userEvent.click(workingToggle);
    }

    await expect.element(screen.getByText(workingWithSubagents.title)).toBeVisible();
    await expect.element(screen.getByText(workingWithoutSubagents.title)).toBeVisible();

    const withBadgeRow = screen.container.querySelector<HTMLElement>(
      '[data-thread-item$="thread-working-subagents"]',
    )!;
    const withoutBadgeRow = screen.container.querySelector<HTMLElement>(
      '[data-thread-item$="thread-working-solo"]',
    )!;

    const badge = withBadgeRow.querySelector('[role="img"][aria-label="4 subagents running"]');
    expect(badge).not.toBeNull();
    expect(badge?.textContent).toBe("4");
    expect(withoutBadgeRow.querySelector('[role="img"][aria-label*="subagent"]')).toBeNull();
  });
});

const JUMP_KEYBINDINGS = compileResolvedKeybindingsConfig([
  { key: "mod+1", command: "thread.jump.1" },
  { key: "mod+2", command: "thread.jump.2" },
]);
const JUMP_1_LABEL = shortcutLabelForCommand(JUMP_KEYBINDINGS, "thread.jump.1");
const JUMP_2_LABEL = shortcutLabelForCommand(JUMP_KEYBINDINGS, "thread.jump.2");

function settledShell(projectId: ProjectId, index: number, settledAt: string) {
  return makeThreadFixture({
    environmentId: EnvironmentId.make("local"),
    id: ThreadId.make(`thread-${index}`),
    projectId,
    title: `Thread ${index}`,
    settledOverride: "settled",
    settledAt,
  });
}

function setupClientFolders(
  stack: DisposableStack,
  options: { withProjectGroup?: boolean; settled?: boolean; umbrellaPinned?: boolean } = {},
) {
  const previousSettings = getClientSettings();
  stack.defer(() => __setClientSettingsForTests(previousSettings));
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: true });
  const { projectExpandedById: previousExpanded, sidebarProjectScopeKeys: previousScope } =
    useUiStateStore.getState();
  stack.defer(() =>
    useUiStateStore.setState({
      projectExpandedById: previousExpanded,
      sidebarProjectScopeKeys: previousScope,
    }),
  );
  stack.defer(() => removeLocalStorageItem(CLIENT_FOLDERS_ENABLED_KEY));
  stack.defer(() => removeLocalStorageItem(CLIENT_RAIL_SELECTED_KEY));
  stack.defer(() => removeLocalStorageItem(CLIENT_FOLDER_ORDER_KEY));
  setLocalStorageItem(CLIENT_FOLDERS_ENABLED_KEY, true, Schema.Boolean);
  // Earlier tests leave the settled shelf open and the local API's context menu stubbed.
  removeLocalStorageItem("t3code:sidebar:settled-expanded");
  vi.mocked(readLocalApi).mockReset();
  const app = { ...project("acme-app"), title: "Acme · App" };
  const infra = { ...project("acme-infra"), title: "Acme · Infra" };
  // Sorts after Acme, so only the closed client's wiring gives its thread a jump.
  const solo = { ...project("vandelay"), title: "Vandelay" };
  const web = { ...project("atlas-web"), title: "Northwind · Atlas · Web" };
  const site = { ...project("atlas-site"), title: "Northwind · Atlas · Site" };
  // Pinned, so its settled-only folder shows; unpinned, it leaves the rail and the tree.
  const umbrella = {
    ...project("umbrella"),
    title: "Umbrella",
    pinnedAt: options.umbrellaPinned === false ? null : "2026-01-02T00:00:00.000Z",
  };
  const nested = options.withProjectGroup === true;
  const settled = options.settled === true;
  // Partitioning settles threads only for an environment whose config has loaded.
  if (settled) {
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([[EnvironmentId.make("local"), { environment: { capabilities: {} } }]]) as never,
    );
    stack.defer(() => vi.mocked(useServerConfigs).mockReset());
  }
  const threads = [
    threadShell(app.id, 0),
    threadShell(app.id, 1),
    {
      ...threadShell(infra.id, 2),
      runtime: {
        status: "failed" as const,
        activeRunId: null,
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerName: "Codex",
        lastError: null,
        updatedAt: "2026-03-09T10:00:00.000Z",
      },
    },
    threadShell(solo.id, 3),
    ...(nested ? [threadShell(web.id, 4), threadShell(web.id, 5), threadShell(site.id, 6)] : []),
    ...(settled
      ? [
          settledShell(solo.id, 10, "2026-03-01T10:00:00.000Z"),
          settledShell(solo.id, 11, "2026-03-02T10:00:00.000Z"),
          {
            ...settledShell(umbrella.id, 12, "2026-03-03T10:00:00.000Z"),
            runtime: {
              status: "failed" as const,
              activeRunId: null,
              providerInstanceId: ProviderInstanceId.make("codex"),
              providerName: "Codex",
              lastError: null,
              updatedAt: "2026-03-09T10:00:00.000Z",
            },
          },
          settledShell(app.id, 13, "2026-03-04T10:00:00.000Z"),
          settledShell(ProjectId.make("gone"), 14, "2026-03-05T10:00:00.000Z"),
        ]
      : []),
  ];
  const routeThreadRef: ScopedThreadRef = {
    environmentId: app.environmentId,
    threadId: threads[0]!.id,
  };
  vi.mocked(useProjects).mockReturnValue([
    app,
    infra,
    solo,
    ...(nested ? [web, site] : []),
    ...(settled ? [umbrella] : []),
  ]);
  vi.mocked(useQuietThreadShells).mockReturnValue(threads);
  vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: routeThreadRef });
  const startThread = vi.fn().mockResolvedValue(null);
  vi.mocked(useHandleNewThread).mockReturnValue({
    activeDraftThread: null,
    activeThread: null,
    defaultProjectRef: { environmentId: app.environmentId, projectId: app.id },
    defaultProjectFallbackReady: true,
    handleNewThread: startThread,
    routeDraftId: null,
    routeThreadRef,
  });
  return { app, infra, solo, umbrella, threads, startThread };
}

async function jumpLabelsByThreadId() {
  using _timers = fakeTimers();
  const modifier = isMacPlatform(navigator.platform) ? "Meta" : "Control";
  const before = vi.mocked(SortableThreadRow).mock.calls.length;
  await userEvent.keyboard(`{${modifier}>}`);
  await act(() => vi.advanceTimersByTime(THREAD_JUMP_HINT_SHOW_DELAY_MS));
  const jumpable = new Map(
    vi
      .mocked(SortableThreadRow)
      .mock.calls.slice(before)
      .filter(([props]) => props.jumpLabel !== null)
      .map(([props]) => [props.thread.id, props.jumpLabel] as const),
  );
  await userEvent.keyboard(`{/${modifier}}`);
  return jumpable;
}

function lastRowProps(threadId: string) {
  return vi
    .mocked(SortableThreadRow)
    .mock.calls.map(([props]) => props)
    .findLast((props) => props.thread.id === threadId);
}

describe("boring sidebar client folders", () => {
  it("groups folders under closed client headers that open on click", async () => {
    using stack = new DisposableStack();
    setupClientFolders(stack);
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const clientHeaders = screen.getByTestId("sidebar-client-folder");
    const client = clientHeaders.getByRole("button");
    await expect.element(client).toHaveAttribute("aria-expanded", "false");
    expect(clientHeaders.all()).toHaveLength(1);
    // Client monogram, then the failed Infra thread's dot; the count covers Thread 1 and Thread 2.
    expect(client.element().textContent).toBe("AEAcme, failed2");
    expect(screen.getByTestId("sidebar-project-folder").all()).toHaveLength(1);
    await expect.element(screen.getByText("Thread 0", { exact: true }).first()).toBeInTheDocument();
    await expect
      .element(screen.getByText("Thread 1", { exact: true }).first())
      .not.toBeInTheDocument();
    await expect
      .element(screen.getByText("Thread 2", { exact: true }).first())
      .not.toBeInTheDocument();

    await userEvent.click(client);
    await expect.element(client).toHaveAttribute("aria-expanded", "true");
    expect(client.element().textContent).toBe("AEAcme");
    const appFolder = screen.getByRole("button", { name: /^App/ });
    await expect.element(appFolder).toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: /^Infra/ })).toBeInTheDocument();
    await expect.element(screen.getByText("Thread 1", { exact: true }).first()).toBeInTheDocument();
    await expect.element(screen.getByText("Thread 2", { exact: true }).first()).toBeInTheDocument();

    await act(() => appFolder.element().focus());
    await userEvent.keyboard("{ArrowLeft}");
    await userEvent.keyboard("{ArrowLeft}");
    await expect.element(client).toHaveFocus();

    await act(() =>
      writeLocalStorageValue(CLIENT_FOLDERS_ENABLED_KEY, false, false, Schema.Boolean),
    );
    await expect.element(screen.getByTestId("sidebar-client-folder")).not.toBeInTheDocument();
    expect(screen.getByTestId("sidebar-project-folder").all()).toHaveLength(3);
    await expect.element(screen.getByRole("button", { name: /^Acme · App/ })).toBeInTheDocument();
  });

  it("offers thread jumps only to rows a closed client still shows", async () => {
    using stack = new DisposableStack();
    setupClientFolders(stack);
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    await expect.element(screen.getByText("Thread 3", { exact: true }).first()).toBeInTheDocument();

    using _timers = fakeTimers();
    const modifier = isMacPlatform(navigator.platform) ? "Meta" : "Control";
    const before = vi.mocked(SortableThreadRow).mock.calls.length;
    await userEvent.keyboard(`{${modifier}>}`);
    await act(() => vi.advanceTimersByTime(THREAD_JUMP_HINT_SHOW_DELAY_MS));
    const jumpable = new Set(
      vi
        .mocked(SortableThreadRow)
        .mock.calls.slice(before)
        .filter(([props]) => props.jumpLabel !== null)
        .map(([props]) => props.thread.id),
    );
    await userEvent.keyboard(`{/${modifier}}`);
    expect(jumpable).toEqual(new Set(["thread-0", "thread-3"]));
  });

  it("nests a closed project group under its client, walked up by ArrowLeft", async () => {
    using stack = new DisposableStack();
    setupClientFolders(stack, { withProjectGroup: true });
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const header = (name: string) =>
      screen.getByTestId("sidebar-client-folder").filter({ hasText: name }).getByRole("button");
    const client = header("Northwind");
    await userEvent.click(client);
    await expect.element(client).toHaveAttribute("aria-expanded", "true");
    const group = header("Atlas");
    await expect.element(group).toHaveAttribute("aria-expanded", "false");
    // Its count covers both repositories' threads.
    expect(group.element().textContent).toMatch(/Atlas3$/);
    await expect.element(screen.getByRole("button", { name: /^Web/ })).not.toBeInTheDocument();
    await expect
      .element(screen.getByText("Thread 4", { exact: true }).first())
      .not.toBeInTheDocument();

    await userEvent.click(group);
    await expect.element(group).toHaveAttribute("aria-expanded", "true");
    const webFolder = screen.getByRole("button", { name: /^Web/ });
    await expect.element(webFolder).toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: /^Site/ })).toBeInTheDocument();
    await expect.element(screen.getByText("Thread 6", { exact: true }).first()).toBeInTheDocument();

    await act(() => webFolder.element().focus());
    await userEvent.keyboard("{ArrowLeft}");
    await userEvent.keyboard("{ArrowLeft}");
    await expect.element(group).toHaveFocus();
    // Closing the group leaves its threads out of the jump targets below.
    await userEvent.keyboard("{ArrowLeft}");
    await expect.element(group).toHaveAttribute("aria-expanded", "false");
    await userEvent.keyboard("{ArrowLeft}");
    await expect.element(client).toHaveFocus();

    using _timers = fakeTimers();
    const modifier = isMacPlatform(navigator.platform) ? "Meta" : "Control";
    const before = vi.mocked(SortableThreadRow).mock.calls.length;
    await userEvent.keyboard(`{${modifier}>}`);
    await act(() => vi.advanceTimersByTime(THREAD_JUMP_HINT_SHOW_DELAY_MS));
    const jumpable = new Set(
      vi
        .mocked(SortableThreadRow)
        .mock.calls.slice(before)
        .filter(([props]) => props.jumpLabel !== null)
        .map(([props]) => props.thread.id),
    );
    await userEvent.keyboard(`{/${modifier}}`);
    expect(jumpable).toEqual(new Set(["thread-0", "thread-3"]));
  });

  it("shows a filtered project's folder without its client header", async () => {
    using stack = new DisposableStack();
    const { app } = setupClientFolders(stack);
    useUiStateStore.setState({ sidebarProjectScopeKeys: [derivePhysicalProjectKey(app)] });
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    await expect.element(screen.getByRole("button", { name: /^Acme · App/ })).toBeInTheDocument();
    await expect.element(screen.getByText("Thread 1", { exact: true }).first()).toBeInTheDocument();
    expect(screen.getByTestId("sidebar-client-folder").all()).toHaveLength(0);
  });

  it("scopes folders, pinned threads and jumps to the client picked in the rail", async () => {
    using stack = new DisposableStack();
    const { solo, threads } = setupClientFolders(stack, { withProjectGroup: true });
    vi.mocked(useQuietThreadShells).mockReturnValue([
      ...threads,
      { ...threadShell(solo.id, 7), pinnedAt: "2026-03-09T10:00:00.000Z" },
    ]);
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const rail = screen.getByTestId("sidebar-client-rail");
    await expect.element(rail).toBeInTheDocument();
    const railButtons = rail.getByRole("button");
    expect(railButtons.all()).toHaveLength(5);
    // Thread 2's failure shows on Acme whatever the rail scopes the list to.
    const names = ["Inbox, 1 waiting", "All", "Acme, failed", "Northwind", "Vandelay"];
    for (const [index, name] of names.entries()) {
      await expect.element(railButtons.nth(index)).toHaveAccessibleName(name);
    }
    await expect.element(railButtons.nth(1)).toHaveAttribute("aria-pressed", "true");
    await expect.element(screen.getByText("Thread 7", { exact: true }).first()).toBeInTheDocument();

    const northwind = rail.getByRole("button", { name: /^Northwind/ });
    await userEvent.click(northwind);
    await expect.element(northwind).toHaveAttribute("aria-pressed", "true");
    for (const hidden of ["Thread 0", "Thread 3", "Thread 7"]) {
      await expect
        .element(screen.getByText(hidden, { exact: true }).first())
        .not.toBeInTheDocument();
    }
    const headers = screen.getByTestId("sidebar-client-folder");
    expect(headers.all()).toHaveLength(1);
    const group = headers.getByRole("button");
    await expect.element(group).toHaveAttribute("aria-expanded", "false");
    expect(group.element().textContent).toMatch(/Atlas3$/);

    await userEvent.click(group);
    await expect.element(screen.getByRole("button", { name: /^Web/ })).toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: /^Site/ })).toBeInTheDocument();
    for (const shown of ["Thread 4", "Thread 5", "Thread 6"]) {
      await expect.element(screen.getByText(shown, { exact: true }).first()).toBeInTheDocument();
    }

    using _timers = fakeTimers();
    const modifier = isMacPlatform(navigator.platform) ? "Meta" : "Control";
    const before = vi.mocked(SortableThreadRow).mock.calls.length;
    await userEvent.keyboard(`{${modifier}>}`);
    await act(() => vi.advanceTimersByTime(THREAD_JUMP_HINT_SHOW_DELAY_MS));
    const labelById = new Map(
      vi
        .mocked(SortableThreadRow)
        .mock.calls.slice(before)
        .filter(([props]) => props.jumpLabel !== null)
        .map(([props]) => [props.thread.id, props.jumpLabel] as const),
    );
    await userEvent.keyboard(`{/${modifier}}`);
    // The first two visible rows take the first two jumps; a hidden thread takes none.
    expect([...labelById.values()].toSorted()).toEqual([JUMP_1_LABEL, JUMP_2_LABEL].toSorted());
    for (const id of labelById.keys()) expect(["thread-4", "thread-5", "thread-6"]).toContain(id);
  });

  it("keeps the picked client across a remount and returns to All when it is gone", async () => {
    using stack = new DisposableStack();
    const { solo, startThread } = setupClientFolders(stack);
    {
      await using screen = await render(
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </SidebarProvider>,
      );
      const acme = screen.getByTestId("sidebar-client-rail").getByRole("button", { name: /^Acme/ });
      await userEvent.click(acme);
      await expect.element(acme).toHaveAttribute("aria-pressed", "true");
    }

    vi.mocked(openCommandPalette).mockClear();
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const rail = screen.getByTestId("sidebar-client-rail");
    await expect
      .element(rail.getByRole("button", { name: /^Acme/ }))
      .toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("sidebar-client-folder").all()).toHaveLength(0);
    await expect.element(screen.getByRole("button", { name: /^App/ })).toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: /^Infra/ })).toBeInTheDocument();
    await expect
      .element(screen.getByText("Thread 3", { exact: true }).first())
      .not.toBeInTheDocument();

    // A client with a single project leaves the new thread nothing to pick.
    await userEvent.click(rail.getByRole("button", { name: /^Vandelay/ }));
    await userEvent.click(screen.getByRole("button", { name: "New thread", exact: true }));
    expect(startThread).toHaveBeenCalledExactlyOnceWith({
      environmentId: solo.environmentId,
      projectId: solo.id,
    });
    expect(openCommandPalette).not.toHaveBeenCalled();

    const all = rail.getByRole("button", { name: "All", exact: true });
    await userEvent.click(all);
    await expect.element(all).toHaveAttribute("aria-pressed", "true");
    await expect
      .element(screen.getByTestId("sidebar-client-folder").filter({ hasText: "Acme" }))
      .toBeInTheDocument();
    await expect.element(screen.getByText("Thread 3", { exact: true }).first()).toBeInTheDocument();

    await act(() =>
      writeLocalStorageValue(
        CLIENT_RAIL_SELECTED_KEY,
        "client:Umbrella",
        null,
        Schema.NullOr(Schema.String),
      ),
    );
    await expect.element(all).toHaveAttribute("aria-pressed", "true");
    await expect.element(screen.getByText("Thread 3", { exact: true }).first()).toBeInTheDocument();
    expect(screen.getByTestId("sidebar-client-folder").all()).toHaveLength(1);
  });

  it("keeps the picked client when a reload reopens another client's thread", async () => {
    using stack = new DisposableStack();
    const { threads } = setupClientFolders(stack);
    {
      await using screen = await render(
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </SidebarProvider>,
      );
      const vandelay = screen
        .getByTestId("sidebar-client-rail")
        .getByRole("button", { name: /^Vandelay/ });
      await userEvent.click(vandelay);
      await expect.element(vandelay).toHaveAttribute("aria-pressed", "true");
    }

    // A fresh reveal is a reload, still on the Acme thread.
    const routeReveal = { observedKey: null, pendingKey: null };
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={routeReveal} />
      </SidebarProvider>,
    );
    const rail = screen.getByTestId("sidebar-client-rail");
    await expect
      .element(rail.getByRole("button", { name: /^Vandelay/ }))
      .toHaveAttribute("aria-pressed", "true");
    await expect.element(screen.getByText("Thread 3", { exact: true }).first()).toBeInTheDocument();
    await expect
      .element(screen.getByText("Thread 0", { exact: true }).first())
      .not.toBeInTheDocument();

    // Navigating to another client's thread brings the whole tree back.
    vi.mocked(useThreadRouteTarget).mockReturnValue({
      kind: "server",
      threadRef: { environmentId: threads[1]!.environmentId, threadId: threads[1]!.id },
    });
    await screen.rerender(
      <SidebarProvider>
        <Sidebar routeReveal={routeReveal} />
      </SidebarProvider>,
    );
    await expect
      .element(rail.getByRole("button", { name: "All", exact: true }))
      .toHaveAttribute("aria-pressed", "true");
    await expect.element(screen.getByText("Thread 1", { exact: true }).first()).toBeInTheDocument();
  });

  it("drops only the filter when a route opens a thread of the picked client", async () => {
    using stack = new DisposableStack();
    const { app, threads } = setupClientFolders(stack);
    const routeReveal = { observedKey: null, pendingKey: null };
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={routeReveal} />
      </SidebarProvider>,
    );
    const rail = screen.getByTestId("sidebar-client-rail");
    const acme = rail.getByRole("button", { name: /^Acme/ });
    await userEvent.click(acme);
    await act(() =>
      useUiStateStore.setState({ sidebarProjectScopeKeys: [derivePhysicalProjectKey(app)] }),
    );
    await expect
      .element(screen.getByText("Thread 2", { exact: true }).first())
      .not.toBeInTheDocument();

    vi.mocked(useThreadRouteTarget).mockReturnValue({
      kind: "server",
      threadRef: { environmentId: threads[2]!.environmentId, threadId: threads[2]!.id },
    });
    await screen.rerender(
      <SidebarProvider>
        <Sidebar routeReveal={routeReveal} />
      </SidebarProvider>,
    );
    await expect.element(screen.getByText("Thread 2", { exact: true }).first()).toBeInTheDocument();
    await expect.element(acme).toHaveAttribute("aria-pressed", "true");
    await expect.poll(() => useUiStateStore.getState().sidebarProjectScopeKeys).toEqual([]);
    await expect
      .element(screen.getByText("Thread 3", { exact: true }).first())
      .not.toBeInTheDocument();
  });

  it("keeps the user's filter when the rail pick still holds its project", async () => {
    using stack = new DisposableStack();
    const { app } = setupClientFolders(stack);
    const appKey = derivePhysicalProjectKey(app);
    useUiStateStore.setState({ sidebarProjectScopeKeys: [appKey] });
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const rail = screen.getByTestId("sidebar-client-rail");
    await userEvent.click(rail.getByRole("button", { name: "All", exact: true }));
    expect(useUiStateStore.getState().sidebarProjectScopeKeys).toEqual([appKey]);
    const acme = rail.getByRole("button", { name: /^Acme/ });
    await userEvent.click(acme);
    await expect.element(acme).toHaveAttribute("aria-pressed", "true");
    expect(useUiStateStore.getState().sidebarProjectScopeKeys).toEqual([appKey]);
    await userEvent.click(acme);
    expect(useUiStateStore.getState().sidebarProjectScopeKeys).toEqual([appKey]);
    await expect
      .element(screen.getByLabelText("Projects: Acme · App", { exact: true }))
      .toBeInTheDocument();

    await userEvent.click(rail.getByRole("button", { name: /^Vandelay/ }));
    expect(useUiStateStore.getState().sidebarProjectScopeKeys).toEqual([]);
    const filter = screen.getByLabelText("Filter Vandelay threads by project", { exact: true });
    await expect.element(filter).toBeInTheDocument();
    await userEvent.click(filter);
    await expect.element(page.getByRole("option", { name: "All Vandelay projects" })).toBeVisible();
    await expect.element(page.getByRole("option", { name: "Add project" })).toBeVisible();
    await expect.element(page.getByRole("option", { name: /^Vandelay/ })).toBeVisible();
    expect(page.getByRole("option", { name: /Acme/ }).elements()).toHaveLength(0);
  });

  it("offers a multi-project client's projects only to a new thread", async () => {
    using stack = new DisposableStack();
    const { app, startThread } = setupClientFolders(stack, { withProjectGroup: true });
    vi.mocked(useHandleNewThread).mockReturnValue({
      ...vi.mocked(useHandleNewThread)(),
      activeThread: makeThreadFixture({
        environmentId: app.environmentId,
        id: ThreadId.make("thread-0"),
        projectId: app.id,
      }),
    });
    vi.mocked(openCommandPalette).mockClear();
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const rail = screen.getByTestId("sidebar-client-rail");
    await userEvent.click(rail.getByRole("button", { name: /^Northwind/ }));
    const newThread = screen.getByRole("button", { name: "New thread", exact: true });
    await userEvent.click(newThread);
    await userEvent.click(newThread, { modifiers: ["Shift"] });
    const northwindPicker = {
      open: "new-thread-in",
      projectKeys: ["local:atlas-web", "local:atlas-site"].toSorted(),
    };
    const calls = vi.mocked(openCommandPalette).mock.calls.map(([detail]) => ({
      ...detail,
      projectKeys: [...(detail?.projectKeys ?? [])].toSorted(),
    }));
    // Shift+click would start in the open Acme thread's project: the picker stays in Northwind.
    expect(calls).toEqual([northwindPicker, northwindPicker]);
    expect(startThread).not.toHaveBeenCalled();
  });

  it("gives the rail one Tab stop and moves between clients with the arrows", async () => {
    using stack = new DisposableStack();
    setupClientFolders(stack);
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const buttons = screen.getByTestId("sidebar-client-rail").getByRole("button");
    expect(buttons.all().map((button) => button.element().getAttribute("tabindex"))).toEqual([
      "-1",
      "0",
      "-1",
      "-1",
    ]);
    await act(() => (buttons.nth(1).element() as HTMLElement).focus());
    await userEvent.keyboard("{ArrowDown}");
    await expect.element(buttons.nth(2)).toHaveFocus();
    await userEvent.keyboard("{End}");
    await expect.element(buttons.nth(3)).toHaveFocus();
    await userEvent.keyboard("{ArrowUp}");
    await expect.element(buttons.nth(2)).toHaveFocus();
    await userEvent.keyboard("{Home}");
    await expect.element(buttons.first()).toHaveAccessibleName(/^Inbox/);
    await expect.element(buttons.first()).toHaveFocus();
  });

  it("lists every client's threads flat under Inbox and keeps it picked when a thread opens", async () => {
    using stack = new DisposableStack();
    const { app, threads } = setupClientFolders(stack);
    const appKey = derivePhysicalProjectKey(app);
    useUiStateStore.setState({ sidebarProjectScopeKeys: [appKey] });
    const routeReveal = { observedKey: null, pendingKey: null };
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={routeReveal} />
      </SidebarProvider>,
    );
    const rail = screen.getByTestId("sidebar-client-rail");
    const inbox = rail.getByRole("button", { name: /^Inbox/ });
    await userEvent.click(inbox);
    await expect.element(inbox).toHaveAttribute("aria-pressed", "true");
    for (const shown of ["Thread 0", "Thread 1", "Thread 2", "Thread 3"]) {
      await expect.element(screen.getByText(shown, { exact: true }).first()).toBeInTheDocument();
    }
    expect(screen.getByTestId("sidebar-client-folder").all()).toHaveLength(0);
    expect(screen.getByTestId("sidebar-project-folder").all()).toHaveLength(0);
    // The user's filter does not apply here, so no control shows it, but projects can be added.
    expect(screen.getByLabelText(/^Projects/).query()).toBeNull();
    vi.mocked(openCommandPalette).mockClear();
    await userEvent.click(screen.getByRole("button", { name: "Add project", exact: true }));
    expect(openCommandPalette).toHaveBeenCalledExactlyOnceWith({ open: "add-project" });
    expect(useUiStateStore.getState().sidebarProjectScopeKeys).toEqual([appKey]);

    vi.mocked(useThreadRouteTarget).mockReturnValue({
      kind: "server",
      threadRef: { environmentId: threads[3]!.environmentId, threadId: threads[3]!.id },
    });
    await screen.rerender(
      <SidebarProvider>
        <Sidebar routeReveal={routeReveal} />
      </SidebarProvider>,
    );
    await expect.element(screen.getByText("Thread 3", { exact: true }).first()).toBeInTheDocument();
    await expect.element(inbox).toHaveAttribute("aria-pressed", "true");
    expect(useUiStateStore.getState().sidebarProjectScopeKeys).toEqual([appKey]);

    vi.mocked(openCommandPalette).mockClear();
    await userEvent.click(screen.getByRole("button", { name: "New thread", exact: true }));
    expect(openCommandPalette).toHaveBeenCalledExactlyOnceWith({ open: "new-thread-in" });

    await userEvent.click(rail.getByRole("button", { name: "All", exact: true }));
    await expect
      .element(screen.getByLabelText("Projects: Acme · App", { exact: true }))
      .toBeInTheDocument();
    await expect
      .element(screen.getByText("Thread 3", { exact: true }).first())
      .not.toBeInTheDocument();
  });

  it("keeps Inbox across a remount, with the Working shelf following its setting", async () => {
    using stack = new DisposableStack();
    const { solo, threads } = setupClientFolders(stack, { settled: true });
    vi.mocked(useQuietThreadShells).mockReturnValue([
      ...threads,
      {
        ...threadShell(solo.id, 5),
        runtime: {
          status: "running" as const,
          activeRunId: null,
          providerInstanceId: ProviderInstanceId.make("codex"),
          providerName: "Codex",
          lastError: null,
          updatedAt: "2026-03-09T10:00:00.000Z",
        },
      },
    ]);
    {
      await using screen = await renderSidebar();
      const inbox = screen
        .getByTestId("sidebar-client-rail")
        .getByRole("button", { name: /^Inbox/ });
      await expect
        .element(screen.getByText("Thread 5", { exact: true }).first())
        .toBeInTheDocument();
      expect(screen.getByTestId("sidebar-working-header").query()).toBeNull();
      await userEvent.click(inbox);
      await expect.element(inbox).toHaveAttribute("aria-pressed", "true");
    }

    await using screen = await renderSidebar();
    await expect
      .element(screen.getByTestId("sidebar-client-rail").getByRole("button", { name: /^Inbox/ }))
      .toHaveAttribute("aria-pressed", "true");
    expect(localStorage.getItem(CLIENT_RAIL_SELECTED_KEY)).toBe(JSON.stringify(SIDEBAR_INBOX_ID));
    await expect.element(screen.getByTestId("sidebar-working-header")).toBeInTheDocument();
  });

  it("badges Inbox with the threads waiting on the user, in the most urgent colour", async () => {
    using stack = new DisposableStack();
    const { app, solo, threads } = setupClientFolders(stack, { settled: true });
    const failedRuntime = threads[2]!.runtime;
    const unread = (projectId: ProjectId, index: number) => ({
      ...threadShell(projectId, index),
      latestRun: {
        runId: RunId.make(`run-${index}`),
        status: "completed" as const,
        requestedAt: "2026-03-09T09:00:00.000Z",
        startedAt: "2026-03-09T09:00:00.000Z",
        completedAt: "2026-03-09T10:00:00.000Z",
        assistantMessageId: null,
      },
      lastVisitedAt: "2026-03-09T08:00:00.000Z",
    });
    const approval = { ...threadShell(solo.id, 8), hasPendingApprovals: true };
    const waiting = [
      // The open thread waits on nobody.
      { ...threads[0]!, runtime: failedRuntime },
      ...threads.slice(1),
      unread(app.id, 9),
      { ...unread(solo.id, 7), pinnedAt: "2026-03-09T10:00:00.000Z" },
      {
        ...threadShell(solo.id, 5),
        runtime: { ...failedRuntime!, status: "running" as const },
      },
    ];
    vi.mocked(useQuietThreadShells).mockReturnValue([...waiting, approval]);
    await using screen = await renderSidebar();
    const rail = screen.getByTestId("sidebar-client-rail");
    const inbox = rail.getByRole("button", { name: /^Inbox/ });
    await expect.element(inbox).toHaveAccessibleName("Inbox, 4 waiting");
    const badge = rail.getByTestId("sidebar-inbox-badge");
    await expect.element(badge).toHaveTextContent("4");
    await expect.element(badge).toHaveClass("bg-warning");

    vi.mocked(useQuietThreadShells).mockReturnValue(waiting);
    await screen.rerender(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    await expect.element(inbox).toHaveAccessibleName("Inbox, 3 waiting");
    await expect.element(badge).toHaveClass("bg-error");

    vi.mocked(useQuietThreadShells).mockReturnValue([
      ...threads.slice(0, 2),
      threadShell(threads[2]!.projectId, 2),
      threads[3]!,
    ]);
    await screen.rerender(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    await expect.element(inbox).toHaveAccessibleName("Inbox");
    expect(badge.query()).toBeNull();
  });

  it("lists a folder's settled threads under a closed Settled row and out of the shelf", async () => {
    using stack = new DisposableStack();
    setupClientFolders(stack, { settled: true });
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const vandelaySettled = screen.getByRole("button", { name: "Settled · 2", exact: true });
    await expect.element(vandelaySettled).toHaveAttribute("aria-expanded", "false");
    await expect
      .element(screen.getByText("Thread 10", { exact: true }).first())
      .not.toBeInTheDocument();
    // Umbrella has nothing but settled threads, and still shows while pinned.
    await expect
      .element(
        screen.getByTestId("sidebar-project-folder").getByRole("button", { name: /^Umbrella/ }),
      )
      .toBeInTheDocument();
    await expect
      .element(screen.getByRole("button", { name: "Settled · 1", exact: true }))
      .toBeInTheDocument();
    // Settled threads light no dot and add to no count.
    expect(
      screen.getByTestId("sidebar-client-folder").getByRole("button").element().textContent,
    ).toBe("AEAcme, failed2");
    await expect
      .element(screen.getByTestId("sidebar-client-rail").getByRole("button", { name: /^Umbrella/ }))
      .toHaveAccessibleName("Umbrella");
    // Umbrella sorts before Vandelay: a hidden settled row would take jump 2.
    expect(await jumpLabelsByThreadId()).toEqual(
      new Map([
        ["thread-0", JUMP_1_LABEL],
        ["thread-3", JUMP_2_LABEL],
      ]),
    );
    // A closed folder's dot and count leave its settled threads out, even a failed one.
    const umbrellaHeader = screen
      .getByTestId("sidebar-project-folder")
      .getByRole("button", { name: /^Umbrella/ });
    await userEvent.click(umbrellaHeader);
    await expect.element(umbrellaHeader).toHaveAttribute("aria-expanded", "false");
    expect(umbrellaHeader.element().textContent).not.toMatch(/failed|\d/);
    await userEvent.click(umbrellaHeader);

    await userEvent.click(vandelaySettled);
    await expect.element(vandelaySettled).toHaveAttribute("aria-expanded", "true");
    const folderRows = (title: string) =>
      screen.getByTestId("sidebar-row-folder").filter({ hasText: title }).all();
    await expect
      .element(screen.getByText("Thread 11", { exact: true }).first())
      .toBeInTheDocument();
    expect(folderRows("Thread 11")).toHaveLength(1);
    expect(folderRows("Thread 10")).toHaveLength(1);
    // Most recently settled first, as on the shelf.
    expect(
      folderRows("Thread 1")
        .map((row) => row.element().textContent)
        .filter((text) => /Thread 1[01]/.test(text ?? "")),
    ).toEqual([expect.stringContaining("Thread 11"), expect.stringContaining("Thread 10")]);

    await act(() => vandelaySettled.element().focus());
    await userEvent.keyboard("{ArrowLeft}");
    await expect.element(vandelaySettled).toHaveAttribute("aria-expanded", "false");
    await userEvent.keyboard("{ArrowLeft}");
    await expect
      .element(
        screen.getByTestId("sidebar-project-folder").getByRole("button", { name: /^Vandelay/ }),
      )
      .toHaveFocus();

    // Only the thread of no folder stays on the shelf.
    const shelf = screen.getByTestId("sidebar-settled-shelf-toggle");
    await expect.element(shelf).toBeInTheDocument();
    expect(shelf.element().textContent).toMatch(/1$/);
    await userEvent.click(shelf);
    await expect
      .element(screen.getByText("Thread 14", { exact: true }).first())
      .toBeInTheDocument();
    expect(screen.getByTestId("sidebar-row-slim").all()).toHaveLength(1);

    await act(() =>
      writeLocalStorageValue(CLIENT_FOLDERS_ENABLED_KEY, false, false, Schema.Boolean),
    );
    await expect.element(screen.getByTestId("sidebar-folder-settled")).not.toBeInTheDocument();
    // Pinned Umbrella keeps its empty folder, as any pinned project does.
    expect(screen.getByTestId("sidebar-project-folder").all()).toHaveLength(4);
    await vi.waitFor(() =>
      expect(screen.getByTestId("sidebar-settled-shelf-toggle").element().textContent).toMatch(
        /5$/,
      ),
    );
  });

  it("keeps a settled route thread visible and scopes Settled rows to the picked client", async () => {
    using stack = new DisposableStack();
    const { threads } = setupClientFolders(stack, { settled: true });
    const routeThread = threads.find((thread) => thread.id === "thread-10")!;
    const { useThreadActions: actualThreadActions } = await vi.importActual<
      typeof import("../hooks/useThreadActions")
    >("../hooks/useThreadActions");
    const unsettleThread = vi.fn().mockResolvedValue({ _tag: "Success" });
    vi.mocked(useThreadActions).mockImplementation(() => ({
      ...actualThreadActions(),
      unsettleThread,
    }));
    stack.defer(() => vi.mocked(useThreadActions).mockReset());
    vi.mocked(useThreadRouteTarget).mockReturnValue({
      kind: "server",
      threadRef: { environmentId: routeThread.environmentId, threadId: routeThread.id },
    });
    const routeReveal = { observedKey: null, pendingKey: null };
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={routeReveal} />
      </SidebarProvider>,
    );
    const vandelaySettled = screen.getByRole("button", { name: "Settled · 2", exact: true });
    await expect.element(vandelaySettled).toHaveAttribute("aria-expanded", "false");
    await expect
      .element(screen.getByText("Thread 10", { exact: true }).first())
      .toBeInTheDocument();
    expect(lastRowProps("thread-10")?.variantAction).toBe("unsettle");

    const rail = screen.getByTestId("sidebar-client-rail");
    await userEvent.click(rail.getByRole("button", { name: /^Vandelay/ }));
    await expect
      .element(screen.getByRole("button", { name: "Settled · 1", exact: true }))
      .not.toBeInTheDocument();
    await expect.element(vandelaySettled).toBeInTheDocument();
    await expect.element(screen.getByTestId("sidebar-settled-header")).not.toBeInTheDocument();

    // Hover reveals the control; a direct click is what a hover then click sends.
    const unsettleButton = screen
      .getByTestId("sidebar-row-folder")
      .filter({ hasText: "Thread 10" })
      .getByRole("button", { name: "Un-settle thread" })
      .element() as HTMLElement;
    await act(() => unsettleButton.click());
    expect(unsettleThread).toHaveBeenCalledWith({
      environmentId: routeThread.environmentId,
      threadId: routeThread.id,
    });

    // Un-settling moves the thread back to its folder's active list.
    vi.mocked(useQuietThreadShells).mockReturnValue(
      threads.map((thread) =>
        thread.id === "thread-10" ? { ...thread, settledOverride: null, settledAt: null } : thread,
      ),
    );
    await screen.rerender(
      <SidebarProvider>
        <Sidebar routeReveal={routeReveal} />
      </SidebarProvider>,
    );
    await expect
      .element(screen.getByRole("button", { name: "Settled · 1", exact: true }))
      .toBeInTheDocument();
    await expect
      .element(screen.getByText("Thread 10", { exact: true }).first())
      .toBeInTheDocument();
    expect(lastRowProps("thread-10")).toMatchObject({
      variantAction: "settle",
      navigationParent: expect.stringMatching(/^folder:/),
    });
  });

  it("hides an unpinned project with only settled threads, its history back on the shelf", async () => {
    using stack = new DisposableStack();
    const { app, infra, solo, umbrella, threads } = setupClientFolders(stack, {
      settled: true,
      umbrellaPinned: false,
    });
    const legacy = { ...project("acme-legacy"), title: "Acme · Legacy" };
    vi.mocked(useProjects).mockReturnValue([app, infra, solo, umbrella, legacy]);
    vi.mocked(useQuietThreadShells).mockReturnValue([
      ...threads,
      settledShell(legacy.id, 15, "2026-03-06T10:00:00.000Z"),
    ]);
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const rail = screen.getByTestId("sidebar-client-rail");
    await expect.element(rail.getByRole("button", { name: /^Acme/ })).toBeInTheDocument();
    // Inbox, All, Acme and Vandelay: Umbrella has nothing pinned and nothing active.
    expect(rail.getByRole("button").all()).toHaveLength(4);
    await expect.element(rail.getByRole("button", { name: /^Umbrella/ })).not.toBeInTheDocument();
    await expect
      .element(
        screen.getByTestId("sidebar-project-folder").getByRole("button", { name: /^Umbrella/ }),
      )
      .not.toBeInTheDocument();
    // Vandelay still has an active thread, so its folder keeps its Settled row.
    await expect
      .element(screen.getByRole("button", { name: "Settled · 2", exact: true }))
      .toBeInTheDocument();
    await expect
      .element(screen.getByRole("button", { name: "Settled · 1", exact: true }))
      .not.toBeInTheDocument();
    const shelf = screen.getByTestId("sidebar-settled-shelf-toggle");
    // Umbrella's, Legacy's and the projectless thread; Acme App's stays in its folder.
    await vi.waitFor(() => expect(shelf.element().textContent).toMatch(/(^|\D)3$/));

    // Inside the picked client, the hidden repository's thread stays on the shelf too.
    await userEvent.click(rail.getByRole("button", { name: /^Acme/ }));
    await expect.element(screen.getByRole("button", { name: /^App/ })).toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: /^Infra/ })).toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: /^Legacy/ })).not.toBeInTheDocument();
    await vi.waitFor(() => expect(shelf.element().textContent).toMatch(/(^|\D)1$/));
    // The shelf's open state is stored, so an earlier test may have left it open.
    if (shelf.element().getAttribute("aria-expanded") !== "true") await userEvent.click(shelf);
    await expect
      .element(screen.getByText("Thread 15", { exact: true }).first())
      .toBeInTheDocument();

    // Without client folders the sidebar is as before.
    await act(() =>
      writeLocalStorageValue(CLIENT_FOLDERS_ENABLED_KEY, false, false, Schema.Boolean),
    );
    await expect.element(rail).not.toBeInTheDocument();
    expect(screen.getByTestId("sidebar-project-folder").all()).toHaveLength(3);
    await vi.waitFor(() =>
      expect(screen.getByTestId("sidebar-settled-shelf-toggle").element().textContent).toMatch(
        /(^|\D)6$/,
      ),
    );
  });

  it("shows an unpinned project in the rail and the tree while it has an active thread", async () => {
    using stack = new DisposableStack();
    const { umbrella, threads } = setupClientFolders(stack, {
      settled: true,
      umbrellaPinned: false,
    });
    vi.mocked(useQuietThreadShells).mockReturnValue([...threads, threadShell(umbrella.id, 16)]);
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    await expect
      .element(screen.getByTestId("sidebar-client-rail").getByRole("button", { name: /^Umbrella/ }))
      .toBeInTheDocument();
    await expect
      .element(
        screen.getByTestId("sidebar-project-folder").getByRole("button", { name: /^Umbrella/ }),
      )
      .toBeInTheDocument();
    await expect
      .element(screen.getByText("Thread 16", { exact: true }).first())
      .toBeInTheDocument();
    await expect
      .element(screen.getByRole("button", { name: "Settled · 1", exact: true }))
      .toBeInTheDocument();
  });

  it("drops an unpinned client from the rail live, falling back to All for good", async () => {
    using stack = new DisposableStack();
    const { app, infra, solo, umbrella, threads } = setupClientFolders(stack, { settled: true });
    const routeReveal = { observedKey: null, pendingKey: null };
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={routeReveal} />
      </SidebarProvider>,
    );
    const rail = screen.getByTestId("sidebar-client-rail");
    const umbrellaEntry = rail.getByRole("button", { name: /^Umbrella/ });
    const all = rail.getByRole("button", { name: "All", exact: true });
    const umbrellaFolder = screen
      .getByTestId("sidebar-project-folder")
      .getByRole("button", { name: /^Umbrella/ });
    await userEvent.click(umbrellaEntry);
    await expect.element(umbrellaEntry).toHaveAttribute("aria-pressed", "true");
    await expect
      .element(screen.getByText("Thread 3", { exact: true }).first())
      .not.toBeInTheDocument();

    const rerenderWith = async (
      pinnedAt: string | null,
      extraThreads: readonly EnvironmentThreadShell[] = [],
    ) => {
      vi.mocked(useProjects).mockReturnValue([app, infra, solo, { ...umbrella, pinnedAt }]);
      vi.mocked(useQuietThreadShells).mockReturnValue([...threads, ...extraThreads]);
      await screen.rerender(
        <SidebarProvider>
          <Sidebar routeReveal={routeReveal} />
        </SidebarProvider>,
      );
    };
    await rerenderWith(null);
    await expect.element(umbrellaEntry).not.toBeInTheDocument();
    await expect.element(all).toHaveAttribute("aria-pressed", "true");
    await expect.element(screen.getByText("Thread 3", { exact: true }).first()).toBeInTheDocument();
    await expect.element(umbrellaFolder).not.toBeInTheDocument();

    // Pinned back, it returns in its place without taking the view back.
    await rerenderWith("2026-01-03T00:00:00.000Z");
    await expect.element(umbrellaEntry).toBeInTheDocument();
    await expect.element(umbrellaFolder).toBeInTheDocument();
    await expect.element(umbrellaEntry).toHaveAttribute("aria-pressed", "false");
    await expect.element(all).toHaveAttribute("aria-pressed", "true");
    await expect.element(screen.getByText("Thread 3", { exact: true }).first()).toBeInTheDocument();

    // An active thread brings it back too, and the view stays on All.
    await userEvent.click(umbrellaEntry);
    await expect.element(umbrellaEntry).toHaveAttribute("aria-pressed", "true");
    await rerenderWith(null);
    await expect.element(umbrellaEntry).not.toBeInTheDocument();
    await expect.element(all).toHaveAttribute("aria-pressed", "true");
    await rerenderWith(null, [threadShell(umbrella.id, 16)]);
    await expect.element(umbrellaEntry).toBeInTheDocument();
    await expect.element(umbrellaEntry).toHaveAttribute("aria-pressed", "false");
    await expect.element(all).toHaveAttribute("aria-pressed", "true");
    await expect.element(screen.getByText("Thread 3", { exact: true }).first()).toBeInTheDocument();
  });

  it("follows an unpinned client's threads as they settle, snooze and wake", async () => {
    using stack = new DisposableStack();
    const { umbrella, threads } = setupClientFolders(stack, {
      settled: true,
      umbrellaPinned: false,
    });
    const routeReveal = { observedKey: null, pendingKey: null };
    const rerenderWith = async (umbrellaThread: EnvironmentThreadShell) => {
      vi.mocked(useQuietThreadShells).mockReturnValue([...threads, umbrellaThread]);
      await screen.rerender(
        <SidebarProvider>
          <Sidebar routeReveal={routeReveal} />
        </SidebarProvider>,
      );
    };
    const active = threadShell(umbrella.id, 16);
    vi.mocked(useQuietThreadShells).mockReturnValue([...threads, active]);
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={routeReveal} />
      </SidebarProvider>,
    );
    const rail = screen.getByTestId("sidebar-client-rail");
    const umbrellaEntry = rail.getByRole("button", { name: /^Umbrella/ });
    const all = rail.getByRole("button", { name: "All", exact: true });
    const umbrellaFolder = screen
      .getByTestId("sidebar-project-folder")
      .getByRole("button", { name: /^Umbrella/ });
    await userEvent.click(umbrellaEntry);
    await expect.element(umbrellaEntry).toHaveAttribute("aria-pressed", "true");

    // Settled, its last active thread takes the client out of the rail; the view falls back.
    await rerenderWith({
      ...active,
      settledOverride: "settled",
      settledAt: "2026-03-07T10:00:00.000Z",
    });
    await expect.element(umbrellaEntry).not.toBeInTheDocument();
    await expect.element(all).toHaveAttribute("aria-pressed", "true");
    await expect.element(umbrellaFolder).not.toBeInTheDocument();
    await expect.element(screen.getByText("Thread 3", { exact: true }).first()).toBeInTheDocument();

    // Snoozed is parked too.
    await rerenderWith({ ...active, snoozedUntil: "2099-01-01T00:00:00.000Z" });
    await expect.element(umbrellaEntry).not.toBeInTheDocument();
    await expect.element(umbrellaFolder).not.toBeInTheDocument();

    // Active again, it returns without taking the view back.
    await rerenderWith(active);
    await expect.element(umbrellaEntry).toBeInTheDocument();
    await expect.element(umbrellaFolder).toBeInTheDocument();
    await expect.element(umbrellaEntry).toHaveAttribute("aria-pressed", "false");
    await expect.element(all).toHaveAttribute("aria-pressed", "true");
  });

  it("drops a vanished client's projects from the filter when the rail falls back to All", async () => {
    using stack = new DisposableStack();
    const { app, infra, solo, umbrella } = setupClientFolders(stack, { settled: true });
    const routeReveal = { observedKey: null, pendingKey: null };
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={routeReveal} />
      </SidebarProvider>,
    );
    const rail = screen.getByTestId("sidebar-client-rail");
    await userEvent.click(rail.getByRole("button", { name: /^Umbrella/ }));
    await act(() =>
      useUiStateStore.setState({ sidebarProjectScopeKeys: [derivePhysicalProjectKey(umbrella)] }),
    );
    await expect
      .element(screen.getByText("Thread 3", { exact: true }).first())
      .not.toBeInTheDocument();

    vi.mocked(useProjects).mockReturnValue([app, infra, solo, { ...umbrella, pinnedAt: null }]);
    await screen.rerender(
      <SidebarProvider>
        <Sidebar routeReveal={routeReveal} />
      </SidebarProvider>,
    );
    await expect
      .element(rail.getByRole("button", { name: "All", exact: true }))
      .toHaveAttribute("aria-pressed", "true");
    await expect.poll(() => useUiStateStore.getState().sidebarProjectScopeKeys).toEqual([]);
    await expect.element(screen.getByText("Thread 3", { exact: true }).first()).toBeInTheDocument();
    await expect
      .element(
        screen.getByTestId("sidebar-project-folder").getByRole("button", { name: /^Umbrella/ }),
      )
      .not.toBeInTheDocument();
  });

  it("keeps All in the rail while no project is pinned or active", async () => {
    using stack = new DisposableStack();
    const { threads } = setupClientFolders(stack, { settled: true, umbrellaPinned: false });
    vi.mocked(useQuietThreadShells).mockReturnValue(
      threads.filter((thread) => thread.settledOverride === "settled"),
    );
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const rail = screen.getByTestId("sidebar-client-rail");
    await expect.element(rail).toBeInTheDocument();
    await expect
      .element(rail.getByRole("button", { name: "All", exact: true }))
      .toHaveAttribute("aria-pressed", "true");
    expect(rail.getByRole("button").all()).toHaveLength(2);
    expect(screen.getByTestId("sidebar-project-folder").all()).toHaveLength(0);
  });

  it("shows the folder of an unpinned project whose only live thread is pinned", async () => {
    using stack = new DisposableStack();
    const { umbrella, threads } = setupClientFolders(stack, {
      settled: true,
      umbrellaPinned: false,
    });
    vi.mocked(useQuietThreadShells).mockReturnValue([
      ...threads.filter((thread) => thread.projectId !== umbrella.id),
      { ...threadShell(umbrella.id, 16), pinnedAt: "2026-03-08T10:00:00.000Z" },
    ]);
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const rail = screen.getByTestId("sidebar-client-rail");
    const umbrellaFolder = screen
      .getByTestId("sidebar-project-folder")
      .getByRole("button", { name: /^Umbrella/ });
    await expect.element(rail.getByRole("button", { name: /^Umbrella/ })).toBeInTheDocument();
    await expect.element(umbrellaFolder).toBeInTheDocument();
    await userEvent.click(rail.getByRole("button", { name: /^Umbrella/ }));
    await expect.element(umbrellaFolder).toBeInTheDocument();
  });

  it("pages a folder's long settled list like the shelf", async () => {
    using stack = new DisposableStack();
    const { solo, threads } = setupClientFolders(stack, { settled: true });
    const many = Array.from({ length: 12 }, (_, index) =>
      settledShell(
        solo.id,
        20 + index,
        `2026-04-${String(index + 1).padStart(2, "0")}T10:00:00.000Z`,
      ),
    );
    vi.mocked(useQuietThreadShells).mockReturnValue([
      ...threads.filter(
        (thread) => thread.projectId !== solo.id || thread.settledOverride === null,
      ),
      ...many,
    ]);
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const vandelaySettled = screen.getByRole("button", { name: "Settled · 12", exact: true });
    await userEvent.click(vandelaySettled);
    await expect
      .element(screen.getByText("Thread 31", { exact: true }).first())
      .toBeInTheDocument();
    await expect
      .element(screen.getByText("Thread 21", { exact: true }).first())
      .not.toBeInTheDocument();
    const more = screen.getByRole("button", { name: "Show 2 more", exact: true });
    await userEvent.click(more);
    await expect
      .element(screen.getByText("Thread 20", { exact: true }).first())
      .toBeInTheDocument();
    await expect.element(more).not.toBeInTheDocument();

    // A new scope starts the page over, as the shelf does.
    await userEvent.click(
      screen.getByTestId("sidebar-client-rail").getByRole("button", { name: /^Vandelay/ }),
    );
    await expect
      .element(screen.getByText("Thread 20", { exact: true }).first())
      .not.toBeInTheDocument();
    await expect.element(more).toBeInTheDocument();
  });

  // regression: #35522 a folder's pager dropped focus while its next page loaded
  it("keeps a folder's settled pager focused while its next page loads", async () => {
    using stack = new DisposableStack();
    const { solo, threads } = setupClientFolders(stack, { settled: true });
    let loading = false;
    const originalShelf = vi.mocked(shelfHooks.useOlderSettledShelf).getMockImplementation()!;
    using _shelf = vi.spyOn(shelfHooks, "useOlderSettledShelf").mockImplementation((input) => ({
      ...originalShelf(input),
      loading,
      retry: () => {
        loading = true;
      },
    }));
    const many = Array.from({ length: 40 }, (_, index) =>
      settledShell(solo.id, 20 + index, `2026-04-01T10:${String(index).padStart(2, "0")}:00.000Z`),
    );
    vi.mocked(useQuietThreadShells).mockReturnValue([
      ...threads.filter(
        (thread) => thread.projectId !== solo.id || thread.settledOverride === null,
      ),
      ...many,
    ]);
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    await userEvent.click(screen.getByRole("button", { name: "Settled · 40", exact: true }));
    const more = screen.getByRole("button", { name: "Show 25 more", exact: true });
    await expect.element(more).toBeInTheDocument();
    const moreButton = more.element() as HTMLButtonElement;
    moreButton.focus();
    await act(() => moreButton.click());
    await expect
      .element(screen.getByRole("button", { name: "Loading", exact: true }))
      .toHaveFocus();
    const listedRows = screen.container.querySelectorAll("[data-thread-item]").length;
    await act(() => moreButton.click());
    expect(screen.container.querySelectorAll("[data-thread-item]")).toHaveLength(listedRows);
  });
});

function pointer(type: string, x: number, y: number) {
  return new PointerEvent(type, {
    bubbles: true,
    cancelable: true,
    pointerId: 1,
    isPrimary: true,
    button: 0,
    buttons: type === "pointerup" ? 0 : 1,
    clientX: x,
    clientY: y,
  });
}

function centreOf(element: Element) {
  const bounds = element.getBoundingClientRect();
  return { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
}

/** Drags `source` onto `target`, checks the drop line shows, then releases. */
async function dragOnto(
  source: Element,
  target: Element,
  options: { readonly beforeRelease?: (point: { x: number; y: number }) => Promise<void> } = {},
) {
  const from = centreOf(source);
  const to = centreOf(target);
  let at = from;
  using _release = {
    [Symbol.dispose]: () => document.dispatchEvent(pointer("pointerup", at.x, at.y)),
  };
  await act(() => {
    source.dispatchEvent(pointer("pointerdown", from.x, from.y));
    document.dispatchEvent(pointer("pointermove", from.x, from.y + 10));
  });
  await act(() => {
    document.dispatchEvent(pointer("pointermove", to.x, to.y));
  });
  at = to;
  await expect.element(page.getByTestId("sidebar-order-drop-line")).toBeInTheDocument();
  if (options.beforeRelease) await options.beforeRelease(to);
}

// Inbox and All carry no order id: neither moves, and both read by their place.
const railOrderIds = () =>
  [...document.querySelectorAll<HTMLElement>('[data-testid="sidebar-client-rail"] li')].map(
    (item) =>
      item.dataset.sidebarOrderId ??
      (item.querySelector("[data-rail-entry]")?.getAttribute("data-rail-entry") || "all"),
  );
const treeOrderIds = (level: string) =>
  [...document.querySelectorAll<HTMLElement>(`button[data-sidebar-order-level="${level}"]`)].map(
    (button) => button.dataset.sidebarOrderId,
  );

const renderSidebar = () =>
  render(
    <SidebarProvider>
      <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
    </SidebarProvider>,
  );

describe("boring sidebar client folder order", () => {
  it("reorders rail entries by drag, keeping All first and the tree in step", async () => {
    using stack = new DisposableStack();
    setupClientFolders(stack, { withProjectGroup: true });
    await using screen = await renderSidebar();
    const rail = screen.getByTestId("sidebar-client-rail");
    const railButton = (name: RegExp) => rail.getByRole("button", { name });
    await expect.element(railButton(/^Vandelay/)).toBeInTheDocument();
    const [, , acmeId, northwindId, vandelayId] = railOrderIds();
    expect(treeOrderIds("rail")).toEqual([acmeId, northwindId, vandelayId]);

    await dragOnto(railButton(/^Vandelay/).element(), railButton(/^Acme/).element());
    await vi.waitFor(() =>
      expect(railOrderIds()).toEqual(["inbox", "all", vandelayId, acmeId, northwindId]),
    );
    await expect.element(railButton(/^All/)).toHaveAttribute("aria-pressed", "true");
    expect(treeOrderIds("rail")).toEqual([vandelayId, acmeId, northwindId]);

    // Neither "Inbox" nor "All" is a drag source.
    using _release = {
      [Symbol.dispose]: () => document.dispatchEvent(pointer("pointerup", 0, 0)),
    };
    const acme = centreOf(railButton(/^Acme/).element());
    for (const fixed of [/^Inbox/, /^All/]) {
      const from = centreOf(railButton(fixed).element());
      await act(() => {
        railButton(fixed)
          .element()
          .dispatchEvent(pointer("pointerdown", from.x, from.y));
        document.dispatchEvent(pointer("pointermove", from.x, from.y + 10));
        document.dispatchEvent(pointer("pointermove", acme.x, acme.y));
      });
      await expect.element(page.getByTestId("sidebar-order-drop-line")).not.toBeInTheDocument();
      await act(() => document.dispatchEvent(pointer("pointerup", acme.x, acme.y)));
    }
    expect(railOrderIds()).toEqual(["inbox", "all", vandelayId, acmeId, northwindId]);
  });

  it("reorders repositories within their client only, without a composer ghost", async () => {
    using stack = new DisposableStack();
    setupClientFolders(stack, { withProjectGroup: true });
    await using screen = await renderSidebar();
    const acme = screen.getByTestId("sidebar-client-folder").filter({ hasText: "Acme" });
    await expect.element(acme.getByRole("button")).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(acme.getByRole("button"));
    await expect.element(acme.getByRole("button")).toHaveAttribute("aria-expanded", "true");
    const app = screen.getByRole("button", { name: /^App/ });
    const infra = screen.getByRole("button", { name: /^Infra/ });
    await expect.element(infra).toBeInTheDocument();
    const [appId, infraId] = treeOrderIds("client:Acme");

    const listBounds = acme.element().closest("ul")!.getBoundingClientRect();
    await dragOnto(infra.element(), app.element(), {
      beforeRelease: async (point) => {
        await act(() =>
          document.dispatchEvent(pointer("pointermove", listBounds.right + 40, point.y)),
        );
        expect(
          document.querySelector('body > div[aria-hidden="true"].pointer-events-none'),
        ).toBeNull();
        await act(() => document.dispatchEvent(pointer("pointermove", point.x, point.y)));
      },
    });
    await vi.waitFor(() => expect(treeOrderIds("client:Acme")).toEqual([infraId, appId]));
    expect((await jumpLabelsByThreadId()).get(ThreadId.make("thread-2"))).toBe(JUMP_1_LABEL);

    // A repository never moves out of its client.
    const vandelay = screen.getByTestId("sidebar-project-folder").filter({ hasText: "Vandelay" });
    {
      const from = centreOf(infra.element());
      const to = centreOf(vandelay.getByRole("button").first().element());
      await act(() => {
        infra.element().dispatchEvent(pointer("pointerdown", from.x, from.y));
        document.dispatchEvent(pointer("pointermove", from.x, from.y + 10));
      });
      await act(() => document.dispatchEvent(pointer("pointermove", to.x, to.y)));
      // The drag is live, yet Vandelay offers no place to land.
      await expect
        .element(screen.getByTestId("sidebar-project-folder").filter({ hasText: "Infra" }))
        .toHaveClass("opacity-50");
      await expect.element(page.getByTestId("sidebar-order-drop-line")).not.toBeInTheDocument();
      await act(() => document.dispatchEvent(pointer("pointerup", to.x, to.y)));
    }
    expect(treeOrderIds("client:Acme")).toEqual([infraId, appId]);
    expect(readOrder()["rail"]).toBeUndefined();
  });

  it("moves the focused header or rail entry one step with Alt+Arrow", async () => {
    using stack = new DisposableStack();
    setupClientFolders(stack, { withProjectGroup: true });
    await using screen = await renderSidebar();
    const rail = screen.getByTestId("sidebar-client-rail");
    await expect.element(rail.getByRole("button", { name: /^Vandelay/ })).toBeInTheDocument();
    const [, , acmeId, northwindId, vandelayId] = railOrderIds();
    const acme = screen
      .getByTestId("sidebar-client-folder")
      .filter({ hasText: "Acme" })
      .getByRole("button");

    await act(() => acme.element().focus());
    await userEvent.keyboard("{Alt>}{ArrowDown}{/Alt}");
    await vi.waitFor(() => expect(treeOrderIds("rail")).toEqual([northwindId, acmeId, vandelayId]));
    await expect.element(acme).toHaveFocus();
    expect(railOrderIds()).toEqual(["inbox", "all", northwindId, acmeId, vandelayId]);

    const railAcme = rail.getByRole("button", { name: /^Acme/ });
    await act(() => railAcme.element().focus());
    await userEvent.keyboard("{Alt>}{ArrowDown}{/Alt}");
    await vi.waitFor(() =>
      expect(railOrderIds()).toEqual(["inbox", "all", northwindId, vandelayId, acmeId]),
    );
    await expect.element(railAcme).toHaveFocus();

    const railNorthwind = rail.getByRole("button", { name: /^Northwind/ });
    await act(() => railNorthwind.element().focus());
    await userEvent.keyboard("{Alt>}{ArrowUp}{/Alt}");
    expect(railOrderIds()).toEqual(["inbox", "all", northwindId, vandelayId, acmeId]);
    await expect.element(railNorthwind).toHaveFocus();

    const railInbox = rail.getByRole("button", { name: /^Inbox/ });
    await act(() => railInbox.element().focus());
    await userEvent.keyboard("{Alt>}{ArrowDown}{/Alt}");
    expect(railOrderIds()).toEqual(["inbox", "all", northwindId, vandelayId, acmeId]);
    await expect.element(railInbox).toHaveFocus();

    // A repository steps within its client.
    await userEvent.click(acme);
    await expect.element(acme).toHaveAttribute("aria-expanded", "true");
    const infra = screen.getByRole("button", { name: /^Infra/ });
    await expect.element(infra).toBeInTheDocument();
    const [appId, infraId] = treeOrderIds("client:Acme");
    await act(() => infra.element().focus());
    await userEvent.keyboard("{Alt>}{ArrowUp}{/Alt}");
    await vi.waitFor(() => expect(treeOrderIds("client:Acme")).toEqual([infraId, appId]));
    await expect.element(infra).toHaveFocus();
    expect(railOrderIds()).toEqual(["inbox", "all", northwindId, vandelayId, acmeId]);
  });

  it("drops a client over an open sibling's folders as after that sibling", async () => {
    using stack = new DisposableStack();
    setupClientFolders(stack, { withProjectGroup: true });
    await using screen = await renderSidebar();
    const header = (name: string) =>
      screen.getByTestId("sidebar-client-folder").filter({ hasText: name }).getByRole("button");
    const northwind = header("Northwind");
    await expect.element(northwind).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(northwind);
    await expect.element(northwind).toHaveAttribute("aria-expanded", "true");
    const atlas = header("Atlas");
    await expect.element(atlas).toBeInTheDocument();
    const [acmeId, northwindId, vandelayId] = treeOrderIds("rail");

    await dragOnto(header("Acme").element(), atlas.element());
    await vi.waitFor(() => expect(treeOrderIds("rail")).toEqual([northwindId, acmeId, vandelayId]));
    expect(railOrderIds()).toEqual(["inbox", "all", northwindId, acmeId, vandelayId]);
  });

  it("resets the order from the rail's context menu", async () => {
    using stack = new DisposableStack();
    setupClientFolders(stack, { withProjectGroup: true });
    setLocalStorageItem(
      CLIENT_FOLDER_ORDER_KEY,
      { rail: ["client:Northwind", "client:Acme"] },
      SidebarClientFolderOrder,
    );
    await using screen = await renderSidebar();
    const rail = screen.getByTestId("sidebar-client-rail");
    await expect.element(rail.getByRole("button", { name: /^Vandelay/ })).toBeInTheDocument();
    expect(railOrderIds().slice(2, 4)).toEqual(["client:Northwind", "client:Acme"]);

    await userEvent.click(rail.getByRole("button", { name: /^All/ }), { button: "right" });
    await userEvent.click(page.getByRole("menuitem", { name: "Reset order" }));
    await vi.waitFor(() =>
      expect(railOrderIds().slice(2, 4)).toEqual(["client:Acme", "client:Northwind"]),
    );
    expect(readOrder()).toEqual({});
  });

  it("keeps the order across a remount", async () => {
    using stack = new DisposableStack();
    setupClientFolders(stack, { withProjectGroup: true });
    {
      await using screen = await renderSidebar();
      const rail = screen.getByTestId("sidebar-client-rail");
      await expect.element(rail.getByRole("button", { name: /^Vandelay/ })).toBeInTheDocument();
      await dragOnto(
        rail.getByRole("button", { name: /^Northwind/ }).element(),
        rail.getByRole("button", { name: /^Acme/ }).element(),
      );
      await vi.waitFor(() =>
        expect(railOrderIds().slice(2, 4)).toEqual(["client:Northwind", "client:Acme"]),
      );
    }

    await using screen = await renderSidebar();
    await expect
      .element(screen.getByTestId("sidebar-client-rail").getByRole("button", { name: /^Vandelay/ }))
      .toBeInTheDocument();
    expect(railOrderIds().slice(2, 4)).toEqual(["client:Northwind", "client:Acme"]);
    expect(treeOrderIds("rail").slice(0, 2)).toEqual(["client:Northwind", "client:Acme"]);
  });

  it("leaves the sidebar unchanged while client folders are off", async () => {
    using stack = new DisposableStack();
    const { solo } = setupClientFolders(stack);
    setLocalStorageItem(CLIENT_FOLDERS_ENABLED_KEY, false, Schema.Boolean);
    setLocalStorageItem(CLIENT_RAIL_SELECTED_KEY, SIDEBAR_INBOX_ID, Schema.NullOr(Schema.String));
    // Vandelay first, by its real id: a leak of the stored order would reorder the folders.
    setLocalStorageItem(
      CLIENT_FOLDER_ORDER_KEY,
      { rail: [sidebarRepositoryOrderId(derivePhysicalProjectKey(solo)), "client:Acme"] },
      SidebarClientFolderOrder,
    );
    await using screen = await renderSidebar();
    const folders = screen.getByTestId("sidebar-project-folder");
    await expect.element(folders.first()).toBeInTheDocument();
    expect(folders.all().map((item) => item.element().textContent?.split(/\d/)[0])).toEqual([
      expect.stringContaining("Acme · App"),
      expect.stringContaining("Acme · Infra"),
      expect.stringContaining("Vandelay"),
    ]);
    expect(screen.getByTestId("sidebar-client-rail").query()).toBeNull();
    expect(document.querySelector("button[data-sidebar-order-level]")).toBeNull();
  });
});

function readOrder(): Record<string, readonly string[]> {
  const raw = localStorage.getItem(CLIENT_FOLDER_ORDER_KEY);
  return raw === null ? {} : JSON.parse(raw);
}

describe("sidebar thread group collapse", () => {
  // regression: #51884 toggling a group in Snoozed collapsed the same group in Active above it
  it("expands a group in Snoozed without collapsing it in Active", async () => {
    using stack = new DisposableStack();
    for (const key of ["t3code:sidebar:collapsed-groups", "t3code:sidebar:snoozed-expanded"]) {
      const previous = window.localStorage.getItem(key);
      stack.defer(() =>
        previous === null
          ? window.localStorage.removeItem(key)
          : window.localStorage.setItem(key, previous),
      );
    }
    window.localStorage.removeItem("t3code:sidebar:collapsed-groups");
    window.localStorage.setItem("t3code:sidebar:snoozed-expanded", "true");

    const proj = project("t3code");
    const group = { id: "shared-group", name: "Shared Group" };
    const thread = (id: string, snoozed: boolean) =>
      makeThreadFixture({
        environmentId: proj.environmentId,
        id: ThreadId.make(id),
        projectId: proj.id,
        title: id,
        group,
        ...(snoozed
          ? { snoozedAt: "2026-01-01T00:00:00.000Z", snoozedUntil: "2099-01-01T00:00:00.000Z" }
          : {}),
      });

    vi.mocked(useProjects).mockReturnValue([proj]);
    vi.mocked(useQuietThreadShells).mockReturnValue([
      thread("active-1", false),
      thread("active-2", false),
      thread("snoozed-1", true),
      thread("snoozed-2", true),
    ]);
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [proj.environmentId, { environment: { environmentId: proj.environmentId } } as never],
      ]),
    );
    vi.mocked(useThreadRouteTarget).mockReturnValue(null);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: { environmentId: proj.environmentId, projectId: proj.id },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: null,
    });

    await using screen = await render(
      <SidebarProvider>
        <div className="flex w-64 min-w-0 flex-col overflow-hidden">
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </div>
      </SidebarProvider>,
    );

    const heading = (section: string) =>
      screen.container.querySelector<HTMLButtonElement>(
        `button[data-sidebar-row="group:${section}:shared-group"]`,
      )!;
    await expect.element(heading("snoozed")).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(heading("snoozed"));
    await expect.element(heading("snoozed")).toHaveAttribute("aria-expanded", "true");
    expect(heading("active").getAttribute("aria-expanded")).toBe("true");
  });
});
