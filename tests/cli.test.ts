import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import * as health from "../lib/health/index";
import plugin from "../server";

const context = { projectId: "proj_launch", threadId: "thr_design", cwd: "/workspace" };
const ask = [
  "ask", "--subject", "Launch date", "--header", "When should we ship?",
  "--options-json", JSON.stringify([
    { id: "fri", label: "Friday", summary: "Ship this week" },
    { id: "mon", label: "Monday", summary: "Allow one more review" },
  ]),
  "--artifact-json", JSON.stringify({ kind: "cards", items: [{ label: "Tests", value: "40 passed" }] }),
];

function start() {
  const { bb, harness } = createFakePluginHost({
    pluginId: "agent-loop",
    agentSkillIds: ["agent-loop"],
    sdk: {
      subscribe: () => () => {},
      projects: {
        get: async ({ projectId }) => ({ id: projectId, name: "Launch" }),
        list: async () => [],
      },
      threads: {
        get: async ({ threadId }) => makeThreadResponse({ id: threadId, projectId: context.projectId }),
        list: async () => [],
        send: async () => ({ ok: true, delivery: "sent" }),
        interactions: { list: async () => [] },
      },
      plugins: {
        callRpc: async ({ method }) => {
          if (method === "memberOfThread") return { member: null };
          if (method === "listCrews") return { crews: [] };
          if (method === "notifications.send") return { ok: true };
          throw new Error(`Unexpected plugin RPC ${method}`);
        },
      },
    },
  });
  onTestFinished(() => harness.dispose());
  plugin(bb);
  async function json(args: string[], ctx: { projectId?: string; threadId?: string } = context) {
    const { stdout, stderr, exitCode } = await harness.runCli([...args, "--json"], ctx);
    expect(exitCode, stderr).toBe(0);
    expect(stderr).toBe("");
    return JSON.parse(stdout);
  }
  async function failure(args: string[], code: string) {
    const { stdout, stderr, exitCode } = await harness.runCli([...args, "--json"], context);
    expect(exitCode).not.toBe(0);
    expect(stderr).toBeTruthy();
    expect(JSON.parse(stdout)).toMatchObject({
      ok: false, error: { code, message: expect.any(String), hint: expect.any(String) },
    });
  }
  return { harness, json, failure };
}

describe("bb loop", () => {
  it("discovers commands and nested option help without writing a decision", async () => {
    const { harness, json } = start();
    const top = await harness.runCli(["--help"]);
    expect(top.exitCode).toBe(0);
    expect(top.stdout).toContain("update-expired");
    const help = await harness.runCli(["metric", "set", "--help"]);
    expect(help.stdout).toContain("--ttl-hours");
    expect(help.stdout).toContain("--json");
    expect(await json(["list"])).toEqual({ items: [], total: 0 });
  });

  it("creates, lists, reads, answers and reverses a real decision through the CLI", async () => {
    const { harness, json } = start();
    const request = await json([...ask, "--mode", "async", "--expires", "2h", "--urgency", "urgent"]);
    expect(request).toMatchObject({
      short_num: 1, decision_id: expect.stringMatching(/^dec_/), status: "open",
      panel_path: expect.stringContaining("/plugins/agent-loop/"),
    });
    const list = await json(["list", "--tab", "needs_you", "--project", context.projectId, "--limit", "1"]);
    expect(list).toMatchObject({ total: 1, items: [{ id: request.decision_id, urgency: "urgent" }] });
    expect(list.items[0]).not.toHaveProperty("visualArtifact");
    expect(await json(["list", "--project", "other"])).toEqual({ items: [], total: 0 });
    const { decision } = await json(["show", "#1"]);
    expect(decision).toMatchObject({
      id: request.decision_id, threadId: context.threadId, mode: "async",
      visualArtifact: { kind: "cards", items: [{ label: "Tests", value: "40 passed" }] },
    });
    expect(Math.abs(decision.expiresAt - decision.createdAt - 120 * 60_000)).toBeLessThan(1_000);
    expect((await harness.runCli(["show", "1"])).stdout).toContain("fri");

    expect(await json(["answer", "1", "--option", "fri", "--note", "After lunch"])).toMatchObject({
      decision: { status: "decided", selectedOptionId: "fri", humanNote: "After lunch" },
      delivery: { status: "delivered" },
    });
    expect(await json(["reverse", request.decision_id, "--option", "mon", "--message", "Wait for QA"])).toMatchObject({
      decision: { status: "reversed", reversedToOptionId: "mon", reversalMessage: "Wait for QA" },
      delivery: { status: "delivered" },
    });
    expect(harness.sdk.callsTo("threads.send")).toMatchObject([
      [{ threadId: context.threadId, input: [{ text: expect.stringContaining("After lunch") }] }],
      [{ threadId: context.threadId, input: [{ text: expect.stringContaining("[DECISION REVERSED #1]") }] }],
    ]);
    expect((await harness.runCli(["list"])).stdout).toContain("No matching decisions");
    expect((await harness.runCli(["list", "--tab", "expired_decided"])).stdout).toContain("Launch date");
  });

  it("prints repeated headers and summaries once in show and preserves the raw JSON fields", async () => {
    const { harness, json } = start();
    const header = "COVER   stock";
    const options = [
      { id: "tin", label: "Tin cover", summary: "TIN   cover", recommended: true },
      { id: "paper", label: "Paper", summary: "Paper" },
      { id: "cloth", label: "Cloth", summary: "Cloth with foil lettering" },
    ];
    await json(["ask", "--subject", "Cover stock", "--header", header, "--options-json", JSON.stringify(options),
      "--artifact-json", JSON.stringify({ kind: "markdown", markdown: "Compare covers." })]);
    const { stdout, exitCode } = await harness.runCli(["show", "#1"], context);
    expect(exitCode).toBe(0);
    expect(stdout.match(/cover\s+stock/gi)).toEqual(["Cover stock"]);
    expect(stdout).toContain("tin  Tin cover (Recommended)\n");
    expect(stdout).toContain("paper  Paper\n");
    expect(stdout).toContain("cloth  Cloth — Cloth with foil lettering\n");
    expect(await json(["show", "#1"])).toMatchObject({ decision: { subject: "Cover stock", header, options } });

    await json(ask);
    expect((await harness.runCli(["show", "#2"], context)).stdout).toContain("When should we ship?");
  });

  it("waits for a composer submission in blocking mode and returns its status", async () => {
    const { harness, json } = start();
    const pending = json([...ask, "--mode", "blocking", "--expires", "15"]);
    await vi.waitFor(() => expect(harness.pendingInteractions).toHaveLength(1));
    const form = harness.pendingInteractions[0];
    expect(form).toMatchObject({ threadId: context.threadId, rendererId: "decision-card" });
    expect(form.timeoutMs).toBeCloseTo(900_000, -3);
    harness.submitInteraction(form.id, { optionId: "mon", note: "Check again on Monday" });
    expect(await pending).toMatchObject({ status: "decided", short_num: 1 });
    expect((await json(["show", "1"])).decision).toMatchObject({ selectedOptionId: "mon" });
  });

  it("uses a lone thread ID to find the project and prints the human reply without terminal escapes", async () => {
    const { harness, json } = start();
    const pending = harness.runCli([...ask, "--mode", "blocking"], { threadId: context.threadId });
    await vi.waitFor(() => expect(harness.pendingInteractions).toHaveLength(1));
    const form = harness.pendingInteractions[0];
    harness.submitInteraction(form.id, { optionId: "fri", note: "Run QA\n\u001b[31mfirst" });
    const { exitCode, stdout } = await pending;
    expect(exitCode).toBe(0);
    expect(stdout).toContain("Friday");
    expect(stdout).toContain("Run QA first");
    expect(stdout).not.toContain("\u001b");
    expect((await json(["show", "1"])).decision).toMatchObject({
      projectId: context.projectId, threadId: context.threadId, selectedOptionId: "fri",
    });
  });

  it("records either a custom choice or an original option and filters expired records", async () => {
    const { json } = start();
    await json(ask);
    await json(ask);
    await json(ask);
    const saved = await json(["update-expired", "1", "--custom", "Friday preview", "--summary", "Ready for review"]);
    expect(saved.decision).toMatchObject({ status: "expired", agentCustomChoiceLabel: "Friday preview" });
    const chosen = await json(["update-expired", "#2", "--option", "mon", "--summary", "Added a review day"]);
    expect(chosen.decision).toMatchObject({ status: "expired", agentChosenOptionId: "mon" });
    const filtered = await json(["list", "--expired-only", "--limit", "1"]);
    expect(filtered.total).toBe(2);
    expect(filtered.items).toHaveLength(1);
    expect(filtered.items[0].status).toBe("expired");
    await json(["reverse", "2", "--option", "fri"]);
    expect(await json(["list", "--expired-only"])).toMatchObject({ total: 1, items: [{ shortNum: 1 }] });
  });

  it("keeps project-only requests local and never attaches a different project’s thread", async () => {
    const { harness, json, failure } = start();
    const local = await json([...ask, "--project", "proj_local", "--expires", "none"], {});
    expect(local.expires_at).toBeNull();
    const crossProject = await json([...ask, "--project", "proj_elsewhere"]);
    for (const id of [local.decision_id, crossProject.decision_id]) {
      expect((await json(["show", id])).decision.threadId).toBeNull();
      expect(await json(["answer", id, "--option", "fri"])).toMatchObject({
        decision: { status: "decided" }, delivery: { status: "none" },
      });
    }
    expect(harness.sdk.callsTo("threads.send")).toHaveLength(0);
    expect(harness.pendingInteractions).toHaveLength(0);
    await failure([...ask, "--mode", "blocking", "--project", "proj_elsewhere"], "missing_thread");
    expect(JSON.parse((await harness.runCli([...ask, "--json"])).stdout)).toMatchObject({
      ok: false, error: { code: "missing_project", hint: expect.stringContaining("--project") },
    });
  });

  it("withdraws a card only from the thread that asked, and a terminal card only from a terminal", async () => {
    const { harness, json } = start();
    await json(ask);
    const stranger = await harness.runCli(["withdraw", "1", "--reason", "Not mine", "--json"],
      { ...context, threadId: "thr_other" });
    expect(stranger.exitCode).not.toBe(0);
    expect(JSON.parse(stranger.stdout)).toMatchObject({ ok: false, error: { code: "forbidden", hint: expect.stringContaining("bb loop show") } });
    expect((await harness.runCli(["withdraw", "1", "--reason", "No thread", "--json"], {})).exitCode).not.toBe(0);
    expect((await json(["show", "1"])).decision.status).toBe("open");

    expect(await json(["withdraw", "#1", "--reason", "Sent a newer cut"])).toMatchObject({
      short_num: 1, status: "withdrawn", selected_option_id: null, withdrawn: true,
    });
    const { decision } = await json(["show", "1"]);
    expect(decision.events.at(-1)).toMatchObject({ eventType: "withdrawn", summary: "Withdrawn: Sent a newer cut" });
    const again = await harness.runCli(["withdraw", "1", "--reason", "Again", "--json"], context);
    expect(JSON.parse(again.stdout)).toMatchObject({ ok: false, error: { code: "conflict" } });

    const local = await json([...ask, "--project", "proj_local"], {});
    expect((await harness.runCli(["withdraw", String(local.short_num), "--reason", "Wrong film", "--json"], context)).exitCode)
      .not.toBe(0);
    expect((await harness.runCli(["withdraw", String(local.short_num), "--reason", "Wrong film"], {})).stdout)
      .toBe(`#${local.short_num}  Withdrawn  Wrong film\n`);
    expect(harness.sdk.callsTo("threads.send")).toHaveLength(0);
  });

  it("forwards project metrics, defaults and health filters through the shared handlers", async () => {
    const createEngine = vi.spyOn(health, "createHealthEngine");
    onTestFinished(() => { vi.restoreAllMocks(); });
    const { json, failure } = start();
    const created = createEngine.mock.results[0];
    if (created.type !== "return") throw new Error("The health engine did not load");
    const set = vi.spyOn(created.value, "setProjectMetric");
    const remove = vi.spyOn(created.value, "deleteProjectMetric");
    const read = vi.spyOn(created.value, "getCompanyHealth");
    const target = ["--project", context.projectId, "--key", "passed", "--function", "engineering"];
    const metric = ["metric", "set", ...target, "--label", "Passing tests", "--value", "40"];
    expect(await json(metric)).toEqual({ ok: true });
    expect(set).toHaveBeenCalledWith(expect.objectContaining({
      projectId: context.projectId, functionKey: "engineering", key: "passed",
      label: "Passing tests", value: "40", provenance: "measured", ttlHours: 48,
    }));
    const href = "https://example.test/results";
    await json([...metric, "--delta", "+5", "--provenance", "owner-reported", "--href", href, "--ttl-hours", "12"]);
    expect(set).toHaveBeenLastCalledWith(expect.objectContaining({
      delta: "+5", provenance: "owner-reported", href, ttlHours: 12,
    }));
    await json(["health", "--project", context.projectId, "--include-dormant"]);
    expect(read).toHaveBeenCalledWith(expect.objectContaining({ projectId: context.projectId, includeDormant: true }));
    expect(await json(["metric", "delete", ...target])).toEqual({ ok: true });
    expect(remove).toHaveBeenCalledWith({ projectId: context.projectId, functionKey: "engineering", key: "passed" });
    await failure([...metric, "--ttl-hours", "2161"], "invalid_value");
    await failure([...metric, "--delta", "x".repeat(41)], "invalid_input");
    await failure([...metric, "--href", "javascript:alert(1)"], "invalid");
    expect(set).toHaveBeenCalledTimes(2);
  });

  it("expires due requests only for the project selected by sync", async () => {
    const { json, harness } = start();
    await json([...ask, "--expires", "1"]);
    const other = await json([...ask, "--project", "proj_other", "--expires", "1"]);
    const clock = vi.spyOn(Date, "now").mockReturnValue(other.expires_at + 1);
    onTestFinished(() => { clock.mockRestore(); });
    expect(await json(["sync", "--project", context.projectId])).toEqual({
      syncedCrew: 0, syncedInteractions: 0, expiredCount: 1,
    });
    expect((await json(["show", "1"])).decision.status).toBe("expired");
    expect((await json(["show", "2"])).decision.status).toBe("open");
    expect((await json(["sync", "--project", context.projectId])).expiredCount).toBe(0);
    expect((await json(["sync"])).expiredCount).toBe(1);
    expect(harness.sdk.callsTo("threads.send")).toMatchObject([
      [{ threadId: context.threadId, input: [{ text: expect.stringContaining("[DECISION EXPIRED #1]") }] }],
    ]);
  });

  it("reports malformed input as JSON with hints before doing any writes", async () => {
    const { failure, json, harness } = start();
    await failure(["show", "404"], "not_found");
    await failure(["answer", "1"], "missing_required");
    await failure(["list", "--limt", "1"], "unknown_option");
    await failure(["list", "--limit", "201"], "invalid_value");
    await failure(["list", "--tab", "needs_you", "--expired-only"], "invalid_tab");
    await failure(["update-expired", "1", "--summary", "No choice"], "missing_required");
    await failure(["update-expired", "1", "--option", "mon", "--custom", "Both", "--summary", "Two choices"], "unexpected_argument");
    await failure([...ask.slice(0, -1), "{"], "invalid_json");
    await failure([...ask.slice(0, -1), JSON.stringify({ kind: "markdown", markdown: "   " })], "invalid_input");
    await failure([...ask, "--expires", "8d"], "invalid_value");
    expect((await json(["list", "--tab", "all"])).total).toBe(0);
    expect(harness.sdk.callsTo("threads.send")).toHaveLength(0);
  });

  it("returns a failed command instead of claiming a failed delivery was sent", async () => {
    const { harness, json, failure } = start();
    await json(ask);
    harness.sdk.stub("threads.send", async () => { throw new Error("Thread disconnected"); });
    await failure(["answer", "1", "--option", "fri"], "delivery_failed");
    expect((await json(["show", "1"])).decision.deliveryStatus).toBe("failed");
    expect(harness.sdk.callsTo("threads.send")).toHaveLength(1);
  });

  it("captures and merges explicit CLI anchor flags and returns them in show --json", async () => {
    const { harness, json } = start();
    harness.sdk.stub("threads.timeline", async () => ({
      rows: [
        { id: "thr_design:assistant:m4", kind: "conversation", role: "assistant", turnId: "turn_auto", messageSeq: 7, sourceSeqStart: 7, sourceSeqEnd: 7, createdAt: 900, text: "Auto context line" },
      ],
    }));
    const created = await json([...ask, "--turn-id", "turn_cli", "--message-id", "msg_cli", "--excerpt", "Explicit excerpt"]);
    const { decision } = await json(["show", created.decision_id]);
    expect(decision.anchor).toEqual({
      rowId: "thr_design:assistant:m4",
      turnId: "turn_cli",
      messageId: "msg_cli",
      seq: 7,
      messageSeq: 7,
      timestamp: 900,
      excerpt: "Explicit excerpt",
    });

    const autoOnly = await json(ask);
    expect((await json(["show", autoOnly.decision_id])).decision.anchor).toEqual({
      rowId: "thr_design:assistant:m4",
      turnId: "turn_auto",
      messageId: "thr_design:assistant:m4",
      seq: 7,
      messageSeq: 7,
      timestamp: 900,
      excerpt: "Auto context line",
    });
  });

  it("sanitizes local filesystem paths from unexpected SDK errors in CLI output", async () => {
    const { harness } = start();
    harness.sdk.stub("threads.get", async () => {
      throw new Error("Could not read /srv/private/session.db");
    });
    const res = await harness.runCli(
      ["ask", "--subject", "S", "--header", "Header?", "--options-json", "[]", "--artifact-json", "{}", "--json"],
      { threadId: "thr_design" },
    );
    expect(res.exitCode).toBe(1);
    const parsed = JSON.parse(res.stdout);
    expect(parsed.ok).toBe(false);
    expect(parsed.error.message).toBe("Command failed.");
    expect(res.stdout).not.toContain("/srv/private");
  });
});
