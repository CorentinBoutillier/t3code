import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import { derivePhysicalProjectKey } from "@t3tools/client-runtime/state/project-grouping";
import * as Schema from "effect/Schema";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, fakeTimers, render } from "../../test/render";
import { openCommandPalette } from "../commandPaletteBus";
import { makeThreadFixture } from "../test-fixtures";
import { useHandleNewThread } from "../hooks/useHandleNewThread";
import {
  removeLocalStorageItem,
  setLocalStorageItem,
  writeLocalStorageValue,
} from "../hooks/useLocalStorage";
import { __setClientSettingsForTests, getClientSettings } from "../hooks/useSettings";
import { useThreadRouteTarget } from "../hooks/useThreadRouteTarget";
import { useProjects, useQuietThreadShells } from "../state/entities";
import { useTerminalUiStateStore } from "../terminalUiStateStore";
import { useUiStateStore } from "../uiStateStore";
import type { Project } from "../types";
import Sidebar from "./Sidebar";
import { THREAD_JUMP_HINT_SHOW_DELAY_MS } from "./Sidebar.logic";
import { CLIENT_FOLDERS_ENABLED_KEY } from "./sidebar/clientFolders";
import { SortableThreadRow } from "./sidebar/SidebarThreadRow";
import { SidebarProvider } from "./ui/sidebar";

vi.mock("../state/entities", { spy: true });
vi.mock("../hooks/useHandleNewThread", { spy: true });
vi.mock("../hooks/useThreadRouteTarget", { spy: true });
vi.mock("./sidebar/SidebarThreadRow", { spy: true });
vi.mock(import("../state/server"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig } = await import("@t3tools/shared/keybindings");
  // The desktop defaults: holding Mod alone already matches a thread jump.
  const keybindings = compileResolvedKeybindingsConfig([
    { key: "mod+1", command: "thread.jump.1" },
    { key: "mod+2", command: "thread.jump.2" },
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
    { mode: "boring", count: 2, shift: false, picker: true },
    { mode: "boring", count: 2, shift: true, picker: false },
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
    const beforeRelease = rowRenders();
    await userEvent.keyboard(`{/${modifier}}`);
    expect(rowRenders()).toBeGreaterThan(beforeRelease);
    expect(jumpLabelsSince(beforeRelease)).toEqual([]);
  });
});

function setupClientFolders(stack: DisposableStack, options: { withProjectGroup?: boolean } = {}) {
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
  setLocalStorageItem(CLIENT_FOLDERS_ENABLED_KEY, true, Schema.Boolean);
  const app = { ...project("acme-app"), title: "Acme · App" };
  const infra = { ...project("acme-infra"), title: "Acme · Infra" };
  // Sorts after Acme, so only the closed client's wiring gives its thread a jump.
  const solo = { ...project("zenith"), title: "Zenith" };
  const web = { ...project("atlas-web"), title: "Northwind · Atlas · Web" };
  const site = { ...project("atlas-site"), title: "Northwind · Atlas · Site" };
  const nested = options.withProjectGroup === true;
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
  ];
  const routeThreadRef: ScopedThreadRef = {
    environmentId: app.environmentId,
    threadId: threads[0]!.id,
  };
  vi.mocked(useProjects).mockReturnValue(
    nested ? [app, infra, solo, web, site] : [app, infra, solo],
  );
  vi.mocked(useQuietThreadShells).mockReturnValue(threads);
  vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: routeThreadRef });
  vi.mocked(useHandleNewThread).mockReturnValue({
    activeDraftThread: null,
    activeThread: null,
    defaultProjectRef: { environmentId: app.environmentId, projectId: app.id },
    defaultProjectFallbackReady: true,
    handleNewThread: vi.fn().mockResolvedValue(null),
    routeDraftId: null,
    routeThreadRef,
  });
  return { app };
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
});
