import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type Database from "better-sqlite3";
import { companyHealthSummarySchema, REALTIME_HEALTH_CHANNEL, TAGS } from "../contract";
import { createCollector, type CollectorOptions } from "./collector";
import { computeCompanyHealth } from "./scoring";
import type {
  CompanyHealthDetail,
  CompanyHealthSummary,
  MetricProvenance,
} from "../contract";

export interface HealthDecisionSnapshot {
  id: string;
  projectId: string;
  threadId: string | null;
  memberAddress: string | null;
  functionName: string | null;
  sourceKind: string;
  sourceRef: string | null;
  urgency: "normal" | "urgent";
  status: "open" | "in_progress" | "decided" | "expired" | "reversed" | "withdrawn";
  agentChosenOptionId: string | null;
  agentCustomChoiceLabel: string | null;
  createdAt: number;
  decidedAt: number | null;
  expiredAt: number | null;
  updatedAt: number;
}

export interface HealthDecisionSource {
  listDecisionsForHealth(projectId?: string): HealthDecisionSnapshot[];
}

export interface CompanyHealthResponse {
  companies: CompanyHealthSummary[];
  activeProjectId: string | null;
  detail: CompanyHealthDetail | null;
}

export interface SetProjectMetricInput {
  projectId: string;
  functionKey?: string | null;
  key: string;
  label: string;
  value: string;
  delta?: string;
  provenance: MetricProvenance;
  href?: string;
  ttlHours: number;
}

export interface DeleteProjectMetricInput {
  projectId: string;
  functionKey?: string | null;
  key: string;
}

export interface HealthEngine {
  getCompanyHealth(input: {
    projectId?: string | null;
    includeDormant?: boolean;
  }): Promise<CompanyHealthResponse>;
  setProjectMetric(input: SetProjectMetricInput): void;
  deleteProjectMetric(input: DeleteProjectMetricInput): void;
  invalidate(projectId?: string | null): void;
}

interface CachedProject {
  detail: CompanyHealthDetail;
  summary: CompanyHealthSummary;
  hidden: boolean;
  until: number;
}

export function createHealthEngine(deps: {
  bb: BbPluginApi;
  db: Database.Database;
  decisions: HealthDecisionSource;
  options?: CollectorOptions & { now?: () => number };
}): HealthEngine {
  const { bb, options = {} } = deps;
  const now = options.now ?? Date.now;
  const { collect, metrics } = createCollector(deps, options);
  const cache = new Map<string, CachedProject>();
  const ttl = 10_000;
  let all: { ids: string[]; until: number } | undefined;
  let pending: Promise<void> | undefined;
  let generation = 0;

  function invalidate(projectId?: string | null) {
    if (projectId) cache.delete(projectId);
    else cache.clear();
    generation++;
    pending = undefined;
    all = undefined;
  }

  function changed(projectId: string) {
    invalidate(projectId);
    // A missing transport must not make a committed mutation look like a failure.
    try { bb.rpc?.experimental_invalidate?.([TAGS.healthAll, TAGS.healthProject(projectId)]); } catch {}
    try { bb.realtime?.publish?.(REALTIME_HEALTH_CHANNEL, { projectId }); } catch {}
  }

  function valid(id: string, at: number) {
    const entry = cache.get(id);
    return entry && at >= entry.detail.computedAt && at < entry.until;
  }

  async function refresh(at: number, startGeneration: number) {
    const fresh = new Set([...cache.keys()].filter(id => valid(id, at)));
    const batch = await collect(null, fresh, at);
    if (startGeneration !== generation) return;
    for (const project of batch.projects) {
      const detail = computeCompanyHealth(project, at);
      let until = at + ttl;
      for (const { chip } of project.metrics) {
        if (chip.expiresAt != null && !chip.stale) until = Math.min(until, chip.expiresAt + 1);
      }
      cache.set(project.projectId, {
        detail, summary: companyHealthSummarySchema.parse(detail), hidden: !!project.manifest?.hidden, until,
      });
    }
    const ids = new Set(batch.ids);
    for (const id of cache.keys()) if (!ids.has(id)) cache.delete(id);
    all = { ids: batch.ids, until: at + ttl };
  }

  return {
    async getCompanyHealth({ projectId = null, includeDormant = false }) {
      // Every selection shares the switcher. Only collect missing or stale
      // projects, and retry if an invalidation overtakes that collection.
      const at = now();
      if (all && (at >= all.until || !all.ids.every(id => valid(id, at)))) all = undefined;
      while (!all) {
        const flight = pending ??= refresh(now(), generation);
        try {
          await flight;
        } finally {
          if (pending === flight) pending = undefined;
        }
      }
      // Read the list and selection together without yielding to invalidation.
      const companies = all.ids.flatMap(id => {
        const entry = cache.get(id);
        if (!entry) return [];
        const dormant = entry.summary.isDormant || entry.summary.status === "inactive";
        if (id !== projectId && (entry.hidden || (dormant && !includeDormant))) return [];
        return [entry.summary];
      });
      const rank = (c: CompanyHealthSummary) => c.status === "inactive" ? 3 : c.isDormant ? 2 : c.hasCrew ? 0 : 1;
      companies.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name) || a.projectId.localeCompare(b.projectId));
      const detail = cache.get(projectId ?? companies[0]?.projectId)?.detail ?? null;
      return { companies, activeProjectId: detail?.projectId ?? null, detail };
    },
    setProjectMetric(input) {
      metrics.set(input, now());
      changed(input.projectId);
    },
    deleteProjectMetric(input) {
      metrics.delete(input);
      changed(input.projectId);
    },
    invalidate,
  };
}
