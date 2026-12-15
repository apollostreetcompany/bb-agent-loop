import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { AutomationSignal, SeatSignal } from "./signals";
import { memberId } from "./topology";

// Narrow projections of Crew 0.1.1 and Automations 0.1.0. Zod discards
// message bodies, execution prompts, script output and other unrelated data.
const id = z.string().min(1);
const count = z.number().int().nonnegative().optional();
const crewList = z.object({ crews: z.array(z.object({
  projectId: id, name: id, status: z.enum(["running", "starting", "degraded", "stopped"]),
})) });
const member = z.object({
  key: id, groupId: z.string(), address: id, lead: z.boolean(), threadId: id.nullable(),
  thread: z.enum(["present", "archived", "missing"]).optional(),
  model: id.nullish(), provider: id.nullish(), actualModel: id.nullish(), actualProvider: id.nullish(),
  status: z.string().nullish(), role: z.string().optional(),
});
const crewDetail = z.object({ members: z.array(member) });
const roles = z.object({ members: z.array(z.object({ address: id, role: z.string() })) });
const activity = z.object({ members: z.array(z.object({
  address: id, threadId: id.nullish(), activity: id, needsYou: z.array(id),
  key: id, lead: z.boolean(), thread: member.shape.thread,
  held: count, context: z.number().nullish(), escalated: count,
})) });
const work = z.object({ items: z.array(z.object({
  id, owner: id.nullable(), state: id, rung: count,
  updatedAt: z.number().nullish(), transitionedAt: z.number().nullish(),
  failedAt: z.number().nullish(), completedAt: z.number().nullish(),
})) });
const merges = z.object({ merges: z.array(z.object({
  id, crew: id, state: id, createdAt: z.number(),
})) });
const messages = z.object({ messages: z.array(z.object({
  id, fromAddress: id, toAddress: id, status: id, kind: id, openQuestion: z.boolean(),
  priority: z.enum(["normal", "urgent"]), createdAt: z.number(),
})) });
const automations = z.array(z.object({
  id, projectId: id, enabled: z.boolean(), lastRunAt: z.number().nullable(),
  lastRunStatus: z.enum(["running", "failed", "skipped", "succeeded"]).nullable(),
  execution: z.object({ targetThreadId: id.nullish() }).optional(),
  targetThreadId: id.nullish(), consecutiveFailures: count,
}).or(z.object({ problem: z.literal("invalid-stored-data") })));
const history = z.object({
  runs: z.array(z.object({ status: id, startedAt: z.number(), finishedAt: z.number().nullish() })),
  nextCursor: id.nullish(),
});

export function pluginSignals(bb: BbPluginApi, signal: AbortSignal) {
  // One deadline for all optional calls, including chained lookups. Some SDK
  // stubs (and older transports) do not settle after cancellation.
  const timeout = new Promise<undefined>(resolve => {
    signal.addEventListener("abort", () => resolve(undefined), { once: true });
  });
  async function call<T>(pluginId: "crew" | "automations", method: string,
    input: Record<string, string | number | boolean | null>, outputSchema: z.ZodType<T>): Promise<T | undefined> {
    if (signal.aborted) return;
    try {
      const value = await Promise.race([timeout, bb.sdk.plugins.callRpc({ pluginId, method, input, outputSchema, signal })]);
      if (value !== undefined) return outputSchema.parse(value);
    } catch {
      // Disabled, incompatible or timed-out plugins do not erase BB's own evidence.
    }
  }

  async function listCrews(projectId: string | null) {
    const roster = await call("crew", "listCrews", { projectId }, crewList);
    return roster?.crews.filter(c => c.status !== "stopped") ?? [];
  }

  async function seats(projectId: string, names: string[]): Promise<SeatSignal[]> {
    if (!names.length) return [];
    const projectMerges = call("crew", "listMerges", { projectId, all: false }, merges);
    const projectRoles = call("crew", "listMembers", { projectId }, roles);
    const crews = await Promise.all(names.map(async name => {
      const ref = { projectId, name };
      const viewsRequest = call("crew", "getActivity", ref, activity);
      // Ask age depends only on activity. Waiting on a slow roster, role or
      // work read here could discard a known hard blocker at the deadline.
      const questionsRequest = viewsRequest.then(live =>
        live?.members.some(m => m.needsYou.includes("human-question"))
          ? call("crew", "listMessages", { projectId, crew: name, status: "delivered", limit: 500 }, messages)
          : undefined);
      const [roster, live, items, mergeList, roleList, questions] = await Promise.all([
        call("crew", "getCrew", ref, crewDetail),
        viewsRequest,
        call("crew", "listWork", { ...ref, all: true }, work),
        projectMerges, projectRoles, questionsRequest,
      ]);
      const open = questions?.messages.filter(m => m.toAddress === "human" && m.openQuestion
        && m.kind !== "info" && m.status === "delivered").sort((a, b) => a.createdAt - b.createdAt);
      const views = new Map(live?.members.map(m => [m.address, m]));
      const members: SeatSignal[] = [];
      // getActivity identifies the seat and its current thread even when
      // getCrew cannot provide group/model metadata. Do not infer group IDs.
      const rows: z.infer<typeof member>[] = roster?.members ?? (live?.members ?? []).map(view => ({
        key: view.key, groupId: "", lead: view.lead, address: view.address,
        threadId: view.threadId ?? null, thread: view.thread,
      }));
      for (const row of rows) {
        if (!row.threadId || (row.thread && row.thread !== "present")) continue;
        const view = views.get(row.address);
        const current = view?.threadId && view.threadId !== row.threadId ? undefined : view;
        const needsYou = current?.needsYou ?? [];
        const question = open?.find(m => m.fromAddress === row.address);
        const owned = items?.items.filter(item => item.owner === row.address || (!item.owner && row.lead)) ?? [];
        const escalated = owned.filter(item =>
          (item.state === "open" || item.state === "claimed") && (item.rung ?? 0) >= 4).length;
        const requests = row.lead ? mergeList?.merges.filter(m =>
          m.crew === name && ["open", "returned", "conflict"].includes(m.state)) ?? [] : [];
        members.push({
          key: row.key, crew: name, groupId: row.groupId, address: row.address,
          threadId: row.threadId, lead: row.lead,
          role: roleList?.members.find(m => m.address === row.address)?.role || row.role || memberId(row),
          model: row.actualModel ?? row.model ?? null, providerId: row.actualProvider ?? row.provider ?? null,
          drift: (row.actualProvider != null && row.provider != null && row.actualProvider !== row.provider)
            || (row.actualModel != null && row.model != null && row.actualModel !== row.model),
          activity: current?.activity ?? (row.status === "active" ? "working" : row.status ?? "unknown"),
          needsYou, context: current?.context ?? null, held: current?.held ?? 0,
          escalated: Math.max(escalated, current?.escalated ?? 0),
          question: question && { id: question.id, createdAt: question.createdAt, urgent: question.priority === "urgent" },
          merges: requests.map(m => ({ id: m.id, createdAt: m.createdAt, conflict: m.state === "conflict" })),
          // Crew 0.1.1 has dueAt and rung, but no transition time. A due date
          // cannot establish when a failure or a successful transition happened.
          work: owned.flatMap(item => {
            const at = item.transitionedAt ?? item.failedAt ?? item.completedAt ?? item.updatedAt;
            return at == null ? [] : [{ state: item.state, at }];
          }),
        });
      }
      return members;
    }));
    return crews.flat();
  }

  async function runEvidence(projectId: string, automationId: string) {
    const seen = new Set<string>();
    let cursor: string | undefined;
    let failures = 0, counting = true;
    // The list omits the streak. A run of failures may span several pages,
    // so keep looking for the last success within the shared RPC deadline.
    do {
      const page = await call("automations", "automations_runs",
        { projectId, automationId, limit: 10, ...(cursor ? { cursor } : {}) }, history);
      if (!page?.runs.length) break;
      for (const run of page.runs.sort((a, b) => b.startedAt - a.startedAt)) {
        if (run.status === "succeeded") return { failures, at: run.finishedAt ?? run.startedAt };
        if (run.status !== "failed") counting = false;
        if (counting) failures++;
      }
      cursor = page.nextCursor ?? undefined;
      if (cursor && seen.has(cursor)) break;
      if (cursor) seen.add(cursor);
    } while (cursor && !signal.aborted);
    return { failures, at: null };
  }

  async function jobs(projectId: string): Promise<AutomationSignal[]> {
    const result = await call("automations", "automations_list", { projectId }, automations);
    const enabled = (result ?? []).flatMap(job =>
      "enabled" in job && job.enabled && job.projectId === projectId ? [job] : []);
    return Promise.all(enabled.map(async job => {
      const evidence = job.lastRunStatus && job.lastRunStatus !== "succeeded"
        ? await runEvidence(projectId, job.id) : undefined;
      return {
        id: job.id, targetThreadId: job.execution?.targetThreadId ?? job.targetThreadId ?? null,
        lastRunStatus: job.lastRunStatus, consecutiveFailures: job.consecutiveFailures ?? evidence?.failures ?? 0,
        lastSuccessAt: job.lastRunStatus === "succeeded" ? job.lastRunAt : evidence?.at ?? null,
      };
    }));
  }
  return { listCrews, seats, jobs };
}
