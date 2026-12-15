import { createHash } from "node:crypto";
import { readdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createArtifacts } from "../lib/artifacts";
import { decisionDetailSchema, decisionOptionSchema } from "../lib/contract";
import { cleanAnchor, DecisionStore, mergeAnchors, MIGRATIONS, type CreateDecisionInput } from "../lib/store";

function artifactHost() {
  const { bb, harness } = createFakePluginHost({ pluginId: "agent-loop" });
  onTestFinished(() => harness.dispose());
  const db = bb.storage.database();
  bb.storage.migrate(db, [...MIGRATIONS]);
  const artifacts = createArtifacts(bb, db);
  artifacts.registerRoutes();
  return { db, harness, ingest: artifacts.ingest };
}

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
const image = { kind: "image", alt: "Cover" };
const uri = (mime: string, bytes: Buffer) => `data:${mime};base64,${bytes.toString("base64")}`;
const route = "/api/v1/plugins/agent-loop/http";

describe("artifact ingestion and exact-match HTTP routes", () => {
  it("sanitizes both HTML forms, stores one copy, and serves a script-disabled inspect preview", async () => {
    const { db, harness, ingest } = artifactHost();
    const body = `<meta charset="utf-8"><style>svg { fill: gold }</style><svg><circle r="4" /></svg>
      <button onclick="this.textContent='Done'">Choose</button><script>let active = true;</script>`;
    const html = `<BASE href="https://bad.invalid/?x=>">
      <meta content="1;url=https://bad.invalid" http-equiv = 're&#x66;resh'>
      <meta/http-equiv=REFRESH content=0><a href="java&#x09;sCript&colon;alert(1)">A</a>
      <a href=&#106;avascript:alert(2)>B</a><a href='JavaScript:alert(3)'>C</a>${body}`;
    const result = await ingest({ kind: "html", html, title: "Pick a cover", height: 200 });
    if (result.kind !== "html") throw new Error("Missing HTML");
    expect(result.inlineHtml).toContain(body);
    expect(result.inlineHtml).not.toMatch(/<base|http-equiv|bad\.invalid|alert|javascript:/i);
    expect(result.previewUrl).toBe(`${route}/preview?artifactId=${result.artifactId}`);
    expect(await ingest({ ...result, artifactId: "other", previewUrl: "https://bad.invalid/" })).toEqual(result);
    expect(db.prepare("SELECT count(*) FROM artifacts").pluck().get()).toBe(1);
    expect(harness.registrations.httpRoutes).toMatchObject([
      { method: "GET", path: "/preview", auth: "local" },
      { method: "GET", path: "/asset", auth: "local" },
    ]);
    const res = await harness.fetchHttp("GET", result.previewUrl!.slice(route.length));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(res.headers.get("content-security-policy")).toBe(
      "default-src 'none'; style-src 'unsafe-inline'; img-src data: blob: 'self'; font-src data:; frame-ancestors 'self'");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("cache-control")).toBe("private, max-age=3600, immutable");
    expect(await res.text()).toBe(result.inlineHtml);
    expect((await harness.fetchHttp("GET", `/asset?id=${result.artifactId}`)).status).toBe(404);
    expect((await harness.fetchHttp("GET", "/preview")).status).toBe(404);
  });

  it("uses the invoking machine once, deduplicates simultaneous uploads, and verifies cached bytes", async () => {
    const { db, harness, ingest } = artifactHost();
    const hash = createHash("sha256").update(png).digest("hex");
    harness.sdk.stub("files.read", async () => ({
      content: png.toString("base64"), contentEncoding: "base64", mimeType: "image/png",
      sizeBytes: png.length, path: "/work/art/cover.png", sha256: hash,
    }));
    const data = { ...image, dataUri: uri("image/png", png) };
    const [a, b] = await Promise.all([
      ingest({ ...image, path: "art/cover.png" }, { hostId: "remote-1", cwd: "/work" }),
      ingest(data),
    ]);
    if (a.kind !== "image") throw new Error("Missing image");
    expect(a).toEqual({ ...image, artifactId: expect.stringMatching(/^art_/), assetUrl: `${route}/asset?id=${a.artifactId}` });
    expect(a).toEqual(b);
    expect(await ingest(a)).toEqual(a);
    const folder = join(dirname(db.name), "assets");
    const file = join(folder, hash + ".png");
    expect(await readdir(folder)).toEqual([hash + ".png"]);
    expect(db.prepare("SELECT sha256, file_path, size_bytes, content_text FROM artifacts").all())
      .toEqual([{ sha256: hash, file_path: file, size_bytes: png.length, content_text: null }]);
    const cached = () => harness.fetchHttp("GET", a.assetUrl.slice(route.length));
    const res = await cached();
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(Buffer.from(await res.arrayBuffer())).toEqual(png);
    expect((await harness.fetchHttp("GET", `/preview?artifactId=${a.artifactId}`)).status).toBe(404);
    expect((await harness.fetchHttp("GET", "/asset?id=..%2Fsecret")).status).toBe(404);
    await writeFile(file, Buffer.alloc(png.length));
    expect((await cached()).status).toBe(404);
    expect(await ingest(data)).toEqual(a);
    expect(Buffer.from(await (await cached()).arrayBuffer())).toEqual(png);
    expect(harness.sdk.callsTo("files.read")).toEqual([[{ hostId: "remote-1", path: "/work/art/cover.png" }]]);
  });

  it.each([
    ["image/gif", "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=="],
    ["image/webp", "UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA"],
    ["image/jpeg", "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wAALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8Af//Z"],
  ])("serves %s with exact MIME and byte fidelity", async (mime, base64) => {
    const { harness, ingest } = artifactHost();
    const asset = await ingest({ ...image, dataUri: `data:${mime};base64,${base64}` });
    if (asset.kind !== "image") throw new Error("Missing image");
    const res = await harness.fetchHttp("GET", asset.assetUrl.slice(route.length));
    expect(res.headers.get("content-type")).toBe(mime);
    expect(Buffer.from(await res.arrayBuffer()).toString("base64")).toBe(base64);
  });

  it("retains UTF-8 SVG on a remote host with a separate content type and CSP", async () => {
    const { harness, ingest } = artifactHost();
    const svg = '<?xml version="1.0" encoding="UTF-8"?><!-- logo --><svg xmlns="http://www.w3.org/2000/svg"><text>月</text></svg>';
    harness.sdk.stub("files.read", async () => ({
      content: svg, contentEncoding: "utf8", mimeType: "image/svg+xml", sizeBytes: Buffer.byteLength(svg),
      path: "/art.svg", sha256: createHash("sha256").update(svg).digest("hex"),
    }));
    const asset = await ingest({ ...image, path: "/art.svg" }, { hostId: "design" });
    const doc = await ingest({ kind: "html", html: svg });
    if (asset.kind !== "image" || doc.kind !== "html") throw new Error("Missing SVG");
    expect(asset.artifactId).not.toBe(doc.artifactId);
    const res = await harness.fetchHttp("GET", asset.assetUrl.slice(route.length));
    expect(res.headers.get("content-type")).toBe("image/svg+xml");
    expect(res.headers.get("content-security-policy")).toBe("default-src 'none'");
    expect(await res.text()).toBe(svg);
  });

  it("rejects active SVG, including namespaced tags and obfuscated script URLs", async () => {
    const { db, ingest } = artifactHost();
    for (const body of [
      "<script>alert(1)</script>", '<g oNload="stop()"/>', "<svg:script />", "<foreignObject />",
      "<desc><![CDATA[<!--]]></desc><script>alert(1)</script><desc><![CDATA[-->]]></desc>",
      '<a xlink:href="java&#x73;cript&#58;alert(1)" />', '<set attributeName="onclick" to="alert(1)"/>',
      "<?xml-stylesheet href='test'?>", "<!--".repeat(30_000),
    ]) {
      const dataUri = uri("image/svg+xml", Buffer.from(`<svg>${body}</svg>`));
      await expect(ingest({ ...image, dataUri })).rejects.toThrow(/SVG/);
    }
    expect(db.prepare("SELECT count(*) FROM artifacts").pluck().get()).toBe(0);
  });

  it("enforces type, size, source and host checks before storing an image", async () => {
    const { db, harness, ingest } = artifactHost();
    await expect(ingest({ ...image, path: "/cover" })).rejects.toThrow(/machine/);
    await expect(ingest({ ...image, path: "cover" }, { hostId: "host" })).rejects.toThrow(/absolute/);
    expect(harness.sdk.callsTo("files.read")).toHaveLength(0);
    const oversized = Buffer.alloc(10 * 1024 * 1024 + 1);
    png.copy(oversized);
    for (const dataUri of [
      uri("image/png", oversized), uri("image/gif", png), uri("text/html", png), "data:image/png;base64,e_=!",
    ]) await expect(ingest({ ...image, dataUri })).rejects.toThrow();
    harness.sdk.stub("files.read", async () => ({
      sizeBytes: oversized.length, content: oversized.toString("base64"), contentEncoding: "base64",
      mimeType: "image/png", path: "/cover", sha256: createHash("sha256").update(oversized).digest("hex"),
    }));
    await expect(ingest({ ...image, path: "/cover" }, { hostId: "host" })).rejects.toThrow(/10 MiB/);
    expect(db.prepare("SELECT count(*) FROM artifacts").pluck().get()).toBe(0);
  });

  it("accepts safe URL references without fetching them, rejects escapes and blank previews", async () => {
    const { db, ingest } = artifactHost();
    for (const url of ["https://example.org/page", "http://localhost:3000/", "/api/v1/plugins/demo/http/image?id=123"]) {
      expect(await ingest({ kind: "preview_url", url })).toEqual({ kind: "preview_url", url });
      expect(await ingest({ ...image, url })).toEqual({ ...image, assetUrl: url });
    }
    for (const url of [
      "javascript:alert(1)", "data:image/png;base64,AAAA", "file:///cover", "//external/",
      "/api/v1/plugins/../files", "/api/v1/plugins/%2e%2e/files", "https://", "/api/v1/plugins/..\\escape",
    ]) {
      await expect(ingest({ kind: "preview_url", url })).rejects.toThrow();
      await expect(ingest({ ...image, assetUrl: url })).rejects.toThrow();
    }
    for (const invalid of [
      { ...image, path: "/image", url: "https://example.org/img" }, { kind: "markdown", markdown: "  " },
      { kind: "code", language: "ts", code: "\n" }, { kind: "diff", diff: "\t" },
      { kind: "cards", items: [{ label: "Tests", value: "  " }] }, { kind: "html", html: "<base href='/'>" },
      { kind: "html", html: "<meta ".repeat(30_000) },
    ]) await expect(ingest(invalid)).rejects.toThrow();
    expect(db.prepare("SELECT count(*) FROM artifacts").pluck().get()).toBe(0);
  });
});

function storeFixture() {
  const { bb, harness } = createFakePluginHost({ pluginId: "agent-loop" });
  onTestFinished(() => harness.dispose());
  const db = bb.storage.database();
  bb.storage.migrate(db, [...MIGRATIONS]);
  const changed = vi.fn();
  const store = new DecisionStore(db, changed);
  function create(fields: Partial<CreateDecisionInput> = {}) {
    return store.createDecision({
      projectId: "p", projectName: "Kitchen", threadId: "thr", agentName: "design", sourceKind: "native_async",
      subject: "Tray layout", header: "Which tray?", visualArtifact: { kind: "markdown", markdown: "# Trays" },
      options: ["left", "right"].map((id, index) => decisionOptionSchema.parse({
        id, key: index ? "B" : "A", label: id, summary: "Align " + id,
        preview: index ? { kind: "html", inlineHtml: "x".repeat(10_000) }
          : { kind: "image", alt: "Left tray", assetUrl: "https://test.invalid/left.png" },
      })),
      ...fields,
    });
  }
  return { bb, db, store, changed, create };
}

describe("durable decisions", () => {
  it("reopens the SQLite state, looks up every alias and returns keyed misses without dropping order", () => {
    const { bb, db, create } = storeFixture();
    const a = create();
    const b = create();
    bb.storage.migrate(db, [...MIGRATIONS]);
    const reopened = new DecisionStore(db);
    expect(decisionDetailSchema.parse(a)).toEqual(a);
    expect(reopened.getDecision("#1")).toEqual(a);
    expect(reopened.getDecision("02")).toEqual(b);
    expect(reopened.getDecision("1abc")).toBeNull();
    expect(reopened.getDecision("#99999999999999999999999999")).toBeNull();
    expect(reopened.getDecisionsByIds([b.id, "1", "absent", "#1"])).toEqual({
      [b.id]: b, "1": a, absent: null, "#1": a,
    });
    expect(reopened.getDecisionsByIds(["absent"])).toEqual({ absent: null });
    expect(reopened.getDecisionsByIds([])).toEqual({});
    expect(create().shortNum).toBe(3);
  });

  it("rolls back numbers, mutations and events together and notifies only after commit", () => {
    const { db, store, changed, create } = storeFixture();
    const row = create({ sourceRef: "one" });
    expect(() => create({ sourceRef: "one" })).toThrow(/unique/i);
    expect(create().shortNum).toBe(row.shortNum + 1);
    const clientMutationId = "tap";
    expect(() => store.markDecided({ id: row.id, optionId: "typo", clientMutationId })).toThrow();
    expect(store.require(row.id)).toEqual(row);
    expect(db.prepare("SELECT count(*) FROM mutation_receipts").pluck().get()).toBe(0);
    const input = { id: row.id, optionId: "left", clientMutationId };
    expect(store.markDecided(input).changed).toBe(true);
    expect(store.markDecided({ ...input, id: "#1" }).changed).toBe(false);
    expect(() => store.markDecided({ ...input, optionId: "right" })).toThrow(/mutation ID/);
    expect(() => store.markDecided({ ...input, id: "2" })).toThrow(/mutation ID/);
    expect(() => store.markAsked({ id: "2", question: "Which?", clientMutationId })).toThrow();
    expect(() => store.markDecided({ ...input, clientMutationId: "another" })).toThrow(/closed/);
    expect(store.require("1").events.map(e => e.eventType)).toEqual(["created", "decided"]);
    expect(store.require("2").status).toBe("open");
    expect(changed).toHaveBeenCalledTimes(3);
    expect(db.prepare("SELECT count(*) FROM mutation_receipts").pluck().get()).toBe(1);
  });

  it("prioritizes urgent, then nearest expiry and newest, paginating after search and filters", () => {
    const { store, create } = storeFixture();
    const now = Date.now();
    const timeless = create({ threadId: "other" });
    const next = create({ expiresAt: now + 1 });
    const urgentLater = create({ urgency: "urgent", expiresAt: now + 1_000_000 });
    const urgentSoon = create({ projectId: "b", projectName: "Retail", urgency: "urgent", expiresAt: now + 900_000 });
    const newest = create({ subject: "50%_off", threadId: null });
    const items = store.listDecisions().items;
    expect(items.map(r => r.id)).toEqual([urgentSoon, urgentLater, next, newest, timeless].map(d => d.id));
    expect(store.listDecisions({ offset: 1, limit: 1 })).toEqual({ total: 5, items: [items[1]] });
    expect(store.listDecisions({ projectId: "p", threadId: "thr", search: "TrAy" }).total).toBe(2);
    expect(store.listDecisions({ search: "retail" }).items[0].id).toBe(urgentSoon.id);
    expect(store.listDecisions({ search: "#3" }).total).toBe(1);
    expect(store.listDecisions({ search: "%_" }).total).toBe(1);
    expect(store.listDecisions({ search: "' OR 1=1 --" }).total).toBe(0);
    expect(store.listDecisions({ search: "design" }).total).toBe(5);
    expect(store.counts(now)).toEqual({ needsYou: 5, urgent: 2, expiringSoon: 2, expired: 0,
      inProgress: 0, expiredNeedsReview: 0, decided: 0, byProject: { p: 4, b: 1 }, byThread: { thr: 3, other: 1 } });
    expect(store.nextExpiringAt()).toBe(now + 1);
    expect(store.due(now + 1)).toEqual([next.id]);
    expect(store.due(now + 1, "b")).toEqual([]);
  });

  it("exposes image thumbnails while keeping heavy previews and events off list and health reads", () => {
    const { create, store } = storeFixture();
    const row = create({ contextMarkdown: "private context", functionName: "Design" });
    const summary = store.listDecisions().items[0];
    expect(summary).toMatchObject({ optionCount: 2, optionPreviews: [
      { thumbnailUrl: "https://test.invalid/left.png" }, { thumbnailUrl: null },
    ] });
    for (const key of ["contextMarkdown", "visualArtifact", "options", "events", "commentPins"])
      expect(summary).not.toHaveProperty(key);
    expect(JSON.stringify(summary)).not.toContain("x".repeat(300));
    const snapshot = store.listDecisionsForHealth("p");
    expect(snapshot).toMatchObject([{ id: row.id, status: "open", functionName: "Design", threadId: "thr" }]);
    expect(snapshot[0]).not.toHaveProperty("optionPreviews");
    expect(store.listDecisionsForHealth("another")).toEqual([]);
  });

  it("sorts the history by the relevant decision event and excludes reversals from expired-only review", () => {
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    const { create, store } = storeFixture();
    const now = Date.now();
    const a = create({ expiresAt: now });
    const b = create();
    const c = create();
    store.markExpired(a.id);
    expect(store.markExpired(a.id).changed).toBe(false);
    expect(store.nextExpiringAt()).toBeNull();
    expect(store.counts().expiredNeedsReview).toBe(1);
    store.markRead(a.id);
    expect(store.counts().expiredNeedsReview).toBe(0);
    vi.advanceTimersByTime(10);
    store.markDecided({ id: b.id, optionId: "right" });
    vi.advanceTimersByTime(10);
    store.recordAgentExpiredUpdate({ id: c.id, customChoiceLabel: "Center", summary: "Balanced layout" });
    expect(store.require(c.id).events.map(e => e.eventType)).toEqual(["created", "expired", "agent_updated_expired"]);
    vi.advanceTimersByTime(10);
    store.recordAgentExpiredUpdate({ id: a.id, chosenOptionId: "right", summary: "Match the toolbar" });
    const history = () => store.listDecisions({ tab: "expired_decided" }).items.map(d => d.id);
    expect(history()).toEqual([a.id, c.id, b.id]);
    expect(store.counts().expiredNeedsReview).toBe(2);
    vi.advanceTimersByTime(10);
    store.markReversed({ id: b.id, reversedToOptionId: "left" });
    expect(history()).toEqual([b.id, a.id, c.id]);
    store.markReversed({ id: a.id, reversedToOptionId: "left", message: "Match mobile" });
    expect(store.require(a.id)).toMatchObject({ status: "reversed", reversedToOptionKey: "A", agentChosenOptionKey: "B",
      agentUpdateNote: "Match the toolbar", reversalMessage: "Match mobile", expiredAt: now });
    expect(store.listDecisions({ tab: "expired_decided", expiredOnly: true })).toMatchObject({
      total: 1, items: [{ id: c.id, agentCustomChoiceLabel: "Center" }],
    });
    expect(store.counts()).toMatchObject({ expired: 1, expiredNeedsReview: 1, decided: 2 });
    expect(store.listDecisions({ tab: "all" }).total).toBe(3);
  });

  it("validates transitions, pin ownership and custom choices without disturbing an active card", () => {
    const { store, create } = storeFixture();
    const d = create();
    expect(() => store.markReversed({ id: d.id, reversedToOptionId: "left" })).toThrow();
    expect(() => store.recordExpiredMessage({ id: d.id, message: "Why?" })).toThrow();
    expect(() => store.markCommentsSent({ decisionId: d.id })).toThrow();
    expect(() => store.recordAgentExpiredUpdate({ id: d.id, summary: "No choice" })).toThrow();
    expect(() => store.recordAgentExpiredUpdate({
      id: d.id, summary: "Ambiguous", chosenOptionId: "left", customChoiceLabel: "Another",
    })).toThrow();
    expect(() => store.addCommentPin({ decisionId: d.id, optionId: "missing", xPct: 1, yPct: 2, text: "Try it" })).toThrow();
    expect(store.require(d.id)).toEqual(d);
    store.markAsked({ id: d.id, question: "How wide?" });
    expect(store.listDecisions({ tab: "in_progress" })).toMatchObject({ total: 1, items: [{ unread: false }] });
    for (let i = 0; i <= 50; i++) store.appendProgressLine(d.id, { text: `Step ${i}`, kind: "step", at: i });
    const current = store.require(d.id);
    expect(current.progressLines).toHaveLength(50);
    expect(current.progressLines[0].text).toBe("Step 1");
    expect(current.events.filter(e => e.eventType === "progress")).toHaveLength(51);
    expect(store.markRejected({ id: d.id, close: true }).decision.status).toBe("decided");
    expect(store.listDecisions({ tab: "in_progress" }).total).toBe(0);
    expect(store.markExpired(d.id).changed).toBe(false);
  });

  it("migrates a v0 database append-only, preserves existing rows with null anchor, and persists normalized anchors", () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "agent-loop" });
    onTestFinished(() => harness.dispose());
    const db = bb.storage.database();
    bb.storage.migrate(db, [MIGRATIONS[0]]);
    db.prepare(`INSERT INTO sequence_counters(name,value) VALUES('decision',1)`).run();
    db.prepare(`INSERT INTO decisions (
      id, short_num, project_id, project_name, thread_id, agent_name, source_kind, variant,
      subject, header, created_at, updated_at, option_previews_json, visual_artifact_json, options_json
    ) VALUES ('dec_legacy', 1, 'p', 'Print', 'thr_0', 'design', 'native_async', 'stage',
      'Legacy', 'Old question?', 100, 100, '[]', '{"kind":"markdown","markdown":"ok"}', '[]')`).run();

    bb.storage.migrate(db, [...MIGRATIONS]);
    const store = new DecisionStore(db);
    expect(store.getDecision("#1")?.anchor).toBeNull();
    expect(store.listDecisions().items[0].anchor).toBeNull();

    const anchor = {
      rowId: "thr_1:tool:call_9", turnId: "turn_4", messageId: "thr_1:assistant:m_2",
      toolCallId: "call_9", seq: 42, messageSeq: 40, timestamp: 123456,
      excerpt: "  Compare   both\n\ncover options.  ",
    };
    const created = store.createDecision({
      projectId: "p", projectName: "Print", threadId: "thr_1", agentName: "design", sourceKind: "native_blocking",
      subject: "New cover", header: "Which cover?", anchor,
      visualArtifact: { kind: "markdown", markdown: "ok" },
      options: [
        decisionOptionSchema.parse({ id: "a", key: "A", label: "Light", summary: "Clean" }),
        decisionOptionSchema.parse({ id: "b", key: "B", label: "Dark", summary: "Bold" }),
      ],
    });
    const expected = { ...anchor, excerpt: "Compare both cover options." };
    expect(created.anchor).toEqual(expected);
    expect(store.getDecision(created.id)?.anchor).toEqual(expected);
    expect(store.getDecisionsByIds([created.id, "dec_legacy"])[created.id]?.anchor).toEqual(expected);
    expect(store.listDecisions().items.find(i => i.id === created.id)?.anchor).toEqual(expected);

    const linked = store.linkBlocking(created.id, "thr_1", "int_1", false, {
      rowId: "thr_1:form:int_1", interactionId: "int_1", turnId: "turn_other", timestamp: 200000,
    });
    expect(linked.anchor).toEqual({ ...expected, interactionId: "int_1" });

    const formOnly = store.createDecision({
      projectId: "p", projectName: "Print", threadId: "thr_1", agentName: "design", sourceKind: "native_blocking",
      subject: "Renew", header: "Wait?", anchor: { excerpt: "Wait here" },
      visualArtifact: { kind: "markdown", markdown: "ok" },
      options: [decisionOptionSchema.parse({ id: "a", key: "A", label: "Approve", summary: "Go" })],
      variant: "ship", expiresAt: null,
    });
    expect(store.linkBlocking(formOnly.id, "thr_1", "int_a", true, {
      rowId: "thr_1:form:int_a", interactionId: "int_a", turnId: "turn_7",
    }).anchor).toEqual({ rowId: "thr_1:form:int_a", turnId: "turn_7", interactionId: "int_a", excerpt: "Wait here" });
    expect(store.linkBlocking(formOnly.id, "thr_1", "int_b", true, {
      rowId: "thr_1:form:int_b", interactionId: "int_b",
    }).anchor).toEqual({ rowId: "thr_1:form:int_b", turnId: "turn_7", interactionId: "int_b", excerpt: "Wait here" });

    expect(cleanAnchor({})).toBeNull();
    expect(cleanAnchor({ excerpt: "   \n  " })).toBeNull();
    expect(mergeAnchors({ turnId: "t1", excerpt: "keep" }, { messageId: "m1", excerpt: "   " }))
      .toEqual({ turnId: "t1", messageId: "m1", excerpt: "keep" });
  });
});
