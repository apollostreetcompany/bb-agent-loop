// @vitest-environment jsdom
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { useLayoutEffect } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import * as sdk from "@get-bb/plugin-sdk/app";
import { experimental_makePanelController } from "@get-bb/plugin-sdk/testing";
import {
  loadPluginApp, mountPluginContentScripts, renderSlot, type PluginRpcTestHandlers,
  type RenderedSlot, type RenderSlotOptions,
} from "@get-bb/plugin-sdk/testing/app";
import definition from "../app";
import {
  decisionDetailSchema, decisionSummarySchema, rpcContract,
  type CompanyHealthDetail, type DecisionDetail, type DecisionStatus, type FunctionHealth, type RpcContract,
  type VisualArtifact,
} from "../lib/contract";
import { setProject } from "../components/shared/navigation";
import { Artifact } from "../components/visual/artifact";
import { dataUriBytes, MAX_SKETCH_BYTES } from "../components/visual/sketchpad";
import { ANCHOR_HIGHLIGHT_MS, ANCHOR_TTL_MS, clearPendingAnchor, setPendingAnchor } from "../components/shared/anchor";
import { ADVANCE_DELAY_MS, UNDO_WINDOW_MS, flushPendingPick } from "../components/loop/undo-queue";

vi.mock("sonner", () => ({ toast: {
  success: vi.fn(() => "receipt"), error: vi.fn(), dismiss: vi.fn(),
} }));
vi.mock(import("@get-bb/plugin-sdk/app"), async original => {
  const api = await original();
  return { ...api, experimental_useQuestionFormHost: vi.fn(api.experimental_useQuestionFormHost) };
});

// The public CapturedPluginApp type doesn't list commands. Capture them at
// registration time, still forwarding each registration to BB's validator.
const commands: sdk.PluginCommandRegistration[] = [];
const app = await loadPluginApp({
  __bbPluginApp: true,
  setup(builder: sdk.PluginAppBuilder) {
    definition.setup({
      ...builder, commands: { register(command) {
        commands.push(command);
        builder.commands.register(command);
      } },
    });
  },
});
const [decisions, companyPanel] = app.navPanels;
const [overlay] = app.appOverlays;
const [pending] = app.pendingInteractions;
const [home] = app.homepageSections;
const now = Date.now();
const metrics: VisualArtifact = {
  kind: "cards", title: "Release tests", items: [
    { label: "Tests", value: "40", detail: "All passing", tone: "positive" },
    { label: "Shared links", value: "1.4s", tone: "neutral" },
  ],
};

function decision(changes: Partial<DecisionDetail> = {}): DecisionDetail {
  const variant = changes.variant ?? "compare";
  const labels = variant === "ship" ? ["Ship it"] :
    variant === "compare" ? ["Tin label", "Bold zine"] : ["Photo first", "Story first", "Quiet grid"];
  const options = changes.options ?? labels.map((label, index) => ({
    key: "ABCDE"[index], id: `choice-${index}`, label, summary: `Summary for ${label}`,
    notes: `Details for ${label}`, recommended: variant === "compare" && index === 1, votes: index,
    preview: variant === "ship" ? null : {
      kind: "html" as const, inlineHtml: `<article>${label} preview</article>`, title: `Preview of ${label}`,
    },
  }));
  return decisionDetailSchema.parse({
    id: "cover", shortNum: 118, projectId: "paper", projectName: "Paper Press", threadId: "thread-1",
    crewName: "studio", memberAddress: "cover-design@studio", agentName: "cover-design", providerId: "codex",
    functionName: "Design", sourceKind: "native_async", sourceRef: null, variant,
    subject: "Which cover for issue 14?", header: "Two directions from the brief.", estimatedMinutes: 1,
    urgency: "normal", mode: "async", status: "open", unread: true, optionCount: options.length,
    optionPreviews: options.map(({ key, id, label, recommended }) => ({ key, id, label, recommended })),
    selectedOptionId: null, selectedOptionKey: null, selectedOptionLabel: null,
    agentChosenOptionId: null, agentChosenOptionKey: null, agentChosenOptionLabel: null, agentCustomChoiceLabel: null,
    agentUpdateNote: null, agentUpdatedAt: null, reversedToOptionId: null, reversedToOptionKey: null,
    reversedToOptionLabel: null, reversalMessage: null, reversedAt: null, commentPinCount: 0, deliveryStatus: "none",
    expiresAt: null, decidedAt: null, expiredAt: null, createdAt: now - 180_000, updatedAt: now - 120_000,
    contextMarkdown: "The printer needs a cover by noon.", visualArtifact: metrics, options, fallbackOptionId: null,
    humanNote: null, commentPins: [], agentUpdateArtifact: null, events: [], deliveryError: null, ...changes,
  });
}
const compare = decision();
const stage = decision({
  id: "shirt", shortNum: 121, variant: "stage", subject: "Overshirt product page",
  header: "Which take should go live?", agentName: "product-pages", threadId: "thread-2",
});
const ship = decision({
  id: "release", shortNum: 124, variant: "ship", subject: "Ship the issue?",
  primaryActionVerb: "Ship it", threadId: "thread-3", projectName: "Northwind", projectId: "shop",
});
const expired = decision({
  id: "expired", status: "expired", agentChosenOptionId: "choice-1",
  agentChosenOptionKey: "B", agentChosenOptionLabel: "Bold zine", agentUpdateNote: "Matched the brief and passed staging checks.",
  agentUpdatedAt: now - 80_000, expiredAt: now - 100_000,
});
const flight = decision({
  id: "active", subject: "Update the masthead", status: "in_progress",
  progressLines: [{ kind: "thinking", text: "Reading the comments", at: now }],
});
const filmUrl = "/api/v1/plugins/loop-test/http/video?id=vid_lighthouse";
const posterUrl = "/api/v1/plugins/loop-test/http/asset?id=art_poster";
// Sent as compare on purpose: a film must never sit inside a one-tap Compare tile.
const film = decision({
  id: "film", shortNum: 130, variant: "compare", subject: "Lighthouse film", header: "Can Lighthouse go out?",
  visualArtifact: { kind: "video", url: filmUrl, posterUrl, title: "Lighthouse", caption: "Final cut, 23 minutes" },
  options: [
    { key: "A", id: "go", label: "GO", summary: "Publish as cut", notes: null, recommended: true, votes: 0, preview: null },
    { key: "B", id: "hold", label: "NO GO", summary: "Hold for fixes", notes: null, recommended: false, votes: 0, preview: null },
  ],
});

type Driver = RenderSlotOptions<RpcContract>;
type Handlers = Partial<PluginRpcTestHandlers<RpcContract>>;
function result(d: DecisionDetail, status: DecisionStatus = "decided") {
  return {
    decision: { ...d, status }, delivery: { status: "delivered" as const, channel: "thread", detail: null },
    toastMessage: "Sent",
  };
}

// Exercise the real SDK query client, schema validation, mutation predictions
// and rollback. Only the remote transport and its records are test doubles.
function host(records: DecisionDetail[], extras: Handlers = {}): Driver {
  const find = (id: string) => records.find(d => d.id === id) ?? null;
  const tally = (status: DecisionStatus) => records.filter(d => d.status === status).length;
  function countsBy(field: "projectId" | "threadId") {
    const map: Record<string, number> = {};
    for (const d of records) {
      const key = d[field];
      if (d.status === "open" && key) map[key] = (map[key] ?? 0) + 1;
    }
    return map;
  }
  const unexpected = (): never => { throw new Error("Unexpected RPC in the current UI flow"); };
  const rpc: PluginRpcTestHandlers<RpcContract> = {
    updateExpired: unexpected, getCompanyHealth: unexpected, setProjectMetric: unexpected,
    deleteProjectMetric: unexpected, syncNow: unexpected,
    counts: () => ({
      needsYou: tally("open"), urgent: records.filter(d => d.status === "open" && d.urgency === "urgent").length,
      inProgress: tally("in_progress"), expired: tally("expired"), expiredNeedsReview: tally("expired"),
      decided: tally("decided") + tally("reversed"), withdrawn: tally("withdrawn"), expiringSoon: 0, byProject: countsBy("projectId"), byThread: countsBy("threadId"),
    }),
    listDecisions({ tab, projectId, threadId, search, expiredOnly, limit = 100, offset = 0 }) {
      const rows = records.filter(d => (!projectId || d.projectId === projectId) && (!threadId || d.threadId === threadId) &&
        (!search || d.subject.toLowerCase().includes(search.toLowerCase())) && (!expiredOnly || d.status === "expired") &&
        (tab === "all" || (tab === "in_progress" ? d.status === "in_progress" :
          tab === "expired_decided" ? ["expired", "decided", "reversed", "withdrawn"].includes(d.status) : d.status === "open")));
      return { items: rows.slice(offset, offset + limit).map(d => decisionSummarySchema.parse(d)), total: rows.length };
    },
    getDecision: ({ id }) => ({ decision: find(id) }),
    getDecisionsByIds: ({ keys }) => Object.fromEntries(keys.map(id => [id, find(id)])),
    markRead: () => ({ ok: true }),
    decide: ({ id }) => result(find(id)!),
    ask: ({ id }) => result(find(id)!, "in_progress"),
    reject: ({ id }) => result(find(id)!, "in_progress"),
    reverse: ({ id }) => result(find(id)!, "reversed"),
    messageExpired: ({ id }) => result(find(id)!, "expired"),
    sendComments: ({ decisionId }) => result(find(decisionId)!, "in_progress"),
    addCommentPin: ({ decisionId, pinId, ...fields }) => {
      const d = find(decisionId)!;
      const pin = {
        optionId: null, viewportW: null, viewportH: null, ...fields, id: pinId!, author: "You", resolved: false, createdAt: now,
      };
      return { decision: { ...d, commentPins: [pin], commentPinCount: 1 }, pin };
    },
    updateCommentPin: ({ decisionId }) => ({ decision: find(decisionId)! }),
    getProjectPreviewTheme: ({ projectId }) => ({
      projectId, lightCss: "", darkCss: "", customCss: "", source: "none",
    }),
    ...extras,
  };
  return { rpc, pluginId: "loop-test", experimental_rpcContract: rpcContract };
}

function mount(path: string, records = [compare], extras?: Handlers) {
  return renderSlot(decisions, { subPath: path }, host(records, extras));
}
const calls = (slot: RenderedSlot, method: string) => slot.inspection.rpcCalls.filter(call => call.method === method).map(call => call.input);
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const key = (key: string, modifiers: KeyboardEventInit = {}) => fireEvent.keyDown(window, { key, ...modifiers });
const field = () => screen.getByRole("textbox") as HTMLInputElement;
const type = (value: string) => fireEvent.change(field(), { target: { value } });
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

beforeEach(() => {
  void flushPendingPick({ advance: false });
  clearPendingAnchor();
  setProject(null);
  window.history.replaceState({}, "", "/");
  localStorage.clear();
  sessionStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.mocked(sdk.experimental_useQuestionFormHost).mockReset();
  vi.clearAllMocks();
});

describe("BB registration and navigation", () => {
  it("registers real SVGs for BB's rail, agent tab, provider fallback and waiting rows", () => {
    const names = [...app.navPanels, ...app.tabs].map(surface => surface.icon);
    expect(names).toEqual(["agent-loop/inbox", "agent-loop/company", "agent-loop/thread"]);
    for (const name of [...names, "agent-loop/waiting", "agent-loop/provider"]) {
      const entry = app.icons.find(icon => icon.name === name);
      expect(entry, name).toBeDefined();
      const Glyph = entry!.component;
      const { container } = render(<Glyph className="bb-sized" />);
      expect(container.querySelector("svg.bb-sized[stroke=currentColor] path"), name).toBeTruthy();
      expect(container.textContent).toBe("");
    }
  });

  it("registers both panels, their native header hooks, overlay, composer, homepage, chat tab and commands", () => {
    expect(app.navPanels).toMatchObject([
      { id: "decisions", path: "decisions", title: "Decisions", headerContent: expect.any(Function),
        experimental_usePageTitle: expect.any(Function), experimental_useBadge: expect.any(Function) },
      { id: "company", path: "company", title: "Company", headerContent: expect.any(Function),
        experimental_useBadge: expect.any(Function) },
    ]);
    expect(app.appOverlays).toMatchObject([{ id: "loop-dock" }]);
    expect(app.pendingInteractions).toMatchObject([{ id: "decision-card" }]);
    expect(app.homepageSections).toMatchObject([{ id: "decisions-home" }]);
    expect(app.tabs).toMatchObject([{ context: { kind: "nav-panel", panelId: "decisions" }, availability: "action", id: "agent-thread" }]);
    expect(commands.map(c => [c.id, c.defaultShortcut])).toEqual([
      ["open-loop", { key: "l", shift: true, mod: true }],
      ["open-inbox", { key: "i", shift: true, mod: true }],
      ["open-company", { key: "h", shift: true, mod: true }],
      ["toggle-dock", { key: "d", shift: true, mod: true }],
    ]);
  });

  it("keeps the command bridge bound even when the dock is hidden and releases it on unload", async () => {
    window.history.replaceState({}, "", "/plugins/loop-test/decisions/triage");
    const slot = renderSlot(overlay, {}, host([compare]));
    const ctx = { threadId: null, projectId: null, experimental_panel: experimental_makePanelController() } as any;
    await waitFor(() => expect(calls(slot, "counts")).toHaveLength(1));
    expect(slot.queryByTestId("loop-dock")).toBeNull();
    for (const cmd of commands.slice(0, 3)) await cmd.run(ctx);
    expect(slot.inspection.navigateCalls).toMatchObject([
      { path: "decisions", options: { subPath: "triage" } },
      { path: "decisions", options: { subPath: "inbox" } },
      { path: "company" },
    ]);
    act(() => {
      window.history.replaceState({}, "", "/threads/one");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    await slot.findByTestId("loop-dock");
    await act(async () => commands[3].run(ctx));
    expect(localStorage.getItem("loop-test:dock-minimized")).toBe("true");
    expect(slot.getByText("Loop · 1")).toBeTruthy();
    slot.lifecycle.unmount();
    await commands[0].run(ctx);
    expect(slot.inspection.navigateCalls).toHaveLength(3);
  });

  it("displays live counts on Home and sends the project to the same queue", async () => {
    const slot = renderSlot(home, { projectId: "shop" }, host([compare, ship]));
    expect(await slot.findByText("Waiting on you (1)")).toBeTruthy();
    fireEvent.click(button("Start Loop"));
    expect(slot.inspection.navigateCalls).toMatchObject([{ path: "decisions", options: { subPath: "triage" } }]);
    slot.lifecycle.unmount();
    const empty = renderSlot(home, { projectId: null }, host([]));
    await waitFor(() => expect(calls(empty, "counts")).toHaveLength(1));
    expect(empty.container.textContent).toBe("");
  });

  it("renders an urgent badge and clears it after tag invalidation without polling on a realtime hint", async () => {
    const records = [decision({ urgency: "urgent" })];
    const Badge = () => <output>{JSON.stringify(decisions.experimental_useBadge!())}</output>;
    const slot = renderSlot({ component: Badge }, {}, host(records));
    await slot.findByText(/1 decisions waiting/);
    expect(JSON.parse(slot.container.textContent!)).toEqual({ count: 1, tone: "critical", label: "1 decisions waiting" });
    records.length = 0;
    await slot.behavior.emitRealtime("decisions-changed", { changed: true });
    expect(calls(slot, "counts")).toHaveLength(1);
    await slot.behavior.experimental_invalidateRpc(["decisions:counts"]);
    await waitFor(() => expect(slot.container.textContent).toBe("null"));
    expect(calls(slot, "counts")).toHaveLength(2);
  });

  it("opens the native agent tab with the originating thread", async () => {
    const accept = vi.fn(() => true);
    const slot = renderSlot(decisions, { subPath: "triage" },
      { ...host([compare]), experimental_panel: { openTab: accept } });
    fireEvent.click(await slot.findByRole("button", { name: "Open agent thread" }));
    expect(accept).toHaveBeenCalledWith(expect.objectContaining({
      tab: { id: "agent-thread", context: { kind: "nav-panel", panelId: "decisions" }, availability: "action" },
      params: { threadId: "thread-1" },
    }));
    slot.lifecycle.unmount();
    const tab = app.tabs[0];
    if (tab.availability !== "action" || tab.context.kind !== "nav-panel") throw Error("Wrong tab");
    const chat = renderSlot({ component: tab.component as React.ComponentType<sdk.PluginNavPanelProps & { params: sdk.JsonValue }> },
      { subPath: "inbox", params: { threadId: "thread-1" } }, host([]));
    expect(chat.getByTestId("bb-thread-chat").dataset).toMatchObject({ threadId: "thread-1", variant: "compact", layout: "contained" });
  });

  it.each([true, false])("uses BB's clipboard result (%s) and a runtime-scoped encoded link", async success => {
    const record = decision({ id: "a% b" });
    const slot = renderSlot(decisions, { subPath: "inbox/a%25%20b" }, {
      ...host([record]), experimental_copyToClipboard: async () => success,
    });
    fireEvent.click(await slot.findByRole("button", { name: "More actions" }));
    fireEvent.click(button("Copy link"));
    await waitFor(() => expect(slot.inspection.experimental_clipboardWrites).toEqual([
      { text: `${location.origin}/plugins/loop-test/decisions/inbox/a%25%20b` },
    ]));
    if (success) expect(toast.success).toHaveBeenCalledWith("Link copied", { position: "top-center" });
    else {
      expect(toast.error).toHaveBeenCalledWith("Couldn’t copy the link.", { position: "top-center" });
      expect(toast.success).not.toHaveBeenCalled();
    }
  });
});

describe("Rapid triage", () => {
  it("keeps the question mark without repeating the subject as a prompt", async () => {
    const slot = mount("loop", [{ ...ship, subject: "Ship the issue", header: "Ship the issue?" }]);
    const card = await slot.findByTestId("loop-card");
    expect(card.querySelector("h2")?.textContent).toBe("Ship the issue?");
    expect(within(card).getAllByText("Ship the issue?")).toHaveLength(1);
    expect(card.querySelector(".al-prompt")).toBeNull();
  });

  it.each([ship, compare])("compares $variant document titles against the full displayed question", async record => {
    const header = "Should we publish the new cover?";
    const preview = { kind: "markdown" as const, title: header, markdown: "Cover proof" };
    const slot = mount("loop", [{ ...record, subject: "Should we publish…", header,
      visualArtifact: preview, options: record.options.map(o => ({ ...o, preview: o.preview ? preview : null })),
    }]);
    const card = await slot.findByTestId("loop-card");
    expect(card.querySelector("h2")?.textContent).toBe(header);
    expect(within(card).getAllByTestId("bb-markdown")).toHaveLength(record.options.length);
    expect(card.querySelector(".al-document-title")).toBeNull();
  });

  it("reserves the bottom caption for the current choice without repeating its label as a description", async () => {
    localStorage.setItem("loop-test:one-click", "false");
    const options = compare.options.map((o, i) => ({
      ...o, summary: "  " + o.label.replace(" ", "\n  ") + ".  ", notes: i === 0 ? "A smaller margin" : o.label,
    }));
    const slot = mount("loop", [decision({ options })]);
    const card = await slot.findByTestId("loop-card");
    expect(card.querySelector(".al-option-note")).toBeNull();
    fireEvent.click(slot.getByTestId("option-A"));
    expect(card.querySelector(".al-option-note")?.textContent).toBe("A smaller margin");
    slot.lifecycle.unmount();
    for (const [record, label] of [
      [expired, "Agent chose"],
      [decision({ status: "decided", selectedOptionId: "choice-1", selectedOptionLabel: "Bold zine" }), "Your pick"],
    ] as const) {
      const detail = mount(`inbox/${record.id}`, [record]);
      fireEvent.click(await detail.findByRole("button", { name: "Close preview" }));
      const caption = detail.getByTestId("option-B").querySelector(".al-option-caption");
      expect(caption?.lastElementChild?.textContent).toBe(label);
      expect(caption?.firstElementChild?.textContent).toContain("Bold zine");
      detail.lifecycle.unmount();
    }
  });

  it("keeps the last line of the new stage notes inside the card above its footer", async () => {
    let frameGrew!: () => void;
    vi.stubGlobal("ResizeObserver", class {
      constructor(private callback: () => void) {}
      observe(el: Element) { if (el.matches(".al-stage")) frameGrew = this.callback; }
      disconnect() {}
    });
    const slot = mount("triage", [stage]);
    const card = await slot.findByTestId("loop-card");
    const copy = card.querySelector<HTMLElement>(".al-option-note")!;
    const scroll = card.querySelector<HTMLElement>(".al-card-scroll")!;
    Object.defineProperty(scroll, "clientHeight", { value: 470 });
    vi.spyOn(scroll, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 60, 480, 470));
    const bounds = vi.spyOn(copy, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 502, 440, 40));
    fireEvent.click(slot.getByTestId("option-B"));
    expect(copy.textContent).toContain("Details for Story first");
    expect(scroll.scrollTop).toBe(28); // Twelve pixels of hidden copy, then the 16px inset.
    bounds.mockReturnValue(new DOMRect(0, 520, 440, 40));
    act(() => frameGrew());
    expect(scroll.scrollTop).toBe(74);
    bounds.mockReturnValue(new DOMRect(0, 460, 440, 40));
    act(() => frameGrew());
    expect(scroll.scrollTop).toBe(74);
    expect(scroll.nextElementSibling?.matches(".al-actions")).toBe(true);
  });

  it("switches the two visual directions and their notes, then dispatches exactly once on Enter", async () => {
    localStorage.setItem("loop-test:one-click", "false");
    const response = deferred<ReturnType<typeof result>>();
    const slot = mount("loop", [compare, stage], { decide: () => response.promise });
    const card = await slot.findByTestId("loop-card");
    expect(card.dataset.variant).toBe("compare");
    expect(card.querySelectorAll("iframe")).toHaveLength(2);
    expect(slot.getByText("Recommended").closest(".al-option-caption")?.querySelector(".al-option-label")?.textContent)
      .toContain("Bold zine");
    expect(card.querySelector(".al-thumbnail .al-rec")).toBeNull();
    expect(slot.getByTestId("option-B").getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(slot.getByTestId("option-A"));
    expect(slot.getByText("Details for Tin label")).toBeTruthy();
    expect(button(/Go with A/)).toBeTruthy();
    key("B");
    expect(slot.getByText("Details for Bold zine")).toBeTruthy();
    key("1");
    expect(slot.getByTestId("option-A").getAttribute("aria-pressed")).toBe("true");
    key("Enter");
    expect(card.textContent).toBe("✓ Sending to cover-design");
    expect(toast.success).not.toHaveBeenCalled();
    key("Enter", { repeat: true });
    await waitFor(() => expect(calls(slot, "decide")).toEqual([
      { id: "cover", optionId: "choice-0", clientMutationId: expect.any(String) },
    ]));
    await act(async () => response.resolve(result(compare)));
    expect(card.textContent).toBe("✓ Sent to cover-design");
    key("j");
    expect(await slot.findByText(stage.subject)).toBeTruthy();
    expect(calls(slot, "decide")).toHaveLength(1);
  });

  it("shows the receipt for 650 ms and auto-advances without waiting for acknowledgement", async () => {
    const response = deferred<ReturnType<typeof result>>();
    const slot = mount("triage", [compare, stage], { decide: () => response.promise });
    await slot.findByTestId("option-B");
    await waitFor(() => expect(calls(slot, "getDecisionsByIds").length).toBeGreaterThan(0));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    fireEvent.click(button(/Go with B/));
    await act(async () => { await vi.advanceTimersByTimeAsync(649); });
    expect(slot.getByTestId("loop-card").textContent).toContain("Sending to cover-design");
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    vi.useRealTimers();
    expect(await slot.findByText(stage.subject)).toBeTruthy();
    await act(async () => response.resolve(result(compare)));
  });

  it.each([
    { change: "the same decision", index: 0, expected: 9 },
    { change: "a different thread", index: 1, expected: 8 },
  ])("counts a pick once when a counts-only refetch confirms $change before settlement", async ({ index, expected }) => {
    const records = Array.from({ length: 10 }, (_, i) =>
      decision({ id: `decision-${i}`, threadId: `thread-${i}` }));
    const server = deferred<ReturnType<typeof result>>();
    const painted: number[] = [];
    const Page = decisions.component;
    function WithBadge() {
      const count = decisions.experimental_useBadge!()?.count ?? 0;
      useLayoutEffect(() => { painted.push(count); }, [count]);
      return <><output data-testid="badge">{count}</output><Page subPath="triage" /></>;
    }
    const slot = renderSlot({ component: WithBadge }, {}, host(records, { decide: () => server.promise }));
    await slot.findByTestId("option-A");
    const badge = () => slot.getByTestId("badge").textContent;
    await waitFor(() => expect(badge()).toBe("10"));
    painted.length = 0;
    key("Enter");
    await waitFor(() => expect(badge()).toBe("9"));
    expect(calls(slot, "decide")).toMatchObject([{ id: records[0].id }]);
    records[index] = { ...records[index], status: "decided", selectedOptionId: "choice-1" };
    await slot.behavior.experimental_invalidateRpc(["decisions:counts"]);
    expect(calls(slot, "counts")).toHaveLength(2);
    await waitFor(() => expect(badge()).toBe(String(expected)));
    await slot.behavior.experimental_invalidateRpc(["decisions:list", "decision:decision-0"]);
    expect(badge()).toBe(String(expected));
    records[0] = { ...records[0], status: "decided", selectedOptionId: "choice-1" };
    await act(async () => server.resolve(result(records[0])));
    await slot.behavior.experimental_invalidateRpc(["decisions:counts"]);
    expect(badge()).toBe(String(expected));
    expect(painted).toEqual(index === 0 ? [9] : [9, 8]);
  });

  it("keeps two rapid picks in one thread at eight as each server count arrives ahead of its acknowledgement", async () => {
    const records = Array.from({ length: 10 }, (_, i) => decision({ id: `pick-${i}`, subject: `Cover ${i}` }));
    const first = deferred<ReturnType<typeof result>>();
    const second = deferred<ReturnType<typeof result>>();
    const Page = decisions.component;
    const Header = decisions.headerContent!;
    const Surface = () => <><Header subPath="triage" /><Page subPath="triage" /></>;
    const slot = renderSlot({ component: Surface }, {}, {
      ...host(records, { decide: ({ id }) => (id === "pick-0" ? first : second).promise }),
      sdk: { projects: { list: async () => [] } },
    });
    await slot.findByText("Loop (10)");
    await slot.findByText("Cover 0");
    key("Enter");
    await slot.findByText("Loop (9)");
    key("j");
    await slot.findByText("Cover 1");
    key("Enter");
    await slot.findByText("Loop (8)");
    await waitFor(() => expect(calls(slot, "decide")).toMatchObject([{ id: "pick-0" }, { id: "pick-1" }]));
    for (const i of [0, 1]) {
      records[i] = { ...records[i], status: "decided", selectedOptionId: "choice-1" };
      await slot.behavior.experimental_invalidateRpc(["decisions:counts"]);
      await slot.behavior.experimental_invalidateRpc(["decisions:list", `decision:pick-${i}`]);
      expect(button("Loop (8)")).toBeTruthy();
    }
    await act(async () => second.resolve(result(records[1])));
    await act(async () => first.resolve(result(records[0])));
    await slot.behavior.experimental_invalidateRpc(["decisions"]);
    expect(button("Loop (8)")).toBeTruthy();
  });

  it("predicts counts across reads, rolls back an RPC refusal, preserves the draft, then permits retry", async () => {
    localStorage.setItem("loop-test:one-click", "false");
    const server = deferred<ReturnType<typeof result>>();
    const Page = decisions.component;
    function WithBadge() {
      const badge = decisions.experimental_useBadge!();
      return <><output data-testid="badge">{badge?.count ?? 0}</output><Page subPath="triage" /></>;
    }
    const slot = renderSlot({ component: WithBadge }, {}, host([compare], { decide: () => server.promise }));
    await slot.findByTestId("option-A");
    await waitFor(() => expect(slot.getByTestId("badge").textContent).toBe("1"));
    key("A");
    key("n");
    expect(document.activeElement).toBe(field());
    type("Keep the yellow label");
    fireEvent.keyDown(field(), { key: "Enter", metaKey: true });
    expect(slot.getByTestId("loop-card").textContent).toContain("Sending to cover-design");
    await waitFor(() => expect(slot.getByTestId("badge").textContent).toBe("0"));
    expect(calls(slot, "decide")[0]).toMatchObject({ optionId: "choice-0", note: "Keep the yellow label" });
    await act(async () => server.reject(new Error("Server refused the decision")));
    expect(await slot.findByRole("alert")).toBeTruthy();
    await waitFor(() => expect(slot.getByTestId("badge").textContent).toBe("1"));
    expect(field().value).toBe("Keep the yellow label");
    expect(slot.getByTestId("option-A").getAttribute("aria-pressed")).toBe("true");
    expect((button(/Go with A/) as HTMLButtonElement).disabled).toBe(false);
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("Couldn’t send"), expect.objectContaining({ position: "top-center" }));
  });

  it("keeps failed delivery separate from a rejected write", async () => {
    const slot = mount("triage", [compare], {
      decide: () => ({ ...result(compare), delivery: { status: "failed", detail: "Thread closed", channel: "thread" } }),
    });
    await slot.findByTestId("option-B");
    key("Enter");
    expect((await slot.findByRole("alert")).textContent).toContain("Saved, but delivery to cover-design failed.");
    expect(calls(slot, "decide")).toHaveLength(1);
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("Saved, but delivery"), expect.objectContaining({ position: "top-center" }));
  });

  it("selects takes A–E, shows the matching stage and sends the selected take with a note", async () => {
    const extra = ["D", "E"].map(key => ({ ...stage.options[0], id: key, key, label: `Take ${key}` }));
    const slot = mount("triage", [decision({ ...stage, options: [...stage.options, ...extra] })]);
    await slot.findByTestId("option-C");
    expect(slot.getByTestId("loop-card").dataset.variant).toBe("stage");
    for (const [index, letter] of ["A", "B", "C", "D", "E"].entries()) {
      key(letter);
      expect(slot.getByTestId(`option-${letter}`).getAttribute("aria-pressed")).toBe("true");
      key("1");
      key(String(index + 1));
      expect(button(new RegExp(`Go with ${letter}`))).toBeTruthy();
    }
    fireEvent.click(slot.getByTestId("option-C"));
    expect((slot.getByTitle("Preview of Quiet grid") as HTMLIFrameElement).srcdoc).toContain("Quiet grid preview");
    expect(slot.getByText("Details for Quiet grid")).toBeTruthy();
    type("Use the narrow crop");
    fireEvent.click(button(/Go with C/));
    await waitFor(() => expect(calls(slot, "decide")[0]).toMatchObject({
      id: stage.id, optionId: "choice-2", note: "Use the narrow crop",
    }));
  });

  it("renders a single ship gate with a custom verb and clears the queue without a second prompt", async () => {
    const slot = mount("triage", [{ ...ship, primaryActionVerb: "Merge it" }]);
    await slot.findByText("All passing");
    expect(slot.getByTestId("loop-card").dataset.variant).toBe("ship");
    expect(button("Not yet")).toBeTruthy();
    fireEvent.click(button(/Merge it/));
    await waitFor(() => expect(slot.getByTestId("loop-card").textContent).toBe("✓ Sent to cover-design"));
    expect(calls(slot, "decide")).toHaveLength(1);
    key("ArrowRight");
    expect(await slot.findByText("All clear")).toBeTruthy();
  });

  it.each([
    ["ask", "Ask", "Send question", "Can you try red?", { question: "Can you try red?" }],
    ["reject", "None of these", "Send redirect", "Try a third option", { reason: "Try a third option", close: false }],
    ["reject", "Not yet", "Send redirect", "", { reason: "", close: false }],
  ] as const)("submits %s from %s without accidentally deciding", async (method, trigger, submit, message, payload) => {
    const d = trigger === "Not yet" ? ship : compare;
    const slot = mount("triage", [d]);
    fireEvent.click(await slot.findByRole("button", { name: trigger }));
    expect(document.activeElement).toBe(field());
    if (method === "ask") expect((button(submit) as HTMLButtonElement).disabled).toBe(true);
    type(message);
    fireEvent.click(button(submit));
    await waitFor(() => expect(calls(slot, method)[0]).toMatchObject({ id: d.id, ...payload }));
    expect(calls(slot, "decide")).toHaveLength(0);
  });

  it.each([
    ["Restart the worker?", "Restart the worker? "],
    ["Restart the worker", "Restart the worker?\n"],
    ["Restart the worker?", "Restart the worker\r\n"],
  ])("strips a repeated lead from the prompt for %s with prefix %j", async (subject, lead) => {
    const rest = "Check the logs before resuming the queued work.";
    const slot = mount("loop", [decision({ subject, header: lead + rest })]);
    const card = await slot.findByTestId("loop-card");
    expect(card.querySelector("h2")?.textContent).toBe("Restart the worker?");
    expect(card.querySelector(".al-prompt")?.textContent).toBe(rest);
  });

  it("filters repeated copy before taking three lines for Catch me up", async () => {
    const subject = "Restart the worker?";
    const header = subject + " Check the logs.";
    const contextMarkdown = [subject, " CHECK the logs! ", header, "  First  ", "Second", "Third", "Fourth"].join("\n");
    const slot = mount("loop", [decision({ subject, header, contextMarkdown })]);
    fireEvent.click(await slot.findByRole("button", { name: "Catch me up" }));
    expect(slot.getByTestId("bb-markdown").textContent).toBe("First\nSecond\nThird");
  });

  it("falls back to distinct events when Catch me up repeats the heading", async () => {
    const events = [compare.header, "Proof is ready.", "Proof is ready!"].map((summary, i) => ({
      id: String(i), decisionId: compare.id, actorKind: "agent" as const, actorId: compare.agentName,
      eventType: "source_updated", summary, payload: {}, createdAt: now + i,
    }));
    const slot = mount("loop", [decision({ contextMarkdown: compare.subject, events })]);
    fireEvent.click(await slot.findByRole("button", { name: "Catch me up" }));
    const catchUp = slot.container.querySelector<HTMLElement>(".al-catchup")!;
    expect(within(catchUp).queryByTestId("bb-markdown")).toBeNull();
    expect(within(catchUp).getAllByRole("listitem").map(item => item.textContent)).toEqual(["Proof is ready."]);
    expect(within(catchUp).getByRole("button", { name: "Jump to context" })).toBeTruthy();
  });

  it.each([compare.header, "Printed on linen"])("omits redundant options and empty Catch me up lists for %s", async summary => {
    const options = compare.options.map((o, i) => ({ ...o, summary: i ? summary : o.label + "." }));
    const slot = mount("loop", [decision({ options, contextMarkdown: compare.subject })]);
    fireEvent.click(await slot.findByRole("button", { name: "Catch me up" }));
    const catchUp = slot.container.querySelector<HTMLElement>(".al-catchup")!;
    expect(catchUp.querySelector("ul")?.textContent).toBe(summary === compare.header ? undefined : summary);
    expect(within(catchUp).getByRole("button", { name: "Jump to context" })).toBeTruthy();
  });

  it("reserves C for take C when present and provides context, Ask, Note and redirect shortcuts", async () => {
    const slot = mount("triage", [compare, stage]);
    await slot.findByTestId("option-B");
    key("c");
    expect(slot.getByTestId("bb-markdown").textContent).toBe(compare.contextMarkdown);
    expect(key("Escape")).toBe(false);
    expect(slot.queryByTestId("bb-markdown")).toBeNull();
    key("q");
    expect(field().placeholder).toContain("Ask cover-design");
    fireEvent.keyDown(field(), { key: "Escape" });
    expect(document.activeElement).not.toBe(field());
    key("x");
    expect(field().placeholder).toContain("what to try instead");
    fireEvent.keyDown(field(), { key: "Escape" });
    key("ArrowRight");
    await slot.findByTestId("option-C");
    key("c");
    expect(button(/Go with C/)).toBeTruthy();
    key("C", { shiftKey: true });
    expect(slot.getByTestId("bb-markdown")).toBeTruthy();
    key("k");
    await slot.findByText(compare.subject);
    key("l");
    expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({ path: "decisions", options: { subPath: "inbox/cover" } });
  });

  it("leaves BB modifiers, editable targets, composition and unrelated modals alone", async () => {
    const slot = mount("loop");
    await slot.findByTestId("option-B");
    for (const modifier of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }, { isComposing: true }]) {
      expect(key("a", modifier)).toBe(true);
    }
    const modal = document.createElement("div");
    modal.dataset.bbPortaledOverlay = "";
    document.body.appendChild(modal);
    expect(key("a")).toBe(true);
    modal.remove();
    key("n");
    expect(fireEvent.keyDown(field(), { key: "a" })).toBe(true);
    expect(fireEvent.keyDown(field(), { key: "Enter" })).toBe(true);
    expect(slot.getByTestId("option-B").getAttribute("aria-pressed")).toBe("true");
    expect(calls(slot, "decide")).toHaveLength(0);
    expect(fireEvent.keyDown(field(), { key: "Escape" })).toBe(false);
    slot.lifecycle.unmount();
    expect(key("n")).toBe(true);
  });
});

describe("Decision Inbox", () => {
  const question = "Should we keep the monthly plan visible next to the annual plan on the pricing page when the free trial ends this Friday?";
  it.each([
    ["raw slice", question.slice(0, 120)],
    ["Crew ellipsis", question.slice(0, 119) + "…"],
    ["short ellipsis", "SHOULD we  keep the monthly plan ..."],
  ])("renders a %s question once in the Inbox, detail and Loop", async (_, subject) => {
    expect(question).toHaveLength(121);
    const record = decision({ ...ship, subject, header: question,
      visualArtifact: { kind: "html", inlineHtml: "<p>Plan</p>", ...(subject.endsWith("…") && { title: question }) },
    });
    const slot = mount("inbox", [record]);
    const row = await slot.findByRole("listitem");
    expect(row.querySelector(".al-row-what strong")?.textContent).toBe(question);
    expect(row.querySelector(".al-row-what strong")?.getAttribute("title")).toBe(question);
    expect(row.querySelector(".al-row-what > span")).toBeNull();
    const Page = decisions.component;
    for (const path of ["inbox/release", "loop"]) {
      slot.lifecycle.rerender(<Page subPath={path} />);
      const card = await slot.findByTestId("loop-card");
      expect(card.querySelector("h2")?.textContent).toBe(question);
      expect(card.querySelector(".al-prompt")).toBeNull();
      if (path === "inbox/release") expect(slot.container.querySelector(".al-art-title")?.textContent).toBe("");
    }
    key("f");
    const full = await screen.findByRole("dialog", { name: `Inspect ${question}` });
    expect(full.querySelector(".al-art-title")?.textContent).toBe(question);
  });

  it.each([
    ["Pricing", "Pricing tiers need a third plan"],
    ["Approve pricing", "Approve pricing before Friday so billing can launch."],
  ])("preserves %s when it starts a longer sentence", async (subject, header) => {
    const record = decision({ subject, header });
    const slot = mount("inbox", [record]);
    const row = await slot.findByRole("listitem");
    expect(row.querySelector(".al-row-what strong")?.textContent).toBe(record.subject);
    expect(row.querySelector(".al-row-what > span")?.textContent).toBe(record.header);
    const Page = decisions.component;
    slot.lifecycle.rerender(<Page subPath="inbox/cover" />);
    const card = await slot.findByTestId("loop-card");
    expect(card.querySelector("h2")?.textContent).toBe(record.subject);
    expect(card.querySelector(".al-prompt")?.textContent).toBe(record.header);
  });

  it.each([
    "  Review\n the   margin  ", "Review the Margin", "Ｒｅｖｉｅｗ the margin",
  ])("omits duplicate header %j from the Inbox row and card while preserving the subject", async header => {
    const duplicate = decision({ subject: "Review the margin", header, urgency: "urgent" });
    const slot = mount("inbox", [duplicate]);
    const row = await slot.findByRole("listitem");
    expect(row.querySelector(".al-row-what")?.children).toHaveLength(1);
    expect(row.querySelector(".al-row-what")?.textContent).toBe(duplicate.subject);
    expect(within(row).getByRole("img", { name: "Urgent" }).tagName).toBe("svg");
    fireEvent.click(within(row).getByRole("button"));
    const Page = decisions.component;
    slot.lifecycle.rerender(<Page subPath="inbox/cover" />);
    const card = await slot.findByTestId("loop-card");
    expect(card.querySelector("h2")?.textContent).toBe(duplicate.subject);
    expect(card.querySelector(".al-prompt")).toBeNull();
    const nav = slot.container.querySelector<HTMLElement>(".al-crumbs")!;
    expect(nav.textContent).toBe("Inbox");
    expect(within(nav).getAllByRole("button").map(el => el.getAttribute("aria-label") ?? el.textContent))
      .toEqual(["Inbox", "Previous decision", "Next decision"]);
  });

  it.each([stage, compare, ship])("gives the inspector sole ownership of the $variant preview until closed", async d => {
    const slot = mount(`inbox/${d.id}`, [d]);
    const card = await slot.findByTestId("loop-card");
    expect(card.querySelector(".al-stage, .al-thumbnail, iframe, .al-metrics")).toBeNull();
    expect(slot.container.querySelectorAll(".al-inspect .al-plane-content > *")).toHaveLength(1);
    if (d.variant === "stage") {
      fireEvent.click(slot.getByTestId("option-C"));
      expect(slot.container.querySelectorAll("iframe")).toHaveLength(1);
      expect(slot.container.querySelector<HTMLIFrameElement>(".al-inspect iframe")?.srcdoc).toContain("Quiet grid preview");
    }
    fireEvent.click(button("Close preview"));
    expect(slot.container.querySelector(".al-inspect")).toBeNull();
    expect(card.querySelector(".al-stage, .al-thumbnail")).toBeTruthy();
    fireEvent.click(button("Side view"));
    expect(card.querySelector(".al-stage, .al-thumbnail")).toBeNull();
    expect(slot.container.querySelector(".al-inspect")).toBeTruthy();
  });

  it("keeps exactly one stage preview across the narrow Inbox breakpoint", async () => {
    let resize!: (width: number) => void;
    vi.stubGlobal("ResizeObserver", class {
      constructor(private callback: (entries: { contentRect: { width: number } }[]) => void) {}
      observe(el: HTMLElement) {
        if (el.matches(".al-detail")) resize = width => this.callback([{ contentRect: { width } }]);
      }
      disconnect() {}
    });
    const slot = mount("inbox/shirt", [stage]);
    const card = await slot.findByTestId("loop-card");
    act(() => resize(720));
    expect(card.querySelector(".al-stage iframe")).toBeTruthy();
    expect(slot.container.querySelector(".al-inspect")).toBeNull();
    expect(slot.queryByText("Side view")).toBeNull();
    act(() => resize(950));
    expect(card.querySelector(".al-stage")).toBeNull();
    expect(slot.container.querySelectorAll(".al-inspect iframe")).toHaveLength(1);
  });

  it("shows six row fields and three tab totals, opens split view, and switches to Inspect via its deep link", async () => {
    const slot = mount("inbox", [compare, flight, expired]);
    const inbox = slot.getByTestId("decisions-inbox");
    const row = await within(inbox).findByRole("listitem");
    for (const text of [compare.agentName, compare.subject, compare.header, compare.projectName, "2 options", "2 min ago"]) {
      expect(within(row).getByText(text)).toBeTruthy();
    }
    expect(screen.getByRole("tab", { name: "Needs you 1" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("tab", { name: "In progress 1" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Expired & Decided 1" })).toBeTruthy();
    fireEvent.click(within(row).getByRole("button"));
    expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({ path: "decisions", options: { subPath: "inbox/cover" } });
    const Page = decisions.component;
    slot.lifecycle.rerender(<Page subPath="inbox/cover" />);
    await slot.findByRole("heading", { name: compare.subject });
    expect(slot.container.querySelector(".al-detail[data-split=true] .al-inspect")).toBeTruthy();
    expect(slot.container.querySelector(".al-floating")?.textContent).toContain("Go with B");
    await waitFor(() => expect(calls(slot, "markRead")).toEqual([{ id: compare.id }]));
    fireEvent.click(slot.getByTestId("option-A"));
    expect(slot.container.querySelector<HTMLIFrameElement>(".al-inspect iframe")?.srcdoc).toContain("Tin label preview");
    fireEvent.click(button("Full screen"));
    expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({ path: "decisions", options: { subPath: "decision/cover" } });
    slot.lifecycle.rerender(<Page subPath="decision/cover" />);
    const inspect = await screen.findByTestId("artifact-fullscreen");
    expect(inspect.hasAttribute("data-al-root")).toBe(true);
    expect(inspect.hasAttribute("data-bb-portaled-overlay")).toBe(true);
    expect(inspect.hasAttribute("data-bb-plugin-root")).toBe(true);
    expect(inspect.querySelector<HTMLIFrameElement>("iframe")?.srcdoc).toContain("Tin label preview");
    for (const name of ["Tablet", "Mobile", "Desktop"]) {
      fireEvent.click(within(inspect).getByRole("button", { name }));
      expect(inspect.querySelector(".al-plane")?.getAttribute("data-device")).toBe(name);
    }
    fireEvent.click(button("Close full screen"));
    expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({ options: { subPath: "inbox/cover", replace: true } });
  });

  it("shows actual progress updates, filters by search, and routes the highlighted item into Loop", async () => {
    const slot = mount("inbox", [compare, stage, flight, expired]);
    await slot.findByText(compare.subject);
    fireEvent.click(screen.getByRole("tab", { name: /In progress/ }));
    fireEvent.click(await slot.findByText(flight.subject));
    const Page = decisions.component;
    slot.lifecycle.rerender(<Page subPath="inbox/active" />);
    await slot.findByText("Reading the comments");
    fireEvent.click(button("Inbox"));
    slot.lifecycle.rerender(<Page subPath="inbox" />);
    fireEvent.click(screen.getByRole("tab", { name: /Needs you/ }));
    fireEvent.click(button("Search decisions"));
    const search = screen.getByRole("searchbox");
    fireEvent.change(search, { target: { value: "shirt" } });
    await waitFor(() => expect(slot.queryByText(compare.subject)).toBeNull());
    expect(await slot.findByText(stage.subject)).toBeTruthy();
    expect(calls(slot, "listDecisions")).toContainEqual(expect.objectContaining({ search: "shirt", tab: "needs_you" }));
    fireEvent.keyDown(search, { key: "Escape" });
    key("j");
    key("l");
    expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({ path: "decisions", options: { subPath: "triage" } });
    slot.lifecycle.rerender(<Page subPath="triage" />);
    expect(await slot.findByRole("heading", { name: stage.subject })).toBeTruthy();
  });

  it("windows long lists, scrolls to a new slice, and keeps older expired rows accessible by page", async () => {
    const records = Array.from({ length: 106 }, (_, i) => ({ ...expired, id: `item-${i}`, subject: `Issue ${i}` }));
    const slot = mount("inbox", records);
    fireEvent.click(await slot.findByRole("tab", { name: "Expired & Decided 106" }));
    await slot.findByText("Issue 0");
    expect(slot.getAllByRole("listitem").length).toBeLessThan(50);
    const list = screen.getByRole("list");
    Object.defineProperty(list, "clientHeight", { value: 520 });
    fireEvent.scroll(list, { target: { scrollTop: 52 * 65 } });
    expect(slot.getByText("Issue 68")).toBeTruthy();
    expect(slot.queryByText("Issue 0")).toBeNull();
    fireEvent.click(button("Next page"));
    await slot.findByText("Issue 105");
    expect(calls(slot, "listDecisions").at(-1)).toMatchObject({ offset: 100, tab: "expired_decided" });
    fireEvent.click(button("Expired only"));
    await waitFor(() => expect(calls(slot, "listDecisions").at(-1)).toMatchObject({ offset: 0, expiredOnly: true }));
  });

  it("switches project via the native header and issues a scoped list query", async () => {
    const Header = decisions.headerContent!;
    const Page = decisions.component;
    const Surface = () => <><Header subPath="inbox" /><Page subPath="inbox" /></>;
    const projects = vi.fn().mockResolvedValue([{ id: "paper", name: "Paper Press" }, { id: "shop", name: "Northwind" }]);
    const slot = renderSlot({ component: Surface }, {}, {
      ...host([compare, ship]), sdk: { projects: { list: projects } },
    });
    await screen.findByRole("option", { name: "Northwind" });
    expect(button("Loop (2)")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Project filter"), { target: { value: "shop" } });
    await waitFor(() => expect(calls(slot, "listDecisions")).toContainEqual(expect.objectContaining({ projectId: "shop", tab: "needs_you" })));
    await slot.findByText(ship.subject);
    expect(slot.queryByText(compare.subject)).toBeNull();
    expect(button("Loop (1)")).toBeTruthy();
    fireEvent.click(button("Company"));
    expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({ path: "company", options: { subPath: "shop" } });
  });

  it("preserves malformed percent sequences without crashing and resolves the page title", async () => {
    const slot = mount("inbox/bad%ZZ", [decision({ id: "bad%ZZ" })]);
    await slot.findByRole("heading", { name: compare.subject });
    expect(slot.inspection.experimental_pageTitle).toEqual({ title: "Inbox", windowTitle: compare.subject });
    expect(calls(slot, "getDecision")).toEqual([{ id: "bad%ZZ" }]);
  });
});

function dropPin() {
  fireEvent.click(button("Comment"));
  const layer = screen.getByTestId("comment-pin-layer");
  vi.spyOn(layer, "getBoundingClientRect").mockReturnValue(new DOMRect(100, 50, 800, 400));
  fireEvent.click(layer, { clientX: 300, clientY: 350, detail: 1 });
  const input = screen.getByRole("textbox", { name: "Comment text" });
  fireEvent.change(input, { target: { value: "Move this headline left" } });
  return input;
}
const coordinates = { xPct: 25, yPct: 75, viewportW: 800, viewportH: 400, text: "Move this headline left" };
const pin = { ...coordinates, id: "pin-one", optionId: "choice-1", author: "You", createdAt: now, resolved: false };

describe("Inspect and comment pins", () => {
  it.each([
    [{ kind: "html", inlineHtml: "<article>Plan</article>" }, ""],
    [{ kind: "markdown", markdown: "Plan", title: "  Ship  the\nissue? " }, ""],
    [{ kind: "markdown", markdown: "Plan", title: "Release plan" }, "Release plan"],
    [{ kind: "code", code: "publish()", language: "ts", filename: " publish.ts " }, "publish.ts"],
    [{ kind: "diff", diff: "@@ -1 +1 @@\n-old\n+new", filename: "issue.md" }, "issue.md"],
  ] as const)("keeps only a distinct title or filename in the split toolbar for %j", async (artifact, expected) => {
    const slot = mount("inbox/release", [{ ...ship, visualArtifact: artifact }]);
    await slot.findByRole("heading", { name: ship.subject });
    const title = slot.container.querySelector(".al-inspect-bar .al-art-title")!;
    expect(title.textContent).toBe(expected);
    expect(title.getAttribute("title")).toBe(expected || null);
    expect(slot.container.querySelector(".al-document-title")).toBeNull();
    if (artifact.kind === "html") expect(slot.container.querySelector("iframe")?.title).toBe(ship.subject);
  });

  it.each(["Action details", undefined])("uses one document title in Inspect, including when the title is %s", async title => {
    const approval = decision({
      ...ship, subject: "Read project reports?", primaryActionVerb: "Allow once",
      options: [{ ...ship.options[0], label: "Allow once" }],
      visualArtifact: { kind: "markdown", ...(title && { title }), markdown: "This opens the reports folder." },
    });
    const slot = mount("loop", [approval]);
    await slot.findByTestId("bb-markdown");
    expect(slot.container.querySelector(".al-document-title")?.textContent).toBe(title);
    expect(slot.inspection.experimental_pageTitle).toEqual({ title: "Loop", windowTitle: "Loop" });
    key("f");
    const full = await screen.findByRole("dialog", { name: `Inspect ${title || approval.subject}` });
    expect(full.querySelector(".al-art-title")?.textContent).toBe(title || approval.subject);
    expect(full.querySelector(".al-document-title")).toBeNull();
    expect(full.querySelector(".al-document-body")?.textContent).toBe("This opens the reports folder.");
    expect(full.textContent).not.toContain("Allow once");
  });

  it("saves a normalized pin, switches modes without losing it, and sends the unresolved comments once", async () => {
    const slot = mount("decision/cover");
    const dialog = await screen.findByTestId("artifact-fullscreen");
    expect(within(dialog).queryByTestId("comment-pin-layer")).toBeNull();
    const input = dropPin();
    fireEvent.keyDown(input, { key: "Enter", metaKey: true });
    await waitFor(() => expect(calls(slot, "addCommentPin")).toEqual([{
      ...coordinates, decisionId: "cover", optionId: "choice-1", pinId: expect.any(String),
    }]));
    const drawer = await screen.findByRole("complementary", { name: "Comments" });
    expect(within(drawer).getByText(coordinates.text)).toBeTruthy();
    const marker = button("Comment 1: Move this headline left");
    expect([marker.style.left, marker.style.top]).toEqual(["25%", "75%"]);
    fireEvent.click(button("Interact"));
    expect(screen.queryByTestId("comment-pin-layer")).toBeNull();
    expect(within(drawer).getByText(coordinates.text)).toBeTruthy();
    const note = within(drawer).getByRole("textbox");
    fireEvent.change(note, { target: { value: "Before print" } });
    await waitFor(() => expect((button(/Send 1 comment to cover-design/) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.keyDown(note, { key: "Enter", ctrlKey: true });
    await waitFor(() => expect(calls(slot, "sendComments")).toEqual([{ decisionId: "cover", note: "Before print" }]));
    expect(calls(slot, "decide")).toHaveLength(0);
    expect(slot.getByTestId("loop-card").textContent).toContain("Sent to cover-design");
  });

  it("attaches only open pins to a pick after returning to the card", async () => {
    const resolved = { ...pin, id: "done", text: "Change the ink", resolved: true };
    const slot = mount("triage", [{ ...compare, commentPins: [resolved], commentPinCount: 1 }]);
    await slot.findByTestId("option-A");
    key("f");
    await screen.findByTestId("artifact-fullscreen");
    dropPin();
    fireEvent.click(button("Add comment"));
    await screen.findByText(coordinates.text);
    await waitFor(() => expect((button(/Send 1 comment/) as HTMLButtonElement).disabled).toBe(false));
    const id = (calls(slot, "addCommentPin")[0] as { pinId: string }).pinId;
    fireEvent.click(button("Close full screen"));
    fireEvent.click(button(/Go with B/));
    await waitFor(() => expect(calls(slot, "decide")[0]).toMatchObject({
      commentPins: [{ ...coordinates, id, optionId: "choice-1" }],
    }));
    expect(calls(slot, "sendComments")).toHaveLength(0);
  });

  it("restores an unsaved draft if the pin RPC fails", async () => {
    const slot = mount("decision/cover", [compare], { addCommentPin: () => { throw Error("Pin refused"); } });
    await screen.findByTestId("artifact-fullscreen");
    dropPin();
    fireEvent.click(button("Add comment"));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Comment couldn’t be saved. Try again.", { position: "top-center" }));
    expect((screen.getByLabelText("Comment text") as HTMLTextAreaElement).value).toBe(coordinates.text);
    expect(calls(slot, "sendComments")).toHaveLength(0);
    expect(slot.queryAllByRole("button", { name: /Comment 1:/ })).toHaveLength(0);
  });

  it("edits, resolves and reopens existing pins, and consumes Escape before BB handles it", async () => {
    const slot = mount("triage", [{ ...compare, commentPins: [pin], commentPinCount: 1 }]);
    await slot.findByTestId("option-B");
    key(" ");
    const dialog = await screen.findByTestId("artifact-fullscreen");
    fireEvent.click(button("Comments (1)"));
    fireEvent.click(within(screen.getByRole("complementary", { name: "Comments" })).getByRole("button", { name: "Edit" }));
    const input = screen.getByLabelText("Comment text");
    fireEvent.change(input, { target: { value: "Raise the heading" } });
    fireEvent.click(button("Save"));
    await screen.findByText("Raise the heading");
    fireEvent.click(button("Resolve comment 1"));
    const reopen = await screen.findByRole("button", { name: "Reopen comment 1" });
    await waitFor(() => expect((reopen as HTMLButtonElement).disabled).toBe(false));
    expect(screen.queryByTitle("Show pin")).toBeNull();
    expect(screen.queryByText(/Send 1 comment/)).toBeNull();
    fireEvent.click(reopen);
    await screen.findByRole("button", { name: /Send 1 comment to/ });
    expect(calls(slot, "updateCommentPin")).toMatchObject([
      { decisionId: "cover", pinId: pin.id, text: "Raise the heading" },
      { decisionId: "cover", pinId: pin.id, resolved: true },
      { decisionId: "cover", pinId: pin.id, resolved: false },
    ]);
    expect(fireEvent.keyDown(dialog, { key: "Escape" })).toBe(false);
    expect(screen.queryByRole("complementary")).toBeNull();
    expect(fireEvent.keyDown(dialog, { key: "Escape" })).toBe(false);
    expect(screen.queryByTestId("artifact-fullscreen")).toBeNull();
    expect(slot.inspection.navigateCalls).toEqual([]);
  });
});

describe("Expired decisions and human reversal", () => {
  it("retains expired choices and shows an agent update after invalidation without reloading", async () => {
    const records = [decision({ id: expired.id, status: "expired", expiredAt: now - 100_000 })];
    const slot = mount("inbox", records);
    fireEvent.click(await screen.findByRole("tab", { name: "Expired & Decided 1" }));
    fireEvent.click(await slot.findByText("Expired"));
    expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({ options: { subPath: "inbox/expired" } });
    const Page = decisions.component;
    slot.lifecycle.rerender(<Page subPath="inbox/expired" />);
    const banner = await slot.findByTestId("expired-banner");
    expect(banner.textContent).toContain("No agent choice recorded");
    expect(slot.queryByTestId("reversal-cta")).toBeNull();
    records[0] = { ...expired, version: 2 };
    await slot.behavior.emitRealtime("decisions-changed", { id: "expired" });
    expect(banner.textContent).toContain("No agent choice recorded");
    await slot.behavior.experimental_invalidateRpc(["decision:expired", "decisions:list"]);
    await waitFor(() => expect(banner.textContent).toContain("cover-design chose Option B (Bold zine)"));
    expect(banner.textContent).toContain(expired.agentUpdateNote);
    expect(banner.querySelector("time")?.title).toBe(new Date(expired.agentUpdatedAt!).toLocaleString());
    expect(slot.getByTestId("option-B").textContent).toContain("Agent chose");
    expect(slot.getByTestId("option-B").getAttribute("aria-pressed")).toBe("true");
    expect(slot.queryByTestId("reversal-cta")).toBeNull();
    expect(button(/Send message/)).toBeTruthy();
    expect(slot.getByText("Expired · Chose B")).toBeTruthy();
  });

  it("reverses to another option with a note and the exact pins, moving to In progress optimistically", async () => {
    const d = { ...expired, commentPins: [pin], commentPinCount: 1 };
    const response = deferred<ReturnType<typeof result>>();
    const slot = mount("inbox/expired", [d, flight], { reverse: () => response.promise });
    await slot.findByTestId("expired-banner");
    fireEvent.click(slot.getByTestId("option-A"));
    expect(field().placeholder).toBe("Note for reversal…");
    type("Keep the original colors");
    const cta = slot.getByTestId("reversal-cta");
    expect(cta.textContent).toContain("Reverse to A");
    expect(cta.closest(".al-actions.al-floating")?.children).toHaveLength(2);
    expect(cta.previousElementSibling).toBe(field());
    fireEvent.click(cta);
    expect(slot.getByTestId("loop-card").textContent).toBe("✓ Sending reversal to cover-design");
    expect(toast.success).not.toHaveBeenCalled();
    await waitFor(() => expect(calls(slot, "reverse")).toEqual([{
      id: "expired", reversedToOptionId: "choice-0", message: "Keep the original colors",
      commentPins: [{ ...coordinates, id: "pin-one", optionId: "choice-1" }],
      clientMutationId: expect.any(String),
    }]));
    await waitFor(() => expect(slot.getByText("In progress").textContent).toMatch(/In progress\s*2/));
    expect(calls(slot, "decide")).toHaveLength(0);
    expect(calls(slot, "messageExpired")).toHaveLength(0);
    await act(async () => response.resolve(result(d, "reversed")));
    expect(slot.getByTestId("loop-card").textContent).toBe("✓ Reversal sent to cover-design");
  });

  it("sends a message about the agent’s custom choice without inventing a replacement", async () => {
    const d = { ...expired, agentChosenOptionId: null, agentChosenOptionKey: null,
      agentChosenOptionLabel: null, agentCustomChoiceLabel: "Two-color proof" };
    const slot = mount("inbox/expired", [d]);
    expect((await slot.findByTestId("expired-banner")).textContent).toContain("Two-color proof");
    expect(slot.queryByTestId("reversal-cta")).toBeNull();
    type("Send me the print proof");
    fireEvent.click(button(/Send message/));
    await waitFor(() => expect(calls(slot, "messageExpired")[0]).toMatchObject({ id: d.id, message: "Send me the print proof" }));
    expect(calls(slot, "reverse")).toHaveLength(0);
  });

  it("lets a prior human pick be reversed by keyboard, but never sends the same choice back", async () => {
    const d = decision({ status: "decided", selectedOptionId: "choice-0", selectedOptionKey: "A", selectedOptionLabel: "Tin label" });
    const slot = mount("inbox/cover", [d]);
    await slot.findByTestId("option-A");
    key("Enter");
    expect(slot.queryByTestId("reversal-cta")).toBeNull();
    key("b");
    expect(slot.getByTestId("reversal-cta").textContent).toContain("Reverse to B");
    key("Enter");
    await waitFor(() => expect(calls(slot, "reverse")).toEqual([
      expect.objectContaining({ id: d.id, reversedToOptionId: "choice-1", message: "" }),
    ]));
  });
  it("treats withdrawn cards as terminal with a crisp banner, no reversal actions, and hides Send comments in Inspect", async () => {
    const w = decision({ id: "withdrawn", status: "withdrawn", withdrawnAt: now - 1000, withdrawnReason: "Withdrawn via CLI" });
    
    const inbox = mount("inbox", [w]);
    fireEvent.click(await screen.findByRole("tab", { name: /Expired & Decided/ }));
    const row = await inbox.findByRole("listitem");
    expect(row.querySelector(".al-row-status")?.textContent).toBe("Withdrawn");
    inbox.lifecycle.unmount();

    const slot = mount("inbox/withdrawn", [w]);

    const card = await slot.findByTestId("loop-card");
    const banner = await slot.findByTestId("withdrawn-banner");
    expect(banner.textContent).toContain("Withdrawn by cover-design");
    expect(banner.textContent).toContain("Withdrawn via CLI");

    expect(slot.queryByTestId("reversal-cta")).toBeNull();
    expect(slot.queryByText("Pick another option above to reverse")).toBeNull();

    fireEvent.click(slot.getByTestId("option-B"));
    expect(slot.queryByTestId("reversal-cta")).toBeNull();
  });
});

describe("Global dock", () => {
  it("keeps duplicate prompts and document headings out of miniatures", async () => {
    const empty = { ...ship, id: "empty", subject: "Print proof", header: "Print proof?", optionPreviews: [], optionCount: 0 };
    const proof = { ...ship, visualArtifact: { kind: "markdown" as const, title: ship.subject, markdown: "Cover proof" } };
    const slot = renderSlot(overlay, {}, host([empty, proof], {
      getDecisionsByIds: () => ({ empty: null, release: proof }),
    }));
    await slot.findByTestId("bb-markdown");
    expect(button(empty.subject).querySelector(".al-mini-piece")?.textContent).toBe("");
    expect(button(proof.subject).querySelector(".al-mini-visual")?.textContent).toBe("Cover proof");
  });

  it("hides under every route of this plugin and stays available on other plugins", async () => {
    const slot = renderSlot(overlay, {}, host([compare]));
    await slot.findByTestId("loop-dock");
    const visit = (path: string) => act(() => {
      window.history.pushState({}, "", path);
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    for (const path of ["/plugins/loop-test/company", "/plugins/loop%2Dtest/company/paper", "/plugins/loop-test",
      "/plugins/loop-test/decisions/triage", "/plugins/loop-test/new-surface"]) {
      visit(path);
      expect(slot.queryByTestId("loop-dock"), path).toBeNull();
      visit("/plugins/loop-test-2/company");
      expect(slot.getByTestId("loop-dock")).toBeTruthy();
    }
  });

  it("collapses into the corner on composer focus, leaves internal editors open and keeps the preference separate", async () => {
    window.history.replaceState({}, "", "/threads/thread-1");
    const slot = renderSlot(overlay, {}, host([compare]));
    const dock = await slot.findByTestId("loop-dock");
    const root = dock.closest<HTMLElement>("[data-al-root]")!;
    const composer = render(<><textarea aria-label="Follow up" /><div contentEditable role="textbox" aria-label="Composer" /></>);
    fireEvent.click(await slot.findByRole("button", { name: compare.subject }));
    fireEvent.click(await screen.findByRole("button", { name: "Note" }));
    expect(document.activeElement?.closest("[data-al-root]")).toBeTruthy();
    expect(root.dataset.minimized).toBe("false");
    for (const label of ["Follow up", "Composer"]) {
      const input = composer.getByLabelText(label);
      act(() => input.focus());
      expect(document.activeElement).toBe(input);
      expect(root.dataset.minimized).toBe("true");
      expect(root.classList.contains("right-4")).toBe(true);
      expect(slot.queryByTestId("loop-card")).toBeNull();
      expect(slot.container.querySelector(".al-tray")).toBeNull();
      expect(localStorage.getItem("loop-test:dock-minimized")).toBe("false");
      fireEvent.click(button("Expand Loop tray"));
      expect(root.dataset.minimized).toBe("false");
    }
    fireEvent.click(button("Minimize Loop"));
    expect(root.dataset.minimized).toBe("true");
    expect(localStorage.getItem("loop-test:dock-minimized")).toBe("true");
  });

  it("focuses the current thread, opens the full card without leaving BB, and restores the other projects", async () => {
    localStorage.setItem("loop-test:one-click", "false");
    const scripts = await mountPluginContentScripts(app, { pluginId: "loop-test" });
    try {
      const slot = renderSlot(overlay, {}, { ...host([compare, stage, ship]), context: { threadId: "thread-1", projectId: "paper" } });
      const dock = await slot.findByTestId("loop-dock");
      await slot.findByRole("button", { name: stage.subject });
      expect(within(dock).queryByText("In front")).toBeNull();
      expect(dock.querySelector(".al-front .al-avatar + strong")?.textContent).toBe("cover-design");
      expect(key("A")).toBe(true);
      fireEvent.click(within(dock).getByRole("button", { name: "This thread only 1" }));
      await waitFor(() => expect(calls(slot, "listDecisions").at(-1)).toMatchObject({ threadId: "thread-1" }));
      await slot.findByRole("button", { name: compare.subject });
      expect(slot.queryByRole("button", { name: stage.subject })).toBeNull();
      fireEvent.click(button(compare.subject));
      await screen.findByTestId("loop-popup");
      await screen.findByTestId("loop-card");
      key("a");
      expect(button(/Go with A/)).toBeTruthy();
      expect(key("Escape")).toBe(false);
      expect(screen.queryByTestId("loop-popup")).toBeNull();
      expect(slot.inspection.navigateCalls).toHaveLength(0);
      fireEvent.click(within(dock).getByRole("button", { name: "This thread only 1" }));
      expect(await slot.findByRole("button", { name: ship.subject })).toBeTruthy();
      expect(scripts.inspection.threadRowStatusCalls).toContainEqual(expect.objectContaining({
        threadId: "thread-1", status: { icon: "agent-loop/waiting", label: "1 waiting on you" },
      }));
      slot.lifecycle.unmount();
      expect(scripts.inspection.threadRowStatusCalls).toContainEqual({ threadId: "thread-1", status: null });
    } finally {
      await scripts.lifecycle.dispose();
    }
  });

  it("filters strictly by project when a thread is not active and auto-hides on the Decisions route", async () => {
    const slot = renderSlot(overlay, {}, { ...host([compare, stage, ship]), context: { projectId: "paper" } });
    fireEvent.click(await slot.findByRole("button", { name: "This project only 2" }));
    await waitFor(() => expect(calls(slot, "listDecisions").at(-1)).toMatchObject({ projectId: "paper" }));
    await slot.findByRole("button", { name: stage.subject });
    expect(button(compare.subject)).toBeTruthy();
    expect(slot.queryByRole("button", { name: ship.subject })).toBeNull();
    act(() => {
      window.history.pushState({}, "", "/plugins/loop-test/decisions/inbox/cover");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    expect(slot.queryByTestId("loop-dock")).toBeNull();
  });

  it("collapses to All clear, can dismiss it, and reappears on a new BB tag invalidation", async () => {
    const rows: DecisionDetail[] = [];
    const slot = renderSlot(overlay, {}, host(rows));
    fireEvent.click(await slot.findByText("All clear"));
    expect(slot.queryByTestId("loop-dock")).toBeNull();
    rows.push(compare);
    await slot.behavior.experimental_invalidateRpc(["decisions"]);
    expect(await slot.findByRole("button", { name: compare.subject })).toBeTruthy();
    expect(slot.getByTestId("loop-dock").querySelectorAll("iframe").length).toBeLessThanOrEqual(4);
  });
  it("honors keepsOwnArtifact for video/image cards with text options in the dock Miniature", async () => {
    const textOption = { key: "A", id: "t", label: "Take", summary: "A", notes: null, recommended: true, votes: 0, preview: { kind: "markdown" as const, title: "Take", markdown: "Text" } };
    const pic = { ...ship, id: "pic", subject: "Picture", visualArtifact: { kind: "image" as const, assetUrl: posterUrl, alt: "alt" }, options: [textOption], optionPreviews: [{ id: textOption.id, key: textOption.key, label: textOption.label, recommended: textOption.recommended, thumbnailUrl: null }] };
    const vid = { ...ship, id: "vid", subject: "Video", visualArtifact: { kind: "video" as const, url: filmUrl, posterUrl }, options: [textOption], optionPreviews: [{ id: textOption.id, key: textOption.key, label: textOption.label, recommended: textOption.recommended, thumbnailUrl: null }] };
    const slot = renderSlot(overlay, {}, host([pic, vid], {
      getDecisionsByIds: () => ({ pic, vid }),
    }));
    await slot.findByTestId("loop-dock");
    const picButton = await slot.findByRole("button", { name: "Picture" });
    expect(picButton.querySelector("img")?.getAttribute("src")).toBe(posterUrl);
    const vidButton = await slot.findByRole("button", { name: "Video" });
    expect(vidButton.querySelector(".al-video-mark")).toBeTruthy();
    slot.lifecycle.unmount();
  });
});

describe("Blocking question", () => {
  const d = decision({ mode: "blocking", sourceKind: "native_blocking" });
  const interaction = { id: "form", threadId: "thread-1", title: d.subject, createdAt: now,
    expiresAt: null, payload: { decisionId: d.id } };
  function form() {
    // SDK 0.6.132 supplies a no-op form host in renderSlot. Capture only its
    // remappable shortcuts here; reads, lifecycle and submission stay in BB.
    let choice: ((index: number) => boolean) | undefined;
    let action: ((key: sdk.ExperimentalQuestionFormAction) => boolean) | undefined;
    vi.mocked(sdk.experimental_useQuestionFormHost).mockReturnValue({
      density: "compact", promptShownAbove: null,
      shortcuts: new Map(), actionShortcuts: new Map(),
      registerChoiceHandler(fn) { choice = fn; return () => { choice = undefined; }; },
      registerActionHandler(fn) { action = fn; return () => { action = undefined; }; },
    });
    const submit = vi.fn(async () => {});
    const cancel = vi.fn(async () => {});
    const slot = renderSlot(pending, { interaction, submit, cancel }, host([d]));
    return { slot, submit, cancel, choose: (i: number) => choice?.(i),
      press: (key: sdk.ExperimentalQuestionFormAction) => action?.(key) };
  }

  it("renders visual options, binds BB’s zero-based choice and submits once through the correct channel", async () => {
    const { slot, submit, choose, press } = form();
    const card = await slot.findByTestId("loop-card");
    expect(card.closest("[data-question-form]")).toBeTruthy();
    expect(card.querySelectorAll("iframe")).toHaveLength(2);
    expect(key("1")).toBe(true);
    expect(choose(8)).toBe(false);
    act(() => { expect(choose(0)).toBe(true); });
    expect(button(/Go with A/)).toBeTruthy();
    fireEvent.click(button("Note"));
    type("For the print edition");
    await act(async () => { expect(press("submit")).toBe(true); });
    expect(submit).toHaveBeenCalledExactlyOnceWith({ optionId: "choice-0", note: "For the print edition" });
    expect(calls(slot, "decide")).toHaveLength(0);
    slot.lifecycle.unmount();
    expect(choose(0)).toBeUndefined();
  });

  it("binds cancellation and cleans up the host handlers", async () => {
    const { slot, cancel, submit, press } = form();
    await slot.findByTestId("loop-card");
    expect(press("next")).toBe(false);
    act(() => { expect(press("cancel")).toBe(true); });
    expect(cancel).toHaveBeenCalledOnce();
    expect(submit).not.toHaveBeenCalled();
    slot.lifecycle.unmount();
    expect(press("cancel")).toBeUndefined();
  });

  it("never offers a choice from another thread", async () => {
    const slot = renderSlot(pending, {
      interaction: { ...interaction, threadId: "unrelated" }, submit: vi.fn(), cancel: vi.fn(),
    }, host([d]));
    expect(await slot.findByText("Decision unavailable")).toBeTruthy();
    expect(slot.queryByTestId("option-A")).toBeNull();
  });

  it("never answers or dismisses the form from a key pressed on the film's player", async () => {
    const asked = { ...film, mode: "blocking" as const, sourceKind: "native_blocking" as const };
    let choice: ((index: number) => boolean) | undefined;
    let action: ((key: sdk.ExperimentalQuestionFormAction) => boolean) | undefined;
    vi.mocked(sdk.experimental_useQuestionFormHost).mockReturnValue({
      density: "compact", promptShownAbove: null,
      shortcuts: new Map(), actionShortcuts: new Map(),
      registerChoiceHandler(fn) { choice = fn; return () => { choice = undefined; }; },
      registerActionHandler(fn) { action = fn; return () => { action = undefined; }; },
    });
    const submit = vi.fn(async () => {});
    const cancel = vi.fn(async () => {});
    const slot = renderSlot(pending, { interaction: { ...interaction, payload: { decisionId: "film" } }, submit, cancel },
      host([asked]));
    const video = (await slot.findByTestId("loop-card")).querySelector("video")!;
    // Browsers make a player with controls focusable; jsdom needs the tabindex.
    video.tabIndex = 0;
    act(() => video.focus());
    expect(document.activeElement).toBe(video);
    for (const press of ["submit", "cancel"] as const) expect(action?.(press)).toBe(false);
    expect(choice?.(0)).toBe(false);
    fireEvent.keyDown(video, { key: "Enter" });
    expect(submit).not.toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalled();
    act(() => video.blur());
    act(() => { expect(choice?.(1)).toBe(true); });
    expect(slot.getByTestId("option-B").getAttribute("aria-pressed")).toBe("true");
    expect(submit).not.toHaveBeenCalled();
  });
});

function healthFixture(override: Partial<CompanyHealthDetail> = {}): CompanyHealthDetail {
  const group = (name: string, score: number, status: FunctionHealth["status"]): FunctionHealth => ({
    key: name.toLowerCase(), name, iconHint: "code", score, status, openDecisionsCount: 0, expiredDecisionsCount: 0,
    seatCount: 2, activeSeatsCount: 2, turns7d: 6, dailyActivity: [1, 0, .5, 1, .25, 0, 0], lastActivityAt: now,
    reasons: status === "blocked" ? [{ code: "thread_error", summary: "Publishing thread stopped", deduction: -28 }] : [],
    seats: [], customMetrics: [],
  });
  return {
    projectId: "paper press", name: "Paper Press", hasCrew: true, isDormant: false, status: "behind", score: 73,
    headline: "Publishing needs attention", agentCount: 8, openDecisionsCount: 2, expiredDecisionsCount: 1,
    fastPickPct: 89, medianResponseMs: 108_000, dailyPulse: [], turns7d: 24, automationsHealthy: 1,
    automationsTotal: 1, lastActivityAt: now, computedAt: now, customMetrics: [],
    functions: [group("Design", 96, "on_track"), group("Finance", 88, "next"), group("Marketing", 71, "behind"),
      group("Publishing", 37, "blocked")], ...override,
  };
}
const healthHost = (company: CompanyHealthDetail) => host([], {
  getCompanyHealth: () => ({ companies: [company], activeProjectId: company.projectId, detail: company }),
});

describe("Company panel", () => {
  it("loads the decoded project, renders measured hero cards and keeps nominal tiles quiet", async () => {
    const fixture = healthFixture();
    const slot = renderSlot(companyPanel, { subPath: "paper%20press" }, healthHost(fixture));
    const company = slot.getByTestId("company-health");
    await slot.findByText("Paper Press");
    expect(calls(slot, "getCompanyHealth")).toEqual([{ projectId: "paper press", includeDormant: true }]);
    expect(company.querySelectorAll(".al-company-heroes > *")).toHaveLength(3);
    expect(company.querySelectorAll("[data-gradient]")).toHaveLength(2);
    expect(slot.getByRole("img", { name: "73%" }).querySelector("path")?.getAttribute("d")).toContain("M");
    expect(slot.getByRole("img", { name: "1.8m" })).toBeTruthy();
    const design = button(/Design.*96%/);
    expect(design.querySelector("[data-status]")).toBeNull();
    expect(design.textContent).not.toMatch(/On track|Healthy|Synced/);
    expect(Array.from(company.querySelectorAll(".al-company-tile [data-status]"), node => node.textContent))
      .toEqual(["Next", "Behind", "Blocked"]);
    fireEvent.click(button(/Publishing.*37%/));
    const drawer = await screen.findByRole("dialog", { name: "Publishing" });
    expect(within(drawer).getByText("Publishing thread stopped")).toBeTruthy();
    expect(drawer.hasAttribute("data-bb-portaled-overlay")).toBe(true);
  });

  it("preserves null score and missing response times as unmeasured for inactive companies", async () => {
    const fixture = healthFixture({ score: null, status: "inactive", headline: "No active threads", agentCount: 0,
      hasCrew: false, functions: [], fastPickPct: null, medianResponseMs: null, openDecisionsCount: 0 });
    const slot = renderSlot(companyPanel, { subPath: "" }, healthHost(fixture));
    await slot.findByText("Inactive");
    expect(slot.getAllByRole("img", { name: "—" })).toHaveLength(3);
    expect(slot.queryByRole("img", { name: "0%" })).toBeNull();
    expect(slot.queryByText("On track")).toBeNull();
    expect(slot.queryByText("Functions")).toBeNull();
  });

  it.each([
    ["on_track", 96, null], ["next", 88, null], ["blocked", 49, "critical"], ["behind", 71, "warning"],
  ] as const)("shows the correct nav badge for %s", async (status, score, tone) => {
    const Badge = () => {
      const badge = companyPanel.experimental_useBadge!();
      return <output>{badge ? `${badge.text} ${badge.tone}` : "Quiet"}</output>;
    };
    const data = healthFixture({ status, score });
    const slot = renderSlot({ component: Badge }, {}, healthHost(data));
    await act(async () => { await slot.behavior.experimental_invalidateRpc(["health:all"]); });
    expect(calls(slot, "getCompanyHealth").length).toBeGreaterThan(0);
    await slot.findByText(tone ? `${score}% ${tone}` : "Quiet");
  });

  it("opens the project-specific Loop from the waiting hero", async () => {
    const fixture = healthFixture({ projectId: "paper" });
    const slot = renderSlot(companyPanel, { subPath: "" }, healthHost(fixture));
    fireEvent.click(await slot.findByText("Needs you now"));
    expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({ path: "decisions", options: { subPath: "triage" } });
    slot.lifecycle.unmount();
    const queue = mount("triage", [ship, compare]);
    await queue.findByText(compare.subject);
    expect(calls(queue, "listDecisions")).toContainEqual(expect.objectContaining({ projectId: "paper" }));
  });
});

describe("Artifact safety and BB renderers", () => {
  it("keeps the decision subject as the accessible name of an untitled iframe in Loop and full screen", async () => {
    const slot = mount("loop", [{ ...ship, visualArtifact: { kind: "html", inlineHtml: "<p>Plan</p>" } }]);
    expect((await slot.findByTitle(ship.subject)).tagName).toBe("IFRAME");
    key("f");
    const full = await screen.findByRole("dialog", { name: `Inspect ${ship.subject}` });
    expect(full.querySelector("iframe")?.title).toBe(ship.subject);
    expect(full.querySelector(".al-art-title")?.textContent).toBe(ship.subject);
  });

  it("uses only opaque sandboxed srcDoc for HTML, never injecting agent markup into the host", async () => {
    const html = '<section id="untrusted">Preview</section><script>window.parent.__xss=1</script>';
    const slot = mount("triage", [{ ...ship, visualArtifact: { kind: "html", inlineHtml: html, title: "Issue preview" } }]);
    const preview = await slot.findByTitle("Issue preview") as HTMLIFrameElement;
    expect(preview.getAttribute("sandbox")).toBe("allow-scripts allow-forms");
    expect(preview.getAttribute("sandbox")).not.toContain("allow-same-origin");
    expect(preview.getAttribute("src")).toBeNull();
    expect(preview.srcdoc).toContain(html);
    expect(preview.srcdoc).toContain('id="bb-theme"');
    expect(slot.container.querySelector("#untrusted")).toBeNull();

    const sources = ["app.tsx", ...readdirSync("components", { recursive: true, encoding: "utf8" })
      .filter(file => /\.tsx?$/.test(file)).map(file => join("components", file))];
    for (const file of sources) {
      expect(readFileSync(file, "utf8"), file).not.toMatch(/dangerouslySetInnerHTML|allow-same-origin|from\s*["'][^"']*\/server["']/);
    }
  });

  it.each([
    [{ kind: "diff", diff: "@@ -1 +1 @@\n-old\n+new", filename: "issue.md" }, "bb-diff", "+new"],
    [{ kind: "code", code: "const count = 7", language: "ts" }, "bb-source-code", "count = 7"],
    [{ kind: "markdown", markdown: "**Issue 14**" }, "bb-markdown", "**Issue 14**"],
  ] as const)("passes $kind artifacts to BB's native renderer", async (artifact, testId, expected) => {
    const slot = mount("loop", [{ ...ship, visualArtifact: artifact }]);
    expect((await slot.findByTestId(testId)).textContent).toContain(expected);
    expect(slot.container.querySelector(".al-document-title")).toBeNull();
    slot.lifecycle.unmount();
    const matching = mount("loop", [{ ...ship, visualArtifact: { ...artifact, title: " Ship   the\nissue? " } }]);
    await matching.findByTestId(testId);
    expect(matching.container.querySelector(".al-document-title")).toBeNull();
  });

  it("uses the canonical immutable image URL and rejects unsafe preview schemes", async () => {
    const src = "/api/v1/plugins/loop-test/http/asset?id=print";
    const slot = mount("loop", [{ ...ship, visualArtifact: { kind: "image", assetUrl: src, alt: "Magazine spread" } }]);
    const image = await slot.findByAltText("Magazine spread");
    expect(image.getAttribute("decoding")).toBe("async");
    expect(image.getAttribute("src")).toBe(src);
    slot.lifecycle.unmount();
    const unsafe = mount("loop", [{ ...ship, visualArtifact: { kind: "preview_url", url: "javascript:alert(1)" } }]);
    await unsafe.findByText("Preview unavailable");
    expect(unsafe.container.querySelector("iframe")).toBeNull();
  });
});

describe("Video cards", () => {
  it("plays the film in place, never autoplays, and no press, key or seek on the player picks", async () => {
    const slot = mount("loop", [film]);
    const card = await slot.findByTestId("loop-card");
    const video = card.querySelector("video")!;
    expect(video).toBeTruthy();
    expect(video.getAttribute("src")).toBe(filmUrl);
    expect(video.getAttribute("poster")).toBe(posterUrl);
    expect(video.hasAttribute("controls")).toBe(true);
    expect(video.hasAttribute("playsinline")).toBe(true);
    expect(video.getAttribute("preload")).toBe("metadata");
    expect(video.hasAttribute("autoplay")).toBe(false);
    expect(card.textContent).toContain("Final cut, 23 minutes");
    // One-click is on, and the agent asked for compare, yet no one-tap tile exists.
    expect(screen.getByRole("switch", { name: "1-click" }).getAttribute("aria-checked")).toBe("true");
    expect(card.querySelector(".al-compare, .al-choice, .al-pick")).toBeNull();

    for (const press of [fireEvent.pointerDown, fireEvent.pointerUp, fireEvent.mouseDown, fireEvent.mouseUp,
      fireEvent.click, fireEvent.dblClick, fireEvent.touchStart, fireEvent.touchEnd]) press(video);
    for (const media of [fireEvent.play, fireEvent.playing, fireEvent.seeking, fireEvent.seeked, fireEvent.timeUpdate,
      fireEvent.volumeChange, fireEvent.pause, fireEvent.ended]) media(video);
    // Each key alone: a key that opened Inspect would hide what the next key does.
    const pressed = () => ["A", "B"].map(k => slot.getByTestId(`option-${k}`).getAttribute("aria-pressed")).join();
    const before = pressed();
    for (const key of ["Enter", " ", "ArrowRight", "ArrowLeft", "ArrowUp", "ArrowDown", "a", "b", "1", "j", "k", "f", "Escape"]) {
      fireEvent.keyDown(video, { key });
      expect(calls(slot, "decide"), key).toHaveLength(0);
      expect(slot.queryByRole("button", { name: "Undo" }), key).toBeNull();
      expect(screen.queryByTestId("artifact-fullscreen"), key).toBeNull();
      expect(pressed(), key).toBe(before);
    }
    expect(card.textContent).not.toContain("Sending");
    expect(slot.getByRole("heading", { name: "Lighthouse film" })).toBeTruthy();
    expect(card.querySelector("video")).toBe(video);

    // Choosing stays a deliberate press on a labelled control.
    fireEvent.click(slot.getByTestId("option-B"));
    expect(calls(slot, "decide")).toHaveLength(0);
    expect(slot.getByTestId("option-B").getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(slot.getByTestId("pick-A"));
    expect(button("Undo")).toBeTruthy();
    fireEvent.click(button("Undo"));
    expect(calls(slot, "decide")).toHaveLength(0);
  });

  it("keeps the film on the stage when the options carry their own previews", async () => {
    const cards = (value: string) => ({ kind: "cards" as const, items: [{ label: "Length", value, tone: "neutral" as const }] });
    const withPreviews = { ...film, id: "film-previews", options: film.options.map((o, i) => ({ ...o, preview: cards(i ? "23 min" : "21 min") })) };
    const slot = mount("loop", [withPreviews]);
    const card = await slot.findByTestId("loop-card");
    expect(card.querySelector("video")?.getAttribute("src")).toBe(filmUrl);
    fireEvent.click(slot.getByTestId("option-B"));
    expect(card.querySelector("video")?.getAttribute("src")).toBe(filmUrl);
    expect(calls(slot, "decide")).toHaveLength(0);
    slot.lifecycle.unmount();
    const inbox = mount("inbox/film-previews", [withPreviews]);
    await inbox.findByRole("heading", { name: "Lighthouse film" });
    expect(inbox.container.querySelector(".al-inspect video")?.getAttribute("src")).toBe(filmUrl);
    inbox.lifecycle.unmount();
    // The same holds for a picture: cards on the options never hide the picture the card asks about.
    const still = { ...withPreviews, id: "still-previews", visualArtifact: { kind: "image" as const, assetUrl: posterUrl, alt: "Lighthouse still" } };
    const pic = mount("loop", [still]);
    const picCard = await pic.findByTestId("loop-card");
    expect(picCard.querySelector("img.al-image")?.getAttribute("src")).toBe(posterUrl);
  });

  it("plays the same film in Inbox and full-screen Inspect without picking", async () => {
    const slot = mount("inbox/film", [film]);
    await slot.findByRole("heading", { name: "Lighthouse film" });
    const side = slot.container.querySelector(".al-inspect video")!;
    expect(side.getAttribute("src")).toBe(filmUrl);
    fireEvent.click(side);
    fireEvent.keyDown(side, { key: "Enter" });
    expect(calls(slot, "decide")).toHaveLength(0);
    slot.lifecycle.unmount();

    const inspect = mount("decision/film", [film]);
    const full = within(await screen.findByTestId("artifact-fullscreen")).getByLabelText("Lighthouse");
    expect(full.tagName).toBe("VIDEO");
    fireEvent.click(full);
    for (const key of [" ", "Enter", "Escape"]) fireEvent.keyDown(full, { key });
    expect(screen.getByTestId("artifact-fullscreen")).toBeTruthy();
    expect(calls(inspect, "decide")).toHaveLength(0);
  });

  it("shows the poster and a play mark as a thumbnail, never a player", () => {
    const view = render(<Artifact artifact={film.visualArtifact} title="Lighthouse" cacheKey="film" thumbnail />);
    const thumb = view.getByTestId("video-thumbnail");
    expect(thumb.querySelector("img")?.getAttribute("src")).toBe(posterUrl);
    expect(view.getByRole("img", { name: "Lighthouse" })).toBeTruthy();
    expect(view.container.querySelector("video")).toBeNull();
  });
  it("shows a clean fallback when video fails to load or play", () => {
    const view = render(<Artifact artifact={film.visualArtifact} title="Lighthouse" cacheKey="film" />);
    expect(view.queryByText("Video unavailable")).toBeNull();
    fireEvent.error(view.getByLabelText("Lighthouse"));
    expect(view.getByText("Video unavailable")).toBeTruthy();
    expect(view.container.querySelector(".al-icon")).toBeTruthy();
    expect(view.queryByLabelText("Lighthouse")).toBeNull();
  });
});

describe("Default Loop, pop-up triage, 1-click picking and anchors", () => {
  it("opens Loop by default on empty subPath, orders header Loop | Inbox | Company, and offers Open Inbox when empty", async () => {
    const Header = decisions.headerContent!;
    const Page = decisions.component;
    const Surface = () => <><Header subPath="" /><Page subPath="" /></>;
    const slot = renderSlot({ component: Surface }, {}, {
      ...host([compare, stage]),
      sdk: { projects: { list: async () => [] } },
    });
    expect(await slot.findByTestId("loop-card")).toBeTruthy();
    expect(slot.queryByTestId("decisions-inbox")).toBeNull();
    const switcher = screen.getByRole("group", { name: "View" });
    const labels = within(switcher).getAllByRole("button").map(el => el.textContent);
    expect(labels).toEqual(["Loop (2)", "Inbox", "Company"]);
    expect(within(switcher).getByRole("button", { name: "Loop (2)" }).getAttribute("aria-pressed")).toBe("true");
    expect(within(switcher).getByRole("button", { name: "Inbox" }).getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByRole("switch", { name: "1-click" }).getAttribute("aria-checked")).toBe("true");
    slot.lifecycle.unmount();

    const empty = mount("", []);
    expect(await empty.findByText("All clear")).toBeTruthy();
    fireEvent.click(button("Open Inbox"));
    expect(empty.inspection.navigateCalls.at(-1)).toMatchObject({ path: "decisions", options: { subPath: "inbox" } });
  });

  it("opens the portaled z-40 Loop pop-up from the collapsed pill, Pop out, and Mod+Shift+L, and dismisses cleanly", async () => {
    localStorage.setItem("loop-test:dock-minimized", "true");
    window.history.replaceState({}, "", "/threads/thread-1");
    const slot = renderSlot(overlay, {}, {
      ...host([compare, stage]),
      context: { threadId: "thread-1", projectId: "paper" },
    });
    const pill = await slot.findByRole("button", { name: "Loop · 2" });
    fireEvent.click(pill);
    const popup = await screen.findByTestId("loop-popup");
    const backdrop = popup.parentElement!;
    expect(backdrop.hasAttribute("data-bb-portaled-overlay")).toBe(true);
    expect(backdrop.hasAttribute("data-bb-plugin-root")).toBe(true);
    expect(backdrop.hasAttribute("data-al-root")).toBe(true);
    expect(backdrop.classList.contains("z-40")).toBe(true);
    expect(popup.getAttribute("role")).toBe("dialog");
    expect(await within(popup).findByText(compare.subject)).toBeTruthy();
    expect(within(popup).getByText("1 of 2")).toBeTruthy();
    expect(slot.inspection.navigateCalls).toHaveLength(0);

    // Navigate deck inside pop-up and close on backdrop click.
    fireEvent.click(within(popup).getByRole("button", { name: "Next card" }));
    expect(await within(popup).findByText(stage.subject)).toBeTruthy();
    expect(within(popup).getByText("2 of 2")).toBeTruthy();
    fireEvent.click(backdrop);
    expect(screen.queryByTestId("loop-popup")).toBeNull();
    expect(slot.queryByRole("button", { name: "Loop · 2" })).toBeTruthy();

    // Open via Mod+Shift+L command while on a non-plugin thread route.
    const ctx = { threadId: "thread-1", projectId: "paper", experimental_panel: experimental_makePanelController() } as any;
    await act(async () => commands[0].run(ctx));
    expect(await screen.findByTestId("loop-popup")).toBeTruthy();
    expect(slot.inspection.navigateCalls).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "Close Loop" }));
    expect(screen.queryByTestId("loop-popup")).toBeNull();

    // Expand tray with separate chevron without opening pop-up, then pop out via Pop out button.
    fireEvent.click(button("Expand Loop tray"));
    expect(screen.queryByTestId("loop-popup")).toBeNull();
    fireEvent.click(await slot.findByRole("button", { name: "Pop out" }));
    const popped = await screen.findByTestId("loop-popup");
    fireEvent.click(within(popped).getByRole("button", { name: "This thread only 1" }));
    await waitFor(() => expect(within(popped).getByText("1 of 1")).toBeTruthy());
    fireEvent.click(within(popped).getByRole("button", { name: "Open Inbox" }));
    expect(screen.queryByTestId("loop-popup")).toBeNull();
    expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({ path: "decisions", options: { subPath: "inbox" } });
  });

  it("commits 2-option Compare in 1 click with a cancelable Undo window, attaches notes, and never commits on expand", async () => {
    const slot = mount("loop", [compare]);
    await slot.findByTestId("option-A");

    // Hover updates option notes without committing.
    fireEvent.mouseEnter(slot.getByTestId("option-A"));
    expect(slot.getByText("Details for Tin label")).toBeTruthy();
    expect(calls(slot, "decide")).toHaveLength(0);

    // Clicking expand opens full-screen inspect without committing.
    fireEvent.click(slot.getByRole("button", { name: "Inspect Tin label" }));
    expect(await screen.findByTestId("artifact-fullscreen")).toBeTruthy();
    expect(calls(slot, "decide")).toHaveLength(0);
    fireEvent.click(button("Close full screen"));

    // Typing a note first attaches it to the 1-click pick; Undo cancels with zero RPCs and restores note.
    fireEvent.click(button("Note"));
    type("Use matte stock");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    fireEvent.click(slot.getByTestId("option-A"));
    expect(slot.getByTestId("loop-card").textContent).toContain("Sending A to cover-design");
    expect(slot.getByTestId("loop-card").textContent).not.toContain("Sent to cover-design");
    expect(button("Undo")).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(calls(slot, "decide")).toHaveLength(0);
    fireEvent.click(button("Undo"));
    expect(slot.queryByRole("button", { name: "Undo" })).toBeNull();
    expect(slot.getByTestId("option-A").getAttribute("aria-pressed")).toBe("true");
    expect(field().value).toBe("Use matte stock");
    await act(async () => { await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS); });
    expect(calls(slot, "decide")).toHaveLength(0);

    // Re-pick via keyboard A after blurring and let the 2s window flush once.
    fireEvent.keyDown(field(), { key: "Escape" });
    key("a");
    expect(button("Undo")).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS); });
    vi.useRealTimers();
    await waitFor(() => expect(calls(slot, "decide")).toEqual([
      { id: "cover", optionId: "choice-0", note: "Use matte stock", clientMutationId: expect.any(String) },
    ]));
  });

  it("auto-advances after 650ms with an Undo bar, and flushes pending picks on unmount and beforeunload", async () => {
    const slot = mount("loop", [compare, stage]);
    await slot.findByTestId("option-A");
    await waitFor(() => expect(calls(slot, "getDecisionsByIds").length).toBeGreaterThan(0));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    fireEvent.click(slot.getByTestId("option-A"));
    await act(async () => { await vi.advanceTimersByTimeAsync(ADVANCE_DELAY_MS); });
    expect(slot.getByText(stage.subject)).toBeTruthy();
    const undoBar = slot.getByTestId("undo-bar");
    expect(undoBar.textContent).toContain("Sending A to cover-design");
    expect(calls(slot, "decide")).toHaveLength(0);

    // Undo from the bar restores card 1 with zero RPC calls.
    fireEvent.click(within(undoBar).getByRole("button", { name: "Undo" }));
    expect(slot.getByText(compare.subject)).toBeTruthy();
    expect(calls(slot, "decide")).toHaveLength(0);

    // Pick again and flush immediately on beforeunload (only once).
    fireEvent.click(slot.getByTestId("option-B"));
    act(() => { window.dispatchEvent(new Event("beforeunload")); });
    act(() => { window.dispatchEvent(new Event("beforeunload")); });
    vi.useRealTimers();
    await waitFor(() => expect(calls(slot, "decide")).toEqual([
      { id: "cover", optionId: "choice-1", clientMutationId: expect.any(String) },
    ]));
    slot.lifecycle.unmount();

    // Flush immediately on unmount.
    const unmountSlot = mount("loop", [compare]);
    await unmountSlot.findByTestId("option-A");
    fireEvent.click(unmountSlot.getByTestId("option-A"));
    expect(calls(unmountSlot, "decide")).toHaveLength(0);
    unmountSlot.lifecycle.unmount();
    await waitFor(() => expect(calls(unmountSlot, "decide")).toEqual([
      { id: "cover", optionId: "choice-0", clientMutationId: expect.any(String) },
    ]));
  });

  it("flushes a pending 1-click pick when closing the pop-up", async () => {
    localStorage.setItem("loop-test:dock-minimized", "true");
    const slot = renderSlot(overlay, {}, host([compare]));
    fireEvent.click(await slot.findByRole("button", { name: "Loop · 1" }));
    const popup = await screen.findByTestId("loop-popup");
    fireEvent.click(await within(popup).findByTestId("option-B"));
    expect(calls(slot, "decide")).toHaveLength(0);
    fireEvent.click(within(popup).getByRole("button", { name: "Close Loop" }));
    await waitFor(() => expect(calls(slot, "decide")).toEqual([
      { id: "cover", optionId: "choice-1", clientMutationId: expect.any(String) },
    ]));
  });

  it("persists toggling 1-click off and separates Stage row preview from inline Pick", async () => {
    const slot = mount("loop", [stage]);
    await slot.findByTestId("option-B");
    // Clicking row B previews in stage without committing.
    fireEvent.click(slot.getByTestId("option-B"));
    expect((slot.getByTitle("Preview of Story first") as HTMLIFrameElement).srcdoc).toContain("Story first preview");
    expect(calls(slot, "decide")).toHaveLength(0);
    expect(slot.queryByRole("button", { name: "Undo" })).toBeNull();

    // Toggling 1-click OFF hides inline Pick buttons and persists preference.
    const toggle = screen.getByRole("switch", { name: "1-click" });
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(localStorage.getItem("loop-test:one-click")).toBe("false");
    expect(slot.queryByTestId("pick-B")).toBeNull();

    // Toggling 1-click back ON exposes inline Pick, which commits with Undo.
    fireEvent.click(toggle);
    expect(localStorage.getItem("loop-test:one-click")).toBe("true");
    fireEvent.click(slot.getByTestId("pick-C"));
    expect(button("Undo")).toBeTruthy();
    expect(calls(slot, "decide")).toHaveLength(0);
    fireEvent.click(button("Undo"));
    expect(calls(slot, "decide")).toHaveLength(0);
  });

  it("shows distinct anchor excerpts, suppresses duplicates, closes pop-up on Jump to context, and scrolls/highlights", async () => {
    const ts = 1_765_800_000_000;
    const anchored = decision({
      anchor: {
        rowId: "thread-1:assistant:msg-42",
        turnId: "turn-9",
        excerpt: "Printer confirmed uncoated linen paper is back in stock.",
        timestamp: ts,
      },
    });
    const duplicate = decision({
      id: "dup",
      subject: "Ship issue 14?",
      header: "Two directions from the brief.",
      anchor: { excerpt: "  Ship issue 14  " },
    });

    // Duplicate excerpt is suppressed in Catch me up.
    const dupSlot = mount("loop", [duplicate]);
    fireEvent.click(await dupSlot.findByRole("button", { name: "Catch me up" }));
    expect(dupSlot.container.querySelector(".al-anchor-excerpt")).toBeNull();
    dupSlot.lifecycle.unmount();

    // Distinct excerpt renders once in Catch me up, with timestamp in tooltip/aria-label; Inbox detail keeps Jump to context in .al-meta without duplicating it inside Catch me up.
    const inboxSlot = mount("inbox/cover", [anchored]);
    const meta = (await inboxSlot.findByTestId("loop-card")).querySelector<HTMLElement>(".al-meta")!;
    const detailJump = within(meta).getByRole("button", { name: new RegExp(`Jump to context \\(${new Date(ts).toLocaleString().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\)`) });
    expect(detailJump.title).toContain(new Date(ts).toLocaleString());
    fireEvent.click(button("Catch me up"));
    const catchUp = inboxSlot.container.querySelector<HTMLElement>(".al-catchup")!;
    expect(catchUp.querySelector(".al-anchor-excerpt")?.textContent)
      .toBe("Printer confirmed uncoated linen paper is back in stock.");
    expect(within(catchUp).queryByRole("button", { name: /Jump to context/ })).toBeNull();
    fireEvent.click(button("More actions"));
    expect(within(inboxSlot.container.querySelector(".al-menu")!).getByRole("button", { name: /Jump to context/ })).toBeTruthy();
    inboxSlot.lifecycle.unmount();

    // Clicking Jump to context from the pop-up closes the pop-up, stores pending anchor, and calls toThread.
    localStorage.setItem("loop-test:dock-minimized", "true");
    const overlaySlot = renderSlot(overlay, {}, { ...host([anchored]), context: { threadId: "other-thread" } });
    fireEvent.click(await overlaySlot.findByRole("button", { name: "Loop · 1" }));
    const popup = await screen.findByTestId("loop-popup");
    fireEvent.click(await within(popup).findByRole("button", { name: "Catch me up" }));
    fireEvent.click(within(popup).getByRole("button", { name: /Jump to context/ }));
    expect(screen.queryByTestId("loop-popup")).toBeNull();
    expect(overlaySlot.inspection.navigateCalls).toContainEqual(expect.objectContaining({ threadId: "thread-1" }));
    overlaySlot.lifecycle.unmount();

    // AnchorScroller dispatches a synthetic wheel event to disengage BB's sticky-bottom viewport before scrolling,
    // re-centers if snapped offscreen, ignores synthetic wheel on cancel, highlights, and cleans up after 2.4s.
    const viewport = document.createElement("div");
    viewport.setAttribute("data-page-scroll-viewport", "");
    vi.spyOn(viewport, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 1200, 800));
    const list = document.createElement("div");
    list.setAttribute("data-timeline-row-list", "true");
    viewport.appendChild(list);
    document.body.appendChild(viewport);
    try {
      const order: string[] = [];
      viewport.addEventListener("wheel", () => { order.push("wheel"); });
      const targetSlot = renderSlot(overlay, {}, { ...host([]), context: { threadId: "thread-1" } });
      const row = document.createElement("div");
      row.setAttribute("data-timeline-row-id", "thread-1:assistant:msg-42");
      row.textContent = "Printer confirmed uncoated linen paper is back in stock.";
      let offscreen = true;
      vi.spyOn(row, "getBoundingClientRect").mockImplementation(() => offscreen ? new DOMRect(0, -420, 600, 80) : new DOMRect(0, 320, 600, 80));
      const scrollSpy = vi.fn(() => { order.push("scroll"); });
      row.scrollIntoView = scrollSpy;
      act(() => { list.appendChild(row); });
      await waitFor(() => expect(scrollSpy).toHaveBeenCalledWith({ behavior: "auto", block: "center" }));
      expect(order.slice(0, 2)).toEqual(["wheel", "scroll"]);
      expect(row.dataset.alAnchorHighlight).toBe("true");
      expect(row.style.outline).toContain("2px solid");
      expect(sessionStorage.getItem("agent-loop:pending-anchor")).toBeNull();

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      scrollSpy.mockClear();
      order.length = 0;
      act(() => { setPendingAnchor("thread-1", { excerpt: "Printer confirmed uncoated linen paper" }); });
      expect(scrollSpy).toHaveBeenCalledTimes(1);
      // Synthetic wheel does not cancel the settle re-center while still offscreen.
      window.dispatchEvent(new Event("wheel", { bubbles: true }));
      act(() => { vi.advanceTimersByTime(120); });
      expect(scrollSpy).toHaveBeenCalledTimes(2);
      expect(order).toEqual(["wheel", "scroll", "wheel", "scroll"]);
      // Once visible, no extra recenter fires.
      offscreen = false;
      act(() => { vi.advanceTimersByTime(500); });
      expect(scrollSpy).toHaveBeenCalledTimes(2);
      act(() => { vi.advanceTimersByTime(ANCHOR_HIGHLIGHT_MS); });
      expect(row.dataset.alAnchorHighlight).toBeUndefined();
      expect(row.style.outline).toBe("");

      // Trusted user wheel cancels subsequent re-center even if still offscreen.
      offscreen = true;
      scrollSpy.mockClear();
      let capturedWheel: ((event: Event) => void) | undefined;
      const origAdd = window.addEventListener.bind(window);
      const addSpy = vi.spyOn(window, "addEventListener").mockImplementation((type, listener, opts) => {
        if (type === "wheel" && typeof listener === "function") capturedWheel = listener as (event: Event) => void;
        return origAdd(type, listener, opts);
      });
      act(() => { setPendingAnchor("thread-1", { rowId: "thread-1:assistant:msg-42" }); });
      addSpy.mockRestore();
      expect(scrollSpy).toHaveBeenCalledTimes(1);
      capturedWheel?.({ isTrusted: true } as Event);
      act(() => { vi.advanceTimersByTime(600); });
      expect(scrollSpy).toHaveBeenCalledTimes(1);

      // Expired pending anchor (>15s TTL) is discarded without scrolling.
      scrollSpy.mockClear();
      sessionStorage.setItem("agent-loop:pending-anchor", JSON.stringify({
        threadId: "thread-1",
        rowId: "thread-1:assistant:msg-42",
        createdAt: Date.now() - ANCHOR_TTL_MS - 1_000,
      }));
      targetSlot.lifecycle.unmount();
      const lateSlot = renderSlot(overlay, {}, { ...host([]), context: { threadId: "thread-1" } });
      expect(scrollSpy).not.toHaveBeenCalled();
      lateSlot.lifecycle.unmount();
    } finally {
      viewport.remove();
    }
  });

  it("strips Markdown headings without mangling snake_case when deduplicating Catch me up and prefixes compare notes with Option key", async () => {
    const slot = mount("loop", [decision({
      subject: "retry_after_ms",
      header: "Choose the publish date.",
      contextMarkdown: "## retry_after_ms\n**Choose the publish date.**\n_retry_after_ms_\n> Actual detail line\n- __retry_after_ms__",
    })]);
    const card = await slot.findByTestId("loop-card");
    const note = card.querySelector(".al-option-note")!;
    expect(note.querySelector("strong")?.textContent).toBe("Option B: ");
    expect(note.textContent).not.toContain("Bold zine.");
    fireEvent.click(button("Catch me up"));
    expect(slot.getByTestId("bb-markdown").textContent).toBe("> Actual detail line");
  });

  it("renders a single Open Inbox button in an empty pop-up and a non-button count badge in the expanded dock", async () => {
    window.history.replaceState({}, "", "/threads/thread-1");
    const slot = renderSlot(overlay, {}, { ...host([compare]), context: { threadId: "other-thread" } });
    const dock = await slot.findByTestId("loop-dock");
    const badge = dock.querySelector(".al-mini-count")!;
    expect(badge.tagName).toBe("SPAN");
    expect(badge.textContent).toBe("1");
    fireEvent.click(within(dock).getByRole("button", { name: "Pop out" }));
    const popup = await screen.findByTestId("loop-popup");
    fireEvent.click(within(popup).getByRole("button", { name: "This thread only 0" }));
    expect(await within(popup).findByText("All clear")).toBeTruthy();
    expect(within(popup).getAllByRole("button", { name: "Open Inbox" })).toHaveLength(1);
  });

  it.each(["decided", "reversed"] as const)("hides Send comments in Inspect for %s decisions", async status => {
    const slot = mount("decision/cover", [decision({ status, commentPins: [pin], commentPinCount: 1 })]);
    await screen.findByTestId("artifact-fullscreen");
    fireEvent.click(button("Comments (1)"));
    expect(screen.queryByRole("button", { name: /Send 1 comment/ })).toBeNull();
    expect(screen.queryByLabelText("Comment note")).toBeNull();
  });
});

describe("v0.4.0 upgrades: inline copy Edit, structured redirects, Draw/paste canvas, and project themes", () => {
  const samplePng = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

  function emitCopyEdit(frame: HTMLIFrameElement, slotId: string, label: string, before: string, after: string) {
    act(() => {
      window.dispatchEvent(new MessageEvent("message", {
        source: frame.contentWindow,
        origin: "null",
        data: { jsonrpc: "2.0", method: "ui/notifications/copy-edit", params: { slotId, label, before, after } },
      }));
    });
  }

  it("shows Interact | Edit | Comment | Draw for HTML, omits Edit for image, hides Edit/Draw on read-only, and keeps #5 absent", async () => {
    const slot = mount("decision/cover", [compare]);
    const dialog = await screen.findByTestId("artifact-fullscreen");
    const modeGroup = within(dialog).getByRole("group", { name: "Preview mode" });
    expect(within(modeGroup).getAllByRole("button").map(el => el.textContent?.trim())).toEqual([
      "Interact", "Edit", "Comment", "Draw",
    ]);
    // #5 explicitly skipped: no per-preview Light/Dark toggle or Replay button.
    expect(within(dialog).queryByRole("button", { name: /light|dark|replay/i })).toBeNull();
    slot.lifecycle.unmount();

    const imgDecision = decision({
      id: "pic-1",
      variant: "ship",
      visualArtifact: { kind: "image", assetUrl: posterUrl, alt: "Poster mockup" },
    });
    const imgSlot = mount("decision/pic-1", [imgDecision]);
    const imgDialog = await screen.findByTestId("artifact-fullscreen");
    const imgModes = within(imgDialog).getByRole("group", { name: "Preview mode" });
    expect(within(imgModes).getAllByRole("button").map(el => el.textContent?.trim())).toEqual([
      "Interact", "Comment", "Draw",
    ]);
    imgSlot.lifecycle.unmount();

    for (const status of ["decided", "reversed", "withdrawn", "expired"] as const) {
      const ro = mount("decision/cover", [decision({ status, commentPins: [pin], commentPinCount: 1 })]);
      const roDialog = await screen.findByTestId("artifact-fullscreen");
      if (status === "expired") {
        const roModes = within(roDialog).getByRole("group", { name: "Preview mode" });
        expect(within(roModes).getAllByRole("button").map(el => el.textContent?.trim())).toEqual([
          "Interact", "Comment",
        ]);
      } else {
        // Read-only cards hide Preview mode (no Comment/Edit/Draw placement) and make Comments drawer strictly view-only.
        expect(within(roDialog).queryByRole("group", { name: "Preview mode" })).toBeNull();
        expect(within(roDialog).queryByTestId("comment-pin-layer")).toBeNull();
      }
      fireEvent.click(within(roDialog).getByRole("button", { name: "Comments (1)" }));
      const drawer = within(roDialog).getByRole("complementary", { name: "Comments" });
      expect(within(drawer).getByText(pin.text)).toBeTruthy();
      if (status === "expired") {
        expect(within(drawer).getByRole("button", { name: "Edit" })).toBeTruthy();
        expect(within(drawer).getByRole("button", { name: /Send 1 comment/ })).toBeTruthy();
      } else {
        expect(within(drawer).queryByRole("button", { name: "Edit" })).toBeNull();
        expect(within(drawer).queryByRole("button", { name: "Remove" })).toBeNull();
        expect(within(drawer).queryByRole("button", { name: /Reply to comment/ })).toBeNull();
        expect(within(drawer).queryByRole("button", { name: /Resolve comment/ })).toBeNull();
      }
      ro.lifecycle.unmount();

      // Empty comments drawer: expired allows placing comments (with Send hidden at 0); read-only shows No comments.
      const empty = mount("decision/cover", [decision({ status })]);
      const emptyDialog = await screen.findByTestId("artifact-fullscreen");
      fireEvent.click(within(emptyDialog).getByRole("button", { name: "Comments (0)" }));
      const emptyDrawer = within(emptyDialog).getByRole("complementary", { name: "Comments" });
      if (status === "expired") {
        expect(within(emptyDrawer).getByRole("button", { name: "Place a comment" })).toBeTruthy();
        expect(within(emptyDrawer).queryByRole("button", { name: /Send/ })).toBeNull();
      } else {
        expect(within(emptyDrawer).queryByRole("button", { name: "Place a comment" })).toBeNull();
        expect(within(emptyDrawer).getByText("No comments")).toBeTruthy();
      }
      empty.lifecycle.unmount();
    }
  });

  it("opens full-screen Inspect directly in Edit mode, dedupes/resets copy diffs, delivers them in decide, and renders history", async () => {
    localStorage.setItem("loop-test:one-click", "false");
    const slot = mount("loop", [stage]);
    await slot.findByTestId("loop-card");
    fireEvent.click(button("Edit copy"));
    const dialog = await screen.findByTestId("artifact-fullscreen");
    const modeGroup = within(dialog).getByRole("group", { name: "Preview mode" });
    expect(within(modeGroup).getByRole("button", { name: "Edit" }).getAttribute("aria-pressed")).toBe("true");
    const frame = dialog.querySelector("iframe") as HTMLIFrameElement;

    // Emit edit, update same slot (deduped), emit second slot, then revert second slot (dropped).
    emitCopyEdit(frame, "hero", "Hero", "Old headline", "Better headline");
    emitCopyEdit(frame, "hero", "Hero", "Old headline", "Final headline");
    emitCopyEdit(frame, "cta", "CTA", "Start", "Begin");
    expect(within(dialog).getByTestId("copy-edits-strip").textContent).toContain("Copy edits (2)");
    emitCopyEdit(frame, "cta", "CTA", "Start", "Start");
    const strip = within(dialog).getByTestId("copy-edits-strip");
    expect(strip.textContent).toContain("Copy edits (1)");
    expect(strip.textContent).toContain("Option A");
    expect(strip.textContent).toContain("Old headline");
    expect(strip.textContent).toContain("Final headline");
    expect(strip.querySelector(".al-copy-pill")?.getAttribute("title")).toBe('Option A / Hero: "Old headline" -> "Final headline"');

    // Reset clears the diff strip.
    fireEvent.click(within(strip).getByRole("button", { name: "Reset" }));
    expect(within(dialog).queryByTestId("copy-edits-strip")).toBeNull();

    // Edit again, close full screen, verify diff strip carries onto card and delivers with decide.
    emitCopyEdit(frame, "hero", "Hero", "Old headline", "Calm headline");
    fireEvent.click(button("Close full screen"));
    expect(slot.getByTestId("copy-edits-strip").textContent).toContain("Copy edits (1)");
    fireEvent.click(button(/Go with A/));
    await waitFor(() => expect(calls(slot, "decide")[0]).toMatchObject({
      id: stage.id,
      optionId: "choice-0",
      copyEdits: [{ optionId: "choice-0", slotId: "hero", label: "Hero", before: "Old headline", after: "Calm headline" }],
    }));
    slot.lifecycle.unmount();

    // Persisted copy edits & sketchUrl render cleanly in decided history view.
    const decided = decision({
      id: "done-edits",
      status: "decided",
      selectedOptionId: "choice-0",
      selectedOptionKey: "A",
      copyEdits: [{ optionId: "choice-0", slotId: "hero", label: "Hero", before: "Old", after: "New" }],
      sketchUrl: posterUrl,
    });
    const hist = mount("inbox/done-edits", [decided]);
    const editsEl = await hist.findByTestId("persisted-copy-edits");
    expect(editsEl.textContent).toContain("Copy edits (1)");
    expect(editsEl.textContent).toContain("Option A / Hero:");
    expect(editsEl.textContent).toContain("Old");
    expect(editsEl.textContent).toContain("New");
    expect(hist.getByTestId("persisted-sketch").querySelector("img")?.getAttribute("src")).toBe(posterUrl);
  });

  it("keeps default Loop cards zero-chrome and delivers structured Refine/Rethink + critique chips with blank reason", async () => {
    const slot = mount("loop", [compare]);
    const card = await slot.findByTestId("loop-card");
    // 0px extra chrome on default Loop card, thumbnails stay inert.
    expect(card.querySelector(".al-thumbnail")?.hasAttribute("inert")).toBe(true);
    expect(slot.queryByTestId("redirect-drawer")).toBeNull();
    expect(slot.queryByRole("button", { name: "Refine" })).toBeNull();
    expect(slot.queryByRole("button", { name: "Rethink from scratch" })).toBeNull();
    expect(slot.queryByRole("button", { name: "Too wordy" })).toBeNull();
    expect(slot.queryByRole("button", { name: "Sketch / paste" })).toBeNull();

    // Open None of these -> structured redirect drawer appears.
    fireEvent.click(button("None of these"));
    const drawer = slot.getByTestId("redirect-drawer");
    expect((button(/Send redirect/) as HTMLButtonElement).disabled).toBe(true);
    for (const label of ["Too wordy", "Too busy", "Wrong tone", "Off-brand", "AI slop", "Too generic"]) {
      expect(within(drawer).getByRole("button", { name: label })).toBeTruthy();
    }

    // Toggle Refine on, cancel with X, reopen to confirm draft state reset cleanly.
    fireEvent.click(within(drawer).getByRole("button", { name: "Refine" }));
    expect((button(/Send redirect/) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(button("Close editor"));
    expect(slot.queryByTestId("redirect-drawer")).toBeNull();

    // Reopen via keyboard X, pick Rethink from scratch + 2 chips, submit with blank reason.
    key("x");
    const reopened = slot.getByTestId("redirect-drawer");
    expect(within(reopened).getByRole("button", { name: "Refine" }).getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(within(reopened).getByRole("button", { name: "Rethink from scratch" }));
    fireEvent.click(within(reopened).getByRole("button", { name: "Too wordy" }));
    fireEvent.click(within(reopened).getByRole("button", { name: "Off-brand" }));
    expect((button(/Send redirect/) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(button(/Send redirect/));
    await waitFor(() => expect(calls(slot, "reject")[0]).toMatchObject({
      id: compare.id,
      reason: "",
      direction: "rethink",
      tags: ["too_wordy", "off_brand"],
      close: false,
    }));
  });

  it("supports Draw canvas mode in Inspect, Sketchpad Undo/attach/remove, and direct image paste in None of these", async () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue(samplePng);
    const slot = mount("loop", [compare]);
    await slot.findByTestId("loop-card");

    // Open Inspect -> Draw mode, draw stroke, Undo disables attach, draw again, Attach sketch, then Remove & re-attach.
    key("f");
    const dialog = await screen.findByTestId("artifact-fullscreen");
    fireEvent.click(within(dialog).getByRole("button", { name: "Draw" }));
    const pad = within(dialog).getByTestId("sketchpad");
    const canvas = within(pad).getByLabelText("Sketch canvas");
    const attachBtn = within(pad).getByRole("button", { name: "Attach sketch" }) as HTMLButtonElement;
    expect(attachBtn.disabled).toBe(true);

    fireEvent.pointerDown(canvas, { button: 0, clientX: 20, clientY: 20, pointerId: 1 });
    fireEvent.pointerMove(canvas, { button: 0, clientX: 80, clientY: 60, pointerId: 1 });
    fireEvent.pointerUp(canvas, { button: 0, clientX: 80, clientY: 60, pointerId: 1 });
    expect(attachBtn.disabled).toBe(false);

    fireEvent.click(within(pad).getByRole("button", { name: "Undo" }));
    expect(attachBtn.disabled).toBe(true);

    fireEvent.pointerDown(canvas, { button: 0, clientX: 15, clientY: 15, pointerId: 2 });
    fireEvent.pointerUp(canvas, { button: 0, clientX: 15, clientY: 15, pointerId: 2 });
    fireEvent.click(attachBtn);

    const chip = within(dialog).getByTestId("sketch-chip");
    expect(chip.textContent).toContain("Sketch attached");
    fireEvent.click(button("Close full screen"));
    expect(slot.getByTestId("sketch-chip")).toBeTruthy();

    // Remove clears sketchDataUri.
    fireEvent.click(within(slot.getByTestId("sketch-chip")).getByRole("button", { name: "Remove" }));
    expect(slot.queryByTestId("sketch-chip")).toBeNull();

    // Open None of these and paste a PNG screenshot directly onto the reject drawer.
    fireEvent.click(button("None of these"));
    const form = slot.getByTestId("redirect-drawer").closest("form")!;
    const pngBytes = Uint8Array.from(atob(samplePng.split(",")[1]), c => c.charCodeAt(0));
    const file = new File([pngBytes], "mock.png", { type: "image/png" });
    fireEvent.paste(form, {
      clipboardData: { items: [{ type: "image/png", getAsFile: () => file }], files: [file] },
    });
    await slot.findByTestId("sketch-chip");
    expect((button(/Send redirect/) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(button(/Send redirect/));
    await waitFor(() => expect(calls(slot, "reject")[0]).toMatchObject({
      id: compare.id,
      reason: "",
      sketchDataUri: samplePng,
      close: false,
    }));
  });

  it("opens Sketchpad dialog from Sketch / paste, blocks >5 MiB uploads, and delivers copyEdits + sketch in decide and sendComments", async () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue(samplePng);
    localStorage.setItem("loop-test:one-click", "false");

    // 1) Sketch / paste dialog + oversized image guard + decide with sketchDataUri.
    const slot = mount("loop", [compare]);
    await slot.findByTestId("loop-card");
    fireEvent.click(button("None of these"));
    fireEvent.click(button("Sketch / paste"));
    const sketchDialog = await screen.findByTestId("sketch-dialog");
    const uploadInput = within(sketchDialog).getByLabelText("Upload image") as HTMLInputElement;
    const huge = new File([new Uint8Array(5 * 1024 * 1024 + 16)], "huge.png", { type: "image/png" });
    fireEvent.change(uploadInput, { target: { files: [huge] } });
    expect((await within(sketchDialog).findByRole("alert")).textContent).toContain("5 MiB limit");

    // Empty clipboard shows plain actionable copy.
    Object.defineProperty(navigator, "clipboard", {
      value: { read: vi.fn(async () => []) },
      configurable: true,
    });
    fireEvent.click(within(sketchDialog).getByRole("button", { name: "Paste" }));
    expect((await within(sketchDialog).findByRole("status")).textContent).toBe("Copy an image first, then paste it here.");

    const canvas = within(sketchDialog).getByLabelText("Sketch canvas");
    fireEvent.pointerDown(canvas, { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
    fireEvent.pointerUp(canvas, { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
    fireEvent.click(within(sketchDialog).getByRole("button", { name: "Attach sketch" }));
    expect(screen.queryByTestId("sketch-dialog")).toBeNull();
    expect(slot.getByTestId("sketch-chip")).toBeTruthy();

    // Cancel reject drawer, keep sketch attached, hide attachment bar during Ask, then pick Option A.
    fireEvent.click(button("Close editor"));
    fireEvent.click(button("Ask"));
    expect(slot.queryByTestId("sketch-chip")).toBeNull();
    expect(slot.queryByTestId("draft-attachments")).toBeNull();
    fireEvent.click(button("Close editor"));
    expect(slot.getByTestId("sketch-chip")).toBeTruthy();
    fireEvent.click(slot.getByTestId("option-A"));
    fireEvent.click(button(/Go with A/));
    await waitFor(() => expect(calls(slot, "decide")[0]).toMatchObject({
      id: compare.id,
      optionId: "choice-0",
      sketchDataUri: samplePng,
    }));
    slot.lifecycle.unmount();

    // 2) sendComments from Inspect delivers both copyEdits and sketchDataUri.
    const inspectSlot = mount("decision/cover", [compare]);
    const dialog = await screen.findByTestId("artifact-fullscreen");
    const frame = dialog.querySelector("iframe") as HTMLIFrameElement;
    emitCopyEdit(frame, "headline", "Headline", "Before", "After");
    fireEvent.click(within(dialog).getByRole("button", { name: "Draw" }));
    const drawCanvas = within(dialog).getByLabelText("Sketch canvas");
    fireEvent.pointerDown(drawCanvas, { button: 0, clientX: 12, clientY: 12, pointerId: 3 });
    fireEvent.pointerUp(drawCanvas, { button: 0, clientX: 12, clientY: 12, pointerId: 3 });
    fireEvent.click(within(dialog).getByRole("button", { name: "Attach sketch" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Comments (0)" }));
    fireEvent.click(within(dialog).getByRole("button", { name: /Send feedback to cover-design/ }));
    await waitFor(() => expect(calls(inspectSlot, "sendComments")[0]).toMatchObject({
      decisionId: compare.id,
      copyEdits: [{ optionId: "choice-1", slotId: "headline", label: "Headline", before: "Before", after: "After" }],
      sketchDataUri: samplePng,
    }));
  });

  it("routes oversized (>64 KiB) pending blocking submissions through decide RPC instead of dropping attachments", async () => {
    const bigPng = "data:image/png;base64," + "A".repeat(70_000);
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue(bigPng);
    const blockingDecision = decision({ mode: "blocking", sourceKind: "native_blocking" });
    const interaction = {
      id: "form-big", threadId: "thread-1", title: blockingDecision.subject, createdAt: now,
      expiresAt: null, payload: { decisionId: blockingDecision.id },
    };
    const submit = vi.fn(async () => {});
    const cancel = vi.fn(async () => {});
    const slot = renderSlot(pending, { interaction, submit, cancel }, host([blockingDecision]));
    await slot.findByTestId("loop-card");

    // Attach an >64 KiB sketch via Inspect Draw mode on the pending card.
    fireEvent.click(slot.getByRole("button", { name: "Inspect Tin label" }));
    const dialog = await screen.findByTestId("artifact-fullscreen");
    fireEvent.click(within(dialog).getByRole("button", { name: "Draw" }));
    const canvas = within(dialog).getByLabelText("Sketch canvas");
    fireEvent.pointerDown(canvas, { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
    fireEvent.pointerUp(canvas, { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
    fireEvent.click(within(dialog).getByRole("button", { name: "Attach sketch" }));
    fireEvent.click(button("Close full screen"));
    expect(slot.getByTestId("sketch-chip")).toBeTruthy();

    // Submitting routes through decide RPC so the 70 KiB sketch is never silently dropped.
    fireEvent.click(button(/Go with A/));
    await waitFor(() => expect(calls(slot, "decide")).toEqual([expect.objectContaining({
      id: blockingDecision.id,
      optionId: "choice-0",
      sketchDataUri: bigPng,
    })]));
    expect(submit).not.toHaveBeenCalled();
  });

  it("labels Inspect actions Save feedback / Save N comments for threadless CLI decisions and accounts for base64 padding at 5 MiB", async () => {
    // Exact 5 MiB (5,242,880 bytes -> 1 '=' pad), 5 MiB - 1 (2 '=' pad), and 5 MiB + 1 (0 pad).
    const base64For = (bytes: number) => {
      const quads = Math.ceil(bytes / 3);
      const rem = bytes % 3;
      const pad = rem === 0 ? "" : rem === 1 ? "==" : "=";
      return "data:image/png;base64," + "A".repeat(quads * 4 - pad.length) + pad;
    };
    expect(dataUriBytes(base64For(MAX_SKETCH_BYTES - 1))).toBe(MAX_SKETCH_BYTES - 1);
    expect(dataUriBytes(base64For(MAX_SKETCH_BYTES))).toBe(MAX_SKETCH_BYTES);
    expect(dataUriBytes(base64For(MAX_SKETCH_BYTES + 1))).toBe(MAX_SKETCH_BYTES + 1);

    const cliDecision = decision({ id: "cli-1", threadId: null, memberAddress: null, agentName: "CLI" });
    const slot = mount("decision/cli-1", [cliDecision]);
    const dialog = await screen.findByTestId("artifact-fullscreen");
    const frame = dialog.querySelector("iframe") as HTMLIFrameElement;
    emitCopyEdit(frame, "hero", "Hero", "Before", "After");
    fireEvent.click(within(dialog).getByRole("button", { name: "Comments (0)" }));
    expect(within(dialog).getByRole("button", { name: /Save feedback/ })).toBeTruthy();
    expect(within(dialog).queryByRole("button", { name: /Send feedback to CLI/ })).toBeNull();
    slot.lifecycle.unmount();

    const cliWithPin = decision({
      id: "cli-2", threadId: null, memberAddress: null, agentName: "CLI",
      commentPins: [pin], commentPinCount: 1,
    });
    const pinSlot = mount("decision/cli-2", [cliWithPin]);
    const pinDialog = await screen.findByTestId("artifact-fullscreen");
    fireEvent.click(within(pinDialog).getByRole("button", { name: "Comments (1)" }));
    expect(within(pinDialog).getByRole("button", { name: /Save 1 comment/ })).toBeTruthy();
    expect(within(pinDialog).queryByRole("button", { name: /Send 1 comment to CLI/ })).toBeNull();
    // Adding a copy edit alongside existing pins switches the label to Save feedback / Send feedback.
    emitCopyEdit(pinDialog.querySelector("iframe") as HTMLIFrameElement, "hero", "Hero", "Old", "New");
    expect(within(pinDialog).getByRole("button", { name: /Save feedback/ })).toBeTruthy();
    expect(within(pinDialog).queryByRole("button", { name: /Save 1 comment/ })).toBeNull();
    pinSlot.lifecycle.unmount();

    const combinedSlot = mount("decision/cover", [decision({ commentPins: [pin], commentPinCount: 1 })]);
    const combinedDialog = await screen.findByTestId("artifact-fullscreen");
    fireEvent.click(within(combinedDialog).getByRole("button", { name: "Comments (1)" }));
    expect(within(combinedDialog).getByRole("button", { name: /Send 1 comment to cover-design/ })).toBeTruthy();
    emitCopyEdit(combinedDialog.querySelector("iframe") as HTMLIFrameElement, "hero", "Hero", "Old", "New");
    expect(within(combinedDialog).getByRole("button", { name: /Send feedback to cover-design/ })).toBeTruthy();
    combinedSlot.lifecycle.unmount();

    // Crew merge without threadId/memberAddress still reports delivered receipt (never Saved locally).
    localStorage.setItem("loop-test:one-click", "false");
    const crewMerge = decision({
      id: "merge-1", sourceKind: "crew_merge", sourceRef: "m-1",
      threadId: null, memberAddress: null, agentName: "release-crew",
    });
    const mergeSlot = mount("loop", [crewMerge], {
      decide: () => ({
        decision: { ...crewMerge, status: "decided" as const },
        delivery: { status: "delivered" as const, channel: "crew_merge", detail: null },
        toastMessage: "✓ Sent to release-crew",
      }),
    });
    await mergeSlot.findByTestId("option-A");
    fireEvent.click(button(/Go with B/));
    await waitFor(() => expect(mergeSlot.getByTestId("loop-card").textContent).toBe("✓ Sent to release-crew"));
    mergeSlot.lifecycle.unmount();

    // Receipt distinguishes saved-locally (delivery.status === "none"), queued, pending, and abbreviated Crew delivery.
    const localSlot = mount("loop", [cliDecision], {
      decide: ({ id }) => ({
        decision: { ...cliDecision, id, status: "decided" as const },
        delivery: { status: "none" as const, channel: null, detail: "Saved locally." },
        toastMessage: "Saved #118",
      }),
    });
    await localSlot.findByTestId("option-A");
    fireEvent.click(button(/Go with B/));
    await waitFor(() => expect(localSlot.getByTestId("loop-card").textContent).toBe("✓ Saved locally"));
    localSlot.lifecycle.unmount();

    const queuedSlot = mount("loop", [compare], {
      decide: () => ({
        decision: { ...compare, status: "decided" as const },
        delivery: { status: "delivered" as const, channel: "thread", detail: "queued" },
        toastMessage: "✓ Queued for cover-design",
      }),
    });
    await queuedSlot.findByTestId("option-A");
    fireEvent.click(button(/Go with B/));
    await waitFor(() => expect(queuedSlot.getByTestId("loop-card").textContent).toBe("✓ Queued for cover-design"));
    queuedSlot.lifecycle.unmount();

    const queuedTruncSlot = mount("loop", [compare], {
      decide: () => ({
        decision: { ...compare, status: "decided" as const },
        delivery: { status: "delivered" as const, channel: "thread", detail: "queued:truncated" },
        toastMessage: "✓ Sent to cover-design",
      }),
    });
    await queuedTruncSlot.findByTestId("option-A");
    fireEvent.click(button(/Go with B/));
    await waitFor(() => expect(queuedTruncSlot.getByTestId("loop-card").textContent)
      .toBe("✓ Queued abbreviated feedback for cover-design (full details saved)"));
    queuedTruncSlot.lifecycle.unmount();

    // Partial-success bridged approval/answer failure preserves exact allowlisted server detail,
    // while arbitrary Approval/Answer error text falls back to generic failure text.
    const partialFailSlot = mount("loop", [compare], {
      decide: () => ({
        decision: { ...compare, status: "decided" as const },
        delivery: { status: "failed" as const, channel: "interaction", detail: "Approval recorded. Feedback delivery failed." },
        toastMessage: "Approval recorded. Feedback delivery failed.",
      }),
    });
    await partialFailSlot.findByTestId("option-A");
    fireEvent.click(button(/Go with B/));
    expect((await partialFailSlot.findByRole("alert")).textContent).toContain("Approval recorded. Feedback delivery failed.");
    expect(toast.error).toHaveBeenCalledWith("Approval recorded. Feedback delivery failed.", expect.objectContaining({ position: "top-center" }));
    partialFailSlot.lifecycle.unmount();

    const denialFailSlot = mount("loop", [compare], {
      decide: () => ({
        decision: { ...compare, status: "decided" as const },
        delivery: { status: "failed" as const, channel: "interaction", detail: "Denial recorded. Feedback delivery failed." },
        toastMessage: "Denial recorded. Feedback delivery failed.",
      }),
    });
    await denialFailSlot.findByTestId("option-A");
    fireEvent.click(button(/Go with B/));
    expect((await denialFailSlot.findByRole("alert")).textContent).toContain("Denial recorded. Feedback delivery failed.");
    expect(toast.error).toHaveBeenCalledWith("Denial recorded. Feedback delivery failed.", expect.objectContaining({ position: "top-center" }));
    denialFailSlot.lifecycle.unmount();

    const rawApprovalErrSlot = mount("loop", [compare], {
      decide: () => ({
        decision: { ...compare, status: "decided" as const },
        delivery: { status: "failed" as const, channel: "interaction", detail: "Approval failed while opening private file" },
        toastMessage: "Delivery failed",
      }),
    });
    await rawApprovalErrSlot.findByTestId("option-A");
    fireEvent.click(button(/Go with B/));
    const rawAlert = await rawApprovalErrSlot.findByRole("alert");
    expect(rawAlert.textContent).toContain("Saved, but delivery to cover-design failed.");
    expect(rawAlert.textContent).not.toContain("Approval failed while opening");
    rawApprovalErrSlot.lifecycle.unmount();

    const truncatedSlot = mount("loop", [compare], {
      decide: () => ({
        decision: { ...compare, status: "decided" as const },
        delivery: { status: "delivered" as const, channel: "crew", detail: "truncated" },
        toastMessage: "✓ Sent to cover-design · back at work",
      }),
    });
    await truncatedSlot.findByTestId("option-A");
    fireEvent.click(button(/Go with B/));
    await waitFor(() => expect(truncatedSlot.getByTestId("loop-card").textContent)
      .toBe("✓ Sent abbreviated feedback to cover-design (full details saved)"));
    truncatedSlot.lifecycle.unmount();

    const pendingSlot = mount("loop", [compare], {
      decide: () => ({
        decision: { ...compare, status: "decided" as const },
        delivery: { status: "pending" as const, channel: "interaction", detail: null },
        toastMessage: "Sending #118",
      }),
    });
    await pendingSlot.findByTestId("option-A");
    fireEvent.click(button(/Go with B/));
    await waitFor(() => expect(pendingSlot.getByTestId("loop-card").textContent)
      .toBe("✓ Sending to cover-design"));
    pendingSlot.lifecycle.unmount();

    // Copy edit caps: warn without evicting existing 50 edits, and warn on >4,000-char edits.
    const capSlot = mount("decision/cover", [compare]);
    const capDialog = await screen.findByTestId("artifact-fullscreen");
    const capFrame = capDialog.querySelector("iframe") as HTMLIFrameElement;
    emitCopyEdit(capFrame, "long", "Long", "Before", "x".repeat(4001));
    expect(toast.error).toHaveBeenCalledWith("Copy edits are limited to 4,000 characters.", { position: "top-center" });
    expect(within(capDialog).queryByTestId("copy-edits-strip")).toBeNull();
    for (let i = 1; i <= 50; i++) {
      emitCopyEdit(capFrame, `slot-${i}`, `Slot ${i}`, `Old ${i}`, `New ${i}`);
    }
    expect(within(capDialog).getByTestId("copy-edits-strip").textContent).toContain("Copy edits (50)");
    emitCopyEdit(capFrame, "slot-51", "Slot 51", "Old 51", "New 51");
    expect(toast.error).toHaveBeenCalledWith("Limit of 50 copy edits per decision reached.", { position: "top-center" });
    const capStrip = within(capDialog).getByTestId("copy-edits-strip");
    expect(capStrip.textContent).toContain("Copy edits (50)");
    expect(capStrip.textContent).toContain("Old 1");
    expect(capStrip.textContent).not.toContain("Old 51");
  });

  it("queries getProjectPreviewTheme and injects #bb-project-theme into HTML previews", async () => {
    const slot = mount("loop", [stage], {
      getProjectPreviewTheme: ({ projectId }) => ({
        projectId,
        lightCss: "--background:#faf8f5;--accent:#1d4ed8;",
        darkCss: "--background:#101012;--accent:#93c5fd;",
        customCss: "h1{letter-spacing:-0.02em}",
        source: "file",
      }),
    });
    await slot.findByTestId("loop-card");
    await waitFor(() => expect(calls(slot, "getProjectPreviewTheme")).toEqual([{ projectId: stage.projectId }]));
    await waitFor(() => {
      const iframe = slot.container.querySelector("iframe") as HTMLIFrameElement;
      expect(iframe.srcdoc).toContain('<style id="bb-project-theme">');
      expect(iframe.srcdoc).toContain("html:not(.dark){--background:#faf8f5;--accent:#1d4ed8;}");
      expect(iframe.srcdoc).toContain("html.dark{--background:#101012;--accent:#93c5fd;}");
      expect(iframe.srcdoc).toContain("h1{letter-spacing:-0.02em}");
    });
  });
});
