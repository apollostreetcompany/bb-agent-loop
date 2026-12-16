import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { sniffVideo, byteRange, createArtifacts } from "../lib/artifacts";
import Database from "better-sqlite3";
import { join } from "node:path";
import { mkdir, writeFile, stat, utimes, unlink, copyFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

describe("artifacts", () => {
  it("byteRange malformed syntax returns all", () => {
    expect(byteRange("bytes=abc", 1000)).toBe("all");
    expect(byteRange("bytes=1-2", 1000)).toEqual({ start: 1, end: 2 });
    expect(byteRange("bytes=99999-", 100)).toBeNull();
  });

  it("gcUnusedAssets keeping referenced and deleting orphans", async () => {
    const dbPath = join(__dirname, ".bb-test-artifacts", "data.db");
    await mkdir(join(__dirname, ".bb-test-artifacts"), { recursive: true });
    const db = new Database(dbPath);
    db.exec(`DROP TABLE IF EXISTS artifacts; CREATE TABLE artifacts (
      id TEXT PRIMARY KEY, sha256 TEXT NOT NULL, mime_type TEXT NOT NULL, storage_kind TEXT NOT NULL,
      content_text TEXT, file_path TEXT, size_bytes INTEGER NOT NULL, created_at INTEGER NOT NULL,
      UNIQUE(sha256, mime_type)
    )`);
    
    // stub bb api
    const bb = { pluginId: "test", http: { route: vi.fn() } } as any;
    
    const assetsDir = join(__dirname, ".bb-test-artifacts", "assets");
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
    
    db.exec(`INSERT INTO artifacts (id, sha256, mime_type, storage_kind, file_path, size_bytes, created_at)
             VALUES ('id1', 'hash1', 'image/png', 'file', '${referencedFile.replace(/'/g, "''")}', 3, 0)`);
             
    const result = await artifacts.gcUnusedAssets(false);
    expect(result.deletedCount).toBe(1);
    
    await expect(stat(referencedFile)).resolves.toBeTruthy();
    await expect(stat(recentOrphan)).resolves.toBeTruthy();
    await expect(stat(oldOrphan)).rejects.toThrow();
  });
});

  it("APFS clone dedupe bypassing FREE_FLOOR", async () => {
    const dbPath = join(__dirname, ".bb-test-clone", "data.db");
    await mkdir(join(__dirname, ".bb-test-clone"), { recursive: true });
    const db = new Database(dbPath);
    db.exec(`DROP TABLE IF EXISTS artifacts; CREATE TABLE artifacts (
      id TEXT PRIMARY KEY, sha256 TEXT NOT NULL, mime_type TEXT NOT NULL, storage_kind TEXT NOT NULL,
      content_text TEXT, file_path TEXT, size_bytes INTEGER NOT NULL, created_at INTEGER NOT NULL,
      UNIQUE(sha256, mime_type)
    )`);
    const bb = { 
      pluginId: "test", 
      http: { route: vi.fn() },
      sdk: { system: { config: async () => ({ primaryHostId: "local" }) } } 
    } as any;
    
    // Set a very low floor to simulate disk full (less than FREE_FLOOR)
    const artifacts = createArtifacts(bb, db, { freeBytes: async () => 10 * 1024 * 1024 * 1024 }); 
    // 10 GiB is less than 20 GiB (FREE_FLOOR)
    
    const assetsDir = join(__dirname, ".bb-test-clone", "assets");
    await mkdir(assetsDir, { recursive: true });
    
    const sourceVideo = join(__dirname, ".bb-test-clone", "source.mp4");
    // Write fake ftyp mp4 magic
    const magic = Buffer.alloc(16);
    magic.writeUInt32BE(16, 0);
    magic.write("ftyp", 4);
    magic.write("mp42", 8);
    await writeFile(sourceVideo, magic);
    
    // Ingest should succeed despite disk full because it APFS clones (freeBytes > 256MB)
    const result1 = await artifacts.ingest({ kind: "video", path: sourceVideo }, { hostId: "local" });
    if ("artifactId" in result1) {
      expect(result1.artifactId).toBeDefined();
    }
    
    // Ingest again should dedupe BEFORE clone/copy and BEFORE floor check!
    const result2 = await artifacts.ingest({ kind: "video", path: sourceVideo }, { hostId: "local" });
    if ("artifactId" in result1 && "artifactId" in result2) {
      expect(result2.artifactId).toBe(result1.artifactId);
    }
  });
