import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type Database from "better-sqlite3";
import { z } from "zod";
import { metricProvenanceSchema, type MetricProvenance } from "../contract";
import type { DeleteProjectMetricInput, SetProjectMetricInput } from "./index";
import { HOUR, type HealthManifest, type Metric } from "./signals";
import { slug } from "./topology";

const timestamp = z.union([z.number().int().nonnegative(), z.iso.datetime({ offset: true }).transform(Date.parse)]);
const key = z.string().trim().min(1).max(80);
const label = z.string().trim().min(1).max(120);
const manifestSchema = z.strictObject({
  displayName: label.optional(),
  hidden: z.boolean().optional(),
  functionAliases: z.record(key, label).optional(),
  functionOrder: z.array(key).optional(),
  metrics: z.array(z.strictObject({
    key: key.optional(), functionKey: key.nullish(), label, value: z.string().min(1).max(80),
    provenance: metricProvenanceSchema, observedAt: timestamp, expiresAt: timestamp.nullish(),
    delta: z.string().max(40).optional(), href: z.string().max(500).optional(),
  })).optional(),
});

export type ManifestReader = (projectPath: string) => Promise<string | undefined>;

const readManifest: ManifestReader = async projectPath => {
  const dir = join(projectPath, ".bb");
  if (!(await lstat(dir)).isDirectory()) return;
  const file = await open(join(dir, "health.json"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 256 * 1024) return;
    return await file.readFile("utf8");
  } finally {
    await file.close();
  }
};

export function createManifestCache(read: ManifestReader = readManifest) {
  const cache = new Map<string, { at: number; manifest?: HealthManifest }>();
  return async (path: string, now: number): Promise<HealthManifest | undefined> => {
    if (!isAbsolute(path)) return;
    const cached = cache.get(path);
    if (cached && now >= cached.at && now < cached.at + 60_000) return cached.manifest;
    let manifest: HealthManifest | undefined;
    try {
      const raw = await read(path);
      if (raw) {
        const result = manifestSchema.safeParse(JSON.parse(raw));
        if (result.success) {
          const { metrics, ...options } = result.data;
          manifest = { ...options, metrics: metrics?.map(({ functionKey, ...chip }) => ({
            functionKey, chip: { ...chip, key: chip.key ?? (slug(chip.label) || chip.label), stale: false },
          })) };
        }
      }
    } catch {
      // A checkout, its optional manifest, or a valid JSON document may be absent.
    }
    cache.set(path, { at: now, manifest });
    return manifest;
  };
}

interface MetricRow {
  functionKey: string;
  key: string;
  label: string;
  value: string;
  delta: string | null;
  href: string | null;
  provenance: MetricProvenance;
  observedAt: number;
  expiresAt: number | null;
}

export function createMetricStore(db: Database.Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS project_metrics (
    project_id TEXT NOT NULL, function_key TEXT NOT NULL DEFAULT '', metric_key TEXT NOT NULL,
    label TEXT NOT NULL, value TEXT NOT NULL, delta TEXT, status_nudge TEXT, provenance TEXT NOT NULL,
    href TEXT, observed_at INTEGER NOT NULL, expires_at INTEGER,
    PRIMARY KEY (project_id, function_key, metric_key)
  )`);
  const upsert = db.prepare(`INSERT INTO project_metrics
    (project_id, function_key, metric_key, label, value, delta, provenance, href, observed_at, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (project_id, function_key, metric_key) DO UPDATE SET
      label=excluded.label, value=excluded.value, delta=excluded.delta, provenance=excluded.provenance,
      href=excluded.href, observed_at=excluded.observed_at, expires_at=excluded.expires_at`);
  const remove = db.prepare(`DELETE FROM project_metrics
    WHERE project_id = ? AND function_key = ? AND metric_key = ?`);
  const select = db.prepare<[string], MetricRow>(`SELECT function_key AS functionKey, metric_key AS key,
    label, value, delta, provenance, href, observed_at AS observedAt, expires_at AS expiresAt
    FROM project_metrics WHERE project_id = ? ORDER BY function_key, metric_key`);
  return {
    set(input: SetProjectMetricInput, now: number) {
      upsert.run(input.projectId, input.functionKey ?? "", input.key, input.label, input.value,
        input.delta ?? null, input.provenance, input.href ?? null, now, now + input.ttlHours * HOUR);
    },
    delete(input: DeleteProjectMetricInput) {
      remove.run(input.projectId, input.functionKey ?? "", input.key);
    },
    list(projectId: string, now: number, manifest?: HealthManifest): Metric[] {
      const metrics = new Map<string, Metric>();
      function include({ functionKey, chip }: Metric) {
        const { href, expiresAt, ...rest } = chip;
        // A metric is evidence, never a score input. Only expose web links.
        metrics.set(JSON.stringify([functionKey ?? "", chip.key]), {
          functionKey, chip: { ...rest, expiresAt: expiresAt ?? null,
            ...(href && /^https?:\/\//i.test(href) ? { href } : {}),
            stale: expiresAt != null && now > expiresAt },
        });
      }
      for (const metric of manifest?.metrics ?? []) include(metric);
      for (const { functionKey, delta, href, ...chip } of select.all(projectId)) {
        include({ functionKey, chip: { ...chip, stale: false,
          ...(delta != null ? { delta } : {}), ...(href ? { href } : {}) } });
      }
      return [...metrics.values()];
    },
  };
}
