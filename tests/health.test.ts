import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import Database from "better-sqlite3";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { companyHealthDetailSchema, rpcContract } from "../lib/contract";
import { createHealthEngine, type HealthDecisionSnapshot, type SetProjectMetricInput } from "../lib/health";
import { companyStatus, computeCompanyHealth, functionStatus } from "../lib/health/scoring";
import {
  DAY, HOUR, type AutomationSignal, type ProjectSignals, type SeatSignal, type ThreadSignal,
} from "../lib/health/signals";

const now = Date.UTC(2026, 11, 14, 12);

function thread(id: string, data: Partial<ThreadSignal> = {}): ThreadSignal {
  return { id, title: id, status: "idle", updatedAt: now, turns: [], providerErrors: [],
    deliveryFailures: 0, interactions: [], ...data };
}

function seat(crew: string, groupId: string, role: string, data: Partial<SeatSignal> = {}): SeatSignal {
  const key = groupId + "-" + role;
  const address = key + "@" + crew;
  return { crew, groupId, role, key, address, threadId: "thr_" + address, needsYou: [], lead: false,
    context: null, held: 0, escalated: 0, activity: "idle", model: null, providerId: null, drift: false,
    work: [], merges: [], ...data };
}

function project(name: string, seats: SeatSignal[] = [], data: Partial<ProjectSignals> = {}): ProjectSignals {
  const threads = seats.map(s => thread(s.threadId!));
  return { projectId: name, name, seats, threads, automations: [], decisions: [], metrics: [], ...data };
}

function decision(id: string, data: Partial<HealthDecisionSnapshot> = {}): HealthDecisionSnapshot {
  return { id, projectId: "p", threadId: "t", memberAddress: null, functionName: null,
    sourceKind: "native_async", sourceRef: null, urgency: "normal", status: "open",
    agentChosenOptionId: null, agentCustomChoiceLabel: null, createdAt: now - HOUR,
    decidedAt: null, expiredAt: null, updatedAt: now, ...data };
}

function automation(id: string, data: Partial<AutomationSignal> = {}): AutomationSignal {
  return { id, targetThreadId: null, consecutiveFailures: 0, lastRunStatus: "succeeded",
    lastSuccessAt: now, ...data };
}

function score(input: ProjectSignals) {
  return companyHealthDetailSchema.parse(computeCompanyHealth(input, now));
}

describe("company and function health", () => {
  it("keeps a six-day approval visible even after fresh telemetry, with one link for three reports", () => {
    const name = "harbor-press";
    const seats = ["cos", "impl", "cmo", "review"].map(role => seat(name, "company", role));
    seats[0].lead = true;
    const impl = seats[1];
    impl.needsYou = ["human-question", "approval", "follow-up"];
    impl.question = { id: "msg", createdAt: now - 6 * DAY, urgent: false };
    const p = project(name, seats);
    p.threads[1].interactions = [{ id: "pint", createdAt: now - 6 * DAY, kind: "approval" }];
    p.threads[1].turns = [now];
    p.decisions = [decision("d", { projectId: name, sourceRef: "msg", sourceKind: "crew_question",
      threadId: impl.threadId, memberAddress: impl.address })];
    p.automations = [automation("numbers", { lastRunStatus: "failed", consecutiveFailures: 3 })];
    const result = score(p);
    expect(result.functions.map(f => [f.key, f.name, f.score, f.status])).toEqual([
      ["operations", "Operations", 88, "next"], ["engineering", "Engineering", 52, "blocked"],
      ["marketing", "Marketing", 100, "on_track"], ["quality", "Quality", 100, "on_track"],
    ]);
    expect(result).toMatchObject({ score: 85, status: "next", openDecisionsCount: 1, isDormant: false });
    expect(result.functions[1].reasons).toEqual([
      { code: "approval_blocked", summary: "Approval blocked 6d", deduction: -28,
        decisionId: "d", seatAddress: impl.address, threadId: impl.threadId },
      { code: "follow_up", summary: "1 overdue follow-up", deduction: -10,
        seatAddress: impl.address, threadId: impl.threadId },
    ]);
    expect(result.headline).toBe("1 approval blocking Engineering, with Marketing and Quality on track.");
  });

  it("distinguishes clean dormancy, an old thread error, and no observations", () => {
    const company = project("cedar-group", ["cos", "cmo", "product-lead", "review"]
      .map(id => seat("cedar-group", "company", id)));
    for (const t of company.threads) t.updatedAt = now - 16 * DAY;
    expect(score(company)).toMatchObject({ score: 76, isDormant: true, status: "behind", headline: "Quiet 16d.",
      functions: [{ name: "Operations" }, { name: "Marketing" }, { name: "Product" }, { name: "Quality" }] });
    const threads = Array.from({ length: 30 }, (_, i) => thread(String(i),
      { updatedAt: now - 31 * DAY, status: i ? "idle" : "error", title: i ? "misc" : "birch / design" }));
    expect(score(project("birch", [], { threads }))).toMatchObject({
      score: 60, status: "behind", isDormant: true, headline: "Quiet 31d, with 1 thread error.",
      agentCount: 30, functions: [{ name: "Active Threads" }],
    });
    expect(score(project("slate"))).toMatchObject({ score: null, status: "inactive", functions: [],
      isDormant: false, fastPickPct: null, medianResponseMs: null, lastActivityAt: null });
  });
});

function one(data: Partial<ProjectSignals> = {}, changes: Partial<ThreadSignal> = {}) {
  return score(project("p", [], { threads: [thread("t", changes)], ...data })).functions[0];
}

describe("five project topologies", () => {
  it("maps a publication by seat and attaches a weekday run only to its editor", () => {
    const seats = ["editor", "producer", "critic"].map(id => seat("publishing", "publishing", id));
    seats[0].lead = true;
    const p = project("publishing", seats, { automations: [automation("digest")] });
    p.threads.forEach(t => { t.updatedAt = now - 16 * DAY; });
    const result = score(p);
    expect(result).toMatchObject({ score: 84, status: "next", isDormant: false, automationsHealthy: 1,
      functions: [{ name: "Editorial", score: 100 }, { name: "Production", score: 76 }, { name: "Quality", score: 76 }] });
    expect(result.functions[0].seats[0].lastActivityAt).toBe(now - 16 * DAY);
  });

  it("keeps arbitrary identifiers readable and handles duplicate role labels without losing a function", () => {
    const seats = ["builder", "engineer", "new_music-team", "reviewer", "check", "coordinator", "lead",
      "oracle", "social", "design", "finance"].map(id => seat("team", "all-staff", id));
    const result = score(project("p", seats));
    expect(result.functions.map(fn => fn.name)).toEqual(["Engineering", "Engineering", "New Music Team", "Quality",
      "Quality", "Coordination", "Leadership", "Architecture", "Growth", "Design", "Finance"]);
    expect(new Set(result.functions.map(fn => fn.key)).size).toBe(seats.length);
    expect(result.functions.map(fn => fn.iconHint)).toContain("shield");
  });

  it("groups Linden by division, retains both seats, and charges stopped loops proportionally", () => {
    const seats = [seat("linden", "company", "cos", { lead: true, drift: true, needsYou: ["loop", "human-question"],
      question: { id: "q", createdAt: now - 6 * DAY, urgent: false } }),
    ...["growth", "ops"].flatMap(group => [seat("linden", group, "lead", { needsYou: ["loop"] }),
      seat("linden", group, "helper")])];
    expect(score(project("linden", seats))).toMatchObject({ score: 71, status: "behind",
      functions: [{ key: "company", name: "Leadership", score: 46, status: "blocked" },
        { key: "growth", name: "Growth", score: 83, seatCount: 2 },
        { key: "ops", name: "Ops & Engineering", score: 83, seats: [{ needsYou: ["loop"] }, { needsYou: [] }] }],
    });
  });

  it("groups North Trail and assigns targeted automations independently of seat order", () => {
    const p = project("north-trail", ["growth", "video", "company", "site"].flatMap(group =>
      Array.from({ length: group === "growth" ? 1 : group === "company" ? 3 : 2 }, (_, i) =>
        seat("north-trail", group, String(i), { lead: group === "company" && i === 0 }))));
    p.automations = [automation("untargeted", { lastRunStatus: "failed" }),
      automation("targeted", { lastRunStatus: "failed", targetThreadId: p.seats[1].threadId, consecutiveFailures: 3 })];
    expect(score(p).functions.map(fn => [fn.name, fn.score])).toEqual([
      ["Growth", 100], ["Video", 88], ["Leadership", 90], ["Site", 100],
    ]);
  });

  it("splits video into four groups and shows only standalone threads needing attention", () => {
    const seats = ["core", "dubbing", "clips", "creative"].flatMap((group, i) =>
      Array.from({ length: [9, 2, 1, 1][i] }, (_, j) =>
        seat("video", group, String(j), { needsYou: j < [5, 2, 0, 1][i] ? ["loop"] : [] })));
    const p = project("video", seats);
    const other = thread("series-guide/lead");
    p.threads.push(other, thread("quiet"));
    const clean = score(p);
    expect(clean.functions.map(fn => fn.name)).toEqual(["Core", "Dubbing", "Clips", "Creative"]);
    expect(clean.functions[0]).toMatchObject({ score: 82, seatCount: 9 });
    expect(clean.functions[1]).toMatchObject({ score: 74, status: "behind" });
    other.status = "error";
    expect(score(p).functions.at(-1)).toMatchObject({ name: "Other Threads", status: "blocked", seatCount: 1,
      reasons: [{ threadId: "series-guide/lead" }] });
    other.status = "idle";
    other.interactions = [{ id: "i", kind: "question", createdAt: now }];
    expect(score(p).functions.at(-1)).toMatchObject({ name: "Other Threads", openDecisionsCount: 1 });
    other.interactions = [];
    expect(score(p).functions).toHaveLength(4);
  });

  it("uses groups for Office and the whole Portfolio crew for Dispatch", () => {
    const p = project("dispatch", [seat("office", "dispatch", "lead", { lead: true }), seat("office", "desk", "helper"),
      ...["lead", "a", "b"].map(id => seat("portfolio", "shared", id))]);
    expect(score(p).functions).toMatchObject([
      { name: "Dispatch", key: "dispatch", seatCount: 1 }, { name: "Desk", key: "desk", seatCount: 1 },
      { name: "Portfolio", key: "portfolio", seatCount: 3 },
    ]);
  });

  it("binds all four Orchard jobs to its single seat, even with a standalone target", () => {
    const p = project("orchard", [seat("orchard", "orchard", "council")]);
    p.threads[0].updatedAt = now - 20 * DAY;
    p.threads.push(thread("elsewhere"));
    p.automations = Array.from({ length: 4 }, (_, i) => automation(String(i), { targetThreadId: "elsewhere" }));
    expect(score(p)).toMatchObject({ functions: [{ name: "Orchard", score: 100 }], isDormant: false,
      automationsTotal: 4, automationsHealthy: 4, agentCount: 1 });
    p.automations[0].lastRunStatus = "failed";
    expect(score(p).functions[0].reasons[0].summary).toBe("1 automation failing");
    expect(score(project("folio-proof", [seat("studio", "desk", "alex")])).functions[0].name).toBe("Desk");
  });

  it("ranks only matching project prefixes and puts the long tail and unmatched titles into Other", () => {
    const threads = ["P / books", "p / video", "p / books / chapter", "p / tools", "p / design",
      "p / legal", "p / video", "unrelated / engineering"].map((title, i) => thread(String(i), { title }));
    const result = score(project("p", [], { threads }));
    expect(result.functions.map(f => [f.name, f.seatCount])).toEqual([
      ["Books", 2], ["Video", 2], ["Design", 1], ["Legal", 1], ["Other", 2],
    ]);
    expect(score(project("p", [], { threads: [threads[0], threads[7]] })).functions).toMatchObject([{ name: "Active Threads" }]);
    expect(score(project("p", [], { automations: [automation("only")] }))).toMatchObject({
      score: 100, agentCount: 0, functions: [{ name: "Active Threads", seatCount: 0 }],
    });
  });
});

describe("decision, approval and merge evidence", () => {
  it.each([
    [0, "normal", 8, 92, "next"], [DAY - 1, "normal", 8, 92, "next"],
    [DAY, "normal", 14, 86, "next"], [3 * DAY, "normal", 14, 86, "next"],
    [3 * DAY + 1, "normal", 24, 55, "blocked"], [12 * HOUR, "urgent", 8, 92, "next"],
    [12 * HOUR + 1, "urgent", 24, 55, "blocked"],
  ] as const)("scores a %s ms %s ask", (ms, urgency, deduction, expected, status) => {
    const fn = one({ decisions: [decision("d", { createdAt: now - ms, urgency })] });
    expect(fn).toMatchObject({ score: expected, status, openDecisionsCount: 1,
      reasons: [{ code: "decision_waiting", deduction: -deduction, decisionId: "d" }] });
  });

  it.each([
    [0, 8, 92], [2 * HOUR - 1, 8, 92], [2 * HOUR, 16, 84], [12 * HOUR - 1, 16, 84],
    [12 * HOUR, 28, 54], [5 * DAY, 28, 54],
  ])("scores a pending approval at %i ms", (ms, points, expected) => {
    const fn = one({}, { interactions: [{ id: "a", kind: "approval", createdAt: now - ms }] });
    expect(fn).toMatchObject({ score: expected, status: expected < 60 ? "blocked" : "next",
      openDecisionsCount: 1, reasons: [{ code: "approval_blocked", deduction: -points, threadId: "t" }] });
  });

  it("matches source first and never collapses unrelated decisions or approvals on the same thread", () => {
    const decisions = [decision("first"), decision("second", { sourceKind: "bb_interaction", sourceRef: "int" })];
    const fn = one({ decisions }, { interactions: [
      { id: "int", kind: "approval", createdAt: now - 2 * HOUR },
      { id: "more", kind: "question", createdAt: now - HOUR },
      { id: "extra", kind: "question", createdAt: now - 2 * HOUR },
    ] });
    expect(fn.openDecisionsCount).toBe(3);
    expect(fn.reasons.map(r => r.deduction)).toEqual([-16, -8, -4]);
    expect(fn.reasons[0].decisionId).toBe("second");
    expect(one({ decisions: [decision("a"), decision("b"), decision("c")] })).toMatchObject({
      score: 84, openDecisionsCount: 3, reasons: [{ deduction: -8 }, { deduction: -4 }, { deduction: -4 }],
    });
  });

  it("joins on address across a handover, and counts an independent merge separately", () => {
    const member = seat("c", "company", "impl", { lead: true, needsYou: ["human-question", "merge-request"],
      merges: [{ id: "m", createdAt: now - DAY, conflict: false }] });
    const p = project("p", [member], { decisions: [
      decision("a", { threadId: null, memberAddress: member.address }),
      decision("b", { sourceRef: "m", sourceKind: "crew_merge", threadId: null }),
    ] });
    expect(score(p).functions[0]).toMatchObject({ openDecisionsCount: 2, score: 80,
      reasons: [{ code: "merge_request", deduction: -12, decisionId: "b", threadId: member.threadId },
        { code: "decision_waiting", deduction: -8, decisionId: "a", seatAddress: member.address }] });
    member.merges[0].createdAt++;
    expect(score(p).functions[0].score).toBe(86);
    member.needsYou.push("merge-conflict");
    expect(score(p).functions[0]).toMatchObject({ status: "blocked", openDecisionsCount: 2,
      reasons: [{ code: "merge_conflict", deduction: -18 }, { code: "decision_waiting", deduction: -8 }] });
  });

  it("counts a source once, using its latest terminal state even if the RPC still echoes it", () => {
    const d = decision("d", { sourceRef: "q", sourceKind: "crew_question", updatedAt: now - HOUR });
    const member = seat("c", "company", "cos", { needsYou: ["human-question"],
      question: { id: "q", createdAt: now - DAY, urgent: false } });
    const p = project("p", [member], { decisions: [d, { ...d, id: "copy" }] });
    expect(score(p).openDecisionsCount).toBe(1);
    p.decisions.push({ ...d, status: "decided", updatedAt: now, decidedAt: now });
    expect(score(p)).toMatchObject({ openDecisionsCount: 0, score: 100, fastPickPct: 100 });
  });

  it("honors the cap without losing deep links or adding extra severity for an agent who proceeded", () => {
    const expired = decision("d", { status: "expired", agentChosenOptionId: "A", expiredAt: now - 3 * DAY });
    expect(one({ decisions: [expired] })).toMatchObject({
      score: 96, status: "on_track", openDecisionsCount: 0, expiredDecisionsCount: 1,
      reasons: [{ code: "expired_proceeded", summary: "Expired decision (agent proceeded)", deduction: -4 }],
    });
    const decisions = Array.from({ length: 6 }, (_, i) =>
      ({ ...expired, id: "d" + i, agentChosenOptionId: null, agentCustomChoiceLabel: "custom" }));
    const fn = one({ decisions });
    expect(fn).toMatchObject({ expiredDecisionsCount: 6, score: 88, status: "next" });
    expect(fn.reasons.reduce((sum, r) => sum + r.deduction, 0)).toBe(-12);
    expect(new Set(fn.reasons.map(r => r.decisionId)).size).toBe(6);
  });

  it("ages a stalled decision from expiry, and clears the deduction for either resolution", () => {
    const d = decision("d", { createdAt: now - 10 * DAY, status: "expired", expiredAt: now - DAY });
    expect(one({ decisions: [d] })).toMatchObject({ score: 84, status: "next", expiredDecisionsCount: 1,
      reasons: [{ code: "expired_stalled", summary: "Decision expired without action", deduction: -16 }] });
    d.expiredAt = now - DAY - 1;
    expect(one({ decisions: [d] })).toMatchObject({ score: 56, status: "blocked" });
    for (const status of ["reversed", "decided"] as const) {
      expect(one({ decisions: [{ ...d, status }] })).toMatchObject({ score: 100, reasons: [], expiredDecisionsCount: 0 });
    }
  });

  it("requires a strictly newer completion to clear a timeout, with no double charge for an expired bridge", () => {
    const timedOutAt = now - 25 * HOUR;
    const item = { id: "i", kind: "approval" as const, createdAt: now - 2 * DAY, timedOutAt };
    const changes = { interactions: [item], turns: [timedOutAt] };
    expect(one({}, changes)).toMatchObject({ score: 56, status: "blocked", expiredDecisionsCount: 1 });
    const d = decision("expired", { status: "expired", sourceRef: "i", sourceKind: "bb_interaction", expiredAt: timedOutAt });
    expect(one({ decisions: [d] }, changes).reasons).toHaveLength(1);
    d.agentCustomChoiceLabel = "agent selected a fallback";
    expect(one({ decisions: [d] }, changes)).toMatchObject({ score: 96, status: "on_track" });
    changes.turns.push(timedOutAt + 1);
    expect(one({}, changes)).toMatchObject({ score: 100, expiredDecisionsCount: 0 });
  });

  it("preserves severity within the blocked range and caps the whole decisions bucket at 45", () => {
    const approval = { id: "a", kind: "approval" as const, createdAt: now - DAY };
    const scores = [0, 1, 8].map(deliveryFailures => one({}, { interactions: [approval], deliveryFailures }).score);
    expect(scores).toEqual([54, 53, 52]);
    const many = one({ decisions: Array.from({ length: 5 }, (_, i) =>
      decision(String(i), { createdAt: now - 4 * DAY })) });
    expect(many).toMatchObject({ score: 55, status: "blocked", openDecisionsCount: 5 });
    expect(many.reasons.reduce((sum, r) => sum + r.deduction, 0)).toBe(-45);
  });
});

describe("flow and freshness", () => {
  it("only hard-blocks on a lead or on every seat failing, and separates loop and decision state", () => {
    const seats = [seat("team", "ops", "cos", { lead: true }), seat("team", "ops", "impl"), seat("team", "site", "editor")];
    const p = project("p", seats);
    p.threads[1].status = "error";
    expect(score(p).functions[0]).toMatchObject({ status: "next", score: 84, reasons: [{ deduction: -16 }] });
    p.threads[0].status = "error";
    expect(score(p).functions[0]).toMatchObject({ status: "blocked", score: 54, reasons: [{ deduction: -30 }] });
    p.threads[1].status = "idle";
    expect(score(p).functions[0]).toMatchObject({ status: "blocked", score: 56, reasons: [{ deduction: -16 }] });
    p.threads[0].status = "idle";
    seats[0].needsYou = seats[1].needsYou = ["loop"];
    expect(score(p).functions[0]).toMatchObject({ status: "behind", score: 74 });
    p.decisions.push(decision("d", { threadId: seats[1].threadId }));
    expect(score(p).functions[0]).toMatchObject({ status: "blocked", score: 53 });
  });

  it("caps retries, overdue follow-ups, failures and automation penalties separately and in aggregate", () => {
    const member = seat("c", "ops", "impl", { held: 12, escalated: 3, needsYou: ["follow-up"] });
    const p = project("p", [member]);
    member.work = [0, 5, 7, 12].map(days => ({ state: "failed", at: now - days * DAY }));
    expect(score(p).functions[0].reasons.map(r => [r.code, r.deduction])).toEqual([
      ["follow_up", -14], ["delivery_failed", -10], ["work_failed", -8],
    ]);
    p.automations = ["a", "b", "c"].map(id => automation(id, { lastRunStatus: "failed" }));
    expect(score(p).functions[0]).toMatchObject({ score: 60, status: "behind", reasons: [
      { code: "automation_failing", deduction: -16 }, { code: "follow_up", deduction: -14 },
      { code: "delivery_failed", deduction: -10 }, { code: "work_failed", deduction: 0 },
    ] });
    p.threads[0].updatedAt = now - 31 * DAY;
    member.work = [];
    p.automations.forEach(a => { a.lastSuccessAt = null; });
    p.decisions = Array.from({ length: 3 }, (_, i) => decision(String(i), { createdAt: now - 10 * DAY }));
    expect(score(p)).toMatchObject({ score: 0, status: "blocked", isDormant: true });
  });

  it.each([[true, 0.799, 100], [true, 0.8, 96], [false, 0.899, 100], [false, 0.9, 96]] as const)(
    "uses the correct lead=%s context threshold at %s and charges hygiene only once", (lead, context, expected) => {
      const p = project("p", [seat("c", "group", "a", { lead, context })]);
      p.threads[0].providerErrors = [now - DAY - 1];
      expect(score(p).score).toBe(expected);
      p.threads[0].providerErrors.push(now - DAY);
      expect(score(p).score).toBe(96);
      p.seats[0].drift = true;
      expect(score(p).functions[0]).toMatchObject({ score: 96, status: "on_track", reasons: [{ code: "model_drift" }] });
    });

  it.each([[7 * DAY, 100], [7 * DAY + 1, 92], [14 * DAY, 92], [14 * DAY + 1, 76]])(
    "uses strict quiet boundaries at %i ms", (elapsed, expected) => {
      const p = project("p", [], { threads: [thread("t", { updatedAt: now - elapsed })] });
      expect(score(p)).toMatchObject({ score: expected, isDormant: elapsed > 14 * DAY });
      expect(score(p).functions[0].activeSeatsCount).toBe(elapsed > 7 * DAY ? 0 : 1);
    });

  it("uses the most recent work transition, completion, thread update or successful run without hiding a blocker", () => {
    const p = project("p", [seat("c", "group", "a", { needsYou: ["merge-conflict"] })]);
    const t = p.threads[0];
    t.updatedAt = now - 21 * DAY;
    p.seats[0].work = [{ state: "done", at: now - 8 * DAY }];
    expect(score(p).lastActivityAt).toBe(now - 8 * DAY);
    t.turns.push(now - 7 * DAY);
    expect(score(p).lastActivityAt).toBe(now - 7 * DAY);
    p.automations = [automation("healthy", { lastSuccessAt: now - HOUR })];
    expect(score(p)).toMatchObject({ lastActivityAt: now - HOUR, status: "blocked", isDormant: false });
    t.updatedAt = now;
    expect(score(p)).toMatchObject({ lastActivityAt: now, status: "blocked" });
  });
});

describe("company rollup and response times", () => {
  it("never washes out an urgent seat in a high company average", () => {
    const seats = Array.from({ length: 8 }, (_, i) => seat("p", "team", String(i)));
    const p = project("p", seats, { decisions: [decision("d", { threadId: seats[0].threadId, createdAt: now - 4 * DAY })] });
    expect(score(p)).toMatchObject({ score: 94, status: "next", openDecisionsCount: 1 });
    const blocked = [{ status: "blocked" as const }];
    expect([59, 60, 77, 78, 83, 84, 89, 90, 100].map(n => companyStatus(n, blocked)))
      .toEqual(["blocked", "behind", "behind", "behind", "behind", "next", "next", "next", "next"]);
    expect(companyStatus(91, [{ status: "next" }])).toBe("next");
    expect([59, 60, 77, 78, 89, 90, 100].map(n => functionStatus(n, false, false)))
      .toEqual(["blocked", "behind", "behind", "next", "next", "on_track", "on_track"]);
  });

  it("computes median and fast picks over valid 30-day responses only, with seven UTC pulse dates", () => {
    const decisions = [1, 24, 25, 50, 200].map((hours, i) => {
      const at = now - [0, 0, 1, 30, 31][i] * DAY;
      return decision(String(i), { status: i === 0 ? "reversed" : "decided",
        decidedAt: i === 0 ? null : at, updatedAt: at, createdAt: at - hours * HOUR });
    });
    decisions.push(decision("bad", { createdAt: now, status: "decided", decidedAt: now - HOUR }),
      decision("open"), decision("foreign", { projectId: "other" }));
    const result = score(project("p", [], { decisions, threads: [
      thread("t", { turns: [now - 8 * DAY, now - 6 * DAY, now - DAY, now, now] }),
    ] }));
    expect(result).toMatchObject({ fastPickPct: 50, medianResponseMs: 24.5 * HOUR, turns7d: 4, openDecisionsCount: 1 });
    expect(result.dailyPulse).toHaveLength(7);
    expect(result.dailyPulse[0]).toEqual({
      dateIso: "2026-12-08", dayLabel: "Tue", turns: 1, decisionsResolved: 0, hadBlocker: false,
    });
    expect(result.dailyPulse.at(-1)).toEqual({
      dateIso: "2026-12-14", dayLabel: "Mon", turns: 2, decisionsResolved: 2, hadBlocker: true,
    });
    expect(result.functions[0].dailyActivity).toEqual([0.5, 0, 0, 0, 0, 0.5, 1]);
  });
});

// Build independent, wire-shaped DTOs for the fake SDK. No plugin is installed
// and no live database, source checkout or account is involved.
type Roster = Record<string, Record<string, string[]>>;
type Example = { id: string; threads: number; days?: number; jobs?: number; crews?: Roster };
const fleet: Example[] = [
  { id: "video", threads: 15, jobs: 3, crews: { video: {
    core: ["lead", "editor", "producer", "a", "b", "c", "d", "e", "f"],
    dubbing: ["a", "b"], clips: ["lead"], creative: ["lead"],
  } } },
  { id: "north-trail", threads: 10, crews: { "north-trail": {
    company: ["cos", "impl", "cmo"], site: ["a", "b"], video: ["a", "b"], growth: ["a"],
  } } },
  { id: "linden", threads: 23, jobs: 2, crews: { linden: { company: ["cos"], growth: ["a", "b"], ops: ["a", "b"] } } },
  { id: "dispatch", threads: 10, jobs: 5, crews: { office: { dispatch: ["lead"], desk: ["helper"] },
    portfolio: { portfolio: ["lead", "a", "b"] } } },
  { id: "harbor-press", threads: 4, jobs: 4, crews: { "harbor-press": { company: ["cos", "impl", "cmo", "review"] } } },
  { id: "cedar-group", threads: 4, days: 16,
    crews: { "cedar-group": { company: ["cos", "cmo", "product-lead", "review"] } } },
  { id: "publishing", threads: 3, days: 16, jobs: 1, crews: { publishing: { publishing: ["editor", "producer", "critic"] } } },
  { id: "orchard", threads: 3, jobs: 4, crews: { orchard: { orchard: ["council"] } } },
  { id: "folio-proof", threads: 2, days: 22, crews: { studio: { desk: ["alex"] } } },
  { id: "birch", threads: 30, days: 31 }, { id: "lantern", threads: 11, days: 31 },
  { id: "prompt-lite", threads: 2, days: 32 }, { id: "birch-archive", threads: 1, days: 34 },
  { id: "slate", threads: 0 },
];

const hp = "harbor-press";
const orchard = "orchard";
const sample = [{ id: "p", threads: 1 }];
const approvalId = "pint";
const implId = hp + "-1";
const implAddress = "company-impl@harbor-press";

function setup(examples = fleet, options: {
  readManifest?: (path: string) => Promise<string | undefined>;
  rpcTimeoutMs?: number;
  rpc?: (method: string, projectId: string) => unknown;
} = {}) {
  let clock = now;
  const all = examples.map(({ id }) => ({ id, name: id, kind: "standard",
    sources: [{ type: "local_path", isDefault: true, hostId: id === "remote" ? "remote-host" : "local",
      path: "/fixtures/" + id, projectId: id }] }));
  const crews = examples.flatMap(p => Object.keys(p.crews ?? {}).map(name =>
    ({ projectId: p.id, name, status: "running" })));
  const members = examples.flatMap(p => {
    let index = 0;
    return Object.entries(p.crews ?? {}).flatMap(([crew, groups]) => {
      const first = index;
      return Object.entries(groups).flatMap(([groupId, roles]) => roles.map(role => {
        const key = groupId + "-" + role;
        return { projectId: p.id, crew, groupId, key, address: key + "@" + crew, lead: index === first,
          threadId: p.id + "-" + index++, thread: "present", provider: "test", model: "expected",
          actualProvider: "test", actualModel: p.id === "linden" && role === "cos" ? "other" : "expected",
          status: "idle", role: role + " role" };
      }));
    });
  });
  const threads = examples.flatMap(p => Array.from({ length: p.threads }, (_, i) => ({
    id: p.id + "-" + i, projectId: p.id, title: "Thread " + i,
    status: (p.id === "birch" && !i) || (p.id === "video" && i === 14) ? "error" : "idle",
    archivedAt: null as number | null, deletedAt: null as number | null,
    updatedAt: now - (p.id === "dispatch" && i === 1 ? 26
      : p.id === "north-trail" && i === 7 ? 32 : p.days ?? 0) * DAY, hasPendingInteraction: p.id === hp && i === 1,
  })));
  const jobs = examples.flatMap(p => Array.from({ length: p.jobs ?? 0 }, (_, i) => ({
    id: p.id + "-job-" + i, projectId: p.id, lastRunAt: now - HOUR, enabled: true,
    lastRunStatus: !i && (p.id === hp || p.id === "dispatch") ? "failed" : "succeeded",
    execution: { mode: "agent", targetThreadId: i ? p.id + "-0" : undefined },
  })));
  const decisions: HealthDecisionSnapshot[] = [decision("d", { sourceKind: "bb_interaction", sourceRef: approvalId,
    threadId: implId, memberAddress: implAddress, projectId: hp })];
  const listDecisionsForHealth = vi.fn((projectId?: string) => decisions.filter(d => d.projectId === projectId));
  const rpcCalls: { pluginId: string; method: string; projectId: string; name?: string }[] = [];
  const { bb, harness } = createFakePluginHost({
    pluginId: "agent-loop",
    sdk: {
      system: { config: async () => ({ primaryHostId: "local" }) },
      projects: { list: async () => [...all, { id: "personal", kind: "personal" },
        { id: "deleted", name: "Deleted", kind: "standard", deletedAt: now - HOUR }] },
      threads: {
        list: async args => threads.filter(t => !args?.projectId || args.projectId === t.projectId),
        queue: { list: async () => [
          { threadId: "north-trail-0", state: "failed_retrying" },
          { threadId: "north-trail-0", state: "failed_exhausted" },
          { threadId: "north-trail-0", state: "waiting" },
        ] },
        interactions: { list: async ({ threadId }) => threadId === implId ? [
          { id: approvalId, payload: { kind: "approval" }, status: "pending", createdAt: now - 6 * DAY },
          { id: "past", payload: { kind: "approval" }, status: "resolved", createdAt: now - 15 * DAY },
        ] : [] },
        events: { list: async ({ threadId }) => {
          const t = threads.find(t => t.id === threadId);
          if (!t || t.updatedAt < now - 7 * DAY) return [];
          return Array.from({ length: 11 }, (_, j) => ({
            id: "e" + j, threadId, seq: 100 - j, createdAt: t.updatedAt - j * 6 * HOUR,
            type: "turn/completed", data: { status: "completed" },
          }));
        } },
      },
      plugins: { callRpc: async ({ pluginId, method, input }) => {
        const { projectId, name, crew } = input as { projectId: string; name?: string; crew?: string };
        rpcCalls.push({ pluginId, method, projectId, name });
        const override = options.rpc?.(method, projectId);
        if (override !== undefined) return override;
        const group = members.filter(m => m.projectId === projectId && (!name || name === m.crew) && (!crew || crew === m.crew));
        switch (method) {
          case "listCrews": return { crews: crews.filter(c => !projectId || c.projectId === projectId) };
          case "getCrew": return { members: group };
          case "listMembers": return { members: group.map(({ address, role }) => ({ address, role })) };
          case "getActivity": return { members: group.map(m => {
            const needsYou: string[] = [];
            if (m.threadId === implId) needsYou.push("approval", "follow-up", "human-question");
            if (projectId === "linden" && ["company-cos", "ops-a", "growth-a"].includes(m.key)) {
              needsYou.push("loop");
              if (m.lead) needsYou.push("human-question");
            }
            if (projectId === "dispatch" && m.lead) {
              needsYou.push("human-question");
              if (m.crew === "office") needsYou.push("loop");
            }
            if (projectId === "video") {
              if (["core-lead", "core-editor", "core-producer", "core-a", "core-b",
                "dubbing-a", "dubbing-b", "creative-lead"].includes(m.key)) needsYou.push("loop");
              if (["core-lead", "creative-lead"].includes(m.key)) needsYou.push("human-question");
            }
            if (projectId === "north-trail" && ["company-cos", "video-a"].includes(m.key)) needsYou.push("human-question");
            return { address: m.address, key: m.key, lead: m.lead, threadId: m.threadId, thread: "present",
              activity: needsYou.length ? "needs-you" : "idle", needsYou, context: 0.15, held: 0 };
          }) };
          case "listMessages": {
            const ages: Record<string, number> = {
              [implAddress]: 6, "company-cos@linden": 6, "dispatch-lead@office": 13, "portfolio-lead@portfolio": 25,
              "core-lead@video": 3.5, "creative-lead@video": 7, "company-cos@north-trail": 22, "video-a@north-trail": 9,
            };
            return { messages: group.filter(m => ages[m.address]).map(m => ({
              id: "msg-" + m.address, fromAddress: m.address, toAddress: "human",
              status: "delivered", kind: "message", openQuestion: true, priority: "normal", createdAt: now - ages[m.address] * DAY,
            })) };
          }
          case "listWork": return { items: [] };
          case "listMerges": return { merges: [] };
          case "automations_list": return jobs.filter(job => job.projectId === projectId);
          case "automations_runs": return { runs: [1, 2, 3].map(i =>
            ({ status: "failed", startedAt: now - i * HOUR, finishedAt: now - i * HOUR + 1 })) };
          default: throw new Error("Unexpected method " + method);
        }
      } },
    },
  });
  const db = new Database(":memory:");
  const engine = createHealthEngine({ bb, db, decisions: { listDecisionsForHealth }, options: {
    now: () => clock, readManifest: options.readManifest ?? (async () => undefined), rpcTimeoutMs: options.rpcTimeoutMs,
  } });
  onTestFinished(async () => { db.close(); await harness.dispose(); });
  return { bb, engine, db, harness, threads, members, jobs, decisions, rpcCalls, listDecisionsForHealth,
    advance(ms: number) { clock += ms; } };
}

describe("company switcher", () => {
  const examples = [
    { id: "zeta", threads: 1 }, { id: "hidden", threads: 1 }, { id: "alpha", threads: 1 },
    { id: "dormant", threads: 1, days: 20 }, { id: "inactive", threads: 0 },
    { id: "hidden-quiet", threads: 1, days: 31 }, { id: "team", threads: 1, crews: { team: { ops: ["lead"] } } },
  ];
  const readManifest = async (path: string) => path.includes("/hidden") ? '{"hidden":true}' : undefined;
  const visible = ["team", "alpha", "zeta"];

  it("retains sorted siblings on a cold direct link and each subsequent selection", async () => {
    const { engine, harness } = setup(examples, { readManifest });
    for (const projectId of ["zeta", "team", "dormant", "alpha", "inactive"]) {
      const result = await engine.getCompanyHealth({ projectId, includeDormant: true });
      expect(result.companies.map(c => c.projectId)).toEqual([...visible, "dormant", "inactive"]);
      expect(result.activeProjectId).toBe(projectId);
      expect(result.detail?.projectId).toBe(projectId);
    }
    expect(harness.sdk.callsTo("projects.list")).toHaveLength(1);
    expect(harness.sdk.callsTo("threads.list")).toHaveLength(1);
  });

  it.each(["hidden", "dormant", "hidden-quiet", "inactive"])(
    "keeps the selected %s option without leaking any other filtered companies", async projectId => {
      const { engine } = setup(examples, { readManifest });
      const response = await engine.getCompanyHealth({ projectId, includeDormant: false });
      const ids = response.companies.map(c => c.projectId);
      expect(ids).toEqual(projectId === "hidden" ? ["team", "alpha", "hidden", "zeta"] : [...visible, projectId]);
      expect(response.activeProjectId).toBe(projectId);
      expect(response.detail?.projectId).toBe(projectId);
      const next = await engine.getCompanyHealth({ projectId: "alpha" });
      expect(next.companies.map(c => c.projectId)).toEqual(visible);
      expect(next.activeProjectId).toBe("alpha");
    });

  it("retains a hidden selection when dormant projects are included and leaves the default selection unchanged", async () => {
    const { engine } = setup(examples, { readManifest });
    const selected = await engine.getCompanyHealth({ projectId: "hidden-quiet", includeDormant: true });
    expect(selected.companies.map(c => c.projectId)).toEqual([...visible, "dormant", "hidden-quiet", "inactive"]);
    expect(selected.detail?.projectId).toBe("hidden-quiet");
    const initial = await engine.getCompanyHealth({});
    expect(initial.companies.map(c => c.projectId)).toEqual(visible);
    expect(initial.activeProjectId).toBe("team");
    expect(initial.detail?.projectId).toBe("team");
  });

  it("refreshes an invalidated sibling even when the selected company stays warm", async () => {
    const { engine, harness, threads, advance, listDecisionsForHealth, rpcCalls } = setup([sample[0], { id: "q", threads: 1 }]);
    const initial = await engine.getCompanyHealth({ projectId: "q" });
    advance(1_000);
    threads[0].status = "error";
    engine.invalidate("p");
    rpcCalls.length = 0;
    const refreshed = await engine.getCompanyHealth({ projectId: "q" });
    expect(refreshed.companies.map(c => [c.projectId, c.status])).toEqual([["p", "blocked"], ["q", "on_track"]]);
    expect(refreshed.detail).toEqual(initial.detail);
    expect(refreshed.activeProjectId).toBe("q");
    expect(harness.sdk.callsTo("threads.list").at(-1)).toEqual([expect.objectContaining({ projectId: "p" })]);
    expect(rpcCalls.map(c => c.projectId)).toEqual(["p", "p"]);
    expect((await engine.getCompanyHealth({ projectId: "p" })).detail?.computedAt).toBe(now + 1_000);
    expect(listDecisionsForHealth.mock.calls).toEqual([["p"], ["q"], ["p"]]);
  });

  it("returns a complete snapshot when an invalidation races a warm selection", async () => {
    const { engine } = setup(examples, { readManifest });
    await engine.getCompanyHealth({});
    const selected = engine.getCompanyHealth({ projectId: "zeta" });
    engine.invalidate("alpha");
    const result = await selected;
    expect(result.companies.map(c => c.projectId)).toEqual(visible);
    expect(result.activeProjectId).toBe("zeta");
    expect(result.detail?.projectId).toBe("zeta");
  });
});

describe("optional plugin deadlines", () => {
  it.each([1_500, 3_000])("retains live crew and job evidence up to the %i ms default", async deadline => {
    const projects = fleet.filter(p => p.id === orchard || (deadline === 3_000 && p.id === hp));
    const { engine } = setup(projects, { rpc(method, projectId) {
      if (method === "listCrews") return new Promise(resolve => setTimeout(() =>
        resolve({ crews: [{ name: orchard, projectId: orchard, status: "running" }] }), deadline - 1));
      if (method === "automations_list" && projectId === orchard) return new Promise(resolve => setTimeout(() =>
        resolve([{ id: "daily", projectId, enabled: true, lastRunStatus: "succeeded", lastRunAt: now }]), deadline - 1));
    } });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const pending = engine.getCompanyHealth({ projectId: orchard });
      await vi.advanceTimersByTimeAsync(deadline - 1);
      const result = await pending;
      expect(result.detail).toMatchObject({ hasCrew: true, automationsHealthy: 1, functions: [{ name: "Orchard" }] });
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it.each([1_500, 3_000])("still falls back at exactly %i ms for a hung plugin", async deadline => {
    const projects = deadline === 1_500 ? sample : [...sample, { id: "q", threads: 1 }];
    const { engine } = setup(projects, { rpc: () => new Promise(() => {}) });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const done = vi.fn();
      const pending = engine.getCompanyHealth({}).then(done);
      await vi.advanceTimersByTimeAsync(deadline - 1);
      expect(done).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(done).toHaveBeenCalledWith(expect.objectContaining({
        detail: expect.objectContaining({ hasCrew: false, functions: [expect.objectContaining({ name: "Active Threads" })] }),
      }));
      await pending;
    } finally { vi.useRealTimers(); }
  });
});

describe("BB collection and cache", () => {
  it("computes all 14 companies in under 80 ms cold, under 2 ms warm, and one in under 30 ms cold", async () => {
    const { engine, harness, rpcCalls } = setup();
    const start = performance.now();
    const all = await engine.getCompanyHealth({ includeDormant: true });
    const cold = performance.now() - start;
    const calls = harness.sdk.calls.length;
    const again = performance.now();
    const warmAll = await engine.getCompanyHealth({ includeDormant: true });
    const warm = performance.now() - again;
    expect(harness.sdk.calls).toHaveLength(calls);
    expect(warmAll).toEqual(all);
    expect(all.companies).toHaveLength(14);
    expect(harness.sdk.callsTo("projects.list")).toEqual([[{ includePersonal: false }]]);
    expect(harness.sdk.callsTo("threads.list")).toHaveLength(1);
    expect(harness.sdk.callsTo("threads.queue.list")).toHaveLength(1);
    expect(harness.sdk.callsTo("threads.interactions.list")).toHaveLength(1);
    expect(rpcCalls.filter(c => c.method === "listCrews")).toHaveLength(1);
    expect(rpcCalls.filter(c => c.method === "automations_list")).toHaveLength(14);
    expect(rpcCalls.some(c => c.projectId === "personal" || c.projectId === "deleted")).toBe(false);
    const expected = new Map(all.companies.map(company => [company.projectId, company.score]));
    expect(Object.fromEntries(expected)).toMatchObject({
      "harbor-press": 85, "cedar-group": 76, publishing: 84, linden: 71, birch: 60,
      slate: null, orchard: 100, lantern: 76, "folio-proof": 76, dispatch: 56, video: 67, "north-trail": 71,
    });
    for (const summary of all.companies) {
      const response = await engine.getCompanyHealth({ projectId: summary.projectId });
      expect(response.detail).toMatchObject(summary);
      expect(response.detail?.dailyPulse).toHaveLength(7);
      expect(response.detail?.functions.every(fn => fn.dailyActivity.length === 7)).toBe(true);
    }
    expect(harness.sdk.calls).toHaveLength(calls);
    // One cold company plus 13 warm siblings still supplies the full switcher.
    engine.invalidate(hp);
    const oneStart = performance.now();
    const single = await engine.getCompanyHealth({ projectId: hp, includeDormant: true });
    const oneCold = performance.now() - oneStart;
    const warmStart = performance.now();
    await engine.getCompanyHealth({ projectId: hp, includeDormant: true });
    const oneWarm = performance.now() - warmStart;
    expect(single.companies).toEqual(all.companies);
    expect(harness.sdk.callsTo("threads.list").at(-1)).toEqual([expect.objectContaining({ projectId: hp })]);
    expect(single.detail).toMatchObject({ score: 85, openDecisionsCount: 1, agentCount: 4, automationsTotal: 4,
      automationsHealthy: 3, functions: [{ score: 88 }, { score: 52, seats: [{ role: "impl role" }] }, {}, {}] });
    expect(single.detail?.functions[1].reasons[0]).toMatchObject({ decisionId: "d", deduction: -28 });
    engine.invalidate();
    const directStart = performance.now();
    const direct = await engine.getCompanyHealth({ projectId: hp, includeDormant: true });
    const directCold = performance.now() - directStart;
    console.info("Health fixture (ms)", { cold, warm, oneCold, oneWarm, directCold });
    expect(direct).toEqual(single);
    expect(directCold).toBeLessThan(30);
    expect(cold).toBeLessThan(80);
    expect(warm).toBeLessThan(2);
    expect(oneCold).toBeLessThan(30);
    expect(oneWarm).toBeLessThan(1);
  });
});

describe("SDK and inter-plugin boundaries", () => {
  it.each(["throws", "invalid", "timeout"])("falls back to real thread signals if a plugin %s", async mode => {
    const { engine } = setup(fleet, { rpcTimeoutMs: 10, rpc() {
      if (mode === "throws") throw new Error("plugin disabled");
      if (mode === "invalid") return { crews: [{ status: 1000 }] };
      return new Promise(() => {});
    } });
    const { detail } = await engine.getCompanyHealth({ projectId: hp });
    expect(detail).toMatchObject({ hasCrew: false, agentCount: 4, status: "blocked", score: 54,
      automationsTotal: 0, openDecisionsCount: 1, functions: [{ name: "Active Threads",
        reasons: [{ code: "approval_blocked", decisionId: "d", threadId: implId }] }] });
  });

  it("keeps roster and asks if a secondary RPC fails and scopes crew reads to the invalidated project", async () => {
    const { engine, rpcCalls } = setup(fleet, { rpc(method) {
      if (method === "listWork" || method === "automations_list") throw new Error("not available");
    } });
    await engine.getCompanyHealth({});
    engine.invalidate(hp);
    rpcCalls.length = 0;
    const { detail } = await engine.getCompanyHealth({ projectId: hp });
    expect(detail?.functions[1]).toMatchObject({ name: "Engineering", status: "blocked", openDecisionsCount: 1 });
    expect(detail?.automationsTotal).toBe(0);
    expect(rpcCalls.every(c => c.projectId === hp)).toBe(true);
    expect(rpcCalls.filter(c => c.pluginId === "crew").map(c => c.method)).toEqual(expect.arrayContaining([
      "listCrews", "getCrew", "getActivity", "listWork", "listMerges", "listMessages",
    ]));
  });

  it("removes deleted and archived threads, excludes disabled jobs, and hides dormant companies by default", async () => {
    const { engine, threads, jobs } = setup();
    threads.find(t => t.id === "video-14")!.archivedAt = now;
    threads.find(t => t.id === "video-0")!.deletedAt = now;
    jobs.find(a => a.projectId === hp)!.enabled = false;
    const { companies } = await engine.getCompanyHealth({});
    expect(companies.map(c => c.projectId)).not.toContain("slate");
    expect(companies.every(c => !c.isDormant)).toBe(true);
    expect(companies.find(c => c.projectId === hp)?.agentCount).toBe(4);
    expect((await engine.getCompanyHealth({ projectId: hp })).detail).toMatchObject({
      automationsTotal: 3, automationsHealthy: 3, functions: [{ score: 100 }, {}, {}, {}],
    });
    const video = (await engine.getCompanyHealth({ projectId: "video" })).detail!;
    expect(video.agentCount).toBe(12);
    expect(video.functions).toHaveLength(4);
    expect((await engine.getCompanyHealth({ projectId: "slate" })).detail?.score).toBeNull();
    for (const projectId of ["personal", "deleted", "missing"]) {
      expect(await engine.getCompanyHealth({ projectId })).toEqual({ detail: null, companies, activeProjectId: null });
    }
  });

  it("collects filtered, paginated turn evidence and only active timeouts, never counting failed or interrupted turns", async () => {
    const { engine, harness } = setup(sample);
    const pending = { id: "timeout", status: "interrupted", statusReason: "timeout", payload: { kind: "approval" } };
    const page = Array.from({ length: 100 }, (_, i) =>
      ({ type: "turn/completed", createdAt: now - 3 * DAY, seq: 101 - i, data: { status: "completed" } }));
    const events = vi.fn(({ beforeSeq }: { beforeSeq?: string }) => beforeSeq ? [
      { type: "provider/error", createdAt: now - 8 * DAY, seq: 1, data: {} },
    ] : [
      { type: "turn/completed", createdAt: now, seq: 105, data: { status: "failed" } },
      { type: "turn/completed", createdAt: now, seq: 104, data: { status: "interrupted" } },
      { type: "provider/error", createdAt: now - HOUR, seq: 103, data: {} },
      { type: "system/interaction/lifecycle", createdAt: now - 2 * DAY, seq: 102, data: { interaction: pending } },
      ...page.slice(0, 96),
    ]);
    harness.sdk.stub("threads.events.list", events);
    const { detail } = await engine.getCompanyHealth({ projectId: "p" });
    expect(events).toHaveBeenNthCalledWith(2, expect.objectContaining({
      beforeSeq: "6", order: "desc", threadId: "p-0", limit: "100",
      types: ["turn/completed", "provider/error", "system/interaction/lifecycle"],
    }));
    expect(detail).toMatchObject({ turns7d: 96, status: "blocked", expiredDecisionsCount: 1, functions: [{
      reasons: [{ code: "expired_stalled", deduction: -16 }, { code: "provider_error", deduction: -4 }],
    }] });
  });

  it("respects the queue states, work dates, rung, and merge response fields from the installed plugins", async () => {
    const name = "north-trail";
    const owner = "company-cos@" + name;
    const { engine } = setup(fleet, { rpc(method) {
      if (method === "listWork") return { items: [
        { id: "1", owner, state: "failed", updatedAt: now - DAY },
        { id: "2", owner, state: "failed", dueAt: now - HOUR },
        { id: "3", owner, state: "claimed", rung: 4 },
      ] };
      if (method === "listMerges") return { merges: [
        { id: "m", crew: name, state: "open", createdAt: now - 8 * DAY },
        { id: "r", crew: name, state: "rejected", createdAt: now - DAY },
      ] };
    } });
    const { detail } = await engine.getCompanyHealth({ projectId: name });
    expect(detail?.functions[0]).toMatchObject({ score: 44, status: "blocked", reasons: [
      { code: "decision_waiting", deduction: -24, summary: "Decision waiting 22d" },
      { code: "merge_request", deduction: -12 }, { code: "follow_up", deduction: -10 },
      { code: "delivery_failed", deduction: -6 }, { code: "work_failed", deduction: -4 },
    ] });
  });

  it("honors nested targetThreadId, derives a failure streak and uses only a successful run for freshness", async () => {
    const { engine } = setup(fleet, { rpc(method) {
      if (method === "automations_list") return [
        { id: "a", projectId: "publishing", enabled: true, lastRunStatus: "failed", lastRunAt: now,
          execution: { mode: "agent", targetThreadId: "publishing-1" } },
      ];
      if (method === "automations_runs") return { runs: ["failed", "failed", "failed", "succeeded"].map((status, i) =>
        ({ status, startedAt: now - i * HOUR, finishedAt: now - i * HOUR + 1 })) };
    } });
    const { detail } = await engine.getCompanyHealth({ projectId: "publishing" });
    expect(detail?.functions).toMatchObject([
      { score: 76 }, { score: 88, lastActivityAt: now - 3 * HOUR + 1, reasons: [{ deduction: -12 }] }, { score: 76 },
    ]);
  });
});

describe("cache lifetime and isolation", () => {
  it("joins concurrent requests, invalidates one company and its rollup, and expires exactly at ten seconds", async () => {
    const { engine, listDecisionsForHealth, advance, harness } = setup([sample[0], { id: "q", threads: 1 }]);
    await Promise.all([engine.getCompanyHealth({}), engine.getCompanyHealth({}), engine.getCompanyHealth({ projectId: "p" })]);
    expect(harness.sdk.callsTo("projects.list")).toHaveLength(1);
    expect(listDecisionsForHealth).toHaveBeenCalledTimes(2);
    advance(9_999);
    const warm = await engine.getCompanyHealth({ projectId: "q" });
    expect(warm.detail?.computedAt).toBe(now);
    engine.invalidate("p");
    const after = await engine.getCompanyHealth({});
    expect(after.detail?.computedAt).toBe(now + 9_999);
    expect(listDecisionsForHealth.mock.calls).toEqual([["p"], ["q"], ["p"]]);
    expect((await engine.getCompanyHealth({ projectId: "q" })).detail?.computedAt).toBe(now);
    advance(1);
    expect((await engine.getCompanyHealth({ projectId: "q" })).detail?.computedAt).toBe(now + 10_000);
    expect(listDecisionsForHealth).toHaveBeenCalledTimes(4);
    engine.invalidate(null);
    await engine.getCompanyHealth({});
    expect(listDecisionsForHealth).toHaveBeenCalledTimes(6);
  });

  it("prevents an old in-flight response from overwriting a newer invalidated snapshot", async () => {
    let release!: (value: unknown) => void;
    const pending = new Promise(resolve => { release = resolve; });
    const { engine, harness, threads } = setup(sample);
    const first = vi.fn().mockReturnValueOnce(pending).mockResolvedValue(threads);
    harness.sdk.stub("threads.list", first);
    const stale = engine.getCompanyHealth({ projectId: "p" });
    await vi.waitFor(() => expect(first).toHaveBeenCalledOnce());
    const old = threads.map(t => ({ ...t }));
    threads[0].status = "error";
    engine.invalidate("p");
    const current = await engine.getCompanyHealth({ projectId: "p" });
    release(old);
    expect((await stale).detail?.status).toBe("blocked");
    expect(await engine.getCompanyHealth({ projectId: "p" })).toEqual(current);
    expect(first).toHaveBeenCalledTimes(2);
  });
});

const metric: SetProjectMetricInput = {
  projectId: hp, key: "visitors", label: "Weekly visitors", value: "510",
  provenance: "owner-reported", ttlHours: 1, href: "https://example.test/visitors", delta: "+12%",
};

describe("SQLite and local manifest evidence", () => {
  it("upserts null and omitted keys into one row, isolates function and project keys, and invalidates both transports", async () => {
    const { engine, db, harness, advance, listDecisionsForHealth } = setup();
    await engine.getCompanyHealth({});
    const reads = listDecisionsForHealth.mock.calls.length;
    engine.setProjectMetric(metric);
    advance(25);
    engine.setProjectMetric({ ...metric, functionKey: null, value: "620" });
    engine.setProjectMetric({ ...metric, functionKey: "engineering", provenance: "cited-not-observed" });
    expect(db.prepare("SELECT project_id, function_key, metric_key FROM project_metrics ORDER BY function_key").all()).toEqual([
      { project_id: hp, function_key: "", metric_key: metric.key },
      { project_id: hp, function_key: "engineering", metric_key: metric.key },
    ]);
    const { detail } = await engine.getCompanyHealth({ projectId: hp });
    expect(detail?.customMetrics).toEqual([{
      key: metric.key, label: metric.label, value: "620", provenance: metric.provenance, delta: metric.delta, href: metric.href,
      observedAt: now + 25, expiresAt: now + 25 + HOUR, stale: false,
    }]);
    expect(detail?.functions[1]).toMatchObject({ status: "blocked", score: 52,
      customMetrics: [{ key: metric.key, provenance: "cited-not-observed", observedAt: now + 25 }] });
    expect((await engine.getCompanyHealth({ projectId: orchard })).detail?.customMetrics).toEqual([]);
    await engine.getCompanyHealth({});
    expect(listDecisionsForHealth).toHaveBeenCalledTimes(reads + 1);
    engine.deleteProjectMetric({ projectId: hp, key: metric.key, functionKey: null });
    expect(harness.experimental_rpcInvalidations).toEqual(Array(4).fill(["health:all", "health:" + hp]));
    expect(harness.realtimeSignals).toEqual(Array(4).fill({ channel: "health-changed", payload: { projectId: hp } }));
    const updated = await engine.getCompanyHealth({ projectId: hp });
    expect(updated.detail?.customMetrics).toEqual([]);
    expect(updated.detail?.functions[1].customMetrics).toHaveLength(1);
    expect(rpcContract.getCompanyHealth.output.parse(updated)).toEqual(updated);
  });

  it("serves a stale chip just after expiry, even with a warm company cache, without changing status", async () => {
    const { engine, advance } = setup();
    engine.setProjectMetric(metric);
    advance(HOUR);
    expect((await engine.getCompanyHealth({ projectId: hp })).detail?.customMetrics[0].stale).toBe(false);
    advance(1);
    expect((await engine.getCompanyHealth({ projectId: hp })).detail).toMatchObject({ score: 85,
      customMetrics: [{ stale: true, observedAt: now, expiresAt: now + HOUR }] });
  });

  it("does not turn a transport failure into a failed database write", async () => {
    const { engine, bb, db } = setup(sample);
    const invalidate = vi.spyOn(bb.rpc, "experimental_invalidate").mockImplementation(() => { throw new Error("closed"); });
    const publish = vi.spyOn(bb.realtime, "publish").mockImplementation(() => { throw new Error("closed"); });
    expect(() => engine.setProjectMetric(metric)).not.toThrow();
    expect(db.prepare("SELECT value FROM project_metrics").get()).toEqual({ value: "510" });
    expect(() => engine.deleteProjectMetric(metric)).not.toThrow();
    expect(db.prepare("SELECT value FROM project_metrics").all()).toEqual([]);
    expect(invalidate).toHaveBeenCalledTimes(2);
    expect(publish).toHaveBeenCalledTimes(2);
  });

  it("keeps aliases, pinned order, store overrides and stale manifest metrics separate from deductions", async () => {
    const readManifest = vi.fn(async () => JSON.stringify({
      displayName: "Harbor Press", functionAliases: { impl: "App Development", cos: "Office" },
      functionOrder: ["impl", "cos"], hidden: true, metrics: [
        { functionKey: "marketing", label: "Active readers (7d)", value: "120", provenance: "measured",
          observedAt: "2026-12-14T00:00:00Z", expiresAt: "2026-12-14T10:00:00Z" },
        { key: metric.key, label: metric.label, value: "420", provenance: "cited-not-observed", observedAt: now - HOUR },
      ],
    }));
    const { engine, advance } = setup(fleet.filter(p => p.id === hp), { readManifest });
    expect((await engine.getCompanyHealth({})).companies).toEqual([]);
    const response = await engine.getCompanyHealth({ projectId: hp });
    expect(response.detail).toMatchObject({
      name: "Harbor Press", score: 85, customMetrics: [{ value: "420", provenance: "cited-not-observed" }],
      functions: [{ key: "engineering", name: "App Development", status: "blocked" },
        { key: "operations", name: "Office" }, { name: "Marketing", customMetrics: [
          { key: "active-readers-7d", value: "120", provenance: "measured", observedAt: now - 12 * HOUR, stale: true },
        ] }, { name: "Quality" }],
    });
    engine.setProjectMetric(metric);
    expect((await engine.getCompanyHealth({ projectId: hp })).detail?.customMetrics).toMatchObject([
      { value: "510", provenance: "owner-reported" },
    ]);
    advance(59_999);
    engine.deleteProjectMetric(metric);
    expect((await engine.getCompanyHealth({ projectId: hp })).detail?.customMetrics).toMatchObject([{ value: "420" }]);
    expect(readManifest).toHaveBeenCalledOnce();
    advance(1);
    engine.invalidate(hp);
    await engine.getCompanyHealth({ projectId: hp });
    expect(readManifest).toHaveBeenCalledTimes(2);
  });

  it.each(["{", '{"displayName":"no","unexpected":true}', '{"hidden":"true"}',
    '{"metrics":[{"key":"missing","label":"Bad","value":"100"}]}', "missing"])(
    "ignores a missing or invalid manifest (%s), and only reads verified local checkouts", async raw => {
      const readManifest = vi.fn(async () => {
        if (raw === "missing") throw Object.assign(new Error("missing"), { code: "ENOENT" });
        return raw;
      });
      const { engine } = setup([...sample, { id: "remote", threads: 2 }], { readManifest });
      const response = await engine.getCompanyHealth({});
      expect(response.companies.map(c => c.name)).toEqual(["p", "remote"]);
      expect(response.detail?.customMetrics).toEqual([]);
      expect(readManifest.mock.calls).toEqual([["/fixtures/p"]]);
    });
});

it("generates direct, short descriptions without status kickers, advice, hype or project-tracking language", async () => {
  const { engine } = setup();
  const labels: string[] = [];
  for (const { id } of fleet) {
    const { detail } = await engine.getCompanyHealth({ projectId: id });
    labels.push(detail!.headline, ...detail!.functions.flatMap(f => f.reasons.map(r => r.summary)));
  }
  const banned = /[·•]|unlock|game.chang|supercharg|seamless|leverage|crush|awesome|amazing|synerg|revolution|level up|safety|privacy|disclaimer|medical|consult|please note|velocity|burndown|story points|sprint|jira|gantt|ordinary Tuesday/i;
  for (const label of labels) {
    expect(label).not.toMatch(/(?:^|\s)[A-Z]{3,}(?:\s|:|$)/);
    expect(label).not.toMatch(banned);
    expect(label.length).toBeLessThanOrEqual(120);
  }
});

describe("partial reads and conflicting reports", () => {
  it("never downgrades an older blocker when a new approval is reported on the same thread", () => {
    const fn = one({ decisions: [decision("old", { createdAt: now - 4 * DAY })] },
      { interactions: [{ id: "new", kind: "approval", createdAt: now - HOUR }] });
    expect(fn).toMatchObject({ status: "blocked", openDecisionsCount: 1,
      reasons: [{ code: "decision_waiting", deduction: -24, decisionId: "old" }] });
  });

  it("keeps an affirmative standalone pending flag if interaction details are unavailable", async () => {
    const { engine, threads, harness } = setup(fleet.filter(p => p.id === orchard));
    threads[1].hasPendingInteraction = true;
    harness.sdk.stub("threads.interactions.list", async () => { throw new Error("unavailable"); });
    const { detail } = await engine.getCompanyHealth({ projectId: orchard });
    expect(detail).toMatchObject({ status: "next", openDecisionsCount: 1, functions: [
      { name: "Orchard" }, { name: "Other Threads", reasons: [{ threadId: "orchard-1", summary: "Decision waiting" }] },
    ] });
  });

  it.each(["listWork", "listMerges", "listMembers", "getCrew"])(
    "does not lose an old crew question when %s times out", async delayed => {
      const { engine, rpcCalls } = setup(fleet.filter(p => p.id === "linden"), { rpcTimeoutMs: 10, rpc(method) {
        if (method === delayed) return new Promise(() => {});
      } });
      const { detail } = await engine.getCompanyHealth({ projectId: "linden" });
      expect(rpcCalls.some(c => c.method === "listMessages")).toBe(true);
      const leadership = detail?.functions.find(f => f.seats.some(s => s.address === "company-cos@linden"));
      expect(leadership?.status).toBe("blocked");
      expect(leadership?.reasons).toEqual(expect.arrayContaining([
        expect.objectContaining({ code: "decision_waiting", summary: "Decision waiting 6d" }),
        expect.objectContaining({ code: "stopped_loop" }),
      ]));
    });

  it("joins simultaneous selections and never lets a late read roll a refreshed fleet back to idle", async () => {
    const { engine, threads, harness, advance } = setup([...sample, { id: "q", threads: 1 }]);
    let release!: (value: unknown) => void, started!: () => void;
    const first = new Promise(resolve => { release = resolve; });
    const ready = new Promise<void>(resolve => { started = resolve; });
    harness.sdk.stub("threads.list", vi.fn().mockImplementationOnce(() => { started(); return first; }).mockResolvedValue(threads));
    const old = engine.getCompanyHealth({ projectId: "p" });
    await ready;
    const sibling = engine.getCompanyHealth({ projectId: "q" });
    expect(harness.sdk.callsTo("projects.list")).toHaveLength(1);
    const snapshot = threads.map(t => ({ ...t }));
    advance(1);
    threads[0].status = "error";
    engine.invalidate("p");
    expect((await engine.getCompanyHealth({})).detail?.status).toBe("blocked");
    release(snapshot);
    expect((await old).detail?.status).toBe("blocked");
    expect(await sibling).toMatchObject({ activeProjectId: "q", detail: { projectId: "q" },
      companies: [{ projectId: "p", status: "blocked" }, { projectId: "q", status: "on_track" }] });
    expect(harness.sdk.callsTo("threads.list")).toHaveLength(2);
    expect((await engine.getCompanyHealth({ projectId: "p" })).detail?.status).toBe("blocked");
  });

  it("counts both blocking approvals in the headline even when their points exceed the bucket limit", () => {
    const result = score(project("p", [], { threads: ["a", "b"].map(id => thread(id,
      { interactions: [{ id, kind: "approval", createdAt: now - DAY }] })) }));
    expect(result).toMatchObject({ score: 55, status: "blocked", openDecisionsCount: 2,
      headline: "2 approvals blocking Active Threads." });
  });
});

describe("evidence that crosses source boundaries", () => {
  it("finds the last successful run on a later page during a long failure streak", async () => {
    const { engine, harness } = setup([{ id: "p", threads: 1, days: 16, jobs: 1 }]);
    const calls: string[] = [];
    harness.sdk.stub("plugins.callRpc", async ({ method, input }: { method: string; input: { cursor?: string } }) => {
      if (method === "listCrews") return { crews: [] };
      if (method === "automations_list") return [{
        id: "job", projectId: "p", enabled: true, lastRunStatus: "failed", lastRunAt: now,
      }];
      calls.push(input.cursor ?? "first");
      if (input.cursor === "earlier") return { runs: [
        { status: "succeeded", startedAt: now - DAY, finishedAt: now - DAY + 1 },
      ], nextCursor: "older" };
      return { runs: Array.from({ length: 10 }, (_, i) => ({ status: "failed", startedAt: now - i * HOUR })),
        nextCursor: "earlier" };
    });
    const { detail } = await engine.getCompanyHealth({});
    expect(calls).toEqual(["first", "earlier"]);
    expect(detail).toMatchObject({ score: 88, status: "next", lastActivityAt: now - DAY + 1, isDormant: false });
  });

  it("shows a native blocker in the seat drawer only for the person who owns the ask", () => {
    const seats = [seat("crew", "core", "a"), seat("crew", "core", "b"), seat("crew", "site", "a")];
    const p = project("p", seats, { decisions: [decision("native", { threadId: seats[0].threadId,
      createdAt: now - 8 * DAY, memberAddress: seats[0].address })] });
    expect(score(p).functions[0]).toMatchObject({ status: "blocked", seats: [
      { activity: "needs-you", needsYou: ["human-question"] }, { activity: "idle", needsYou: [] },
    ] });
    p.decisions[0].status = "in_progress";
    expect(score(p).functions[0]).toMatchObject({ status: "on_track", seats: [
      { activity: "idle", needsYou: [] }, { activity: "idle", needsYou: [] },
    ] });
  });
});

describe("unmeasured jobs and persisted mirrors", () => {
  it("does not present an enabled but never-run automation as healthy or a failed run as inactive", () => {
    const p = project("job", [], { automations: [automation("a", { lastRunStatus: null, lastSuccessAt: null })] });
    expect(score(p)).toMatchObject({ score: null, status: "inactive", headline: "No completed automation runs.",
      automationsTotal: 1, automationsHealthy: 0, functions: [{ name: "Active Threads", score: null }] });
    p.automations[0].lastRunStatus = "failed";
    expect(score(p)).toMatchObject({ score: 90, headline: "1 automation failing.", automationsHealthy: 0, functions: [{
      reasons: [{ code: "automation_failing", deduction: -10 }],
    }] });
  });

  it("charges one ask for both persisted bridges plus the live Crew and pending reports, in either order", () => {
    const member = seat("group", "ops", "lead", { needsYou: ["human-question", "approval"],
      question: { id: "msg", urgent: false, createdAt: now - DAY } });
    const p = project("p", [member]);
    const threadId = member.threadId;
    p.threads[0].interactions = [{ id: "pint", kind: "approval", createdAt: now - DAY }];
    p.decisions = [
      decision("crew-row", { sourceKind: "crew_question", sourceRef: "msg", threadId }),
      decision("bb-row", { sourceKind: "bb_interaction", sourceRef: "pint", threadId }),
    ];
    for (let i = 0; i < 2; i++) {
      expect(score(p).functions[0]).toMatchObject({ score: 54, status: "blocked", openDecisionsCount: 1,
        reasons: [{ decisionId: "bb-row", deduction: -28, threadId, seatAddress: member.address }] });
      p.decisions.reverse();
    }
    p.decisions.push(decision("independent", { sourceKind: "bb_interaction", sourceRef: "another", threadId }));
    expect(score(p).openDecisionsCount).toBe(2);
  });
});

describe("withdrawn decisions in health", () => {
  it("excludes withdrawn decisions from penalizing Company Health", async () => {
    const { engine } = setup([{ id: "proj_withdrawn", threads: 1 }], undefined);
    
    // We insert a withdrawn decision through the explicit listDecisionsForHealth override or just directly modifying the mock
    const p = project("proj_withdrawn", [], { decisions: [
      decision("dec_withdrawn", {
        projectId: "proj_withdrawn",
        threadId: "thr_w",
        memberAddress: null,
        functionName: null,
        sourceKind: "native_async",
        sourceRef: null,
        urgency: "normal",
        status: "withdrawn",
        agentChosenOptionId: null,
        agentCustomChoiceLabel: null,
        createdAt: now - 24 * 3600 * 1000 * 5, // 5 days old
        decidedAt: null,
        expiredAt: null,
        updatedAt: now,
      })
    ]});
    
    // Add a valid thread activity so score is not null
    p.threads.push(thread("thr_w", { updatedAt: now }));

    const result = score(p);
    
    // A withdrawn decision does not penalize health, so score is 100, openDecisionsCount is 0,
    // and expiredDecisionsCount is 0.
    expect(result.openDecisionsCount).toBe(0);
    expect(result.expiredDecisionsCount).toBe(0);
    expect(result.score).toBe(100);
    // Since it's the only one and it's withdrawn, median response time is null
    expect(result.fastPickPct).toBeNull();
    expect(result.medianResponseMs).toBeNull();
  });
});
