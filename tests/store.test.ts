import { createHash } from "node:crypto";
import { copyFile, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { byteRange, createArtifacts, sniffVideo } from "../lib/artifacts";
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
      { method: "GET", path: "/video", auth: "local" },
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

// A real one-second H.264/AAC MP4 (7.8 KB), made with:
// ffmpeg -f lavfi -i testsrc=size=64x36:rate=10:duration=1 -f lavfi -i sine=frequency=440:duration=1
//   -c:v libx264 -pix_fmt yuv420p -c:a aac -b:a 32k -movflags +faststart -shortest one-second.mp4
const film = fileURLToPath(new URL("./fixtures/one-second.mp4", import.meta.url));
const GiB = 1024 ** 3;

function videoHost({ free = 50 * GiB, server = "server" as string | null } = {}) {
  const { bb, harness } = createFakePluginHost({ pluginId: "agent-loop" });
  onTestFinished(() => harness.dispose());
  harness.sdk.stub("system.config", async () => ({ primaryHostId: server }) as never);
  const db = bb.storage.database();
  bb.storage.migrate(db, [...MIGRATIONS]);
  const freeBytes = vi.fn(async () => free);
  const artifacts = createArtifacts(bb, db, { freeBytes });
  artifacts.registerRoutes();
  const folder = join(dirname(db.name), "assets");
  const stored = () => readdir(folder).catch(() => [] as string[]);
  return { db, harness, ingest: artifacts.ingest, freeBytes, folder, stored };
}

async function scratchFilm() {
  const dir = await mkdtemp(join(tmpdir(), "al-video-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "film.mp4");
  await copyFile(film, path);
  return { dir, path, bytes: await readFile(film) };
}

describe("video artifacts", () => {
  it("copies a real MP4 once by content address and keeps playing the copy that was sent", async () => {
    const { db, harness, ingest, freeBytes, stored } = videoHost();
    const { path, bytes } = await scratchFilm();
    const sha = createHash("sha256").update(bytes).digest("hex");
    const sent = await ingest({ kind: "video", path, title: "Lighthouse", caption: "Final cut" }, { hostId: "server" });
    if (sent.kind !== "video") throw new Error("Missing video");
    expect(sent).toEqual({
      kind: "video", title: "Lighthouse", caption: "Final cut",
      artifactId: expect.stringMatching(/^vid_[a-f0-9]{60}$/), url: `${route}/video?id=${sent.artifactId}`,
    });
    expect(await stored()).toEqual([`${sha}.mp4`]);
    expect(db.prepare("SELECT storage_kind, mime_type, sha256, size_bytes FROM artifacts").all())
      .toEqual([{ storage_kind: "video", mime_type: "video/mp4", sha256: sha, size_bytes: bytes.length }]);
    expect(freeBytes).toHaveBeenCalledOnce();
    // The same film again, or the stored card read back, adds no second copy.
    expect(await ingest({ kind: "video", path }, { hostId: "server" })).toMatchObject({ artifactId: sent.artifactId, url: sent.url });
    expect(await ingest(sent)).toEqual(sent);
    expect(await stored()).toEqual([`${sha}.mp4`]);
    // The original changes after the card is sent. The card still plays what was sent.
    await writeFile(path, Buffer.alloc(bytes.length));
    const res = await harness.fetchHttp("GET", sent.url.slice(route.length));
    expect(Buffer.from(await res.arrayBuffer())).toEqual(bytes);
    // A film never goes through the SDK's whole-file read.
    expect(harness.sdk.callsTo("files.read")).toHaveLength(0);
  });

  it("serves the whole film, one byte range, or 416 with the same local auth as images", async () => {
    const { harness, ingest } = videoHost();
    const { path, bytes } = await scratchFilm();
    const sent = await ingest({ kind: "video", path }, { hostId: "server" });
    if (sent.kind !== "video") throw new Error("Missing video");
    const size = bytes.length;
    expect(harness.registrations.httpRoutes).toContainEqual(expect.objectContaining({ method: "GET", path: "/video", auth: "local" }));
    const get = (range?: string) => harness.fetchHttp("GET", sent.url.slice(route.length),
      range === undefined ? undefined : { headers: { Range: range } });

    const whole = await get();
    expect(whole.status).toBe(200);
    const named = ["content-type", "content-length", "accept-ranges", "x-content-type-options", "cache-control"];
    expect(Object.fromEntries(named.map(name => [name, whole.headers.get(name)]))).toEqual({
      "content-type": "video/mp4", "content-length": String(size), "accept-ranges": "bytes",
      "x-content-type-options": "nosniff", "cache-control": "private, max-age=31536000, immutable",
    });
    expect(whole.headers.get("content-range")).toBeNull();
    expect(Buffer.from(await whole.arrayBuffer())).toEqual(bytes);

    for (const [range, start, end] of [
      ["bytes=0-99", 0, 99], ["bytes=100-", 100, size - 1], ["bytes=-16", size - 16, size - 1],
      [`bytes=${size - 10}-999999999`, size - 10, size - 1], [`bytes=-${size + 50}`, 0, size - 1],
    ] as const) {
      const part = await get(range);
      expect(part.status, range).toBe(206);
      expect(part.headers.get("content-range"), range).toBe(`bytes ${start}-${end}/${size}`);
      expect(part.headers.get("content-length"), range).toBe(String(end - start + 1));
      expect(part.headers.get("accept-ranges")).toBe("bytes");
      expect(Buffer.from(await part.arrayBuffer()), range).toEqual(bytes.subarray(start, end + 1));
    }
    for (const range of [`bytes=${size}-`, "bytes=9-3", "bytes=-0"]) {
      const refused = await get(range);
      expect(refused.status, range).toBe(416);
      expect(refused.headers.get("content-range"), range).toBe(`bytes */${size}`);
      expect(refused.headers.get("accept-ranges"), range).toBe("bytes");
    }
    // Another unit, or several ranges at once, gets the whole film, as RFC 9110 allows.
    for (const range of ["items=0-1", "bytes=0-1,4-5", "bytes=abc", "bytes=-"]) {
      const ignored = await get(range);
      expect(ignored.status, range).toBe(200);
      expect(Buffer.from(await ignored.arrayBuffer()), range).toEqual(bytes);
    }
    // A film is never served as an image, nor an image as a film, nor an unknown ID.
    const picture = await ingest({ kind: "image", alt: "Cover", dataUri: uri("image/png", png) });
    if (picture.kind !== "image") throw new Error("Missing image");
    expect((await harness.fetchHttp("GET", `/asset?id=${sent.artifactId}`)).status).toBe(404);
    expect((await harness.fetchHttp("GET", `/video?id=${picture.artifactId}`)).status).toBe(404);
    expect((await harness.fetchHttp("GET", "/video?id=vid_missing")).status).toBe(404);
  });

  it("refuses non-videos, relative paths, another machine and a low disk before writing anything", async () => {
    const { db, ingest, stored } = videoHost();
    const { dir, path } = await scratchFilm();
    const picture = join(dir, "cover.png");
    const notes = join(dir, "notes.txt");
    await writeFile(picture, png);
    await writeFile(notes, "ftyp is not at offset four in this file");
    await expect(ingest({ kind: "video", path: "film.mp4" }, { hostId: "server" })).rejects.toThrow(/absolute video path/);
    await expect(ingest({ kind: "video", path: picture }, { hostId: "server" })).rejects.toThrow(/MP4, MOV or WebM/);
    await expect(ingest({ kind: "video", path: notes }, { hostId: "server" })).rejects.toThrow(/MP4, MOV or WebM/);
    await expect(ingest({ kind: "video", path: dir }, { hostId: "server" })).rejects.toThrow(/nonempty video file/);
    await expect(ingest({ kind: "video", path }, { hostId: "laptop" })).rejects.toThrow(/another machine.*url/);
    await expect(ingest({ kind: "video", path })).rejects.toThrow(/another machine/);
    for (const invalid of [
      { kind: "video", path, url: "https://example.org/film.mp4" }, { kind: "video" },
      { kind: "video", url: "file:///film.mp4" }, { kind: "video", url: "/api/v1/plugins/../film" },
      { kind: "video", url: "https://example.org/film.mp4", poster: "https://example.org/a.png", posterUrl: "https://example.org/b.png" },
    ]) await expect(ingest(invalid)).rejects.toThrow();
    expect(await stored()).toEqual([]);
    expect(db.prepare("SELECT count(*) FROM artifacts").pluck().get()).toBe(0);

    const elsewhere = videoHost({ server: null });
    await expect(elsewhere.ingest({ kind: "video", path }, { hostId: "server" })).rejects.toThrow(/another machine/);
    const full = videoHost({ free: 100 * 1024 * 1024 });
    const path2 = join(dirname(path), "film2.mp4");
    await copyFile(path, path2);
    const { appendFile } = await import("node:fs/promises");
    await appendFile(path2, "x");
    await expect(full.ingest({ kind: "video", path: path2 }, { hostId: "server" })).rejects.toThrow(/256 MiB/);
    expect(await full.stored()).toEqual([]);
  }, 20_000);

  it("plays a URL where it is and stores a poster path through the image route", async () => {
    const { db, harness, ingest } = videoHost();
    harness.sdk.stub("files.read", async () => ({
      content: png.toString("base64"), contentEncoding: "base64", mimeType: "image/png",
      sizeBytes: png.length, path: "/work/poster.png", sha256: createHash("sha256").update(png).digest("hex"),
    }));
    const remote = await ingest({ kind: "video", url: "https://example.org/film.mp4", poster: "/work/poster.png" },
      { hostId: "laptop" });
    if (remote.kind !== "video") throw new Error("Missing video");
    expect(remote).toEqual({ kind: "video", url: "https://example.org/film.mp4",
      posterUrl: expect.stringMatching(/^\/api\/v1\/plugins\/agent-loop\/http\/asset\?id=art_/) });
    expect(harness.sdk.callsTo("files.read")).toEqual([[{ hostId: "laptop", path: "/work/poster.png" }]]);
    expect(harness.sdk.callsTo("system.config")).toHaveLength(0);
    expect(db.prepare("SELECT storage_kind FROM artifacts").pluck().all()).toEqual(["file"]);
    await expect(ingest({ kind: "video", url: "https://example.org/film.mp4", poster: "poster.png" }, { hostId: "laptop" }))
      .rejects.toThrow(/absolute poster/);
  });

  it("knows a film from its first bytes and parses one byte range", () => {
    const box = (brand: string) => Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftyp" + brand + "\0\0\0\0isom", "latin1")]);
    const ebml = (doc: string) => Buffer.concat([Buffer.from("1a45dfa3a3428681", "hex"), Buffer.from("4282" + "88", "hex"), Buffer.from(doc, "latin1")]);
    expect(sniffVideo(box("isom"))).toBe("video/mp4");
    expect(sniffVideo(box("mp42"))).toBe("video/mp4");
    expect(sniffVideo(box("qt  "))).toBe("video/quicktime");
    expect(sniffVideo(ebml("webm"))).toBe("video/webm");
    for (const other of [box("heic"), box("avif"), box("M4A "), ebml("matroska"), png, Buffer.from("ftyp"), Buffer.alloc(0)])
      expect(sniffVideo(other)).toBeNull();
    expect(byteRange(undefined, 10)).toBe("all");
    expect(byteRange("bytes=2-4", 10)).toEqual({ start: 2, end: 4 });
    expect(byteRange("Bytes = 2-", 10)).toEqual({ start: 2, end: 9 });
    expect(byteRange("bytes=0-0", 1)).toEqual({ start: 0, end: 0 });
    expect(byteRange("bytes=0-", 0)).toBeNull();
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
      inProgress: 0, expiredNeedsReview: 0, decided: 0, withdrawn: 0, byProject: { p: 4, b: 1 }, byThread: { thr: 3, other: 1 } });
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

describe("withdrawn decisions", () => {
  function createStore() {
    const { bb, harness } = createFakePluginHost({ pluginId: "agent-loop" });
    onTestFinished(() => harness.dispose());
    const db = bb.storage.database();
    bb.storage.migrate(db, [...MIGRATIONS]);
    const store = new DecisionStore(db, () => {});
    return { db, store, harness };
  }

  it("adds withdrawn status and handles lifecycle correctly", async () => {
    const { store } = createStore();
    const d = store.createDecision({
      projectId: "proj_1", projectName: "Project", agentName: "assistant", sourceKind: "native_async",
      subject: "Test", header: "H",
      visualArtifact: { kind: "markdown", markdown: "md" },
      options: [{ id: "opt1", key: "A", label: "Option 1", summary: "summary" } as any],
    });
    
    // Withdraw it
    store.markWithdrawn(d.id, "not needed");
    const d2 = store.getDecision(d.id)!;
    expect(d2.status).toBe("withdrawn");
    expect(d2.withdrawnReason).toBe("not needed");
    expect(d2.withdrawnAt).toBeTypeOf("number");
    
    // Attempting to modify withdrawn decisions fails
    expect(() => store.markReversed({ id: d.id, reversedToOptionId: "opt" })).toThrow("withdrawn");
    expect(() => store.recordAgentExpiredUpdate({ id: d.id, summary: "sum", customChoiceLabel: "l" })).toThrow("withdrawn");
    expect(() => store.markCommentsSent({ decisionId: d.id })).toThrow("withdrawn");
    expect(() => store.addCommentPin({ decisionId: d.id, text: "hey", xPct: 0, yPct: 0 })).toThrow("withdrawn");
    
    const counts = store.counts();
    expect(counts.withdrawn).toBe(1);
    expect(counts.decided).toBe(0);
    expect(counts.expired).toBe(0);
  });
});

describe("v0.4.0 migration, copy edits, structured redirects, and sketch persistence", () => {
  it("appends MIGRATIONS[3] without breaking v2 rows and keeps DecisionSummary slim", () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "agent-loop" });
    onTestFinished(() => harness.dispose());
    const db = bb.storage.database();
    bb.storage.migrate(db, [...MIGRATIONS.slice(0, 3)]);
    db.prepare(`INSERT INTO sequence_counters(name,value) VALUES('decision',1)`).run();
    db.prepare(`INSERT INTO decisions (
      id, short_num, project_id, project_name, thread_id, agent_name, source_kind, variant,
      subject, header, created_at, updated_at, option_previews_json, visual_artifact_json, options_json
    ) VALUES ('dec_v2', 1, 'p', 'Print', 'thr_0', 'design', 'native_async', 'stage',
      'V2 card', 'Old?', 100, 100, '[]', '{"kind":"markdown","markdown":"ok"}', '[]')`).run();

    bb.storage.migrate(db, [...MIGRATIONS]);
    const store = new DecisionStore(db);
    const d = store.getDecision("#1")!;
    expect(d.copyEdits).toEqual([]);
    expect(d.sketchUrl).toBeNull();
    const summary = store.listDecisions().items[0];
    expect(summary).not.toHaveProperty("copyEdits");
    expect(summary).not.toHaveProperty("sketchUrl");
  });

  it("dedupes copyEdits by (optionId, slotId), drops before === after no-ops, and persists sketchArtifactId", () => {
    const { store, create } = storeFixture();
    const d = create();
    expect(() => store.markDecided({
      id: d.id,
      optionId: "left",
      copyEdits: [{ optionId: "missing", slotId: "cta", label: "CTA", before: "Old", after: "New" }],
    })).toThrow();

    const decided = store.markDecided({
      id: d.id,
      optionId: "left",
      copyEdits: [
        { optionId: "left", slotId: "cta", label: "CTA", before: "Start", after: "Begin" },
        { optionId: "left", slotId: "cta", label: "CTA", before: "Begin", after: "Launch" },
        { optionId: null, slotId: "title", label: "Title", before: "Same", after: "Same" },
        { optionId: null, slotId: "sub", label: "Subtitle", before: "Old sub", after: "New sub" },
      ],
      sketchArtifactId: "art_deadbeef",
    }).decision;

    expect(decided.copyEdits).toEqual([
      { optionId: "left", slotId: "cta", label: "CTA", before: "Start", after: "Launch" },
      { optionId: null, slotId: "sub", label: "Subtitle", before: "Old sub", after: "New sub" },
    ]);
    expect(decided.sketchUrl).toBe("/api/v1/plugins/agent-loop/http/asset?id=art_deadbeef");
    expect(store.sketchArtifactId(d.id)).toBe("art_deadbeef");
    const event = decided.events.at(-1)!;
    expect(event.eventType).toBe("decided");
    expect(event.payload).toMatchObject({
      optionId: "left",
      copyEdits: decided.copyEdits,
      sketchArtifactId: "art_deadbeef",
    });
  });

  it("allows blank reason on markRejected with direction/tags/copyEdits/sketch and allows copy-edit/sketch sendComments", () => {
    const { store, create } = storeFixture();
    const d = create();

    const rejected = store.markRejected({
      id: d.id,
      reason: "   ",
      direction: "rethink",
      tags: ["too_wordy", "off_brand", "too_wordy"],
      copyEdits: [{ optionId: "right", slotId: "h1", label: "H1", before: "A", after: "B" }],
      sketchArtifactId: "art_sketch1",
      close: false,
    }).decision;

    expect(rejected.status).toBe("in_progress");
    expect(rejected.humanNote).toBeNull();
    expect(rejected.sketchUrl).toBe("/api/v1/plugins/agent-loop/http/asset?id=art_sketch1");
    expect(rejected.copyEdits).toEqual([{ optionId: "right", slotId: "h1", label: "H1", before: "A", after: "B" }]);
    expect(rejected.events.at(-1)?.payload).toMatchObject({
      reason: null,
      direction: "rethink",
      tags: ["too_wordy", "off_brand"],
      copyEdits: [{ optionId: "right", slotId: "h1", label: "H1", before: "A", after: "B" }],
      sketchArtifactId: "art_sketch1",
    });

    // sendComments succeeds with copy edits or sketch alone (no comment pins required)
    const d2 = create();
    const sent = store.markCommentsSent({
      decisionId: d2.id,
      copyEdits: [{ optionId: null, slotId: "cta", label: "CTA", before: "Go", after: "Run" }],
      sketchArtifactId: "art_sketch2",
    });
    expect(sent.changed).toBe(true);
    expect(sent.decision.copyEdits).toEqual([{ optionId: null, slotId: "cta", label: "CTA", before: "Go", after: "Run" }]);
    expect(sent.decision.sketchUrl).toBe("/api/v1/plugins/agent-loop/http/asset?id=art_sketch2");

    // Comment pin mutations are refused on decided and reversed cards, but allowed on expired cards
    const d3 = create();
    store.markDecided({ id: d3.id, optionId: "left" });
    expect(() => store.addCommentPin({ decisionId: d3.id, text: "Late pin", xPct: 10, yPct: 10 })).toThrow("closed");
    store.markReversed({ id: d3.id, reversedToOptionId: "right" });
    expect(() => store.addCommentPin({ decisionId: d3.id, text: "After reverse", xPct: 10, yPct: 10 })).toThrow("closed");

    const d4 = create();
    store.markExpired(d4.id);
    expect(store.addCommentPin({ decisionId: d4.id, text: "Expired pin", xPct: 10, yPct: 10 }).pin.text).toBe("Expired pin");
  });
});
