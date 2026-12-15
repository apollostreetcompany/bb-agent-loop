import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { rpcContract, TAGS, type DecisionDetail } from "../lib/contract";
import * as health from "../lib/health/index";
import plugin from "../server";

const ctx = { threadId: "writer-1", projectId: "issue-14" };
const seat = { address: "design@publishing", key: "design", crew: "publishing", projectId: ctx.projectId };
const request = {
  subject: "Issue 14 cover", header: "Which cover should we print?", fallback_option_id: "bold",
  visual_artifact: { kind: "code", code: "font-size: 14px", language: "css" },
  options: [
    { id: "tin", label: "Tin label", summary: "Use the existing cover." },
    { id: "bold", label: "Bold zine", summary: "Use the cutout." },
  ],
};
const pin = { xPct: 42, yPct: 68, optionId: "bold", text: "Align this corner", viewportW: 1024, viewportH: 768 };
const thread = makeThreadResponse({ id: ctx.threadId, projectId: ctx.projectId, title: "Helen" });
type Call = { method: string; input: Record<string, string> };

function fixture(withSeat = false) {
  const responses: Record<string, unknown> = {
    memberOfThread: { member: withSeat ? seat : null },
    sendMessage: { messages: [{ id: "m1", status: "queued" }], error: null },
    mergeAction: { merge: { state: "merged" }, error: null },
    listCrews: { crews: [] }, listMessages: { messages: [] }, listMerges: { merges: [] },
    getCrew: { members: [{ ...seat, threadId: ctx.threadId, lead: true }] },
  };
  const { bb, harness } = createFakePluginHost({
    pluginId: "agent-loop", agentSkillIds: ["agent-loop"],
    sdk: {
      threads: {
        get: async () => thread, list: async () => [], send: async () => ({ ok: true, delivery: "queued" }),
        interactions: { list: async () => [] },
      },
      projects: { get: async () => ({ ...ctx, id: ctx.projectId, name: "Editorial" }) },
      plugins: { callRpc: async ({ method }) => responses[method] },
      subscribe: () => () => {},
    },
  });
  plugin(bb);
  onTestFinished(() => harness.dispose());
  async function create(extra: object = {}) {
    const result = await harness.callAgentTool("decision_request", { ...request, ...extra }, ctx);
    if (typeof result !== "string") throw new Error(JSON.stringify(result));
    return JSON.parse(result) as { decision_id: string; short_num: number; expires_at: number };
  }
  async function get(id = "#1"): Promise<DecisionDetail> {
    return rpcContract.getDecision.output.parse(await harness.callRpc("getDecision", { id })).decision!;
  }
  const calls = (name: string) => harness.sdk.callsTo("plugins.callRpc").map(([call]) => call as Call)
    .filter(c => c.method === name).map(c => c.input);
  const messages = () => harness.sdk.callsTo("threads.send")
    .map(([target]) => (target as { input: [{ text: string }] }).input[0].text);
  return { bb, harness, responses, calls, messages, create, get };
}

function fakeTime() {
  vi.useFakeTimers();
  onTestFinished(() => { vi.useRealTimers(); });
}

describe("expiry, agent report and human reversal", () => {
  it.each([true, false])("wakes for an earlier deadline and delivers once to the original destination (crew=%s)", async crew => {
    fakeTime();
    const { harness, create, get, messages, calls } = fixture(crew);
    const watcher = harness.runService("expiry-watcher");
    await create({ expires_in_minutes: 60 });
    await vi.advanceTimersByTimeAsync(100);
    const { decision_id: id, expires_at: due } = await create({ expires_in_minutes: 0.25 });
    await vi.advanceTimersByTimeAsync(14_999);
    expect((await get(id)).status).toBe("open");
    await vi.advanceTimersByTimeAsync(1);
    expect((await get()).status).toBe("open");
    const expired = await get(id);
    expect(expired).toMatchObject({ status: "expired", expiredAt: due, unread: true, deliveryStatus: "delivered" });
    const bodies = () => crew ? calls("sendMessage").map(c => c.body) : messages();
    expect(bodies()).toHaveLength(1);
    expect(bodies()[0]).toMatch(/^\[DECISION EXPIRED #2\]/);
    expect(bodies()[0]).toContain("Option B (Bold zine)");
    expect(bodies()[0]).toContain(`decision_update_expired(decision_id: "${id}", chosen_option_id: "bold"`);
    expect(await harness.callRpc("syncNow", {})).toMatchObject({ expiredCount: 0 });
    expect(await harness.callRpc("listDecisions", { tab: "expired_decided", expiredOnly: true })).toMatchObject({
      total: 1, items: [{ id, status: "expired" }],
    });
    const report = await harness.callAgentTool("decision_update_expired", {
      decision_id: id, chosen_option_id: "bold", summary: "Passed the print proof.",
      artifact: { kind: "diff", filename: "cover.css", diff: "- red\n+ plum" },
    }, ctx);
    expect(typeof report).toBe("string");
    expect(await get(id)).toMatchObject({
      status: "expired", agentChosenOptionId: "bold", agentChosenOptionKey: "B",
      agentUpdateNote: "Passed the print proof.", agentUpdateArtifact: { kind: "diff", filename: "cover.css" },
    });
    const reverse = { id, reversedToOptionId: "tin", message: "Use last month's layout", commentPins: [pin], clientMutationId: "flip" };
    const [result, duplicate] = await Promise.all([harness.callRpc("reverse", reverse), harness.callRpc("reverse", reverse)]);
    expect(result).toMatchObject({
      decision: { status: "reversed", agentChosenOptionId: "bold", reversedToOptionId: "tin", expiredAt: due },
      toastMessage: `✓ Reversal sent to ${crew ? "design" : "Helen"} · switching to A`,
      delivery: { status: "delivered", channel: crew ? "crew" : "thread" },
    });
    expect(duplicate).toEqual(result);
    expect(bodies()).toHaveLength(2);
    expect(bodies()[1]).toMatch(/^\[DECISION REVERSED #2\]/);
    for (const text of ["Option B (Bold zine)", "Switch to Option A (Tin label) immediately.", reverse.message,
      'Pin #1 (42%, 68%) [Option B]: "Align this corner"']) expect(bodies()[1]).toContain(text);
    if (crew) {
      expect(calls("sendMessage")[1]).toMatchObject({ projectId: ctx.projectId, to: seat.address, subject: request.subject });
      expect(calls("sendMessage")[1]).not.toHaveProperty("replyTo");
      expect(messages()).toEqual([]);
    } else {
      expect(harness.sdk.callsTo("threads.send")[1][0]).toMatchObject({
        threadId: ctx.threadId, mode: "queue-if-active", input: [{ type: "text", mentions: [] }],
      });
    }
    const d = await get(id);
    expect(d.events.map(e => e.eventType)).toEqual(["created", "expired", "delivery_ok", "agent_updated_expired", "reversed", "delivery_ok"]);
    expect(d.events[4]).toMatchObject({ actorKind: "human", payload: { supersedesOptionId: "bold", reversedToOptionId: "tin" } });
    expect(await harness.callRpc("counts", {})).toMatchObject({ expiredNeedsReview: 0, expired: 0, decided: 1 });
    expect(harness.experimental_rpcInvalidations.at(-1)).toContain(TAGS.decision(id));
    watcher.controller.abort();
    await watcher.done;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("permits a follow-up on a custom choice, retaining that choice and the original visuals for reversal", async () => {
    const { create, harness, get, messages } = fixture();
    await create();
    await harness.callRpc("updateExpired", { id: "1", customChoiceLabel: "Monochrome", summary: "Kept costs down" });
    const message = { id: "1", message: "Which stock?", clientMutationId: "question" };
    expect(await harness.callRpc("messageExpired", message)).toMatchObject({ toastMessage: "✓ Message sent to Helen" });
    await harness.callRpc("messageExpired", message);
    expect(messages()).toHaveLength(1);
    expect(messages()[0]).toContain("Which stock?");
    expect(await get()).toMatchObject({ status: "expired", visualArtifact: request.visual_artifact, agentCustomChoiceLabel: "Monochrome" });
    await harness.callRpc("reverse", { id: "#1", reversedToOptionId: "tin" });
    expect(messages()[1]).toContain("Previous choice: Monochrome");
    expect(await harness.callAgentTool("decision_update_expired", {
      decision_id: "1", custom_choice_label: "stale", summary: "Late callback",
    }, ctx)).toMatchObject({ isError: true });
    expect((await get()).status).toBe("reversed");
  });

  it("does not expire an answer already committed during slow delivery or deliver its reversal out of order", async () => {
    fakeTime();
    const { harness, create, get, messages } = fixture();
    const watcher = harness.runService("expiry-watcher");
    await create({ expires_in_minutes: 1 });
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    harness.sdk.stub("threads.send", async () => { await held; return { ok: true, delivery: "sent" }; });
    const answer = harness.callRpc("decide", { id: "1", optionId: "tin", note: "Good" });
    await vi.advanceTimersByTimeAsync(0);
    expect(await get()).toMatchObject({ status: "decided", deliveryStatus: "pending" });
    const reverse = harness.callRpc("reverse", { id: "#1", reversedToOptionId: "bold" });
    await vi.advanceTimersByTimeAsync(61_000);
    expect(messages()).toHaveLength(1);
    expect((await get()).expiredAt).toBeNull();
    release();
    expect(await answer).toMatchObject({ toastMessage: "✓ Sent to Helen · back at work" });
    expect(await reverse).toMatchObject({ decision: { status: "reversed" } });
    expect(messages()[1]).toContain("Previous choice: Option A (Tin label)");
    watcher.controller.abort();
    await watcher.done;
  });

  it("applies the same mutation once across plugin reload and preserves the number sequence", async () => {
    const { harness, create } = fixture();
    const { decision_id: id } = await create();
    const click = { id, optionId: "tin", clientMutationId: "click-1" };
    await harness.callRpc("decide", click);
    const reloaded = await harness.reload(plugin);
    onTestFinished(() => reloaded.harness.dispose());
    const response = await reloaded.harness.callRpc("decide", { ...click, id: "#1" });
    expect(response).toMatchObject({ decision: { status: "decided", id }, delivery: { status: "delivered" } });
    expect(reloaded.harness.sdk.callsTo("threads.send")).toHaveLength(0);
    const created = await reloaded.harness.callAgentTool("decision_request", request, ctx);
    expect(JSON.parse(String(created)).short_num).toBe(2);
    await expect(reloaded.harness.callRpc("decide", { ...click, optionId: "bold" })).rejects.toMatchObject({ code: "conflict" });
  });
});

describe("delivery from the registered RPC handlers", () => {
  it("adds, edits, resolves and removes spatial pins, forwarding just the unresolved feedback", async () => {
    const { harness, create, messages, get } = fixture();
    await create();
    const add = { decisionId: "1", ...pin, pinId: "p1" };
    const result = await harness.callRpc("addCommentPin", add);
    expect(result).toMatchObject({ pin: { id: "p1", author: "You", ...pin }, decision: { commentPinCount: 1 } });
    expect(await harness.callRpc("addCommentPin", add)).toEqual(result);
    await harness.callRpc("addCommentPin", { ...add, pinId: "p2", text: "Already fixed" });
    await harness.callRpc("addCommentPin", { ...add, pinId: "p3", text: "Remove this" });
    await harness.callRpc("updateCommentPin", { decisionId: "1", pinId: "p1", text: "Frame the title" });
    await harness.callRpc("updateCommentPin", { decisionId: "1", pinId: "p2", resolved: true });
    await harness.callRpc("updateCommentPin", { decisionId: "1", pinId: "p3", remove: true });
    expect(messages()).toHaveLength(0);
    expect(await harness.callRpc("sendComments", { decisionId: "#1", note: "Send a new proof" })).toMatchObject({
      decision: { status: "in_progress", commentPinCount: 2 }, toastMessage: "✓ Sent 1 comment to Helen",
    });
    expect(messages()[0]).toContain('Pin #1 (42%, 68%) [Option B]: "Frame the title"');
    expect(messages()[0]).toContain("Send a new proof");
    expect(messages()[0]).not.toMatch(/Already fixed|Remove this/);
    expect((await get()).events.map(e => e.eventType)).toContain("comment_removed");
    await harness.callRpc("updateCommentPin", { decisionId: "1", pinId: "p2", resolved: false });
    expect(await harness.callRpc("sendComments", { decisionId: "1" })).toMatchObject({
      toastMessage: "✓ Sent 2 comments to Helen",
    });
    await expect(harness.callRpc("addCommentPin", { ...add, xPct: 101 })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(harness.callRpc("updateCommentPin", { decisionId: "1", pinId: "deleted", text: "x" })).rejects.toMatchObject({ code: "not_found" });
  });

  it("queues asks and redirects at the seat, including pins, without resolving an interaction", async () => {
    const { harness, create, get, calls } = fixture(true);
    await create();
    const ask = { id: "1", clientMutationId: "ask", question: "Does this scale?", commentPins: [pin] };
    expect(await harness.callRpc("ask", ask)).toMatchObject({
      decision: { status: "in_progress" }, toastMessage: "✓ Question sent to design",
    });
    await harness.callRpc("ask", ask);
    expect(await harness.callRpc("reject", { id: "1", reason: "Try type only" })).toMatchObject({
      decision: { status: "in_progress" }, toastMessage: "✓ Redirect sent to design",
    });
    await harness.callRpc("reject", { id: "1", reason: "Stop", close: true });
    expect((await get()).status).toBe("decided");
    const sent = calls("sendMessage");
    expect(sent).toHaveLength(3);
    expect(sent[0]).toMatchObject({ to: seat.address, body: expect.stringContaining("Does this scale?") });
    expect(sent[0].body).toContain("42%, 68%");
    expect(sent[1].body).toContain("Try type only");
    expect(harness.sdk.callsTo("threads.interactions.resolve")).toHaveLength(0);
    expect(harness.sdk.callsTo("threads.send")).toHaveLength(0);
  });

  it("answers a legacy question with replyTo, acts on a merge, then routes both reversals as new seat messages", async () => {
    const { harness, responses, calls, get } = fixture(true);
    responses.listCrews = { crews: [{ projectId: ctx.projectId, name: "publishing" }] };
    responses.listMessages = { messages: [{
      id: "legacy", subject: request.subject, fromAddress: seat.address, openQuestion: true, body: "Pick one\nA. Tin\nB. Bold",
    }] };
    responses.listMerges = { merges: [
      { id: "mr-1", crew: seat.crew, base: "main", branch: "cover", state: "open" },
      { id: "mr-2", crew: seat.crew, base: "main", branch: "print", state: "open" },
    ] };
    expect(await harness.callRpc("syncNow", {})).toMatchObject({ syncedCrew: 3 });
    const legacy = await get();
    await harness.callRpc("decide", { id: legacy.id, optionId: legacy.options[0].id, note: "Matte" });
    expect(calls("sendMessage")[0]).toMatchObject({ projectId: ctx.projectId, to: seat.address, replyTo: "legacy",
      subject: "Re: " + request.subject, body: expect.stringContaining("Option A (Tin)") });
    await harness.callRpc("decide", { id: "2", optionId: "approve", note: "Ship now" });
    responses.mergeAction = { merge: { state: "rejected" }, error: null };
    await harness.callRpc("decide", { id: "3", optionId: "reject" });
    expect(calls("mergeAction")).toEqual([
      { id: "mr-1", action: "approve", note: "Ship now" }, { id: "mr-2", action: "reject", note: "" },
    ]);
    await harness.callRpc("reverse", { id: "1", reversedToOptionId: legacy.options[1].id });
    await harness.callRpc("reverse", { id: "2", reversedToOptionId: "reject" });
    expect(calls("mergeAction")).toHaveLength(2);
    for (const call of calls("sendMessage").slice(1)) {
      expect(call).not.toHaveProperty("replyTo");
      expect(call.body).toMatch(/^\[DECISION REVERSED/);
      expect(call.to).toBe(seat.address);
    }
    expect(calls("sendMessage")).toHaveLength(3);
  });

  it("rejects false successes from Crew and retains the human action and delivery error", async () => {
    const { harness, create, get, responses, calls } = fixture(true);
    responses.sendMessage = { error: "Member moved", messages: [] };
    await create();
    const input = { id: "1", optionId: "bold", clientMutationId: "a" };
    const result = await harness.callRpc("decide", input);
    expect(result).toMatchObject({
      decision: { status: "decided", deliveryStatus: "failed", deliveryError: "Member moved" },
      delivery: { status: "failed" }, toastMessage: expect.stringContaining("Delivery failed"),
    });
    await harness.callRpc("decide", input);
    expect(calls("sendMessage")).toHaveLength(1);
    expect((await get()).events.at(-1)?.eventType).toBe("delivery_failed");
    responses.sendMessage = { error: null, messages: [{ status: "rejected", reason: "No recipient" }] };
    expect(await harness.callRpc("reverse", { id: "1", reversedToOptionId: "tin" })).toMatchObject({
      delivery: { status: "failed", detail: "No recipient" },
    });
  });

  it("falls back to the seat when the blocking form has already settled", async () => {
    const { harness, calls, get } = fixture(true);
    const waiting = harness.callAgentTool("decision_request", { ...request, mode: "blocking" }, ctx);
    await vi.waitFor(() => expect(harness.pendingInteractions).toHaveLength(1));
    const form = harness.pendingInteractions[0];
    await harness.emitThreadEvent("interaction.pending", { thread, interaction: {
      id: form.id, threadId: thread.id, turnId: null, createdAt: Date.now(), status: "pending",
      statusReason: null, resolution: null, resolvedAt: null,
      origin: { kind: "plugin", pluginId: "agent-loop", rendererId: "decision-card" },
      payload: { kind: "plugin", data: form.payload, title: form.title },
    } });
    harness.sdk.stub("threads.interactions.respond", async () => { throw new Error("Interaction already settled"); });
    expect(await harness.callRpc("decide", { id: "1", optionId: "bold", note: "Keep the cutout" })).toMatchObject({
      delivery: { status: "delivered", channel: "crew" },
    });
    expect(calls("sendMessage")).toMatchObject([{ to: seat.address, body: expect.stringContaining("Keep the cutout") }]);
    expect(JSON.parse(String(await waiting))).toMatchObject({ status: "decided", selected_option_id: "bold" });
    expect((await get()).events.filter(e => e.eventType === "decided")).toHaveLength(1);
  });

  it("invalidates the health source and publishes changed IDs for tool, pin and delivery writes", async () => {
    const engine = vi.spyOn(health, "createHealthEngine");
    onTestFinished(() => { vi.restoreAllMocks(); });
    const { harness, create } = fixture();
    const result = engine.mock.results[0];
    if (result.type !== "return") throw new Error("Health engine missing");
    const invalidate = vi.spyOn(result.value, "invalidate");
    const { decision_id: id } = await create();
    await harness.callRpc("addCommentPin", { ...pin, decisionId: id });
    await harness.callRpc("decide", { id, optionId: "tin" });
    const source = engine.mock.calls[0][0].decisions;
    expect(source.listDecisionsForHealth(ctx.projectId)).toMatchObject([{ id, status: "decided", threadId: ctx.threadId }]);
    expect(invalidate).toHaveBeenCalledTimes(4);
    expect(invalidate).toHaveBeenLastCalledWith(ctx.projectId);
    expect(harness.realtimeSignals.filter(s => s.channel === "decisions-changed")).toHaveLength(4);
    expect(harness.experimental_rpcInvalidations).toHaveLength(4);
    for (const tags of harness.experimental_rpcInvalidations)
      expect(tags).toEqual(expect.arrayContaining([TAGS.decision(id), TAGS.healthProject(ctx.projectId), TAGS.counts]));
  });
});
