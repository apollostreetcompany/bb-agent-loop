import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { rpcContract, TAGS, type DecisionDetail } from "../lib/contract";
import { createDelivery } from "../lib/delivery";
import * as health from "../lib/health/index";
import { DecisionStore, MIGRATIONS } from "../lib/store";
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
      toastMessage: `✓ Reversal queued for ${crew ? "design" : "Helen"}`,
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
    expect(await harness.callRpc("messageExpired", message)).toMatchObject({ toastMessage: "✓ Message queued for Helen" });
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
    expect(await answer).toMatchObject({ toastMessage: "✓ Sent to Helen" });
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
      decision: { status: "in_progress", commentPinCount: 2 }, toastMessage: "✓ Queued 1 comment for Helen",
    });
    expect(messages()[0]).toContain('Pin #1 (42%, 68%) [Option B]: "Frame the title"');
    expect(messages()[0]).toContain("Send a new proof");
    expect(messages()[0]).not.toMatch(/Already fixed|Remove this/);
    expect((await get()).events.map(e => e.eventType)).toContain("comment_removed");
    await harness.callRpc("updateCommentPin", { decisionId: "1", pinId: "p2", resolved: false });
    expect(await harness.callRpc("sendComments", { decisionId: "1" })).toMatchObject({
      toastMessage: "✓ Queued 2 comments for Helen",
    });
    // Resolving Pin #1 preserves Pin #2's original 1-based number in delivered feedback
    await harness.callRpc("updateCommentPin", { decisionId: "1", pinId: "p1", resolved: true });
    await harness.callRpc("sendComments", { decisionId: "1" });
    expect(messages().at(-1)).toContain('Pin #2 (42%, 68%) [Option B]: "Already fixed"');
    expect(messages().at(-1)).not.toContain("Pin #1");
    await expect(harness.callRpc("addCommentPin", { ...add, xPct: 101 })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(harness.callRpc("updateCommentPin", { decisionId: "1", pinId: "deleted", text: "x" })).rejects.toMatchObject({ code: "not_found" });
  });

  it("queues asks and redirects at the seat, including pins, without resolving an interaction", async () => {
    const { harness, create, get, calls } = fixture(true);
    await create();
    const ask = { id: "1", clientMutationId: "ask", question: "Does this scale?", commentPins: [pin] };
    expect(await harness.callRpc("ask", ask)).toMatchObject({
      decision: { status: "in_progress" }, toastMessage: "✓ Question queued for design",
    });
    await harness.callRpc("ask", ask);
    expect(await harness.callRpc("reject", { id: "1", reason: "Try type only" })).toMatchObject({
      decision: { status: "in_progress" }, toastMessage: "✓ Redirect queued for design",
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

  it("formats copy edits, structured redirects (rethink/refine + tags), and delivers sketches multimodally with fallback", async () => {
    const png1x1 = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const { harness, create, get } = fixture(false);
    await create();

    // 1. Structured reject with rethink + critique tags + copy edits + sketchDataUri and blank reason
    const rejectResult = await harness.callRpc("reject", {
      id: "1",
      reason: "",
      direction: "rethink",
      tags: ["too_wordy", "off_brand"],
      copyEdits: [
        { optionId: "tin", slotId: "cta", label: "CTA", before: "Start", after: "Open" },
        { optionId: null, slotId: "title", label: "Title", before: "Old", after: "New" },
        { optionId: null, slotId: "noop", label: "Noop", before: "Same", after: "Same" },
      ],
      sketchDataUri: png1x1,
    }) as { decision: DecisionDetail; delivery: { status: string; channel: string } };

    expect(rejectResult.delivery).toMatchObject({ status: "delivered", channel: "thread" });
    expect(rejectResult.decision.sketchUrl).toMatch(/^\/api\/v1\/plugins\/agent-loop\/http\/asset\?id=art_/);
    expect(rejectResult.decision.copyEdits).toHaveLength(2);

    const firstSend = harness.sdk.callsTo("threads.send")[0][0] as {
      input: Array<{ type: string; text?: string; path?: string }>;
    };
    expect(firstSend.input).toHaveLength(2);
    expect(firstSend.input[0].type).toBe("text");
    expect(firstSend.input[0].text).toContain("Direction: Rethink from scratch — drop this layout and propose a new approach.");
    expect(firstSend.input[0].text).toContain("Issues: Too wordy, Off-brand");
    expect(firstSend.input[0].text).toContain('Copy edit [Option A / cta]: "Start" -> "Open"');
    expect(firstSend.input[0].text).toContain('Copy edit [title]: "Old" -> "New"');
    expect(firstSend.input[0].text).not.toContain("noop");
    expect(firstSend.input[1]).toMatchObject({ type: "localImage", path: expect.stringMatching(/\.png$/) });

    // 2. Refine direction + provider rejects localImage -> falls back cleanly to text-only with URL
    let sendAttempt = 0;
    harness.sdk.stub("threads.send", async (args: { input: Array<{ type: string }> }) => {
      sendAttempt++;
      if (args.input.some(part => part.type === "localImage")) {
        throw new Error("Image input unsupported by model");
      }
      return { ok: true, delivery: "queued" };
    });

    const refineResult = await harness.callRpc("reject", {
      id: "1",
      direction: "refine",
      sketchDataUri: png1x1,
    }) as { delivery: { status: string; channel: string } };
    expect(refineResult.delivery).toMatchObject({ status: "delivered", channel: "thread" });
    expect(sendAttempt).toBe(2);
    const fallbackCall = harness.sdk.callsTo("threads.send").at(-1)![0] as {
      input: Array<{ type: string; text?: string }>;
    };
    expect(fallbackCall.input).toHaveLength(1);
    expect(fallbackCall.input[0].text).toContain("Direction: Refine — keep the current approach and address the feedback.");
    expect(fallbackCall.input[0].text).toContain(`Sketch attachment failed. Open the image here: ${rejectResult.decision.sketchUrl!}`);

    // 3. sendComments with copy edits only (no pins) delivers cleanly
    const commentsResult = await harness.callRpc("sendComments", {
      decisionId: "1",
      copyEdits: [{ optionId: "bold", slotId: "headline", label: "Headline", before: "Draft", after: "Ship" }],
    }) as { toastMessage: string };
    expect(commentsResult.toastMessage).toBe("✓ Queued 1 copy edit for Helen");
    const commentsCall = harness.sdk.callsTo("threads.send").at(-1)![0] as { input: Array<{ text: string }> };
    expect(commentsCall.input[0].text).toContain('Copy edit [Option B / headline]: "Draft" -> "Ship"');

    // 4. decide includes copy edits and serves saved sketch via /http/asset
    await harness.callRpc("decide", {
      id: "1",
      optionId: "bold",
      copyEdits: [{ optionId: "bold", slotId: "cta", label: "CTA", before: "Go", after: "Publish" }],
    });
    const decideCall = harness.sdk.callsTo("threads.send").at(-1)![0] as { input: Array<{ text: string }> };
    expect(decideCall.input[0].text).toContain('Copy edit [Option B / cta]: "Go" -> "Publish"');

    const stored = await get("1");
    const assetRes = await harness.fetchHttp("GET", stored.sketchUrl!.replace("/api/v1/plugins/agent-loop/http", ""));
    expect(assetRes.status).toBe(200);
    expect(assetRes.headers.get("content-type")).toBe("image/png");
  });

  it("includes only the sketch asset URL in Crew RPC replies without leaking local paths, and sanitizes storage errors", async () => {
    const png1x1 = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const userRoot = "/" + "Users";
    const { harness, create, calls, get, responses } = fixture(true);
    await create({ subject: `Review ~/Documents/Client's Project Finch, then update ${userRoot}/alice/.bb/plugins/private-example/assets/brief.pdf` });

    await harness.callRpc("reject", {
      id: "1",
      reason: `Compare ~/Downloads/Example.com - Project Finch.pdf, ~/Downloads/Example.com, Project Finch.pdf, file:///srv/Client's%20Project%20Finch.pdf, http://localhost:5173/@fs${userRoot}/alice/Client's%20Project%20Finch.pdf, 'file:///srv/Client's%20Finch.pdf', ~/Documents/Brief, Project Finch.pdf, ~/Documents/Clients, Q4/Brief; v1.2 {Q4}!.pdf, ~/Library/Application\\ Support/ProjectFinch/Final\\ Proof.pdf, ${userRoot}/alice/Client\\'s\\ Docs/Proposal\\ \\(v2\\)/brief.pdf, ~/Documents/Client's Project Finch, ~/Documents/Design for Project Finch, ~/Documents/Sales & Marketing, ${userRoot}/alice/.bb/plugins/private-example/assets/brief.pdf, ${userRoot}/名/企画/秘密.png, ~/Documents/O'Brien's Brief.pdf, ~/Library/Mobile Documents/com~apple~CloudDocs/Finch/brief.pdf, and proofs/private-name.png`,
      direction: "rethink",
      tags: ["ai_slop", "too_generic"],
      copyEdits: [
        { optionId: "tin", slotId: "src", label: "Source", before: `Line 1\nOpen ~/Documents/Client's Project Finch, then update the header.\nCheck ~/Downloads/Example.com - Project Finch.pdf, ~/Downloads/Example.com, Project Finch.pdf, file:///srv/Client's%20Project%20Finch.pdf, http://localhost:5173/@fs${userRoot}/alice/Client's%20Project%20Finch.pdf, 'file:///srv/Client's%20Finch.pdf', ~/Documents/Brief, Project Finch.pdf, ~/Documents/Clients, Q4/Brief; v1.2 {Q4}!.pdf, ~/Library/Application\\ Support/ProjectFinch/Final\\ Proof.pdf, ${userRoot}/alice/Client\\'s\\ Docs/Proposal\\ \\(v2\\)/brief.pdf, ~/Documents/O'Brien's Brief.pdf, ${userRoot}/alice/.bb/plugins/private-example/assets/brief.pdf, ~/Documents/Sales & Marketing, ~/Documents/Design for Project Finch/, ~/Documents/Design for Project Finch/drafts/v2, ~/Documents/Proposal for Finch.pdf, ~/Library/Mobile Documents/com~apple~CloudDocs/Finch/brief.pdf, [/srv/Projects (Draft)/draft.html], proofs/private-name.png, proofs/企画/秘密.png, '../proofs/private.pdf', or file:///srv/private/a.png\nUse Save / Cancel instead of Yes / No.`, after: "Line 1\nOpen docs" },
      ],
      commentPins: [{ xPct: 10, yPct: 20, text: `Check line 2\n/srv/Projects (Draft)/pin.png, ${userRoot}/名/企画/秘密.png, and proofs/pin-ref.png` }],
      sketchDataUri: png1x1,
    });

    const sent = calls("sendMessage")[0];
    expect(sent.subject).toBe("Review [redacted path], then update [redacted path]");
    expect(sent.subject).not.toContain("Finch");
    expect(sent.subject).not.toContain("Client's");
    expect(sent.subject).not.toContain("private-example");
    expect(sent.subject).not.toContain("/plugins/");
    expect(sent.body).toContain("Issues: AI slop, Too generic");
    expect(sent.body).toContain("Sketch: /api/v1/plugins/agent-loop/http/asset?id=art_");
    expect(sent.body).toContain("[redacted path], then update the header.");
    expect(sent.body).toContain("Use Save / Cancel instead of Yes / No.");
    expect(sent.body).not.toContain("Finch");
    expect(sent.body).not.toContain("Q4");
    expect(sent.body).not.toContain("v1.2");
    expect(sent.body).not.toContain("Application");
    expect(sent.body).not.toContain("Support");
    expect(sent.body).not.toContain("Final");
    expect(sent.body).not.toContain("Client");
    expect(sent.body).not.toContain("O'Brien");
    expect(sent.body).not.toContain("private-example");
    expect(sent.body).not.toContain("Design for");
    expect(sent.body).not.toContain("Sales & Marketing");
    expect(sent.body).not.toContain("drafts/v2");
    expect(sent.body).not.toContain("Proposal");
    expect(sent.body).not.toContain("CloudDocs");
    expect(sent.body).not.toContain("brief.pdf");
    expect(sent.body).not.toContain("Projects (Draft)");
    expect(sent.body).not.toContain("private-name.png");
    expect(sent.body).not.toContain("秘密.png");
    expect(sent.body).not.toContain("pin-ref.png");
    expect(sent.body).not.toContain("/srv/private/");
    expect(sent.body).not.toContain("pin.png");
    expect(sent.body).not.toContain("private.pdf");
    expect(sent.body).not.toContain("file://");
    expect(sent.body).not.toContain("Sketch file:");
    expect(sent.body).not.toMatch(/\/var\/|\/tmp\/|\/assets\//);
    // Local SQLite record remains intact
    expect((await get("1")).copyEdits[0].before).toContain("Projects (Draft)/draft.html");

    // Multiline copy edit & pin paths (including parenthesized and relative paths) are also redacted in Crew mergeAction notes
    const { harness: mergeHarness, responses: mergeResponses, calls: mergeCalls } = fixture(true);
    mergeResponses.listCrews = { crews: [{ projectId: ctx.projectId, name: "publishing" }] };
    mergeResponses.listMerges = { merges: [{ id: "mr-multiline", crew: seat.crew, base: "main", branch: "cover", state: "open" }] };
    await mergeHarness.callRpc("syncNow", {});
    await mergeHarness.callRpc("decide", {
      id: "1",
      optionId: "approve",
      note: "Ship after fixing\n/srv/Projects (Draft)/merge.ts and proofs/private-name.png",
      copyEdits: [{ optionId: "approve", slotId: "cta", label: "CTA", before: "Header\n/srv/private/copy.md", after: "Ship" }],
      commentPins: [{ xPct: 5, yPct: 5, text: "Pin line 1\nfile:///srv/private/pin2.png" }],
    });
    const mergeNoteSent = mergeCalls("mergeAction")[0].note;
    expect(mergeNoteSent).toContain("[redacted path]");
    expect(mergeNoteSent).not.toContain("Projects (Draft)");
    expect(mergeNoteSent).not.toContain("private-name.png");
    expect(mergeNoteSent).not.toContain("/srv/private/");
    expect(mergeNoteSent).not.toContain("file://");

    // Oversized Crew sendComments (>20,000 chars) preserves Sketch URL and distinguishes queued:truncated vs truncated
    const bigEdits = Array.from({ length: 10 }, (_, idx) => ({
      optionId: "tin",
      slotId: `slot_${idx}`,
      label: `Slot ${idx}`,
      before: "A".repeat(1200),
      after: "B".repeat(1200),
    }));
    const queuedTruncated = await harness.callRpc("sendComments", {
      decisionId: "1",
      copyEdits: bigEdits,
      sketchDataUri: png1x1,
    }) as { delivery: { status: string; detail: string }; toastMessage: string };
    expect(queuedTruncated.delivery).toMatchObject({ status: "delivered", detail: "queued:truncated" });
    expect(queuedTruncated.toastMessage).toBe("✓ Queued abbreviated feedback for design (full details saved)");
    expect((await get("1")).events.at(-1)?.summary).toBe("Queued abbreviated feedback");
    const crewTruncatedBody = calls("sendMessage").at(-1)!.body;
    expect(crewTruncatedBody.length).toBeLessThanOrEqual(20_000);
    expect(crewTruncatedBody).toContain("Truncated. Full decision, edits, and pins: bb loop show 1 --json");
    expect(crewTruncatedBody).toContain("Sketch: /api/v1/plugins/agent-loop/http/asset?id=art_");

    responses.sendMessage = { messages: [{ id: "m2", status: "delivered" }], error: null };
    const sentTruncated = await harness.callRpc("sendComments", {
      decisionId: "1",
      note: "Second pass",
      copyEdits: bigEdits,
      sketchDataUri: png1x1,
    }) as { delivery: { status: string; detail: string }; toastMessage: string };
    expect(sentTruncated.delivery).toMatchObject({ status: "delivered", detail: "truncated" });
    expect(sentTruncated.toastMessage).toBe("✓ Sent abbreviated feedback to design (full details saved)");
    expect((await get("1")).events.at(-1)?.summary).toBe("Sent abbreviated feedback");

    // Crew error containing a local filesystem path is sanitized before persisting deliveryError
    harness.sdk.stub("plugins.callRpc", async () => ({
      error: "Failed to open /srv/private/crew.sock: ENOENT",
      messages: [],
    }));
    const failed = await harness.callRpc("decide", { id: "1", optionId: "bold" }) as {
      decision: DecisionDetail;
      delivery: { status: string; detail: string };
    };
    expect(failed.delivery.status).toBe("failed");
    expect(failed.delivery.detail).toBe("Delivery failed. Check BB server logs for details.");
    expect(failed.decision.deliveryError).toBe("Delivery failed. Check BB server logs for details.");
    expect(failed.delivery.detail).not.toContain("/srv/private");

    // Safe validation errors surface cleanly without exposing internals
    await expect(harness.callRpc("reject", {
      id: "1",
      sketchDataUri: "data:image/svg+xml;base64,PHN2Zy8+",
    })).rejects.toThrow("Use a base64 PNG, JPEG, or WebP sketch.");

    // Unexpected filesystem errors never leak local paths
    const { bb: isolatedBb, harness: isolatedHarness } = createFakePluginHost({ pluginId: "agent-loop" });
    onTestFinished(() => isolatedHarness.dispose());
    const db = isolatedBb.storage.database();
    isolatedBb.storage.migrate(db, [...MIGRATIONS]);
    const isolatedStore = new DecisionStore(db);
    const created = isolatedStore.createDecision({
      projectId: "p", projectName: "Demo", agentName: "bot", sourceKind: "native_async",
      subject: "Check", header: "Pick?", visualArtifact: { kind: "markdown", markdown: "ok" },
      options: [
        { id: "a", key: "A", label: "A", summary: "A", notes: null, recommended: false, votes: 0, preview: null },
        { id: "b", key: "B", label: "B", summary: "B", notes: null, recommended: false, votes: 0, preview: null },
      ],
    });
    const ioError = Object.assign(new Error("EACCES: permission denied, open '/srv/private/assets/foo.png'"), {
      code: "EACCES", syscall: "open", path: "/srv/private/assets/foo.png",
    });
    const brokenDelivery = createDelivery(isolatedBb, isolatedStore, {
      saveSketchDataUri: async () => { throw ioError; },
    } as never);
    await expect(brokenDelivery.reject({ id: created.id, sketchDataUri: png1x1, close: false }))
      .rejects.toThrow("Could not save the sketch image. Try again.");
  });

  it("propagates truncation detail and abbreviated toast on bridged free-text answers over 4,096 chars", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "agent-loop",
      sdk: {
        threads: {
          interactions: {
            resolve: async () => ({ status: "resolved" }) as never,
          },
        },
      },
    });
    onTestFinished(() => harness.dispose());
    const db = bb.storage.database();
    bb.storage.migrate(db, [...MIGRATIONS]);
    const store = new DecisionStore(db);
    const delivery = createDelivery(bb, store);
    const created = store.createDecision({
      projectId: "p", projectName: "Demo", threadId: "thr_1", agentName: "Helen",
      sourceKind: "bb_interaction", sourceRef: "int_1",
      subject: "Long form", header: "Pick one?",
      visualArtifact: { kind: "markdown", markdown: "ok" },
      options: [
        { id: "a", key: "A", label: "Alpha", summary: "A", notes: null, recommended: false, votes: 0, preview: null },
        { id: "b", key: "B", label: "Beta", summary: "B", notes: null, recommended: false, votes: 0, preview: null },
      ],
      interaction: { kind: "user_question", questionId: "q1", allowFreeText: true },
    });
    const res = await delivery.decide({
      id: created.id,
      optionId: "a",
      note: "X".repeat(3800),
      copyEdits: [{ optionId: "a", slotId: "hero", label: "Hero", before: "Old".repeat(200), after: "New".repeat(200) }],
    });
    expect(res.delivery).toEqual({ status: "delivered", channel: "interaction", detail: "truncated" });
    expect(res.toastMessage).toBe("✓ Sent abbreviated feedback to Helen (full details saved)");
  });

  it("reports Approval recorded. Feedback delivery failed. when bridged approval succeeds but follow-up message fails", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "agent-loop",
      sdk: {
        threads: {
          interactions: {
            resolve: async () => ({ status: "resolved" }) as never,
          },
          send: async () => { throw new Error("Thread offline"); },
        },
      },
    });
    onTestFinished(() => harness.dispose());
    const db = bb.storage.database();
    bb.storage.migrate(db, [...MIGRATIONS]);
    const store = new DecisionStore(db);
    const delivery = createDelivery(bb, store);
    const created = store.createDecision({
      projectId: "p", projectName: "Demo", threadId: "thr_1", agentName: "Helen",
      sourceKind: "bb_interaction", sourceRef: "int_app",
      subject: "Run build", header: "Allow command?",
      visualArtifact: { kind: "markdown", markdown: "ok" },
      options: [
        { id: "allow_once", key: "A", label: "Allow once", summary: "Run once", notes: null, recommended: true, votes: 0, preview: null },
        { id: "deny", key: "B", label: "Deny", summary: "Block", notes: null, recommended: false, votes: 0, preview: null },
      ],
      interaction: { kind: "approval" },
    });
    const res = await delivery.decide({ id: created.id, optionId: "allow_once", note: "Keep logs clean" });
    expect(res.decision.status).toBe("decided");
    expect(res.delivery).toEqual({
      status: "failed",
      channel: "interaction",
      detail: "Approval recorded. Feedback delivery failed.",
    });
    expect(res.decision.deliveryError).toBe("Approval recorded. Feedback delivery failed.");
    expect(res.toastMessage).toBe("Approval recorded. Feedback delivery failed.");

    const denied = store.createDecision({
      projectId: "p", projectName: "Demo", threadId: "thr_1", agentName: "Helen",
      sourceKind: "bb_interaction", sourceRef: "int_deny",
      subject: "Run build", header: "Allow command?",
      visualArtifact: { kind: "markdown", markdown: "ok" },
      options: [
        { id: "allow_once", key: "A", label: "Allow once", summary: "Run once", notes: null, recommended: true, votes: 0, preview: null },
        { id: "deny", key: "B", label: "Deny", summary: "Block", notes: null, recommended: false, votes: 0, preview: null },
      ],
      interaction: { kind: "approval" },
    });
    const denyRes = await delivery.decide({ id: denied.id, optionId: "deny", note: "Skip destructive step" });
    expect(denyRes.delivery).toEqual({
      status: "failed",
      channel: "interaction",
      detail: "Denial recorded. Feedback delivery failed.",
    });
    expect(denyRes.toastMessage).toBe("Denial recorded. Feedback delivery failed.");
  });

  it("reports pending when bridged approval, denial, or answer is still resolving and follow-up feedback delivery fails", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "agent-loop",
      sdk: {
        threads: {
          interactions: {
            resolve: async () => ({ status: "resolving" }) as never,
          },
          send: async () => { throw new Error("Thread offline"); },
        },
      },
    });
    onTestFinished(() => harness.dispose());
    const db = bb.storage.database();
    bb.storage.migrate(db, [...MIGRATIONS]);
    const store = new DecisionStore(db);
    const delivery = createDelivery(bb, store);

    const approval = store.createDecision({
      projectId: "p", projectName: "Demo", threadId: "thr_1", agentName: "Helen",
      sourceKind: "bb_interaction", sourceRef: "int_app_pending",
      subject: "Run build", header: "Allow command?",
      visualArtifact: { kind: "markdown", markdown: "ok" },
      options: [
        { id: "allow_once", key: "A", label: "Allow once", summary: "Run once", notes: null, recommended: true, votes: 0, preview: null },
        { id: "deny", key: "B", label: "Deny", summary: "Block", notes: null, recommended: false, votes: 0, preview: null },
      ],
      interaction: { kind: "approval" },
    });
    const appRes = await delivery.decide({ id: approval.id, optionId: "allow_once", note: "Keep logs clean" });
    expect(appRes.delivery).toEqual({
      status: "failed",
      channel: "interaction",
      detail: "Approval pending. Feedback delivery failed.",
    });
    expect(appRes.toastMessage).toBe("Approval pending. Feedback delivery failed.");

    const denial = store.createDecision({
      projectId: "p", projectName: "Demo", threadId: "thr_1", agentName: "Helen",
      sourceKind: "bb_interaction", sourceRef: "int_deny_pending",
      subject: "Run build", header: "Allow command?",
      visualArtifact: { kind: "markdown", markdown: "ok" },
      options: [
        { id: "allow_once", key: "A", label: "Allow once", summary: "Run once", notes: null, recommended: true, votes: 0, preview: null },
        { id: "deny", key: "B", label: "Deny", summary: "Block", notes: null, recommended: false, votes: 0, preview: null },
      ],
      interaction: { kind: "approval" },
    });
    const denyPendingRes = await delivery.decide({ id: denial.id, optionId: "deny", note: "Wait for review" });
    expect(denyPendingRes.delivery).toEqual({
      status: "failed",
      channel: "interaction",
      detail: "Denial pending. Feedback delivery failed.",
    });
    expect(denyPendingRes.toastMessage).toBe("Denial pending. Feedback delivery failed.");

    const question = store.createDecision({
      projectId: "p", projectName: "Demo", threadId: "thr_1", agentName: "Helen",
      sourceKind: "bb_interaction", sourceRef: "int_q_pending",
      subject: "Choose mode", header: "Pick one?",
      visualArtifact: { kind: "markdown", markdown: "ok" },
      options: [
        { id: "fast", key: "A", label: "Fast", summary: "Fast mode", notes: null, recommended: true, votes: 0, preview: null },
        { id: "safe", key: "B", label: "Safe", summary: "Safe mode", notes: null, recommended: false, votes: 0, preview: null },
      ],
      interaction: { kind: "user_question", questionId: "q1", allowFreeText: false },
    });
    const qRes = await delivery.decide({ id: question.id, optionId: "fast", note: "Extra detail" });
    expect(qRes.delivery).toEqual({
      status: "failed",
      channel: "interaction",
      detail: "Answer pending. Feedback delivery failed.",
    });
    expect(qRes.toastMessage).toBe("Answer pending. Feedback delivery failed.");
  });

  it("preserves queued and queued:truncated follow-up delivery receipts on bridged approvals", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "agent-loop",
      sdk: {
        threads: {
          interactions: {
            resolve: async () => ({ status: "resolved" }) as never,
          },
          send: async () => ({ ok: true, delivery: "queued" }),
        },
        plugins: {
          callRpc: async () => ({ messages: [{ id: "m1", status: "queued" }], error: null }),
        },
      },
    });
    onTestFinished(() => harness.dispose());
    const db = bb.storage.database();
    bb.storage.migrate(db, [...MIGRATIONS]);
    const store = new DecisionStore(db);
    const delivery = createDelivery(bb, store);

    const threadApproval = store.createDecision({
      projectId: "p", projectName: "Demo", threadId: "thr_1", agentName: "Helen",
      sourceKind: "bb_interaction", sourceRef: "int_app_queued",
      subject: "Run build", header: "Allow command?",
      visualArtifact: { kind: "markdown", markdown: "ok" },
      options: [
        { id: "allow_once", key: "A", label: "Allow once", summary: "Run once", notes: null, recommended: true, votes: 0, preview: null },
        { id: "deny", key: "B", label: "Deny", summary: "Block", notes: null, recommended: false, votes: 0, preview: null },
      ],
      interaction: { kind: "approval" },
    });
    const queuedRes = await delivery.decide({ id: threadApproval.id, optionId: "allow_once", note: "Watch stderr" });
    expect(queuedRes.delivery).toEqual({ status: "delivered", channel: "interaction", detail: "queued" });
    expect(queuedRes.toastMessage).toBe("✓ Queued for Helen");
    expect(queuedRes.decision.events.at(-1)?.summary).toBe("Queued");

    const crewApproval = store.createDecision({
      projectId: "p", projectName: "Demo", threadId: "thr_2", memberAddress: seat.address, agentName: "design",
      sourceKind: "bb_interaction", sourceRef: "int_app_qtrunc",
      subject: "Run build", header: "Allow command?",
      visualArtifact: { kind: "markdown", markdown: "ok" },
      options: [
        { id: "allow_once", key: "A", label: "Allow once", summary: "Run once", notes: null, recommended: true, votes: 0, preview: null },
        { id: "deny", key: "B", label: "Deny", summary: "Block", notes: null, recommended: false, votes: 0, preview: null },
      ],
      interaction: { kind: "approval" },
    });
    const bigEdits = Array.from({ length: 10 }, (_, idx) => ({
      optionId: "allow_once",
      slotId: `slot_${idx}`,
      label: `Slot ${idx}`,
      before: "A".repeat(1200),
      after: "B".repeat(1200),
    }));
    const qTruncRes = await delivery.decide({ id: crewApproval.id, optionId: "allow_once", copyEdits: bigEdits });
    expect(qTruncRes.delivery).toEqual({ status: "delivered", channel: "interaction", detail: "queued:truncated" });
    expect(qTruncRes.toastMessage).toBe("✓ Queued abbreviated feedback for design (full details saved)");
    expect(qTruncRes.decision.events.at(-1)?.summary).toBe("Queued abbreviated feedback");
  });
});
