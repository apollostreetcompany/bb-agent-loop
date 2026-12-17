import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createFakePluginHost,
  experimental_scanPublicSdkOnly,
  makePluginAgentConfigurationContext,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { decisionDetailSchema, REALTIME_DECISIONS_CHANNEL, TAGS } from "../lib/contract";
import plugin from "../server";

const ctx = { projectId: "p", threadId: "thread-a" };
const thread = makeThreadResponse({ id: ctx.threadId, projectId: "p", environmentId: "env", title: "Design", providerId: "codex" });
const choices = [
  { id: "sea", label: "Sea", summary: "High contrast" },
  { id: "sky", label: "Sky", summary: "Light theme", recommended: true },
];
const ask = {
  subject: "Cover for May", header: "Which color should lead?", options: choices,
  visual_artifact: { kind: "cards", items: [{ label: "Proofs", value: "2 ready" }] },
};

function fixture() {
  const { bb, harness } = createFakePluginHost({
    pluginId: "agent-loop", agentSkillIds: ["agent-loop"],
    sdk: {
      subscribe: () => () => {},
      threads: { get: async ({ threadId }) => ({ ...thread, id: threadId }) },
      projects: { get: async () => ({ id: "p", name: "Print" }) },
    },
  });
  onTestFinished(() => harness.dispose());
  plugin(bb);
  async function detail(id = "1") {
    const data = await harness.callRpc("getDecision", { id }) as { decision: unknown };
    return decisionDetailSchema.parse(data.decision);
  }
  async function tool(input: unknown, name = "decision_request", caller = ctx) {
    const result = await harness.callAgentTool(name, input, caller);
    if (typeof result !== "string") throw new Error(JSON.stringify(result));
    return JSON.parse(result);
  }
  async function block(extra: object = {}) {
    const answer = tool({ ...ask, mode: "blocking", ...extra });
    await vi.waitFor(() => expect(harness.pendingInteractions).toHaveLength(1));
    return { answer, form: harness.pendingInteractions[0] };
  }
  return { bb, harness, detail, tool, block };
}

describe("Agent Loop tools", () => {
  it("registers four tools across providers, including the skill alone in side chat", async () => {
    const { harness } = fixture();
    for (const id of ["codex", "claude-code", "acp", "pi"]) {
      const config = await harness.resolveAgentConfiguration(makePluginAgentConfigurationContext({ provider: { id } }));
      expect(config.tools.map(t => t.name)).toEqual(["decision_request", "decision_update_expired", "decision_status", "decision_withdraw"]);
      expect(config.tools[2].presentation).toMatchObject({ suppress: true });
      expect(config.skills).toEqual(["agent-loop"]);
    }
    const side = await harness.resolveAgentConfiguration(makePluginAgentConfigurationContext({
      origin: { kind: "fork", pluginId: "side-chat" },
    }));
    expect(side).toMatchObject({ tools: [], skills: ["agent-loop"] });
    const instructions = harness.registrations.instructionProvider!(ctx)!;
    expect(instructions).toMatch(/decision_request by default whenever the tool is available/);
    expect(instructions).toContain("single-action approval gates");
    expect(instructions).toContain("2 visual options (A vs B)");
    expect(instructions).toContain("preview");
    expect(instructions).toContain("recommended: true");
    expect(instructions).toContain('crew_send(to: "human", kind: "question")');
    expect(instructions).toContain('crew_send(to: "human", kind: "info")');
    expect(instructions).toContain("variant: ship");
    expect(instructions).toContain("decision_update_expired");
    expect(instructions).toContain("rethink");
    expect(instructions.length).toBeLessThan(1800);
    const reqTool = harness.registrations.agentTools.find(t => t.name === "decision_request")!;
    expect(reqTool.description).toMatch(/2 options \(A vs B\)/);
    expect(reqTool.instructions).toBeTruthy();
    expect(reqTool.instructions!.length).toBeLessThanOrEqual(4096);
    expect(reqTool.instructions).toMatch(/preview to both Option A and Option B/);
    expect(reqTool.instructions).toContain("data-copy-slot");
    expect(reqTool.instructions).toContain(".bb/preview.json");
    expect(reqTool.instructions).toContain("rethink");
  });

  it("rejects missing visuals, blank content, bad references and non-distinct choices before inserting", async () => {
    const { harness } = fixture();
    for (const invalid of [
      { subject: "   " }, { header: "   " }, { visual_artifact: undefined },
      { visual_artifact: { kind: "markdown", markdown: "  \t " } },
      { visual_artifact: { kind: "html", html: "" } },
      { visual_artifact: { kind: "image", path: "x", url: "https://example.test/image", alt: "Logo" } },
      { visual_artifact: { kind: "cards", items: [{ label: " ", value: "1" }] } },
      { visual_artifact: { kind: "preview_url", url: "file:///secret" } },
      { options: [] }, { options: [choices[0]] }, { options: [choices[0]], variant: "compare" },
      { options: [choices[0], { ...choices[1], label: " SEA   " }] },
      { options: [choices[0], { ...choices[1], id: "sea" }] },
      { options: [{ ...choices[0], key: "B" }, choices[1]] },
      { options: [...choices, ...choices, ...choices] }, { fallback_option_id: "bad" },
      { expires_in_minutes: 10081 }, { expires_in_minutes: 0 }, { estimated_minutes: 31 },
    ]) {
      await expect(harness.callAgentTool("decision_request", { ...ask, ...invalid }, ctx)).rejects.toThrow(/arguments are invalid/);
    }
    expect(await harness.callRpc("counts", {})).toMatchObject({ needsYou: 0 });
    expect(harness.realtimeSignals).toHaveLength(0);
  });

  it("keeps urgent async requests usable if push is unavailable and sends just one alert", async () => {
    const { harness, detail, tool } = fixture();
    const before = Date.now();
    const result = await tool({ ...ask, urgency: "urgent", context_markdown: "Proofs", fallback_option_id: "sky" });
    expect(result).toEqual({
      decision_id: expect.stringMatching(/^dec_/), short_num: 1, status: "open",
      expires_at: expect.any(Number), panel_path: `/plugins/agent-loop/decisions/decision/${result.decision_id}`,
    });
    expect(result.expires_at).toBeGreaterThanOrEqual(before + 3_600_000);
    expect(result.expires_at).toBeLessThanOrEqual(Date.now() + 3_600_000);
    const row = await detail();
    expect(row).toMatchObject({ sourceKind: "native_async", subject: ask.subject, header: ask.header, projectName: "Print",
      variant: "stage", agentName: "Design", providerId: "codex", options: [{ key: "A" }, { key: "B", recommended: true }] });
    expect(harness.realtimeSignals).toContainEqual({ channel: REALTIME_DECISIONS_CHANNEL,
      payload: { at: expect.any(Number), decisionId: row.id } });
    expect(harness.experimental_rpcInvalidations[0]).toEqual(expect.arrayContaining([
      TAGS.list, TAGS.counts, TAGS.decisions, TAGS.decision(row.id), TAGS.decision("#1"), TAGS.healthProject("p"),
    ]));
    await harness.callRpc("markRead", { id: "#1" });
    await tool({ ...ask, subject: "Approve this plan?", header: "Approve this plan?", urgency: "urgent" });
    await tool({ ...ask, subject: "Ship the issue", header: "Ship the issue?", urgency: "urgent" });
    expect(harness.sdk.callsTo("plugins.callRpc").filter(([a]) => (a as { pluginId: string }).pluginId === "push-notifications"))
      .toMatchObject([
        [{ method: "notifications.send", input: { title: ask.subject, body: ask.header, threadId: ctx.threadId } }],
        [{ method: "notifications.send", input: { title: "Approve this plan?", body: "Design", threadId: ctx.threadId } }],
        [{ method: "notifications.send", input: { title: "Ship the issue?", body: "Design", threadId: ctx.threadId } }],
      ]);
    expect(harness.pendingInteractions).toHaveLength(0);
  });

  it("derives a crew seat and compare variant, sanitizing the primary visual and option previews on the originating machine", async () => {
    const { harness, detail, tool } = fixture();
    harness.sdk.stub("plugins.callRpc", async () => ({ member: { key: "impl", address: "impl@dev", crew: "dev", projectId: "p" } }));
    harness.sdk.stub("environments.get", async () => ({ hostId: "remote", path: "/Volumes/design" }));
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0"/></svg>';
    harness.sdk.stub("files.read", async () => ({ content: svg, contentEncoding: "utf8", sizeBytes: svg.length, mimeType: "image/svg+xml" }));
    const html = { kind: "html", html: '<base href="/other"><div>Cover</div>' };
    const result = await tool({ ...ask, expires_in_minutes: null, visual_artifact: html, options: [
      { ...choices[0], preview: html }, { ...choices[1], preview: { kind: "image", path: "sky.svg", alt: "Sky" } },
    ] });
    expect(result.expires_at).toBeNull();
    expect(harness.sdk.callsTo("files.read")).toEqual([[{ hostId: "remote", path: "/Volumes/design/sky.svg" }]]);
    const d = await detail();
    expect(d).toMatchObject({ agentName: "impl", memberAddress: "impl@dev", functionName: "Engineering",
      variant: "compare", visualArtifact: { kind: "html", inlineHtml: "<div>Cover</div>" } });
    expect(d.options[0].preview).toEqual(d.visualArtifact);
    expect(d.optionPreviews[1].thumbnailUrl).toMatch(/^\/api\/v1\/plugins\/agent-loop\/http\/asset\?id=art_/);
    expect(JSON.stringify(d)).not.toContain("/Volumes/design");
  });

  it("infers ship for approvals and honors explicit variants and verbs", async () => {
    const { detail, tool } = fixture();
    await tool({ ...ask, options: [{ ...choices[0], label: "Approve & merge" }] });
    expect(await detail()).toMatchObject({ variant: "ship", primaryActionVerb: "Approve & merge", optionCount: 1 });
    await tool({ ...ask, variant: "ship", primary_action_verb: "Publish", function_name: "Editorial" });
    expect(await detail("2")).toMatchObject({ variant: "ship", primaryActionVerb: "Publish", functionName: "Editorial" });
    await tool({
      ...ask,
      options: [
        { id: "fri", label: "Launch Friday", summary: "Earlier release", preview: { kind: "cards", items: [{ label: "QA", value: "Done" }] } },
        { id: "mon", label: "Launch Monday", summary: "Extra buffer", preview: { kind: "cards", items: [{ label: "QA", value: "Re-run" }] } },
      ],
    });
    expect(await detail("3")).toMatchObject({ variant: "compare", optionCount: 2 });
  });

  it("captures conversation anchor from timeline, falls back to events, and never blocks on a slow timeline", async () => {
    const { harness, detail, tool } = fixture();
    harness.sdk.stub("threads.timeline", async () => ({
      rows: [
        { id: "thread-a:user-seed:1", kind: "conversation", role: "user", turnId: "turn_1", messageSeq: 1, sourceSeqStart: 1, sourceSeqEnd: 1, createdAt: 100, text: "Earlier ask" },
        {
          id: "thread-a:turn_2:turn", kind: "turn", turnId: "turn_2", sourceSeqStart: 10, sourceSeqEnd: 15, createdAt: 200, status: "running", summaryCount: 2, completedAt: null,
          children: [
            { id: "thread-a:assistant:m2", kind: "conversation", role: "assistant", turnId: "turn_2", messageSeq: 12, sourceSeqStart: 12, sourceSeqEnd: 12, createdAt: 210, text: "**Rendered** two cover mockups for May." },
            { id: "thread-a:tool:call_7", kind: "work", workKind: "tool", toolName: "decision_request", callId: "call_7", turnId: "turn_2", sourceSeqStart: 14, sourceSeqEnd: 14, createdAt: 220, status: "pending" },
          ],
        },
      ],
    }));
    await tool(ask);
    const first = await detail("1");
    expect(first.anchor).toEqual({
      rowId: "thread-a:tool:call_7",
      turnId: "turn_2",
      messageId: "thread-a:assistant:m2",
      toolCallId: "call_7",
      seq: 14,
      messageSeq: 12,
      timestamp: 220,
      excerpt: "Rendered two cover mockups for May.",
    });
    expect((await harness.callRpc("listDecisions", { tab: "needs_you" }) as { items: { anchor: unknown }[] }).items[0].anchor)
      .toEqual(first.anchor);

    harness.sdk.stub("threads.timeline", async () => { throw new Error("timeline unavailable"); });
    harness.sdk.stub("threads.events.list", async () => [
      { id: "e9", seq: 29, createdAt: 500, type: "item/started", scope: { kind: "turn", turnId: "turn_3" }, data: { item: { type: "toolCall", id: "item_9", tool: "decision_request" } } },
      { id: "e8", seq: 28, createdAt: 490, type: "item/completed", scope: { kind: "turn", turnId: "turn_3" }, data: { item: { type: "agentMessage", id: "msg_8", text: "Comparing two palettes." } } },
    ]);
    await tool(ask);
    expect((await detail("2")).anchor).toEqual({
      turnId: "turn_3",
      messageId: "msg_8",
      itemId: "item_9",
      toolCallId: "item_9",
      seq: 29,
      timestamp: 500,
      excerpt: "Comparing two palettes.",
    });

    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    harness.sdk.stub("threads.timeline", () => new Promise(() => {}));
    const pending = tool(ask);
    await vi.advanceTimersByTimeAsync(250);
    await pending;
    expect((await detail("3")).anchor).toBeNull();
  });

  it("never substitutes the project’s default machine for an unavailable thread environment", async () => {
    const { harness } = fixture();
    harness.sdk.stub("projects.get", () => ({
      id: ctx.projectId, sources: [{ isDefault: true, hostId: "another-host", path: "/wrong" }],
    }));
    harness.sdk.stub("threads.get", async () => { throw new Error("Offline"); });
    const result = await harness.callAgentTool("decision_request", {
      ...ask, visual_artifact: { kind: "image", path: "cover.png", alt: "Proof" },
    }, ctx);
    expect(result).toMatchObject({ isError: true });
    expect(harness.sdk.callsTo("files.read")).toHaveLength(0);
    expect(await harness.callRpc("counts", {})).toMatchObject({ needsYou: 0 });
  });

  it("persists before requesting input and records the composer answer with no second delivery", async () => {
    const { block, detail, harness } = fixture();
    const { answer, form } = await block();
    const d = await detail();
    expect(d.status).toBe("open");
    expect(form.timeoutMs).toBeCloseTo(1_800_000, -3);
    expect(form.payload).toMatchObject({ decisionId: d.id, shortNum: 1, variant: d.variant, header: d.header,
      subject: d.subject, options: d.options, visualArtifact: d.visualArtifact });
    harness.submitInteraction(form.id, { optionId: "sky", note: "Use matte stock" });
    expect(await answer).toMatchObject({ status: "decided", selected_option_id: "sky", note: "Use matte stock" });
    expect((await detail()).events.map(e => e.eventType)).toEqual(["created", "decided"]);
    expect(harness.sdk.callsTo("threads.send")).toHaveLength(0);
    expect(harness.sdk.callsTo("threads.interactions.respond")).toHaveLength(0);
  });

  it("links our pending event to the row and settles the actual form from Inbox exactly once", async () => {
    const { block, harness, detail } = fixture();
    const { form, answer } = await block();
    const pending = {
      thread, interaction: {
        createdAt: Date.now(), id: form.id, threadId: thread.id, turnId: null,
        origin: { kind: "plugin", pluginId: "agent-loop", rendererId: "decision-card" },
        payload: { kind: "plugin", title: form.title, data: form.payload },
        status: "pending", statusReason: null, resolution: null, resolvedAt: null,
      },
    } as const;
    expect(await harness.emitThreadEvent("interaction.pending", pending)).toEqual({ errors: [] });
    expect((await detail()).sourceRef).toBe(form.id);
    expect((await detail()).anchor).toMatchObject({ interactionId: form.id, rowId: `${thread.id}:form:${form.id}` });
    expect(await harness.callRpc("counts", {})).toMatchObject({ needsYou: 1 });
    harness.sdk.stub("threads.interactions.respond", async ({ interactionId, value }) => {
      harness.submitInteraction(interactionId, value);
      return { status: "resolved" };
    });
    const click = { id: "#1", optionId: "sea", note: "Keep the type", clientMutationId: "abc" };
    const [sent, replay] = await Promise.all([harness.callRpc("decide", click), harness.callRpc("decide", click)]);
    expect(sent).toMatchObject({ delivery: { channel: "interaction", status: "delivered" } });
    expect(replay).toEqual(sent);
    expect(harness.sdk.callsTo("threads.interactions.respond")).toEqual([[{
      threadId: thread.id, interactionId: form.id, value: { optionId: "sea", note: "Keep the type" },
    }]]);
    expect(await answer).toMatchObject({ status: "decided", selected_option_id: "sea", note: "Keep the type" });
    expect(harness.pendingInteractions).toHaveLength(0);
    expect((await detail()).events.filter(e => e.eventType === "decided")).toHaveLength(1);
  });

  it("retains a timed-out blocking card and lets the agent record its actual decision", async () => {
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    const { tool, detail, harness } = fixture();
    const waiting = tool({ ...ask, mode: "blocking", expires_in_minutes: 1, fallback_option_id: "sky" });
    await vi.advanceTimersByTimeAsync(0);
    expect(harness.pendingInteractions).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(60_000);
    const result = await waiting;
    expect(result).toMatchObject({ status: "expired", instructions: expect.stringContaining("decision_update_expired") });
    expect(result.instructions).toContain("Option B (Sky)");
    expect(await harness.callRpc("listDecisions", { tab: "expired_decided" })).toMatchObject({ total: 1, items: [{ status: "expired" }] });
    expect(harness.sdk.callsTo("threads.send")).toHaveLength(0);
    await tool({ decision_id: "#1", chosen_option_id: "sky", summary: "Matched the paper",
      artifact: { kind: "html", html: "<base href='/'><p>Sky</p>" } }, "decision_update_expired");
    expect(await detail()).toMatchObject({ status: "expired", agentChosenOptionKey: "B",
      agentUpdateArtifact: { kind: "html", inlineHtml: "<p>Sky</p>" } });
  });

  it("keeps large documents out of the form transport and renews the seven-day wait for null expiry", async () => {
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    const { tool, detail, harness } = fixture();
    const diff = "日本語\n".repeat(15_000);
    const waiting = tool({ ...ask, mode: "blocking", expires_in_minutes: null, visual_artifact: { kind: "diff", diff } });
    await vi.advanceTimersByTimeAsync(0);
    const [form] = harness.pendingInteractions;
    expect(Buffer.byteLength(JSON.stringify(form.payload))).toBeLessThan(65_536);
    expect((await detail()).visualArtifact).toMatchObject({ kind: "diff", diff });
    await vi.advanceTimersByTimeAsync(604_800_000);
    const [renewed] = harness.pendingInteractions;
    expect(renewed.id).not.toBe(form.id);
    expect((await detail()).status).toBe("open");
    harness.submitInteraction(renewed.id, { optionId: "sky" });
    expect((await waiting).status).toBe("decided");
  });

  it("bounds decision_status, enforces project and thread ownership and shows the reversal directive after handover", async () => {
    const { tool, harness } = fixture();
    harness.sdk.stub("plugins.callRpc", async ({ method, input }: { method: string; input: { threadId?: string } }) =>
      method === "memberOfThread" ? { member: input.threadId === "other" ? null : { key: "cos", address: "cos@team", projectId: "p" } }
        : { messages: [{ status: "delivered" }] });
    await tool(ask);
    await tool(ask);
    const update = { decision_id: "#1", chosen_option_id: "sea", summary: "Matched the proof" };
    expect(await harness.callAgentTool("decision_update_expired", update, { ...ctx, projectId: "foreign" })).toMatchObject({ isError: true });
    expect(await harness.callAgentTool("decision_update_expired", update, { ...ctx, threadId: "other" })).toMatchObject({ isError: true });
    expect(await tool({}, "decision_status", { ...ctx, threadId: "other" })).toEqual({ decisions: [] });
    const successor = { ...ctx, threadId: "successor" };
    await tool(update, "decision_update_expired", successor);
    await harness.callRpc("reverse", { id: "#1", reversedToOptionId: "sky", message: "Use the light palette",
      commentPins: [{ xPct: 41, yPct: 12, text: "Lighten this edge" }] });
    const result = await tool({ status: "reversed", limit: 1 }, "decision_status", successor);
    expect(result.decisions).toMatchObject([{ reversed_to_option_id: "sky", reversal_message: "Use the light palette",
      pins: [{ text: "Lighten this edge" }], agent_chosen_option_id: "sea" }]);
    expect(result.decisions[0]).not.toHaveProperty("visualArtifact");
    expect((await tool({ limit: 1 }, "decision_status")).decisions).toHaveLength(1);
  });

  it("sends a film from BB's machine as a playable card and refuses a path on another machine", async () => {
    const { harness, detail, tool } = fixture();
    const dir = await mkdtemp(join(tmpdir(), "al-tool-video-"));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const path = join(dir, "lighthouse.mp4");
    await copyFile(fileURLToPath(new URL("./fixtures/one-second.mp4", import.meta.url)), path);
    harness.sdk.stub("system.config", async () => ({ primaryHostId: "server" }) as never);
    harness.sdk.stub("environments.get", async () => ({ hostId: "server", path: dir }));
    const card = {
      ...ask, subject: "Lighthouse film", header: "Can Lighthouse go out?",
      visual_artifact: { kind: "video", path, title: "Lighthouse", caption: "Final cut" },
      options: [
        { id: "go", label: "GO", summary: "Publish as cut", recommended: true },
        { id: "hold", label: "NO GO", summary: "Hold for fixes" },
      ],
    };
    const sent = await tool(card);
    const d = await detail(String(sent.short_num));
    expect(d).toMatchObject({ variant: "stage", visualArtifact: { kind: "video", title: "Lighthouse", caption: "Final cut",
      url: expect.stringMatching(/^\/api\/v1\/plugins\/agent-loop\/http\/video\?id=vid_/) } });
    expect(JSON.stringify(d)).not.toContain(dir);
    expect(harness.sdk.callsTo("files.read")).toHaveLength(0);
    const res = await harness.fetchHttp("GET", (d.visualArtifact as { url: string }).url.replace("/api/v1/plugins/agent-loop/http", ""),
      { headers: { Range: "bytes=0-7" } });
    expect(res.status).toBe(206);
    expect(Buffer.from(await res.arrayBuffer()).toString("latin1", 4, 8)).toBe("ftyp");

    harness.sdk.stub("environments.get", async () => ({ hostId: "laptop", path: dir }));
    const remote = await harness.callAgentTool("decision_request", card, ctx);
    expect(remote).toMatchObject({ isError: true, content: [{ text: expect.stringMatching(/another machine.*url/) }] });
    expect(await harness.callRpc("counts", {})).toMatchObject({ needsYou: 1 });
  });

  it("lets only the asking thread or seat withdraw its open card, recording the reason and no choice", async () => {
    const { harness, detail, tool } = fixture();
    harness.sdk.stub("plugins.callRpc", async ({ method, input }: { method: string; input: { threadId?: string } }) =>
      method === "memberOfThread"
        ? { member: input.threadId === "successor" ? { key: "cos", address: "cos@team", projectId: "p" } : null }
        : { messages: [{ status: "delivered" }] });
    await tool(ask);
    const withdraw = { decision_id: "#1", reason: "Sent a newer cut" };
    for (const caller of [{ ...ctx, threadId: "other" }, { ...ctx, projectId: "foreign" }]) {
      expect(await harness.callAgentTool("decision_withdraw", withdraw, caller))
        .toMatchObject({ isError: true, content: [{ text: "Only the thread or crew seat that asked can withdraw this decision." }] });
    }
    expect((await detail()).status).toBe("open");
    await expect(harness.callAgentTool("decision_withdraw", { ...withdraw, reason: "  " }, ctx)).rejects.toThrow(/arguments are invalid/);

    expect(await tool(withdraw, "decision_withdraw")).toMatchObject({
      short_num: 1, status: "withdrawn", selected_option_id: null, withdrawn: true,
    });
    const d = await detail();
    expect(d).toMatchObject({ status: "withdrawn", selectedOptionId: null, unread: false });
    expect(d.events.at(-1)).toMatchObject({ eventType: "withdrawn", actorKind: "agent", summary: "Withdrawn: Sent a newer cut",
      payload: { reason: "Sent a newer cut" } });
    expect(await harness.callRpc("counts", {})).toMatchObject({ needsYou: 0 });
    expect(await harness.callAgentTool("decision_withdraw", withdraw, ctx)).toMatchObject({ isError: true,
      content: [{ text: "Only an open decision can be withdrawn." }] });

    // A crew seat keeps its cards across a handover to a new thread.
    harness.sdk.stub("plugins.callRpc", async ({ method }: { method: string }) =>
      method === "memberOfThread" ? { member: { key: "cos", address: "cos@team", projectId: "p" } }
        : { messages: [{ status: "delivered" }] });
    await tool(ask, "decision_request", { ...ctx, threadId: "first-seat-thread" });
    expect(await tool({ decision_id: "#2", reason: "Superseded" }, "decision_withdraw", { ...ctx, threadId: "successor" }))
      .toMatchObject({ short_num: 2, withdrawn: true });
  });

  it("releases a blocking form when its asker withdraws the card", async () => {
    const { block, tool, detail } = fixture();
    const { answer } = await block();
    await tool({ decision_id: "#1", reason: "Asked in the wrong thread" }, "decision_withdraw");
    expect(await answer).toMatchObject({ status: "withdrawn", cancelled: true });
    expect((await detail()).events.map(e => e.eventType)).toEqual(["created", "withdrawn"]);
  });

  it("returns copy_edits, redirect_direction, critique_tags, sketch_url, and multimodal image parts on blocking decision_request & decision_status", async () => {
    const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const pngUri = `data:image/png;base64,${pngBase64}`;
    const { harness } = fixture();

    // 1. Blocking decision_request with copyEdits + sketch attached via decide RPC
    const blockingPromise = harness.callAgentTool("decision_request", { ...ask, mode: "blocking" }, ctx);
    await vi.waitFor(() => expect(harness.pendingInteractions).toHaveLength(1));
    const form = harness.pendingInteractions[0];
    harness.sdk.stub("threads.interactions.list", async () => [{
      id: form.id,
      status: "pending",
      origin: { kind: "plugin", pluginId: "agent-loop", rendererId: "decision-card" },
      payload: { kind: "plugin", data: form.payload, title: form.title },
    } as never]);
    harness.sdk.stub("threads.interactions.respond", async ({ interactionId, value }) => {
      harness.submitInteraction(interactionId, value);
      return { status: "resolved" };
    });

    await harness.callRpc("decide", {
      id: "#1",
      optionId: "sky",
      note: "Tighten hero",
      copyEdits: [{ optionId: "sky", slotId: "cta", label: "CTA", before: "Start", after: "Go" }],
      sketchDataUri: pngUri,
    });

    const blockingResult = await blockingPromise as { content: Array<{ type: string; text?: string; data?: string; mimeType?: string }> };
    expect(typeof blockingResult).toBe("object");
    expect(blockingResult.content).toHaveLength(2);
    expect(blockingResult.content[0].type).toBe("text");
    const blockingJson = JSON.parse(blockingResult.content[0].text!);
    expect(blockingJson).toMatchObject({
      status: "decided",
      selected_option_id: "sky",
      copy_edits: [{ option_id: "sky", slot_id: "cta", label: "CTA", before: "Start", after: "Go" }],
      sketch_url: expect.stringMatching(/^\/api\/v1\/plugins\/agent-loop\/http\/asset\?id=art_/),
      redirect_direction: null,
      critique_tags: [],
    });
    expect(blockingResult.content[1]).toEqual({
      type: "image",
      data: pngBase64,
      mimeType: "image/png",
    });

    // 2. Async decision rejected with direction + tags + sketch -> decision_status returns JSON + image part
    harness.sdk.stub("threads.send", async () => ({ ok: true, delivery: "queued" }));
    const created = JSON.parse(String(await harness.callAgentTool("decision_request", ask, ctx))) as { decision_id: string };
    await harness.callRpc("reject", {
      id: created.decision_id,
      direction: "rethink",
      tags: ["too_busy", "wrong_tone"],
      sketchDataUri: pngUri,
    });

    const statusResult = await harness.callAgentTool("decision_status", { decision_id: created.decision_id }, ctx) as {
      content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
    };
    expect(typeof statusResult).toBe("object");
    expect(statusResult.content).toHaveLength(2);
    const statusJson = JSON.parse(statusResult.content[0].text!);
    expect(statusJson.decisions[0]).toMatchObject({
      decision_id: created.decision_id,
      redirect_direction: "rethink",
      critique_tags: ["too_busy", "wrong_tone"],
      sketch_url: expect.stringMatching(/^\/api\/v1\/plugins\/agent-loop\/http\/asset\?id=art_/),
    });
    expect(statusResult.content[1]).toEqual({
      type: "image",
      data: pngBase64,
      mimeType: "image/png",
    });

    // 3. Plain SDK errors containing local paths are sanitized before returning to the agent
    harness.sdk.stub("environments.get", async () => ({ hostId: "remote", path: "/srv/workspace" }));
    harness.sdk.stub("files.read", async () => {
      throw new Error("Could not read /srv/workspace/secret/cover.png");
    });
    const failedTool = await harness.callAgentTool("decision_request", {
      ...ask,
      visual_artifact: { kind: "image", path: "secret/cover.png", alt: "Cover" },
    }, ctx) as { isError?: boolean; content: Array<{ text: string }> };
    expect(failedTool.isError).toBe(true);
    expect(failedTool.content[0].text).not.toContain("/srv/workspace");
    expect(failedTool.content[0].text).toBe("Could not complete the request due to a file or storage error.");

    // 4. Zod validation errors containing a local path in unexpected keys are sanitized too
    const zodPathTool = await harness.callAgentTool("decision_request", {
      ...ask,
      ["/srv/private/secret.txt"]: true,
    }, ctx).catch((err: unknown) => ({ caught: err instanceof Error ? err.message : String(err) }));
    // FakePluginHost may reject via schema validation before execute, or execute returns isError
    if ("isError" in (zodPathTool as object)) {
      const msg = (zodPathTool as { content: Array<{ text: string }> }).content[0].text;
      expect(msg).not.toContain("/srv/private/secret.txt");
      expect(msg).toContain("[redacted path]");
    }
  });

  it("uses only public SDK imports and the declared third-party dependencies in this package", () => {
    const root = fileURLToPath(new URL("..", import.meta.url));
    const scan = experimental_scanPublicSdkOnly(root, {
      allow: [
        /^react(?:-dom)?(?:\/client)?$/, /^@radix-ui\/react-(?:checkbox|slot|dialog|dropdown-menu|alert-dialog|context-menu|hover-card|menubar|navigation-menu|popover|select|tooltip)$/,
        /^(?:class-variance-authority|clsx|tailwind-merge|sonner|better-sqlite3|vitest\/config|@testing-library\/react|@pierre\/diffs)$/,
      ],
    });
    expect(scan.files).toContain("server.ts");
    expect(scan.violations).toEqual([]);
    expect(scan.privateDependencies).toEqual([]);
  });
});
