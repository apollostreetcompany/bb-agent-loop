import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { byteRange, createArtifacts, hasLocalPathOrErrno, redactLocalPaths, sanitizePublicError } from "../lib/artifacts";
import Database from "better-sqlite3";
import { mkdtemp, mkdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
const WEBP_1X1 = Buffer.from(
  "UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA",
  "base64",
);
const JPEG_1X1 = Buffer.from(
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wAALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8Af//Z",
  "base64",
);

const ARTIFACTS_SCHEMA = `CREATE TABLE artifacts (
  id TEXT PRIMARY KEY, sha256 TEXT NOT NULL, mime_type TEXT NOT NULL, storage_kind TEXT NOT NULL,
  content_text TEXT, file_path TEXT, size_bytes INTEGER NOT NULL, created_at INTEGER NOT NULL,
  UNIQUE(sha256, mime_type)
)`;

describe("artifacts", () => {
  let workDir: string;
  const openDbs: Database.Database[] = [];

  beforeEach(async () => {
    workDir = await mkdtemp(join(tmpdir(), "bb-agent-loop-test-"));
  });

  afterEach(async () => {
    while (openDbs.length) {
      openDbs.pop()!.close();
    }
    await rm(workDir, { recursive: true, force: true });
  });

  function createDb(subDir: string) {
    const dir = join(workDir, subDir);
    return {
      dir,
      async open() {
        await mkdir(dir, { recursive: true });
        const db = new Database(join(dir, "data.db"));
        openDbs.push(db);
        db.exec(ARTIFACTS_SCHEMA);
        return db;
      },
    };
  }

  it("byteRange malformed syntax returns all", () => {
    expect(byteRange("bytes=abc", 1000)).toBe("all");
    expect(byteRange("bytes=1-2", 1000)).toEqual({ start: 1, end: 2 });
    expect(byteRange("bytes=99999-", 100)).toBeNull();
  });

  it("gcUnusedAssets keeps referenced files and deletes old orphans", async () => {
    const { dir, open } = createDb("gc");
    const db = await open();
    const bb = { pluginId: "test", http: { route: vi.fn() } } as any;
    const assetsDir = join(dir, "assets");
    await mkdir(assetsDir, { recursive: true });

    const artifacts = createArtifacts(bb, db);

    const referencedFile = join(assetsDir, "referenced.png");
    const oldOrphan = join(assetsDir, "orphan.png");
    const recentOrphan = join(assetsDir, "recent.png");

    await writeFile(referencedFile, "ref");
    await writeFile(oldOrphan, "old");
    await writeFile(recentOrphan, "recent");

    const now = Date.now();
    await utimes(oldOrphan, new Date(now - 10 * 60 * 1000), new Date(now - 10 * 60 * 1000));
    await utimes(recentOrphan, new Date(now), new Date(now));

    db.prepare(
      `INSERT INTO artifacts (id, sha256, mime_type, storage_kind, file_path, size_bytes, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run("id1", "hash1", "image/png", "file", referencedFile, 3, 0);

    const result = await artifacts.gcUnusedAssets(false);
    expect(result.deletedCount).toBe(1);

    await expect(stat(referencedFile)).resolves.toBeTruthy();
    await expect(stat(recentOrphan)).resolves.toBeTruthy();
    await expect(stat(oldOrphan)).rejects.toThrow();
  });

  it("APFS clone dedupe bypasses FREE_FLOOR", async () => {
    const { dir, open } = createDb("clone");
    const db = await open();
    const bb = {
      pluginId: "test",
      http: { route: vi.fn() },
      sdk: { system: { config: async () => ({ primaryHostId: "local" }) } },
    } as any;

    const artifacts = createArtifacts(bb, db, { freeBytes: async () => 10 * 1024 * 1024 * 1024 });
    await mkdir(join(dir, "assets"), { recursive: true });

    const sourceVideo = join(dir, "source.mp4");
    const magic = Buffer.alloc(16);
    magic.writeUInt32BE(16, 0);
    magic.write("ftyp", 4);
    magic.write("mp42", 8);
    await writeFile(sourceVideo, magic);

    const result1 = await artifacts.ingest({ kind: "video", path: sourceVideo }, { hostId: "local" });
    expect("artifactId" in result1 && result1.artifactId).toBeTruthy();

    const result2 = await artifacts.ingest({ kind: "video", path: sourceVideo }, { hostId: "local" });
    if ("artifactId" in result1 && "artifactId" in result2) {
      expect(result2.artifactId).toBe(result1.artifactId);
    }
  });

  it("saveSketchDataUri validates PNG/JPEG/WebP, enforces 5 MiB cap, stores content-addressed, and protects from GC", async () => {
    const { open } = createDb("sketch");
    const db = await open();
    const bb = { pluginId: "agent-loop", http: { route: vi.fn() } } as any;
    const artifacts = createArtifacts(bb, db);

    for (const [mime, bytes] of [
      ["image/png", PNG_1X1],
      ["image/jpeg", JPEG_1X1],
      ["image/webp", WEBP_1X1],
    ] as const) {
      const dataUri = `data:${mime};base64,${bytes.toString("base64")}`;
      const saved = await artifacts.saveSketchDataUri(dataUri);
      expect(saved.artifactId).toMatch(/^art_/);
      expect(saved.url).toBe(`/api/v1/plugins/agent-loop/http/asset?id=${saved.artifactId}`);
      expect(saved.mimeType).toBe(mime);
      await expect(stat(saved.filePath)).resolves.toBeTruthy();

      const loaded = await artifacts.readSketchAsset(saved.artifactId);
      expect(loaded).toMatchObject({
        artifactId: saved.artifactId,
        url: saved.url,
        filePath: saved.filePath,
        mimeType: mime,
      });
      expect(loaded?.bytes).toEqual(bytes);
    }

    // Deduplicates identical PNG sketches
    const pngUri = `data:image/png;base64,${PNG_1X1.toString("base64")}`;
    const first = await artifacts.saveSketchDataUri(pngUri);
    const second = await artifacts.saveSketchDataUri(pngUri);
    expect(second).toEqual(first);

    // Backdate mtime and ensure GC keeps the referenced sketch
    const past = new Date(Date.now() - 10 * 60 * 1000);
    await utimes(first.filePath, past, past);
    expect(await artifacts.gcUnusedAssets(false)).toEqual({ deletedCount: 0 });
    await expect(stat(first.filePath)).resolves.toBeTruthy();

    // Rejects SVG, GIF, mismatched MIME magic bytes, invalid base64, and > 5 MiB payloads
    const svgUri = `data:image/svg+xml;base64,${Buffer.from("<svg/>").toString("base64")}`;
    const gifUri = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==";
    const mismatchedUri = `data:image/jpeg;base64,${PNG_1X1.toString("base64")}`;
    const oversized = Buffer.alloc(5 * 1024 * 1024 + 1);
    PNG_1X1.copy(oversized);
    const oversizedUri = `data:image/png;base64,${oversized.toString("base64")}`;

    for (const bad of [svgUri, gifUri, mismatchedUri, oversizedUri, "data:image/png;base64,not_valid!", "https://example.org/a.png"]) {
      await expect(artifacts.saveSketchDataUri(bad)).rejects.toThrow();
    }
    await expect(artifacts.saveSketchDataUri("data:image/png;base64,")).rejects.toThrow("Supply a nonempty sketch image up to 5 MiB.");
  });

  it("detects and redacts file:// URLs, UNC paths, colon-prefixed paths, parenthesized paths, quoted/spaced paths, and relative paths while preserving ordinary slash prose and BB routes", () => {
    const userRoot = "/" + "Users";
    for (const sample of [
      `file://${userRoot}/alice/secret.png`,
      `Failed at [${userRoot}/alice/app.ts]`,
      `Error (${userRoot}/alice/data.db)`,
      `[1]:${userRoot}/alice/secret.png`,
      `err:/srv/private/stack.ts`,
      `Cannot open ${userRoot}/alice/Projects (Draft)/plan.md`,
      `Cannot open ${userRoot}/alice/Projects (Draft)/cover (v2).png`,
      "Cannot open \\\\fileserver\\share\\secret.docx",
      "Read \"\\\\corp-fs\\shared docs\\budget q4.xlsx\"",
      `Open '${userRoot}/alice/My Project/secret file.png'`,
      `Open "${userRoot}/alice/My Project/draft v2.pdf"`,
      "Opened (~/private/key.pem)",
      "Read [C:\\Work\\My Folder\\secret.png]",
      "Cannot read /srv/private/My Docs/file v2.txt",
      "Could not read proofs/private-name.png",
      "Look at assets/Projects (Draft)/cover.png",
      "Look at ../proofs/private.pdf",
      "Look at ./secret/file.png",
      "Look at \"../my proofs/private v2.pdf\"",
      "Could not read proofs/企画/秘密.png",
      `Cannot open ${userRoot}/名/企画/秘密.png`,
      `Cannot open ${userRoot}/名/企画 (案)/秘密.png`,
      "Open 'proofs/企画/秘密 ファイル.png'",
      "Look at ~/企画/秘密.png",
      "Look at ~/Documents/Project Finch",
      "Look at ~/Documents/Design for Project Finch",
      "Look at ~/Documents/Sales & Marketing",
      "Look at ~/Documents/Client's Project Finch",
      "Look at ~/Documents/O’Brien’s Brief.pdf",
      "Look at ~/Downloads/[Draft] Project Finch.pdf",
      "Look at ~/Downloads/[Draft] Project Finch",
      "Look at ~/Library/Application\\ Support/ProjectFinch/Final\\ Proof.pdf",
      `Look at ${userRoot}/alice/Client\\'s\\ Docs/Proposal\\ \\(v2\\)/brief.pdf`,
      `Look at ${userRoot}/alice/.bb/plugins/private-example/assets/brief.pdf`,
      `Load http://localhost:5173/@fs${userRoot}/alice/project/src/app.tsx`,
      `Load http://localhost:5173/@fs${userRoot}/alice/Client's%20Project%20Finch.pdf`,
      "Load file:///srv/Client's%20Project%20Finch.pdf",
      `Load http://localhost:5173/open?path=%2F${userRoot.slice(1)}%2Falice%2Fsecret.png`,
      "Load http://localhost:5173/open?path=C%3A%2FWork%2Fsecret.png",
      "Look at ~/Library/Mobile Documents/com~apple~CloudDocs/Finch/brief.pdf",
      "Look at ../企画/秘密.pdf",
      "Read \\\\サーバー\\共有\\企画\\秘密.docx",
      "Cannot open /私/企画/秘密.png",
    ]) {
      expect(hasLocalPathOrErrno(sample), sample).toBe(true);
      expect(sanitizePublicError(new Error(sample), "Safe fallback.")).toBe("Safe fallback.");
    }

    expect(redactLocalPaths(`See http://localhost:5173/@fs${userRoot}/alice/project/src/app.tsx and https://example.org/docs/guide`))
      .toBe("See [redacted path] and https://example.org/docs/guide");
    expect(redactLocalPaths(`See http://localhost:5173/open?path=%2F${userRoot.slice(1)}%2Falice%2Fsecret.png`))
      .toBe("See [redacted path]");
    expect(redactLocalPaths(`See (http://localhost:5173/@fs${userRoot}/alice/Projects%20(Draft)/app.tsx)`))
      .toBe("See ([redacted path])");
    expect(redactLocalPaths("See ~/Downloads/[Draft] Project Finch.pdf and open it"))
      .toBe("See [redacted path] and open it");
    expect(redactLocalPaths("See [~/Downloads/[Draft] Project Finch.pdf] and open it"))
      .toBe("See [[redacted path]] and open it");
    expect(redactLocalPaths("See ~/Downloads/[Draft] Project Finch, then update the header."))
      .toBe("See [redacted path], then update the header.");
    expect(redactLocalPaths("See ~/Downloads/Invoice #42 $100 50% a=b+c@home.pdf and open it"))
      .toBe("See [redacted path] and open it");
    expect(redactLocalPaths("See file:///srv/[Draft]%20Finch/Report%20%231%20(v2).png and open it"))
      .toBe("See [redacted path] and open it");
    expect(redactLocalPaths("See [file:///srv/[Draft]%20Finch/Report.png]"))
      .toBe("See [[redacted path]]");
    expect(redactLocalPaths("See ~/Library/Application\\ Support/ProjectFinch/Final\\ Proof.pdf and open it"))
      .toBe("See [redacted path] and open it");
    expect(redactLocalPaths(`See ${userRoot}/alice/Client\\'s\\ Docs/Proposal\\ \\(v2\\)/brief.pdf and open it`))
      .toBe("See [redacted path] and open it");
    expect(redactLocalPaths("See ~/Library/Application\\ Support/ProjectFinch/Final\\ Proof, then update the header."))
      .toBe("See [redacted path], then update the header.");
    expect(redactLocalPaths("See proofs/Client\\'s\\ Docs/Final\\ Proof.pdf and open it"))
      .toBe("See [redacted path] and open it");
    expect(redactLocalPaths("Read [C:\\Work\\[Draft]\\secret.png]"))
      .toBe("Read [[redacted path]]");
    expect(redactLocalPaths("See ~/Documents/Brief, Project Finch.pdf"))
      .toBe("See [redacted path]");
    expect(redactLocalPaths("See ~/Documents/Clients, Q4/Brief, Project Finch.pdf"))
      .toBe("See [redacted path]");
    expect(redactLocalPaths("See ~/Documents/Brief; v1.2 {Q4}!.pdf and open it"))
      .toBe("See [redacted path] and open it");
    expect(redactLocalPaths("See ~/Documents/Brief, Project Finch.pdf, then update the header."))
      .toBe("See [redacted path], then update the header.");
    expect(redactLocalPaths("See ~/Documents/A.pdf, then open notes.txt"))
      .toBe("See [redacted path], then open notes.txt");
    expect(redactLocalPaths("Review ~/Downloads/Example.com - Project Finch.pdf before sending"))
      .toBe("Review [redacted path] before sending");
    expect(redactLocalPaths("Review ~/Downloads/Example.com, Project Finch.pdf before sending"))
      .toBe("Review [redacted path] before sending");
    expect(redactLocalPaths("Check ~/Documents/A.pdf, then open notes.txt"))
      .toBe("Check [redacted path], then open notes.txt");
    expect(redactLocalPaths("See proofs/Clients, Q4/Brief, Project Finch.pdf, then open notes.txt"))
      .toBe("See [redacted path], then open notes.txt");
    expect(redactLocalPaths("See file:///srv/Client's%20Project%20Finch.pdf and open it"))
      .toBe("See [redacted path] and open it");
    expect(redactLocalPaths("See 'file:///srv/Client's%20Finch.pdf' and 'file:///srv/Clients'%20Finch.pdf'"))
      .toBe("See '[redacted path]' and '[redacted path]'");
    expect(redactLocalPaths("See file:///srv/Clients'/Finch.pdf and file:///srv/(Client's%20Draft)/Finch.pdf"))
      .toBe("See [redacted path] and [redacted path]");
    expect(redactLocalPaths(`See http://localhost:5173/@fs${userRoot}/alice/Client's%20Project%20Finch.pdf and open it`))
      .toBe("See [redacted path] and open it");
    expect(redactLocalPaths(`See 'http://localhost:5173/@fs${userRoot}/alice/Client's%20Project%20Finch.pdf'`))
      .toBe("See '[redacted path]'");

    expect(redactLocalPaths(`See ${userRoot}/alice/.bb/plugins/private-example/assets/brief.pdf`))
      .toBe("See [redacted path]");
    expect(redactLocalPaths(`See ${userRoot}/alice/My App (Dev)/plugins/private-example/assets/brief.pdf`))
      .toBe("See [redacted path]");
    expect(redactLocalPaths("See ~/Documents/Client's Project Finch"))
      .toBe("See [redacted path]");
    expect(redactLocalPaths("See ~/Documents/Client's Project Finch, then update the header."))
      .toBe("See [redacted path], then update the header.");
    expect(redactLocalPaths("See ~/Documents/O'Brien's Brief.pdf and open the deck"))
      .toBe("See [redacted path] and open the deck");
    expect(redactLocalPaths("See ~/Documents/Client’s Project Finch, then check ~/Documents/Client's Folder/drafts/v2"))
      .toBe("See [redacted path], then check [redacted path]");
    expect(redactLocalPaths("Open \"~/Documents/Client's Project Finch\" and '~/Documents/O'Brien's Team'"))
      .toBe("Open \"[redacted path]\" and '[redacted path]'");
    expect(redactLocalPaths("See file:///srv/Projects%20(Draft)/Finch.png"))
      .toBe("See [redacted path]");
    expect(redactLocalPaths("See (file:///srv/Projects%20(Draft)/Finch.png) and open it"))
      .toBe("See ([redacted path]) and open it");
    expect(redactLocalPaths("See foo/Projects%20(Draft)/../Finch.png and open it"))
      .toBe("See [redacted path] and open it");
    expect(redactLocalPaths("Open ~/Documents/Project Finch, and ~/Library/Mobile Documents/com~apple~CloudDocs/Finch/brief.pdf"))
      .toBe("Open [redacted path], and [redacted path]");
    expect(redactLocalPaths("Check ~/Documents/Project Finch."))
      .toBe("Check [redacted path].");
    expect(redactLocalPaths("See ~/Documents/Design for Project Finch"))
      .toBe("See [redacted path]");
    expect(redactLocalPaths("See ~/Documents/Sales & Marketing"))
      .toBe("See [redacted path]");
    expect(redactLocalPaths("See ~/Documents/Design for Project Finch, then update the header."))
      .toBe("See [redacted path], then update the header.");
    expect(redactLocalPaths("See (~/Documents/Design for Project Finch) and /api/v1/plugins/agent-loop/http/asset?id=art_1"))
      .toBe("See ([redacted path]) and /api/v1/plugins/agent-loop/http/asset?id=art_1");
    expect(redactLocalPaths("See ~/Documents/Sales & Marketing/ and open the deck"))
      .toBe("See [redacted path] and open the deck");
    expect(redactLocalPaths("See ~/Documents/Sales & Marketing.pdf and open the deck"))
      .toBe("See [redacted path] and open the deck");
    expect(redactLocalPaths("See ~/Library/Mobile Documents/com~apple~CloudDocs/Finch/brief.pdf"))
      .toBe("See [redacted path]");
    expect(redactLocalPaths("See ~/Documents/Proposal for Finch.pdf"))
      .toBe("See [redacted path]");
    expect(redactLocalPaths("See ~/Documents/Proposal for Finch.pdf and open the deck"))
      .toBe("See [redacted path] and open the deck");
    expect(redactLocalPaths("See ~/Documents/Copy of the Budget and Plan (v2).xlsx and open the deck"))
      .toBe("See [redacted path] and open the deck");
    expect(redactLocalPaths("Review proofs/Proposal for Finch.pdf and open the deck"))
      .toBe("Review [redacted path] and open the deck");
    expect(redactLocalPaths("See ~/Documents/Design for Project Finch/"))
      .toBe("See [redacted path]");
    expect(redactLocalPaths("See ~/Documents/Design for Project Finch/ and open the deck"))
      .toBe("See [redacted path] and open the deck");
    expect(redactLocalPaths("See ~/Documents/Design for Project Finch/drafts/v2, then open the deck"))
      .toBe("See [redacted path], then open the deck");
    expect(redactLocalPaths("Review ~/Documents/Design for Project Finch/ and ~/Documents/Design for Project Finch/drafts/v2"))
      .toBe("Review [redacted path] and [redacted path]");

    // Ordinary prose with slash separators and MIME types must stay untouched
    for (const benign of [
      "Use Save / Cancel instead of Yes / No.",
      "PNG/JPEG/WebP and HTML/SVG",
      "MIME type image/png is supported",
      "保存 / キャンセル または はい / いいえ",
    ]) {
      expect(hasLocalPathOrErrno(benign), benign).toBe(false);
      expect(redactLocalPaths(benign)).toBe(benign);
    }

    const mixed = `See (${userRoot}/alice/Projects (Draft)/plan.md), [${userRoot}/alice/doc.md], [1]:${userRoot}/alice/x.ts, \\\\fileserver\\share\\doc.pdf, '${userRoot}/alice/My Project/secret file.png', proofs/private-name.png, proofs/企画/秘密.png, ${userRoot}/名/企画/秘密.png, ../proofs/private.pdf, ./secret/file.png, and file:///srv/tmp/a.png but keep /api/v1/plugins/agent-loop/http/asset?id=art_1, /plugins/agent-loop/decisions/decision/dec_1, and https://example.org/dir/秘密.png`;
    const redacted = redactLocalPaths(mixed);
    expect(redacted).toContain("[redacted path]");
    expect(redacted).not.toContain("Projects (Draft)");
    expect(redacted).not.toContain("plan.md");
    expect(redacted).not.toContain("alice/doc.md");
    expect(redacted).not.toContain("alice/x.ts");
    expect(redacted).not.toContain("fileserver");
    expect(redacted).not.toContain("secret file.png");
    expect(redacted).not.toContain("private-name.png");
    expect(redacted).not.toContain("proofs/企画/秘密.png");
    expect(redacted).not.toContain(`${userRoot}/名/企画/秘密.png`);
    expect(redacted).not.toContain("private.pdf");
    expect(redacted).not.toContain("secret/file.png");
    expect(redacted).not.toContain("file://");
    expect(redacted).toContain("/api/v1/plugins/agent-loop/http/asset?id=art_1");
    expect(redacted).toContain("/plugins/agent-loop/decisions/decision/dec_1");
    expect(redacted).toContain("https://example.org/dir/秘密.png");
  });
});
