import type { PluginThreadEventPayloads } from "@get-bb/plugin-sdk";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createCrewBridge, deriveFunctionName } from "../lib/bridge-crew";
import { decisionOptionSchema, rpcContract } from "../lib/contract";
import { DecisionStore, MIGRATIONS } from "../lib/store";
import plugin from "../server";

const studio = { id: "crew_1", projectId: "p1", projectName: "Northwind", name: "studio" };
const seat = {
  key: "company-impl", address: "company-impl@studio", threadId: "t1", lead: true,
  provider: "codex", actualProvider: "claude-code",
};
const question = {
  id: "msg1", fromAddress: seat.address, fromCrew: studio.id, subject: "Hero layout",
  body: "What should lead?\nA. Product — current photo\nB. People (Recommended) — customer portraits\nC. Type",
  openQuestion: true, priority: "urgent", createdAt: 1000,
};
const merge = { id: "mr1", crew: studio.name, branch: "design/hero", base: "main", state: "open", createdAt: 2000 };

function crewFixture() {
  const answers: Record<string, unknown> = {
    listCrews: { crews: [studio] },
    getCrew: { crew: studio, members: [seat] },
    listMessages: { messages: [question] },
    listMerges: { merges: [] },
    memberOfThread: { member: { address: seat.address, key: seat.key, crew: studio.name, projectId: "p1" } },
    resolveMember: { member: { ...seat, crew: studio.name }, error: null },
  };
  const { bb, harness } = createFakePluginHost({
    pluginId: "agent-loop",
    sdk: { plugins: { callRpc: ({ pluginId, method, input }) => {
      if (pluginId !== "crew") throw new Error("Unexpected plugin");
      const answer = answers[method];
      if (answer instanceof Error) throw answer;
      return typeof answer === "function" ? answer(input) : answer;
    } } },
  });
  onTestFinished(() => harness.dispose());
  const db = bb.storage.database();
  bb.storage.migrate(db, [...MIGRATIONS]);
  const store = new DecisionStore(db);
  const bridge = createCrewBridge(bb, store);
  const calls = (method: string) => harness.sdk.callsTo("plugins.callRpc")
    .map(([arg]) => arg as { method: string; input: unknown }).filter(arg => arg.method === method).map(arg => arg.input);
  return { answers, store, bridge, calls };
}

describe("Crew RPC bridge", () => {
  it("polls each project once, reads the official DTOs, and updates a changed prompt without duplicating it", async () => {
    const { answers, store, bridge, calls } = crewFixture();
    answers.listCrews = { crews: [studio, { ...studio, id: "crew_2", name: "writers" }] };
    expect(await bridge.sync()).toBe(1);
    expect(calls("listCrews")).toEqual([{ projectId: null }]);
    expect(calls("listMessages")).toEqual([{ projectId: "p1", limit: 200 }]);
    expect(calls("listMerges")).toEqual([{ projectId: "p1", all: false }]);
    expect(calls("getCrew")).toEqual([{ projectId: "p1", name: "studio" }]);
    const first = store.getDecision("#1")!;
    expect(first).toMatchObject({
      sourceKind: "crew_question", sourceRef: "msg1", crewName: "studio", providerId: "claude-code",
      agentName: seat.key, memberAddress: seat.address, functionName: "Engineering", threadId: "t1",
      projectId: "p1", projectName: "Northwind", createdAt: 1000, urgency: "urgent",
      header: "What should lead?", contextMarkdown: question.body,
      options: [
        { key: "A", label: "Product", summary: "current photo" },
        { key: "B", label: "People", summary: "customer portraits", recommended: true },
        { key: "C", label: "Type", recommended: false },
      ],
      visualArtifact: { kind: "cards", items: [{ value: "Product" }, { value: "People", tone: "positive" }, { value: "Type" }] },
    });
    const upsert = vi.spyOn(store, "upsertBridgedDecision");
    expect(await bridge.sync()).toBe(0);
    expect(upsert).not.toHaveBeenCalled();
    expect(store.getDecision(first.id)).toEqual(first);
    answers.listMessages = { messages: [{ ...question, body: "Which headline? Option A: Short; Option B: Long" }] };
    answers.getCrew = { members: [{ ...seat, threadId: "replacement" }] };
    expect(await bridge.sync()).toBe(1);
    expect(store.getDecision(first.id)).toMatchObject({
      version: 2, threadId: "replacement", header: "Which headline?",
      options: [{ label: "Short" }, { label: "Long" }],
    });
    expect(store.counts().needsYou).toBe(1);
  });

  it("refreshes existing Crew copy once without changing the decision ID or the Markdown source", async () => {
    const { answers, store, bridge } = crewFixture();
    const subject = "## **Fable's seat stopped**";
    const prompt = "**Decision:** approve [the fix](https://example.org/fix_(v2)) for `worker_pool` #14?";
    const body = `${prompt}\n**A.** __Restart__ (Recommended) — *Resume* [work](https://example.org)\nB. Hold`;
    answers.listMessages = { messages: [{ ...question, subject, body }] };
    const old = store.upsertBridgedDecision({
      sourceKind: "crew_question", sourceRef: question.id, projectId: studio.projectId, projectName: studio.projectName,
      createdAt: question.createdAt, urgency: "urgent", crewName: studio.name, memberAddress: seat.address,
      agentName: seat.key, threadId: seat.threadId, providerId: seat.actualProvider, functionName: "Engineering",
      subject, header: prompt, contextMarkdown: body,
      options: [
        decisionOptionSchema.parse({ id: "a", key: "A", label: "__Restart__", summary: "*Resume* work", recommended: true }),
        decisionOptionSchema.parse({ id: "b", key: "B", label: "Hold", summary: "Hold" }),
      ],
      visualArtifact: { kind: "cards", items: [
        { label: "Option A", value: "__Restart__", detail: "*Resume* work", tone: "positive" },
        { label: "Option B", value: "Hold", tone: "neutral" },
      ] },
    });
    expect(await bridge.sync()).toBe(1);
    const updated = store.getDecision(old.id)!;
    expect(updated).toMatchObject({
      shortNum: old.shortNum, version: old.version + 1, subject: "Fable's seat stopped",
      header: "Decision: approve the fix for worker_pool #14?", contextMarkdown: body,
      options: [{ id: "a", label: "Restart", summary: "Resume work", recommended: true }, { id: "b", label: "Hold" }],
      optionPreviews: [{ label: "Restart" }, { label: "Hold" }],
      visualArtifact: { kind: "cards", items: [
        { value: "Restart", detail: "Resume work", tone: "positive" }, { value: "Hold" },
      ] },
    });
    expect(updated.events.at(-1)?.eventType).toBe("source_updated");
    expect(await bridge.sync()).toBe(0);
    expect(store.getDecision(old.id)).toEqual(updated);
    expect(store.counts().needsYou).toBe(1);
  });

  it("keeps Crew thumbnails short while retaining full questions, options and merge reasons", async () => {
    const { answers, store, bridge } = crewFixture();
    const body = "  **Restart** the *worker*?\n\nCheck [the logs](https://example.org) before resuming the queued work.  ";
    const label = "Restart the worker after the current batch has finished processing";
    const summary = "Wait for all queued requests to finish before replacing the active worker.";
    const longPrompt = "Should we print on Friday or wait until the printer can confirm the revised proof?";
    answers.listMessages = { messages: [
      { ...question, subject: "", body },
      { ...question, id: "choices", body: `Choose a time.\nA. **${label}** — ${summary}\nB. Now` },
      { ...question, id: "long_plain", subject: "", body: longPrompt },
    ] };
    const reason = "## Review [the patch](https://example.org) for `release_2`";
    answers.listMerges = { merges: [
      { ...merge, branch: "`design/hero`", reason },
      { ...merge, id: "mr_plain", branch: "design/plain", reason: null },
    ] };
    expect(await bridge.sync()).toBe(5);
    expect(store.getDecision("1")).toMatchObject({
      subject: "Restart the worker?", header: "Restart the worker? Check the logs before resuming the queued work.",
      contextMarkdown: body, visualArtifact: { kind: "cards", items: [{ label: "From", value: seat.address }] },
    });
    const choice = store.getDecision("2")!;
    expect(choice.options[0]).toMatchObject({ label, summary });
    const visual = choice.visualArtifact;
    if (visual.kind !== "cards") throw new Error("Expected comparison cards");
    expect(visual.items[0].value).toMatch(/^Restart the worker.*…$/);
    expect(visual.items[0].value.length).toBeLessThanOrEqual(40);
    expect(visual.items[0].detail).toMatch(/^Wait for all.*…$/);
    expect(visual.items[0].detail!.length).toBeLessThanOrEqual(60);
    expect(visual.items[1]).not.toHaveProperty("detail");
    expect(store.getDecision("3")).toMatchObject({
      subject: longPrompt, header: longPrompt,
      visualArtifact: { kind: "cards", items: [{ label: "From", value: seat.address }] },
    });
    expect(store.getDecision("4")).toMatchObject({
      subject: "Merge design/hero into main?", header: "Review the patch for release_2", contextMarkdown: reason,
    });
    expect(store.getDecision("5")).toMatchObject({
      subject: "Merge design/plain into main?", header: "Merge design/plain into main?",
      options: [
        { id: "approve", label: "Approve & Merge", summary: "Approve & Merge" },
        { id: "reject", label: "Return for changes", summary: "Return for changes" },
      ],
    });
  });

  it("extracts numbered and parenthesized choices, and gives plain prose and overlong lists a visual fallback", async () => {
    const { answers, store, bridge } = crewFixture();
    const bodies = [
      "Pick a date.\n1. Monday\n2. Tuesday (recommended)",
      "A) Indigo\nB) Turquoise",
      "Should we keep the old page?",
      "A. One\nB. Two\nC. Three\nD. Four\nE. Five\nF. Six",
    ];
    answers.listMessages = { messages: [
      ...bodies.map((body, i) => ({ ...question, body, id: `m${i}` })),
      { ...question, openQuestion: false },
    ] };
    expect(await bridge.sync()).toBe(4);
    expect(store.getDecision("1")!.options).toMatchObject([
      { key: "A", label: "Monday" }, { key: "B", label: "Tuesday", recommended: true },
    ]);
    expect(store.getDecision("2")!.options.map(o => o.label)).toEqual(["Indigo", "Turquoise"]);
    expect(store.getDecision("3")!.visualArtifact).toMatchObject({ kind: "cards", items: [{ label: "From", value: seat.address }] });
    expect(store.getDecision("4")!.visualArtifact).toMatchObject({ kind: "cards", items: [{ label: "Question" }, { value: seat.address }] });
    for (const key of ["3", "4"]) {
      expect(store.getDecision(key)!.options.map(o => o.label)).toEqual(["Approve / Proceed", "Reply with direction"]);
    }
  });

  it("uses resolveMember when getCrew fails, then records a single system answer from Crew", async () => {
    const { answers, store, bridge, calls } = crewFixture();
    answers.getCrew = new Error("Roster unavailable");
    await bridge.sync();
    expect(calls("resolveMember")).toEqual([{ projectId: "p1", address: seat.address }]);
    expect(store.getDecision("1")!.threadId).toBe("t1");
    answers.listMessages = { messages: [{ ...question, openQuestion: false }] };
    expect(await bridge.sync()).toBe(1);
    const closed = store.getDecision("1")!;
    expect(closed.status).toBe("decided");
    expect(closed.events.at(-1)).toMatchObject({ actorKind: "system", summary: "Answered in Crew" });
    answers.listMessages = { messages: [question] };
    expect(await bridge.sync()).toBe(0);
    expect(store.getDecision("1")).toEqual(closed);
  });

  it("routes a merge to its lead, keeps returned merges pending, and closes a removed request", async () => {
    const { answers, store, bridge, calls } = crewFixture();
    answers.listMerges = { merges: [merge, { ...merge, id: "other", state: "merged" }] };
    expect(await bridge.sync()).toBe(2);
    expect(calls("getCrew")).toHaveLength(1);
    expect(store.getDecision("2")).toMatchObject({
      sourceKind: "crew_merge", sourceRef: "mr1", variant: "ship", primaryActionVerb: "Approve & Merge",
      memberAddress: seat.address, threadId: seat.threadId,
      options: [{ id: "approve", label: "Approve & Merge" }, { id: "reject", label: "Return for changes" }],
      visualArtifact: { kind: "cards", items: [
        { value: merge.branch }, { value: "main" }, { value: "studio" }, { value: "Open" },
      ] },
    });
    answers.listMerges = { merges: [{ ...merge, state: "returned" }] };
    expect(await bridge.sync()).toBe(0);
    answers.listMerges = { merges: [] };
    expect(await bridge.sync()).toBe(1);
    expect(store.getDecision("2")!.status).toBe("decided");
    expect(store.getDecision("1")!.status).toBe("open");
  });

  it("distinguishes incomplete reads and outages from an empty history, independently per source", async () => {
    const { answers, store, bridge } = crewFixture();
    answers.listMerges = { merges: [merge] };
    await bridge.sync();
    answers.listMessages = new Error("Disabled");
    answers.listMerges = { error: "unavailable", merges: [] };
    expect(await bridge.sync()).toBe(0);
    answers.listMessages = { messages: [{ id: "msg1" }] };
    answers.listMerges = { merges: [{ ...merge, state: "rejected" }] };
    expect(await bridge.sync()).toBe(1);
    expect(store.getDecision("2")!.selectedOptionId).toBe("reject");
    answers.listMessages = { messages: Array.from({ length: 200 }, (_, i) => ({ id: `old${i}`, openQuestion: false })) };
    expect(await bridge.sync()).toBe(0);
    expect(store.getDecision("1")!.status).toBe("open");
    answers.listMessages = { messages: [] };
    expect(await bridge.sync()).toBe(1);
    expect(store.counts().needsYou).toBe(0);
  });

  it("leaves unrelated projects and aborted scans alone", async () => {
    const { answers, store, bridge, calls } = crewFixture();
    answers.listCrews = { crews: [studio, { ...studio, id: "crew_2", projectId: "p2" }] };
    answers.listMessages = ({ projectId }: { projectId: string }) => ({ messages: [{ ...question, id: projectId }] });
    expect(await bridge.sync()).toBe(2);
    answers.listMessages = { messages: [] };
    expect(await bridge.sync("p1")).toBe(1);
    expect(store.counts().byProject).toEqual({ p2: 1 });
    const controller = new AbortController();
    answers.listMessages = () => {
      controller.abort();
      return { messages: [] };
    };
    expect(await bridge.sync("p2", controller.signal)).toBe(0);
    expect(store.counts().byProject).toEqual({ p2: 1 });
    expect(calls("listMessages").length).toBe(4);
  });

  it("rechecks an older question's chain before closing it in a busy project", async () => {
    const { answers, store, bridge, calls } = crewFixture();
    const old = { ...question, chainId: "chain1" };
    answers.listMessages = { messages: [old] };
    answers.listMerges = { merges: [{ ...merge, branch: "  " }] };
    expect(await bridge.sync()).toBe(1);
    const page = Array.from({ length: 200 }, (_, i) => ({ id: `new${i}`, openQuestion: false }));
    answers.listMessages = ({ chainId }: { chainId?: string }) => ({
      messages: chainId ? [{ ...old, openQuestion: false }] : page,
    });
    expect(await bridge.sync()).toBe(1);
    expect(calls("listMessages").at(-1)).toEqual({ projectId: "p1", chainId: old.chainId, limit: 200 });
    expect(store.getDecision("1")!.status).toBe("decided");
    expect(store.counts().needsYou).toBe(0);
  });

  it("tolerates an absent plugin, shares member lookups, and refreshes a binding after 30 seconds", async () => {
    const { answers, bridge, calls } = crewFixture();
    answers.listCrews = new Error("Disabled");
    expect(await bridge.sync()).toBe(0);
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_000);
    onTestFinished(() => { clock.mockRestore(); });
    const members = await Promise.all([bridge.resolveMemberOfThread("t1"), bridge.resolveMemberOfThread("t1")]);
    expect(members[0]).toEqual(members[1]);
    expect(members[0]).toMatchObject({
      agentName: seat.key, memberAddress: seat.address, projectId: "p1",
      functionName: "Engineering", crewName: "studio", threadId: "t1",
    });
    answers.memberOfThread = { member: null };
    clock.mockReturnValue(30_999);
    expect(await bridge.resolveMemberOfThread("t1")).toEqual(members[0]);
    clock.mockReturnValue(31_000);
    expect(await bridge.resolveMemberOfThread("t1")).toBeNull();
    expect(calls("memberOfThread")).toEqual([{ threadId: "t1" }, { threadId: "t1" }]);
  });

  it("rescues older open human questions via getActivity and per-crew history, and falls back when past 500 messages", async () => {
    const { answers, store, bridge, calls } = crewFixture();
    const buried = { ...question, id: "msg_buried", subject: "Buried ask", body: "Choose:\nA. First\nB. Second" };
    answers.getCrew = {
      crew: studio,
      members: [seat, { ...seat, key: "producer", address: "producer@studio", threadId: "t2" }],
    };
    const activityQuestion = "**Ancient ask**: Please reconnect the [camera drive](https://example.org)";
    answers.getActivity = {
      members: [
        { address: seat.address, key: seat.key, crewName: studio.name, threadId: seat.threadId,
          needsYou: ["human-question"], question: "Buried ask: Choose A or B" },
        { address: "producer@studio", key: "producer", crewName: studio.name, threadId: "t2",
          needsYou: ["human-question"], question: activityQuestion },
      ],
    };
    answers.listMessages = ({ crew }: { crew?: string }) => ({
      messages: crew === studio.name ? [buried] : [],
    });
    expect(await bridge.sync()).toBe(2);
    expect(calls("listMessages")).toContainEqual({ projectId: "p1", crew: "studio", status: "delivered", limit: 500 });
    expect(store.bySource("crew_question", "msg_buried")).toMatchObject({
      subject: "Buried ask", status: "open", options: [{ id: "a", label: "First" }, { id: "b", label: "Second" }],
    });
    expect(store.bySource("crew_question", "activity:producer@studio")).toMatchObject({
      subject: "Ancient ask", header: "Please reconnect the camera drive", memberAddress: "producer@studio", status: "open",
      contextMarkdown: activityQuestion,
    });
    answers.getActivity = { members: [] };
    answers.listMessages = { messages: [] };
    expect(await bridge.sync()).toBe(2);
    expect(store.counts().needsYou).toBe(0);
  });

  it("maps seat and group keys to the corresponding function", () => {
    expect(["cos", "company-impl", "company-cmo", "review", "desk-critic", "design-lead@studio",
      "project-finance", "product-lead", "supply_chain", "core", "dubbing"].map(deriveFunctionName)).toEqual([
      "Operations", "Engineering", "Marketing", "Quality", "Quality", "Design", "Finance", "Product", "Supply Chain",
      "Core", "Dubbing",
    ]);
  });

  it("populates deterministic conversation anchors on bridged crew questions and merge requests", async () => {
    const { answers, store, bridge } = crewFixture();
    answers.listMerges = { merges: [{ ...merge, reason: "Ready for **main**" }] };
    expect(await bridge.sync()).toBe(2);
    expect(store.bySource("crew_question", "msg1")?.anchor).toEqual({
      messageId: "msg1",
      timestamp: 1000,
      excerpt: "What should lead? A. Product — current photo B. People (Recommended) — customer portraits C. Type",
    });
    expect(store.bySource("crew_merge", "mr1")?.anchor).toEqual({
      itemId: "mr1",
      timestamp: 2000,
      excerpt: "Ready for main",
    });
    expect(await bridge.sync()).toBe(0);
  });
});

type Interaction = PluginThreadEventPayloads["interaction.pending"]["interaction"];
type ApprovalSubject = Extract<Interaction["payload"], { kind: "approval" }>["subject"];
const thread = makeThreadResponse({ id: "t1", projectId: "p1", title: "Illustrator", providerId: "codex" });
const common = {
  id: "i_1", threadId: thread.id, createdAt: Date.now(), expiresAt: null, status: "pending" as const,
  resolvedAt: null, resolution: null, statusReason: null, turnId: "turn_1",
};
const provider = { ...common, providerId: "codex", providerThreadId: "provider-thread", providerRequestId: "request" };
function pluginQuestion(): Interaction {
  return {
    ...common, origin: { kind: "plugin", pluginId: "ask-user-question", rendererId: "ask-user-question" },
    payload: { kind: "plugin", title: "Cover", data: { questions: [{
      id: "q0", prompt: "What belongs on the cover?", shortLabel: "Cover", multiSelect: true, allowFreeText: true,
      options: [{ value: "q0o0", label: "Photo (Recommended)", description: "Show the product", preview: "**Hero**" },
        { value: "q0o1", label: "Headline", description: "Lead with type", preview: "```css\nh1 { color: red }\n```" }],
    }] } },
  };
}
function nativeQuestion(): Interaction {
  return {
    ...provider, payload: { kind: "user_question", questions: [{
      id: "paper", prompt: "Choose the paper finish", multiSelect: false, required: true, allowFreeText: true,
      options: [{ value: "matte", label: "Matte", description: "Natural finish" }, { value: "gloss", label: "Gloss" }],
    }] },
  };
}
function approval(subject: ApprovalSubject): Interaction {
  return {
    ...provider, payload: { kind: "approval", subject, reason: "Check the release candidate",
      availableDecisions: ["deny", "allow_for_session", "allow_once"] },
  };
}

function interactionFixture() {
  let onChange: (event: { id: string; changes: string[] }) => void;
  let current: Interaction[] = [];
  const unsubscribe = vi.fn();
  const { bb, harness } = createFakePluginHost({
    pluginId: "agent-loop",
    sdk: {
      projects: { get: async () => ({ id: "p1", name: "Studio" }) },
      threads: {
        get: async () => thread,
        list: async () => [{ ...thread, hasPendingInteraction: current.length > 0 }],
        interactions: {
          list: async () => current,
          respond: async () => ({ status: "resolved" }),
          resolve: async () => ({ status: "resolved" }),
        },
      },
    },
  });
  harness.sdk.stub("subscribe", ({ callback }: { callback: typeof onChange }) => {
    onChange = callback;
    return unsubscribe;
  });
  plugin(bb);
  onTestFinished(() => harness.dispose());
  async function emit(interaction: Interaction) {
    expect(await harness.emitThreadEvent("interaction.pending", { thread, interaction })).toEqual({ errors: [] });
  }
  async function detail(id = "#1") {
    return rpcContract.getDecision.output.parse(await harness.callRpc("getDecision", { id })).decision;
  }
  return {
    harness, emit, detail, unsubscribe,
    set: (...items: Interaction[]) => { current = items; },
    signal: () => onChange({ id: thread.id, changes: ["interactions-changed"] }),
  };
}

describe("pending interactions and two-way answers", () => {
  it("projects plugin previews, multi-select context and resolves the original question with its exact wire IDs", async () => {
    const { emit, detail, harness } = interactionFixture();
    await emit(pluginQuestion());
    await emit(pluginQuestion());
    expect(await detail()).toMatchObject({
      sourceKind: "bb_interaction", sourceRef: common.id, projectName: "Studio", threadId: thread.id, mode: "blocking",
      subject: "Cover", header: "What belongs on the cover?", contextMarkdown: expect.stringContaining("select several"),
      options: [
        { id: "q0o0", label: "Photo", summary: "Show the product", recommended: true, preview: { kind: "markdown" } },
        { id: "q0o1", preview: { kind: "code", language: "css", code: "h1 { color: red }" } },
      ], visualArtifact: { kind: "markdown", markdown: "**Hero**" }, version: 1,
    });
    expect(await harness.callRpc("counts", {})).toMatchObject({ needsYou: 1 });
    await harness.callRpc("decide", { id: "1", optionId: "q0o1", note: "Larger type" });
    expect(harness.sdk.callsTo("threads.interactions.respond")).toEqual([[{
      threadId: thread.id, interactionId: common.id, value: { answers: { q0: { selected: ["q0o1"], freeText: "Larger type" } } },
    }]]);
    expect(harness.sdk.callsTo("threads.interactions.resolve")).toHaveLength(0);
  });

  it("only shows a question card detail when it adds information to the label", async () => {
    const { emit, detail } = interactionFixture();
    const item = nativeQuestion();
    if (item.payload.kind !== "user_question") throw new Error("Expected a user question");
    item.payload.questions[0].options!.push({ value: "tin", label: "Tin", description: "Tin" });
    await emit(item);
    const decision = (await detail())!;
    expect(decision.options[2]).toMatchObject({ label: "Tin", summary: "Tin" });
    expect(decision.visualArtifact).toStrictEqual({ kind: "cards", items: [
      { label: "A", value: "Matte", detail: "Natural finish", tone: "neutral" },
      { label: "B", value: "Gloss", tone: "neutral" },
      { label: "C", value: "Tin", tone: "neutral" },
    ] });
  });

  it("uses native user_answer, keeps original long provider values, and does not leak them into option IDs", async () => {
    const { emit, detail, harness } = interactionFixture();
    const item = nativeQuestion();
    const longValue = "gloss ".repeat(100);
    if (item.payload.kind === "user_question") item.payload.questions[0].options![1].value = longValue;
    await emit(item);
    const d = (await detail())!;
    expect(d.visualArtifact).toMatchObject({ kind: "cards", items: [{ value: "Matte" }, { value: "Gloss" }] });
    expect(d.options[1].id.length).toBeLessThanOrEqual(64);
    await harness.callRpc("decide", { id: "#1", optionId: d.options[1].id, note: "Print a sample" });
    expect(harness.sdk.callsTo("threads.interactions.resolve")).toEqual([[{
      threadId: thread.id, interactionId: common.id, resolution: { kind: "user_answer",
        answers: { paper: { selected: [longValue], freeText: "Print a sample" } } },
    }]]);
    expect(harness.sdk.callsTo("threads.send")).toEqual([]);
  });

  it("requires a real answer to a free-text-only question without inventing a provider option", async () => {
    const { emit, detail, harness } = interactionFixture();
    const item = nativeQuestion();
    if (item.payload.kind === "user_question") delete item.payload.questions[0].options;
    await emit(item);
    await expect(harness.callRpc("decide", { id: "1", optionId: "reply" })).rejects.toMatchObject({ code: "invalid" });
    expect((await detail())?.status).toBe("open");
    await harness.callRpc("decide", { id: "1", optionId: "reply", note: "Vellum" });
    expect(harness.sdk.callsTo("threads.interactions.resolve")).toMatchObject([[
      { resolution: { answers: { paper: { selected: [], freeText: "Vellum" } } } },
    ]]);
  });

  it("shows the shell command and cwd, respects available decisions and routes once-only approval", async () => {
    const { emit, detail, harness } = interactionFixture();
    const command = approval({ kind: "command", itemId: "cmd", command: "npm test", cwd: "/work", actions: [], sessionGrant: null });
    if (command.payload.kind === "approval") command.payload.availableDecisions = ["deny", "allow_once"];
    await emit(command);
    expect(await detail()).toMatchObject({
      variant: "ship", primaryActionVerb: "Allow once", options: [{ id: "allow_once" }, { id: "deny" }],
      visualArtifact: { kind: "code", code: "npm test", filename: "/work" },
    });
    await expect(harness.callRpc("decide", { id: "1", optionId: "allow_for_session" })).rejects.toMatchObject({ code: "invalid" });
    await harness.callRpc("decide", { id: "1", optionId: "allow_once" });
    expect(harness.sdk.callsTo("threads.interactions.resolve")).toEqual([[{
      threadId: thread.id, interactionId: common.id, resolution: { decision: "allow_once", grantedPermissions: null },
    }]]);
  });

  it("retains the plan and permission scope, presents file and tool approvals, and forwards denial", async () => {
    const { emit, detail, harness } = interactionFixture();
    const plan = "## Print\n\n" + "Proof the jacket.\n".repeat(120);
    const subjects: ApprovalSubject[] = [
      { kind: "plan", itemId: "1", plan, planFilePath: "print.md" },
      { kind: "file_change", itemId: "2", sessionGrant: null, writeScope: "cover.css" },
      { kind: "permission_grant", itemId: "3", toolName: "test", permissions: {
        fileSystem: { read: ["images"], write: ["output"] }, network: { enabled: true },
      } },
      { kind: "tool_use", itemId: "4", tool: "print", presentation: {
        icon: { glyph: "Terminal" }, label: { pending: "Printing", completed: "Printed" },
      } },
    ];
    for (const subject of subjects) await emit({ ...approval(subject), id: subject.itemId });
    expect((await detail())?.visualArtifact).toMatchObject({ kind: "markdown", markdown: plan });
    expect((await detail("2"))?.visualArtifact).toMatchObject({ kind: "cards", items: [{ value: "cover.css" }, {}] });
    expect((await detail("3"))?.contextMarkdown).toContain("output");
    expect((await detail("4"))?.visualArtifact).toMatchObject({ kind: "cards", items: [{ value: "print" }, {}] });
    await harness.callRpc("decide", { id: "1", optionId: "deny" });
    await harness.callRpc("decide", { id: "4", optionId: "allow_for_session" });
    expect(harness.sdk.callsTo("threads.interactions.resolve")).toMatchObject([
      [{ resolution: { decision: "deny" } }],
      [{ resolution: { decision: "allow_for_session", grantedPermissions: null } }],
    ]);
  });

  it("scans pending threads at service startup and reconciles external resolutions from the subscription", async () => {
    const { harness, set, detail, signal, unsubscribe } = interactionFixture();
    set(nativeQuestion());
    const svc = harness.runService("bridge-sync");
    await vi.waitFor(async () => expect((await detail())?.status).toBe("open"));
    expect(harness.sdk.callsTo("subscribe")).toMatchObject([[{ event: "thread:changed" }]]);
    const resolved = nativeQuestion();
    resolved.status = "resolved";
    resolved.resolution = { kind: "user_answer", answers: { paper: { selected: ["matte"] } } };
    set(resolved);
    signal();
    await vi.waitFor(async () => expect(await detail()).toMatchObject({ status: "decided", selectedOptionId: "matte" }));
    expect(harness.sdk.callsTo("threads.interactions.resolve")).toHaveLength(0);
    svc.controller.abort();
    await svc.done;
    await harness.dispose();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it("retains timed-out questions on lifecycle changes, without turning manual dismissals into expiries", async () => {
    const { harness, emit, set, detail } = interactionFixture();
    const timeout = pluginQuestion();
    const elapsed = { ...pluginQuestion(), id: "i_2", expiresAt: Date.now() - 1 };
    const dismissed = { ...nativeQuestion(), id: "i_3" };
    await emit(timeout);
    await emit(elapsed);
    await emit(dismissed);
    set({ ...timeout, status: "interrupted", statusReason: "Timeout waiting for input" });
    await harness.emitThreadEvent("thread.active", { thread });
    set({ ...elapsed, status: "interrupted", statusReason: null });
    await harness.emitThreadEvent("thread.idle", { thread, lastAssistantText: null });
    set({ ...dismissed, status: "interrupted", statusReason: "cancelled" });
    await harness.emitThreadEvent("thread.failed", { thread, error: "Provider stopped" });
    expect((await detail())?.status).toBe("expired");
    expect((await detail("2"))?.status).toBe("expired");
    expect(await detail("3")).toMatchObject({ status: "decided", events: [{}, { actorKind: "system", summary: "Dismissed in thread" }] });
    expect(await harness.callRpc("listDecisions", { tab: "expired_decided", expiredOnly: true })).toMatchObject({ total: 2 });
    expect(await harness.callRpc("counts", {})).toMatchObject({ expired: 2, needsYou: 0, decided: 1 });
  });

  it("ignores other plugins and an unrecognized internal form", async () => {
    const { emit, harness } = interactionFixture();
    for (const pluginId of ["another-plugin", "agent-loop"]) {
      const item = pluginQuestion();
      if (item.origin?.kind === "plugin") item.origin.pluginId = pluginId;
      await emit(item);
    }
    expect(await harness.callRpc("listDecisions", { tab: "all" })).toEqual({ items: [], total: 0 });
  });

  it("uses the individual interaction endpoint when BB omits terminal rows and tolerates an unavailable lookup", async () => {
    const { emit, harness, detail } = interactionFixture();
    const q = pluginQuestion();
    await emit(q);
    harness.sdk.stub("threads.interactions.get", async () => { throw new Error("Temporary connection loss"); });
    await harness.emitThreadEvent("thread.idle", { thread, lastAssistantText: null });
    expect((await detail())?.status).toBe("open");
    harness.sdk.stub("threads.interactions.get", async () => ({ ...q, status: "interrupted", statusReason: "timeout" }));
    await harness.emitThreadEvent("thread.idle", { thread, lastAssistantText: null });
    expect((await detail())?.status).toBe("expired");
    expect(harness.sdk.callsTo("threads.interactions.get")[0][0]).toMatchObject({
      interactionId: q.id, threadId: q.threadId,
    });
    await emit({ ...nativeQuestion(), id: "next" });
    harness.sdk.stub("threads.interactions.get", async () => ({ ...nativeQuestion(), id: "next", status: "resolved",
      resolution: { kind: "user_answer", answers: { paper: { selected: ["gloss"] } } } }));
    await harness.callRpc("syncNow", { projectId: "p1" });
    expect(await detail("#2")).toMatchObject({ status: "decided", selectedOptionKey: "B" });
    expect(harness.sdk.callsTo("threads.interactions.get")).toHaveLength(3);
  });
});

describe("BB 0.49 approval scope and provider acknowledgement", () => {
  const permissions = {
    fileSystem: { read: ["/project/images", "/project/samples"], write: ["/project/prints"] },
    network: { enabled: true },
  };
  const grant: ApprovalSubject = { kind: "permission_grant", itemId: "grant", toolName: "print", permissions };
  const command: ApprovalSubject = { kind: "command", itemId: "cmd", command: "npm test",
    cwd: "/project", actions: [], sessionGrant: permissions };

  it("shows the exact permission grant before an explicit approval and never accepts a grant from the client", async () => {
    const { harness, emit, detail } = interactionFixture();
    await emit(approval(grant));
    expect(harness.sdk.callsTo("threads.interactions.resolve")).toHaveLength(0);
    expect((await detail())?.visualArtifact).toMatchObject({ kind: "cards", items: [
      { label: "Tool", value: "print" }, { label: "Read", value: "/project/images" },
      { label: "Read", value: "/project/samples" }, { label: "Write", value: "/project/prints" },
      { label: "Network", value: "Enabled" },
    ] });
    await harness.callRpc("decide", {
      id: "#1", optionId: "allow_once", grantedPermissions: { fileSystem: { read: ["/"], write: ["/"] } },
    });
    expect(harness.sdk.callsTo("threads.interactions.resolve")).toEqual([[{
      interactionId: common.id, threadId: thread.id, resolution: { decision: "allow_once", grantedPermissions: permissions },
    }]]);
  });

  it("grants the requested command scope only for the session choice and sends a bare denial", async () => {
    const { harness, emit, detail } = interactionFixture();
    for (const id of ["session", "once", "declined"]) await emit({ ...approval(command), id });
    const visual = (await detail())!.visualArtifact;
    if (visual.kind !== "code") throw new Error("Expected the shell command");
    expect(visual.filename).toBe("/project");
    for (const line of ["Read for session  /project/images", "Read for session  /project/samples",
      "Write for session  /project/prints", "Network for session  Enabled", "npm test"])
      expect(visual.code).toContain(line);
    await harness.callRpc("decide", { id: "1", optionId: "allow_for_session" });
    await harness.callRpc("decide", { id: "2", optionId: "allow_once" });
    await harness.callRpc("decide", { id: "3", optionId: "deny" });
    expect(harness.sdk.callsTo("threads.interactions.resolve")).toEqual([
      [{ threadId: thread.id, interactionId: "session", resolution: { decision: "allow_for_session", grantedPermissions: permissions } }],
      [{ threadId: thread.id, interactionId: "once", resolution: { decision: "allow_once", grantedPermissions: null } }],
      [{ threadId: thread.id, interactionId: "declined", resolution: { decision: "deny" } }],
    ]);
  });

  it("shows file-change permissions and keeps a null grant null", async () => {
    const { harness, emit, detail } = interactionFixture();
    const change: ApprovalSubject = { kind: "file_change", itemId: "write", writeScope: "/project/prints", sessionGrant: permissions };
    await emit(approval(change));
    await emit({ ...approval({ ...change, sessionGrant: null }), id: "no-grant" });
    expect((await detail())!.visualArtifact).toMatchObject({ kind: "cards", items: [
      { label: "Write scope", value: "/project/prints" }, { value: "/project/images" },
      { value: "/project/samples" }, { label: "Write for session", value: "/project/prints" },
      { label: "Network for session", value: "Enabled" }, { label: "Change" },
    ] });
    await harness.callRpc("decide", { id: "1", optionId: "allow_for_session" });
    await harness.callRpc("decide", { id: "2", optionId: "allow_for_session" });
    expect(harness.sdk.callsTo("threads.interactions.resolve")).toEqual([
      [{ threadId: thread.id, interactionId: common.id, resolution: { decision: "allow_for_session", grantedPermissions: permissions } }],
      [{ threadId: thread.id, interactionId: "no-grant", resolution: { decision: "allow_for_session", grantedPermissions: null } }],
    ]);
  });

  it("keeps every path visible in large grants and round-trips the unmodified permission profile", async () => {
    const { harness, emit, detail } = interactionFixture();
    const read = Array.from({ length: 20 }, (_, i) => `/project/sample-${i}/${"x".repeat(220)}`);
    const profile = { fileSystem: { read, write: [] }, network: { enabled: false } };
    await emit(approval({ kind: "permission_grant", itemId: "many", toolName: null, permissions: profile }));
    const visual = (await detail())!.visualArtifact;
    if (visual.kind !== "code") throw new Error("Missing full permission list");
    for (const path of read) expect(visual.code).toContain(path);
    expect(visual.code).toContain("Network  Disabled");
    expect(visual.code).toContain("Write  None");
    await harness.callRpc("decide", { id: "#1", optionId: "allow_for_session" });
    expect(harness.sdk.callsTo("threads.interactions.resolve")).toEqual([[{
      threadId: thread.id, interactionId: common.id, resolution: { decision: "allow_for_session", grantedPermissions: profile },
    }]]);
  });

  it("leaves resolving delivery pending until BB reports a terminal result, including across an empty list", async () => {
    const { harness, emit, detail } = interactionFixture();
    await emit(approval(command));
    await emit({ ...approval(command), id: "second" });
    harness.sdk.stub("threads.interactions.resolve", async () => ({ status: "resolving" }));
    const answer = { id: "1", optionId: "allow_once", clientMutationId: "approve-once" };
    expect(await harness.callRpc("decide", answer)).toMatchObject({ delivery: { status: "pending" } });
    await harness.callRpc("decide", { id: "2", optionId: "allow_for_session" });
    harness.sdk.stub("threads.interactions.get", async ({ interactionId }: { interactionId: string }) => ({
      ...approval(command), id: interactionId, status: interactionId === "second" ? "interrupted" : "resolved",
      statusReason: interactionId === "second" ? "Provider stopped" : null,
    }));
    expect(await harness.callRpc("syncNow", {})).toMatchObject({ syncedInteractions: 2 });
    expect(await detail("2")).toMatchObject({ deliveryStatus: "failed", deliveryError: "Provider stopped" });
    expect(await detail()).toMatchObject({ deliveryStatus: "delivered", status: "decided" });
    expect(await harness.callRpc("decide", answer)).toMatchObject({ delivery: { status: "delivered" } });
    expect(harness.sdk.callsTo("threads.interactions.resolve")).toHaveLength(2);
  });

  it("sanitizes provider interruption statusReason when it contains a local path", async () => {
    const { harness, emit, detail } = interactionFixture();
    await emit({ ...approval(command), id: "leaky-interrupt" });
    harness.sdk.stub("threads.interactions.resolve", async () => ({ status: "resolving" }));
    await harness.callRpc("decide", { id: "1", optionId: "allow_once" });
    harness.sdk.stub("threads.interactions.get", async () => ({
      ...approval(command),
      id: "leaky-interrupt",
      status: "interrupted",
      statusReason: "Approval failed while opening /home/example/private-example/proof.pdf",
    }));
    expect(await harness.callRpc("syncNow", {})).toMatchObject({ syncedInteractions: 1 });
    const d = await detail("1");
    expect(d).toMatchObject({
      deliveryStatus: "failed",
      deliveryError: "The provider interrupted the answer.",
    });
    expect(JSON.stringify(d?.events)).not.toContain("/home/example/private-example/proof.pdf");
  });

  it("reopens a confirmed unanswered prompt on delivery failure without replaying an approval", async () => {
    const { harness, emit, detail } = interactionFixture();
    await emit(approval(command));
    harness.sdk.stub("threads.interactions.resolve", async () => { throw new Error("Host offline"); });
    harness.sdk.stub("threads.interactions.get", async () => approval(command));
    const answer = { id: "1", optionId: "allow_once", clientMutationId: "offline" };
    await harness.callRpc("decide", answer);
    expect(await detail()).toMatchObject({ status: "open", deliveryStatus: "failed", selectedOptionId: null });
    await harness.callRpc("decide", answer);
    expect(harness.sdk.callsTo("threads.interactions.resolve")).toHaveLength(1);
    harness.sdk.stub("threads.interactions.resolve", async () => ({ status: "resolved" }));
    await harness.callRpc("decide", { ...answer, clientMutationId: "online" });
    expect(await detail()).toMatchObject({ status: "decided", deliveryStatus: "delivered" });
    expect(await harness.callRpc("decide", answer)).toMatchObject({ delivery: { status: "failed", detail: "Host offline" } });
    expect(harness.sdk.callsTo("threads.interactions.resolve")).toHaveLength(2);
  });

  it("preserves required questions and sends choice-only annotations separately", async () => {
    const { harness, emit, detail } = interactionFixture();
    const form = nativeQuestion();
    if (form.payload.kind !== "user_question") throw new Error("Expected user question");
    form.payload.questions.push({ ...form.payload.questions[0], id: "cover" });
    await emit(form);
    await expect(harness.callRpc("decide", { id: "1", optionId: "matte" })).rejects.toMatchObject({ code: "invalid" });
    expect((await detail())?.status).toBe("open");
    expect(harness.sdk.callsTo("threads.interactions.resolve")).toHaveLength(0);
    const choiceOnly = nativeQuestion();
    if (choiceOnly.payload.kind !== "user_question") throw new Error("Expected user question");
    choiceOnly.payload.questions[0].allowFreeText = false;
    await emit({ ...choiceOnly, id: "no-notes" });
    harness.sdk.stub("threads.send", async () => ({ ok: true, delivery: "queued" }));
    await harness.callRpc("decide", { id: "2", optionId: "matte", note: "Print one" });
    expect(harness.sdk.callsTo("threads.interactions.resolve")).toEqual([[{
      threadId: thread.id, interactionId: "no-notes",
      resolution: { kind: "user_answer", answers: { paper: { selected: ["matte"] } } },
    }]]);
    expect(harness.sdk.callsTo("threads.send")[0][0]).toMatchObject({
      mode: "queue-if-active", input: [{ text: expect.stringContaining("Print one") }],
    });
  });

  it("captures interaction anchor metadata from timeline and falls back deterministically when timeline is absent", async () => {
    const { harness, emit, detail } = interactionFixture();
    await emit(approval({
      kind: "command", itemId: "cmd_1", command: "npm test", cwd: "/repo", actions: [], sessionGrant: null,
    }));
    expect((await detail("#1"))?.anchor).toEqual({
      rowId: "t1:approval:i_1",
      turnId: "turn_1",
      itemId: "cmd_1",
      interactionId: "i_1",
      timestamp: common.createdAt,
      excerpt: "Check the release candidate",
    });

    harness.sdk.stub("threads.timeline", async () => ({
      rows: [
        { id: "t1:assistant:m5", kind: "conversation", role: "assistant", turnId: "turn_2", messageSeq: 11, sourceSeqStart: 11, sourceSeqEnd: 11, createdAt: 100, text: "Need paper choice before printing." },
        { id: "t1:question:q_2", kind: "work", workKind: "question", interactionId: "q_2", turnId: "turn_2", sourceSeqStart: 12, sourceSeqEnd: 12, createdAt: 105 },
      ],
    }));
    await emit({ ...nativeQuestion(), id: "q_2", turnId: "turn_2" });
    expect((await detail("#2"))?.anchor).toEqual({
      rowId: "t1:question:q_2",
      turnId: "turn_2",
      messageId: "t1:assistant:m5",
      interactionId: "q_2",
      seq: 12,
      messageSeq: 11,
      timestamp: common.createdAt,
      excerpt: "Need paper choice before printing.",
    });
  });
});
