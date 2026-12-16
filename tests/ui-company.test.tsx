// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CompanyDashboard } from "../components/company/dashboard";
import { DotMatrix } from "../components/company/dot-matrix";
import { rpcContract, type CompanyHealthDetail, type DecisionSummary, type FunctionHealth } from "../lib/contract";

afterEach(cleanup);

const companyCss = readFileSync("components/company/company.css", "utf8");
const now = 1_800_000_000_000;
function group(name: string, score: number | null, status: FunctionHealth["status"]): FunctionHealth {
  return {
    name, key: name.toLowerCase(), score, status, iconHint: "layers",
    activeSeatsCount: 2, seatCount: 2, openDecisionsCount: 0, expiredDecisionsCount: 0,
    turns7d: 12, lastActivityAt: now, dailyActivity: [0, 0.6, 0.3, 0, 1, 0.2, 0.4],
    reasons: [], seats: [], customMetrics: [],
  };
}

function company(changes: Partial<CompanyHealthDetail> = {}): CompanyHealthDetail {
  return {
    projectId: "paper", name: "Paper Press", hasCrew: true, isDormant: false, score: 86,
    status: "next", headline: "Marketing needs a decision", agentCount: 6,
    openDecisionsCount: 3, expiredDecisionsCount: 0, fastPickPct: 94, medianResponseMs: 108_000,
    dailyPulse: [{ dateIso: "2026-12-14", dayLabel: "Mon", turns: 8, decisionsResolved: 2, hadBlocker: true }],
    turns7d: 8, automationsHealthy: 2, automationsTotal: 2, lastActivityAt: now, computedAt: now,
    functions: [
      group("Design", 96, "on_track"), group("Finance", 88, "next"), group("Marketing", 71, "behind"),
    ],
    customMetrics: [],
    ...changes,
  };
}

function decision(id: string, functionName: string, subject: string): DecisionSummary {
  return {
    id, shortNum: 12, version: 1, projectId: "paper", projectName: "Paper Press",
    threadId: null, crewName: null, memberAddress: null, agentName: "editor", providerId: null,
    functionName, sourceKind: "native_async", sourceRef: null, anchor: null, variant: "ship",
    primaryActionVerb: null, subject, header: "Can this ship?", estimatedMinutes: 1,
    urgency: "normal", mode: "async", status: "open", unread: true, optionCount: 1, optionPreviews: [],
    selectedOptionId: null, selectedOptionKey: null, selectedOptionLabel: null,
    agentChosenOptionId: null, agentChosenOptionKey: null, agentChosenOptionLabel: null,
    agentCustomChoiceLabel: null, agentUpdateNote: null, agentUpdatedAt: null,
    reversedToOptionId: null, reversedToOptionKey: null, reversedToOptionLabel: null,
    reversalMessage: null, reversedAt: null, withdrawnAt: null, withdrawnReason: null, commentPinCount: 0,
    deliveryStatus: "none", expiresAt: null, decidedAt: null, expiredAt: null, createdAt: now, updatedAt: now,
  };
}

function mount(detail: CompanyHealthDetail, items: DecisionSummary[] = []) {
  const props = { projectId: detail.projectId, onDecision: vi.fn(), onLoop: vi.fn() };
  const getCompanyHealth = vi.fn(() => ({ companies: [], activeProjectId: detail.projectId, detail }));
  const listDecisions = vi.fn(() => ({ items, total: items.length }));
  const slot = renderSlot({ component: CompanyDashboard }, props, {
    rpc: { getCompanyHealth, listDecisions },
    experimental_rpcContract: rpcContract,
  });
  return { slot, ...props, getCompanyHealth, listDecisions };
}

describe("Company health", () => {
  it("renders the project, its measured pace and just the two non-nominal pills", async () => {
    const { slot, onLoop } = mount(company());
    await slot.findByText("Paper Press");
    expect(slot.inspection.rpcCalls).toEqual([{
      method: "getCompanyHealth", input: { projectId: "paper", includeDormant: true },
    }]);
    const health = slot.getByText("Health").closest("article")!;
    expect(health.dataset.gradient).toBe("track");
    expect(within(health).getByRole("img", { name: "86%" })).toBeTruthy();
    const pace = slot.getByText("Decision pace").closest("article")!;
    expect(pace.dataset.gradient).toBe("pace");
    expect(within(pace).getByRole("img", { name: "1.8m" })).toBeTruthy();
    const design = slot.getByRole("button", { name: /Design.*96%/ });
    expect(design.querySelector("[data-status]")).toBeNull();
    expect(design.textContent).not.toMatch(/healthy|on track|synced/i);
    expect(slot.getByRole("button", { name: /Finance.*Next.*88%/ })).toBeTruthy();
    expect(slot.getByRole("button", { name: /Marketing.*Behind.*71%/ })).toBeTruthy();
    fireEvent.click(slot.getByText("Needs you now"));
    expect(onLoop).toHaveBeenCalledWith("paper");
  });

  it("keeps a blocked function visible beyond the first row and links its cause to the correct decision", async () => {
    const engineering = group("Engineering", 56, "blocked");
    engineering.reasons = [{ code: "approval_blocked", summary: "Approval blocked 6d", deduction: -28, decisionId: "art" }];
    engineering.seats = [{
      address: "engineer@paper", key: "impl", activity: "waiting", providerId: "codex", role: "Builder",
      threadId: "press", crew: "paper", model: null, needsYou: ["approval"], drift: false, lastActivityAt: now,
    }];
    const { slot, onDecision } = mount(company({ functions: [...company().functions, engineering] }));
    const open = await slot.findByRole("button", { name: /Engineering.*Blocked.*56%/ });
    fireEvent.click(open);
    const drawer = await slot.findByRole("dialog", { name: "Engineering" });
    expect(drawer.hasAttribute("data-bb-portaled-overlay")).toBe(true);
    expect(drawer.hasAttribute("data-bb-plugin-root")).toBe(true);
    expect(drawer.hasAttribute("data-al-root")).toBe(true);
    expect(within(drawer).getByText("-28")).toBeTruthy();
    fireEvent.click(within(drawer).getByText("Approval blocked 6d"));
    expect(onDecision).toHaveBeenCalledWith("art", "paper");
    fireEvent.click(open);
    fireEvent.click(await slot.findByText("engineer@paper"));
    expect(slot.inspection.navigateCalls).toContainEqual({ method: "toThread", threadId: "press", options: { split: true } });
  });

  it("keeps long function names readable beside the status and compact open count", async () => {
    render(<style>{companyCss}</style>);
    const { slot } = mount(company({ functions: [
      { ...group("Engineering", 55, "blocked"), openDecisionsCount: 1 },
      { ...group("Ops & Engineering", 93, "on_track"), openDecisionsCount: 2 },
    ] }));
    const blocked = await slot.findByRole("button", { name: /Engineering.*Blocked.*1 open.*55%/ });
    const nominal = slot.getByRole("button", { name: /Ops & Engineering.*2 open.*93%/ });
    const headline = getComputedStyle(slot.getByText("Paper Press").parentElement!);
    // jsdom has no container layout and resolves cqi as pixels.
    expect(companyCss).toMatch(/\.al-company-headline\s*\{[^}]*max-width: min\(42cqi, 352px\)/);
    expect(headline.paddingLeft).toBe("14px");
    expect(nominal.querySelector("[data-status]")).toBeNull();
    for (const [tile, name] of [[blocked, "Engineering"], [nominal, "Ops & Engineering"]] as const) {
      const label = within(tile).getByText(name);
      expect(getComputedStyle(label).textOverflow).not.toBe("ellipsis");
      expect(getComputedStyle(label).whiteSpace).toBe("normal");
      expect(getComputedStyle(label.parentElement!).gap).toBe("5px");
    }
    expect(getComputedStyle(within(blocked).getByText("Blocked")).padding).toBe("2px 7px");
  });

  it("keeps provider artwork in a narrow column beside agent details with or without a thread", async () => {
    render(<style>{companyCss}</style>);
    const engineering = group("Engineering", 93, "on_track");
    const seat: FunctionHealth["seats"][number] = {
      address: "engineer@paper", key: "impl", activity: "waiting", providerId: "codex", role: "Builder",
      threadId: "press", crew: "paper", model: null, needsYou: ["approval"], drift: false, lastActivityAt: now,
    };
    engineering.seats = [seat, { ...seat, address: "ops@paper", key: "ops", providerId: null, threadId: null }];
    const { slot } = mount(company({ functions: [engineering] }));
    fireEvent.click(await slot.findByRole("button", { name: /Engineering.*93%/ }));
    const drawer = await slot.findByRole("dialog", { name: "Engineering" });
    for (const { address, threadId } of engineering.seats) {
      const details = within(drawer).getByText(address);
      expect(within(details).getByText("Builder, waiting, approval")).toBeTruthy();
      const row = details.parentElement!;
      expect(row.tagName).toBe(threadId ? "BUTTON" : "DIV");
      const layout = getComputedStyle(row);
      expect(layout.display).toBe("grid");
      expect(layout.gridTemplateColumns).toMatch(/^20px minmax\(0(?:px)?, 1fr\) 16px$/);
      expect(layout.alignItems).toBe("start");
      expect(layout.gap).toBe("10px");
      expect(row.children[1]).toBe(details);
      expect(getComputedStyle(row.children[0]).width).toBe("20px");
      expect(row.children[0].getAttribute("aria-hidden")).toBe("true");
    }
  });

  it("loads only the selected function’s decision pages on demand and handles Escape", async () => {
    const finance = { ...group("Finance", 71, "behind"), openDecisionsCount: 1, expiredDecisionsCount: 1 };
    const { slot, listDecisions } = mount(company({ functions: [finance] }));
    const open = await slot.findByRole("button", { name: /Finance.*Behind/ });
    expect(listDecisions).not.toHaveBeenCalled();
    fireEvent.click(open);
    await slot.findByRole("dialog");
    await waitFor(() => expect(listDecisions).toHaveBeenCalledTimes(2));
    expect(listDecisions).toHaveBeenCalledWith(expect.objectContaining({ projectId: "paper", tab: "needs_you" }));
    expect(listDecisions).toHaveBeenCalledWith(expect.objectContaining({ tab: "expired_decided", expiredOnly: true }));
    expect(fireEvent.keyDown(document, { key: "Escape", cancelable: true })).toBe(false);
    await waitFor(() => expect(slot.queryByRole("dialog")).toBeNull());
  });

  it("opens a related decision by project and excludes other functions", async () => {
    const finance = { ...group("Finance", 88, "next"), openDecisionsCount: 1 };
    const { slot, onDecision } = mount(company({ functions: [finance] }), [
      decision("cost", "finance", "Approve print costs"),
      decision("art", "Design", "Choose artwork"),
      { ...decision("other", "Finance", "Check a different edition"), projectId: "other" },
    ]);
    fireEvent.click(await slot.findByRole("button", { name: /Finance.*Next/ }));
    const row = await slot.findByText("Approve print costs");
    expect(slot.queryByText("Choose artwork")).toBeNull();
    expect(slot.queryByText("Check a different edition")).toBeNull();
    fireEvent.click(row);
    expect(onDecision).toHaveBeenCalledWith("cost", "paper");
  });

  it("does not show another project’s data when a scoped project is missing", async () => {
    const slot = renderSlot({ component: CompanyDashboard },
      { projectId: "archived", onLoop: vi.fn(), onDecision: vi.fn() }, {
        rpc: { getCompanyHealth: () => ({ companies: [], activeProjectId: "paper", detail: company() }) },
        experimental_rpcContract: rpcContract,
      });
    await slot.findByText("No health data for this project");
    expect(slot.queryByText("Paper Press")).toBeNull();
  });

  it("distinguishes missing readings from measured zero and preserves dormant status", async () => {
    const { slot, getCompanyHealth } = mount(company({
      score: null, medianResponseMs: null, fastPickPct: null, hasCrew: false, functions: [], agentCount: 0,
      status: "inactive", openDecisionsCount: 0, headline: "No crew or active threads",
    }));
    await slot.findByText("Inactive");
    const missing = slot.getAllByRole("img", { name: "—" });
    expect(missing).toHaveLength(3);
    for (const glyph of missing) {
      expect(glyph.getAttribute("viewBox")).toBe("-0.5 -0.5 5 7");
      expect(glyph.querySelector("path")?.getAttribute("d")).toBe("M0 3h4");
    }
    expect(slot.getByText("No picks yet").closest("article")).toBe(slot.getByText("Decision pace").closest("article"));
    expect(slot.queryByText("Median pick time")).toBeNull();
    expect(slot.queryByRole("img", { name: "0%" })).toBeNull();
    expect(slot.queryByRole("img", { name: "100%" })).toBeNull();
    expect(slot.queryByText("Functions")).toBeNull();

    const revived = company({
      score: 56, status: "blocked", fastPickPct: 0, medianResponseMs: 0, isDormant: true,
      lastActivityAt: now - 16 * 86_400_000, headline: "Approval blocked 16d",
    });
    getCompanyHealth.mockReturnValue({ activeProjectId: "paper", companies: [], detail: revived });
    await slot.behavior.emitRealtime("health-changed", { projectId: "paper" });
    expect(getCompanyHealth).toHaveBeenCalledTimes(1);
    await slot.behavior.experimental_invalidateRpc(["health:paper"]);
    await slot.findByText(/Quiet 16d/);
    expect(slot.getByRole("img", { name: "0%" })).toBeTruthy();
    expect(slot.getByRole("img", { name: "0s" })).toBeTruthy();
    expect(slot.getByText("Median pick time")).toBeTruthy();
    expect(slot.queryByText("No picks yet")).toBeNull();
    expect(slot.getByText("Health").closest("article")?.dataset.gradient).toBe("blocked");
  });

  it("keeps source and expiration visible and only makes valid HTTP evidence links interactive", async () => {
    const { slot } = mount(company({ customMetrics: [
      { key: "sales", label: "Sales", value: "35", provenance: "owner-reported", observedAt: now,
        href: "javascript:alert(1)", stale: false, expiresAt: 1 },
      { key: "visits", label: "Visits", value: "567", provenance: "measured", observedAt: now,
        href: "https://example.org/metrics", stale: false },
    ] }));
    await slot.findByText("Stale");
    expect(slot.getByText(/owner-reported/)).toBeTruthy();
    expect(slot.getByText(/measured/)).toBeTruthy();
    expect(slot.getAllByRole("link")).toHaveLength(1);
    expect(slot.getByRole("link").getAttribute("href")).toBe("https://example.org/metrics");
  });

  it("draws the complete offline alphabet, numbers, decimal, dash and percent using distinct dot paths", () => {
    const glyphs = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz%.—";
    const { container } = render(<>{Array.from(glyphs, char => <DotMatrix key={char} value={char} />)}</>);
    const paths = Array.from(container.querySelectorAll("svg path"), path => path.getAttribute("d"));
    expect(paths).toHaveLength(glyphs.length);
    expect(paths.every(path => !!path)).toBe(true);
    expect(new Set(paths).size).toBe(glyphs.length);
  });
});
