import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type Database from "better-sqlite3";
import type { HealthDecisionSource } from "./index";
import { createManifestCache, createMetricStore, type ManifestReader } from "./metrics-store";
import { pluginSignals } from "./plugins";
import { DAY, type Interaction, type ProjectSignals, type ThreadSignal } from "./signals";

type Sdk = BbPluginApi["sdk"];
type Thread = Awaited<ReturnType<Sdk["threads"]["list"]>>[number];

export interface CollectorOptions {
  readManifest?: ManifestReader;
  rpcTimeoutMs?: number;
}

async function optional<T>(read: () => Promise<T>): Promise<T | undefined> {
  try { return await read(); } catch { return undefined; }
}

async function listThreads(sdk: Sdk, projectId: string | null) {
  const threads = new Map<string, Thread>();
  const limit = 500;
  for (let offset = 0; ; offset += limit) {
    const page = await sdk.threads.list({
      ...(projectId ? { projectId } : {}), archived: false, includeHidden: true, limit, offset,
    });
    const before = threads.size;
    for (const thread of page) threads.set(thread.id, thread);
    if (page.length < limit || threads.size === before) break;
  }
  return [...threads.values()].filter(t => t.archivedAt == null && t.deletedAt == null);
}

async function deliveryFailures(sdk: Sdk) {
  const rows = await optional(() => sdk.threads.queue.list());
  const counts = new Map<string, number>();
  for (const row of rows ?? []) {
    if (row.state === "failed_retrying" || row.state === "failed_exhausted") {
      counts.set(row.threadId, (counts.get(row.threadId) ?? 0) + 1);
    }
  }
  return counts;
}

async function recentEvents(sdk: Sdk, threadId: string, now: number) {
  const turns: number[] = [], providerErrors: number[] = [];
  const timeouts = new Map<string, Interaction>();
  const seen = new Set<string>();
  let beforeSeq: string | undefined;
  for (;;) {
    const rows = await optional(() => sdk.threads.events.list({
      threadId, types: ["turn/completed", "provider/error", "system/interaction/lifecycle"],
      order: "desc", limit: "100", ...(beforeSeq ? { beforeSeq } : {}),
    }));
    if (!rows?.length) break;
    for (const row of rows) {
      if (row.createdAt > now) continue;
      if (row.type === "turn/completed" && (!row.data?.status || row.data.status === "completed")) {
        turns.push(row.createdAt);
      } else if (row.type === "provider/error") {
        providerErrors.push(row.createdAt);
      } else if (row.type === "system/interaction/lifecycle") {
        const item = row.data.interaction;
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        if (item.status === "interrupted" && item.statusReason === "timeout") {
          timeouts.set(item.id, { id: item.id, kind: item.payload.kind === "approval" ? "approval" : "question",
            createdAt: row.createdAt, timedOutAt: row.createdAt });
        }
      }
    }
    const oldest = rows[rows.length - 1];
    if (rows.length < 100 || oldest.createdAt < now - 7 * DAY ||
        (beforeSeq != null && oldest.seq >= Number(beforeSeq))) break;
    beforeSeq = String(oldest.seq);
  }
  return { turns, providerErrors, timeouts };
}

async function collectThread(sdk: Sdk, row: Thread, now: number): Promise<ThreadSignal> {
  const [{ turns, providerErrors, timeouts }, interactions] = await Promise.all([
    recentEvents(sdk, row.id, now),
    row.hasPendingInteraction ? optional(() => sdk.threads.interactions.list({ threadId: row.id })) : [],
  ]);
  for (const item of interactions ?? []) {
    const kind = item.payload.kind === "approval" ? "approval" : "question";
    if (item.status === "pending") {
      timeouts.set(item.id, { id: item.id, createdAt: item.createdAt, kind });
    } else if (item.status === "interrupted" && item.statusReason === "timeout") {
      timeouts.set(item.id, { id: item.id, createdAt: item.createdAt, kind,
        timedOutAt: item.resolvedAt ?? item.expiresAt ?? item.createdAt });
    }
  }
  return { id: row.id, title: row.title ?? row.titleFallback, updatedAt: row.updatedAt, status: row.status,
    pendingUnknown: row.hasPendingInteraction && interactions == null,
    turns, providerErrors, interactions: [...timeouts.values()], deliveryFailures: 0 };
}

// BB exposes filtered event pages per thread only. Bound the number in flight
// across the whole fleet, without serializing projects or fetching transcripts.
async function collectThreads(sdk: Sdk, rows: Thread[], now: number) {
  const signals = new Array<ThreadSignal>(rows.length);
  let next = 0;
  async function worker() {
    while (next < rows.length) {
      const index = next++;
      signals[index] = await collectThread(sdk, rows[index], now);
    }
  }
  await Promise.all(Array.from({ length: Math.min(16, rows.length) }, worker));
  const byProject = new Map<string, ThreadSignal[]>();
  rows.forEach(({ projectId }, i) => {
    const group = byProject.get(projectId) ?? [];
    group.push(signals[i]);
    byProject.set(projectId, group);
  });
  return byProject;
}

export function createCollector(deps: { bb: BbPluginApi; db: Database.Database; decisions: HealthDecisionSource },
  options: CollectorOptions) {
  const metrics = createMetricStore(deps.db);
  const getManifest = createManifestCache(options.readManifest);

  async function collect(projectId: string | null, cached: ReadonlySet<string>, now: number) {
    const { bb } = deps;
    const roster = await optional(() => bb.sdk.projects.list({ includePersonal: false }));
    const projects = (roster ?? []).filter(p => p.kind === "standard"
      && (!("deletedAt" in p) || p.deletedAt == null) && (!projectId || p.id === projectId));
    const ids = projects.map(p => p.id);
    const missing = projects.filter(p => !cached.has(p.id));
    const wanted = new Set(missing.map(p => p.id));
    if (!missing.length) return { ids, projects: [] };
    const scope = missing.length === 1 ? missing[0].id : null;
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), options.rpcTimeoutMs ?? (scope ? 1_500 : 3_000));
    try {
      const plugins = pluginSignals(bb, abort.signal);
      const crews = plugins.listCrews(scope);
      const threads = listThreads(bb.sdk, scope).then(rows =>
        collectThreads(bb.sdk, rows.filter(t => wanted.has(t.projectId)), now));
      const failed = deliveryFailures(bb.sdk);
      const host = missing.some(p => p.sources?.length) ? optional(async () =>
        (await bb.sdk.system.config()).primaryHostId) : Promise.resolve(null);
      const results = await Promise.all(missing.map(async (p): Promise<ProjectSignals> => {
        const jobs = plugins.jobs(p.id);
        const members = crews.then(all => plugins.seats(p.id, all.filter(c => c.projectId === p.id).map(c => c.name)));
        const config = host.then(localHost => {
          const source = localHost && p.sources?.find(s => s.type === "local_path" && s.isDefault && s.hostId === localHost);
          return source ? getManifest(source.path, now) : undefined;
        });
        const [seats, automations, all, retries, manifest] = await Promise.all([members, jobs, threads, failed, config]);
        const own = all.get(p.id) ?? [];
        const live = new Set(own.map(t => t.id));
        for (const thread of own) thread.deliveryFailures = retries.get(thread.id) ?? 0;
        return {
          projectId: p.id, name: p.name, manifest, threads: own, automations,
          seats: seats.filter(s => s.threadId && live.has(s.threadId)),
          decisions: deps.decisions.listDecisionsForHealth(p.id), metrics: metrics.list(p.id, now, manifest),
        };
      }));
      return { ids, projects: results };
    } finally {
      clearTimeout(timer);
      abort.abort();
    }
  }
  return { collect, metrics };
}
