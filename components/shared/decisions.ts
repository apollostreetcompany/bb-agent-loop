import { useLayoutEffect, useMemo } from "react";
import {
  experimental_useRpcKeyedQuery, experimental_useRpcMutation,
  experimental_useRpcQuery, type ExperimentalRpcOptimisticCache, type PluginRpcCallArgs,
} from "@get-bb/plugin-sdk/app";
import {
  rpcContract, type CommentPin, type CommentPinInput, type DecisionCounts, type DecisionDetail,
  type DecisionStatus, type DecisionSummary, type DecisionTab, type RpcContract,
} from "../../lib/contract";

type Input<M extends keyof RpcContract> = PluginRpcCallArgs<RpcContract[M]>[0];
type Cache = ExperimentalRpcOptimisticCache<RpcContract>;
export type Filters = Input<"listDecisions">;
export const PAGE_SIZE = 100;
export function useCounts(enabled = true) {
  return experimental_useRpcQuery({ contract: rpcContract, method: "counts", input: {}, enabled });
}

export function tabFor(status: DecisionStatus): DecisionTab {
  if (status === "open") return "needs_you";
  if (status === "in_progress") return "in_progress";
  return "expired_decided";
}

// Match the exact read inputs, including the visible search and page. This
// registry contains query keys only, never a second copy of the queue.
const activeLists = new Set<Filters>();
export function useList(filters: Filters, enabled = true) {
  const { tab = "needs_you", projectId, threadId, search, expiredOnly, offset = 0, limit = PAGE_SIZE } = filters;
  const input = useMemo(() => ({
    tab, limit, offset,
    ...(projectId ? { projectId } : {}),
    ...(threadId ? { threadId } : {}),
    ...(search ? { search } : {}),
    ...(expiredOnly ? { expiredOnly } : {}),
  }), [tab, projectId, threadId, search, expiredOnly, offset, limit]);
  useLayoutEffect(() => {
    if (enabled) activeLists.add(input);
    return () => { activeLists.delete(input); };
  }, [input, enabled]);
  return experimental_useRpcQuery({ contract: rpcContract, method: "listDecisions", input, enabled });
}
export function useDetail(id: string) {
  const query = experimental_useRpcQuery({
    contract: rpcContract, method: "getDecision", input: { id }, enabled: !!id && id.length <= 64,
  });
  return { ...query, decision: id && id.length <= 64 ? query.data?.decision : null };
}
export function usePreviews(keys: string[]) {
  return experimental_useRpcKeyedQuery({
    contract: rpcContract, method: "getDecisionsByIds", keys: Array.from(new Set(keys.filter(Boolean))).slice(0, 50),
  }).data;
}
export function useProjectPreviewTheme(projectId: string | null | undefined, enabled = true) {
  return experimental_useRpcQuery({
    contract: rpcContract,
    method: "getProjectPreviewTheme",
    input: { projectId: projectId || "" },
    enabled: enabled && !!projectId,
  }).data;
}

function predictDetail(cache: Cache, id: string, update: (current: DecisionDetail) => DecisionDetail) {
  cache.update("getDecision", { id }, ({ decision }) => ({ decision: decision && update(decision) }));
  cache.updateKey("getDecisionsByIds", id, current => current && update(current));
}
function matches(d: DecisionSummary, input: Filters) {
  if (input.projectId && input.projectId !== d.projectId) return false;
  if (input.threadId && input.threadId !== d.threadId) return false;
  if (input.expiredOnly && d.status !== "expired") return false;
  if (input.tab !== "all" && (input.tab ?? "needs_you") !== tabFor(d.status)) return false;
  const q = input.search?.trim().toLowerCase();
  return !q || [d.subject, d.header, d.agentName, d.projectName, d.memberAddress, `#${d.shortNum}`]
    .some(s => s?.toLowerCase().includes(q));
}

function predictCounts(counts: DecisionCounts, before: DecisionCounts, d: DecisionSummary, status: DecisionStatus, at: number) {
  const bucket = (s: DecisionStatus) => s === "open" ? "needsYou" : s === "in_progress" ? "inProgress" :
    s === "expired" ? "expired" : s === "withdrawn" ? "withdrawn" : "decided";
  const from = bucket(d.status);
  const to = bucket(status);
  if (from === to || !counts[from]) return counts;
  // BB can replay this updater against a fresh counts response before either
  // getDecision or the list refreshes. Compare the source at dispatch with
  // the narrowest available tally. A move in another thread still contributes.
  const source = (value: DecisionCounts) => {
    if (from !== "needsYou") return value[from];
    if (d.threadId && before.byThread[d.threadId]) return value.byThread[d.threadId] ?? 0;
    if (before.byProject[d.projectId]) return value.byProject[d.projectId] ?? 0;
    return value.needsYou;
  };
  if (source(counts) < source(before)) return counts;
  const next = { ...counts };
  next[from] = Math.max(0, next[from] - 1);
  next[to]++;
  if (d.status === "open") {
    if (d.urgency === "urgent") next.urgent = Math.max(0, next.urgent - 1);
    if (d.expiresAt && d.expiresAt >= at && d.expiresAt - at <= 900_000) {
      next.expiringSoon = Math.max(0, next.expiringSoon - 1);
    }
    const decrement = (map: Record<string, number>, id: string) =>
      ({ ...map, [id]: Math.max(0, (map[id] ?? 0) - 1) });
    next.byProject = decrement(counts.byProject, d.projectId);
    if (d.threadId) next.byThread = decrement(counts.byThread, d.threadId);
  }
  if (d.status === "expired" && d.unread) next.expiredNeedsReview = Math.max(0, next.expiredNeedsReview - 1);
  return next;
}

function summaryOf(d: DecisionDetail): DecisionSummary {
  const { visualArtifact, options, commentPins, copyEdits, sketchUrl, contextMarkdown, fallbackOptionId, humanNote,
    agentUpdateArtifact, events, deliveryError, progressLines, ...row } = d;
  return row;
}

function predictLists(cache: Cache, before: DecisionSummary, after: DecisionSummary) {
  const lists = new Map<string, Filters>();
  for (const filters of activeLists) lists.set(JSON.stringify(filters), filters);
  // Also predict the first page when the user changes tabs during dispatch.
  for (const tab of ["needs_you", "in_progress", "expired_decided"] as const) {
    for (const filter of [{}, { projectId: before.projectId }]) {
      const input = { tab, limit: PAGE_SIZE, offset: 0, ...filter };
      lists.set(JSON.stringify(input), input);
    }
  }
  for (const input of lists.values()) {
    const was = matches(before, input);
    const will = matches(after, input);
    if (!was && !will) continue;
    cache.update("listDecisions", input, current => {
      const found = current.items.find(row => row.id === before.id);
      if (found && found.status !== before.status) return current;
      if (!will && found) return { items: current.items.filter(row => row.id !== before.id), total: Math.max(0, current.total - 1) };
      if (found) return { ...current, items: current.items.map(row => row.id === after.id ? after : row) };
      if (!was && will && !input.offset) return {
        items: [after, ...current.items].slice(0, input.limit ?? PAGE_SIZE), total: current.total + 1,
      };
      return current;
    });
  }
}

function predictMove(cache: Cache, d: DecisionDetail, before: DecisionCounts | undefined, status: DecisionStatus, at: number, patch: Partial<DecisionSummary> = {}) {
  const changes = { ...patch, status, updatedAt: at, unread: false, deliveryStatus: "pending" as const };
  const row = summaryOf(d);
  predictDetail(cache, d.id, current => current.status === row.status ? { ...current, ...changes } : current);
  predictLists(cache, row, { ...row, ...changes });
  if (before) cache.update("counts", {}, counts => predictCounts(counts, before, row, status, at));
}

// The timestamp travels with the request. A cache replay must never create
// another pin, new ID or timestamp.
export const requestKey = () => `${Date.now()}-${crypto.randomUUID()}`;
const timestamp = (key?: string) => Number(key?.split("-")[0]) || 0;

export function pinInputs(pins: CommentPin[]): CommentPinInput[] {
  return pins.filter(pin => !pin.resolved).map(({ id, optionId, xPct, yPct, viewportW, viewportH, text }) =>
    ({ id, optionId, xPct, yPct, viewportW, viewportH, text }));
}

export function useDecisionActions(d: DecisionDetail) {
  // Subscribe to the visible header/dock read without refetching on every new card.
  const counts = useCounts(false).data;
  const decide = experimental_useRpcMutation({
    contract: rpcContract, method: "decide",
    optimistic(input, cache) {
      const option = d.options.find(o => o.id === input.optionId);
      const at = timestamp(input.clientMutationId);
      predictMove(cache, d, counts, "decided", at, {
        selectedOptionId: input.optionId, selectedOptionKey: option?.key ?? null,
        selectedOptionLabel: option?.label ?? null, decidedAt: at,
      });
    },
  });
  const ask = experimental_useRpcMutation({
    contract: rpcContract, method: "ask",
    optimistic(input, cache) { predictMove(cache, d, counts, "in_progress", timestamp(input.clientMutationId)); },
  });
  const reject = experimental_useRpcMutation({
    contract: rpcContract, method: "reject",
    optimistic(input, cache) { predictMove(cache, d, counts, input.close ? "decided" : "in_progress", timestamp(input.clientMutationId)); },
  });
  const reverse = experimental_useRpcMutation({
    contract: rpcContract, method: "reverse",
    optimistic(input, cache) {
      const option = d.options.find(o => o.id === input.reversedToOptionId);
      const at = timestamp(input.clientMutationId);
      predictMove(cache, d, counts, "in_progress", at, {
        reversedToOptionId: input.reversedToOptionId, reversedToOptionKey: option?.key ?? null,
        reversedToOptionLabel: option?.label ?? null, reversalMessage: input.message ?? null, reversedAt: at,
      });
    },
  });
  const message = experimental_useRpcMutation({ contract: rpcContract, method: "messageExpired" });
  const send = experimental_useRpcMutation({
    contract: rpcContract, method: "sendComments",
    optimistic(_input, cache) { predictMove(cache, d, counts, "in_progress", d.updatedAt); },
  });
  const add = experimental_useRpcMutation({
    contract: rpcContract, method: "addCommentPin",
    optimistic(input, cache) {
      const { decisionId, pinId, ...pin } = input;
      if (!pinId) return;
      const next: CommentPin = {
        optionId: null, viewportH: null, viewportW: null, ...pin,
        id: pinId, author: "You", resolved: false, createdAt: timestamp(pinId),
      };
      predictDetail(cache, decisionId, current => current.commentPins.some(p => p.id === pinId) ? current : {
        ...current, commentPins: [...current.commentPins, next], commentPinCount: current.commentPinCount + 1,
      });
    },
  });
  const update = experimental_useRpcMutation({
    contract: rpcContract, method: "updateCommentPin",
    optimistic(input, cache) {
      predictDetail(cache, input.decisionId, current => {
        const commentPins = current.commentPins.flatMap(pin => {
          if (pin.id !== input.pinId) return [pin];
          return input.remove ? [] : [{ ...pin, text: input.text ?? pin.text, resolved: input.resolved ?? pin.resolved }];
        });
        return { ...current, commentPins, commentPinCount: commentPins.length };
      });
    },
  });
  return { decide, ask, reject, reverse, message, send, add, update };
}
export type Actions = ReturnType<typeof useDecisionActions>;

export function useMarkRead() {
  return experimental_useRpcMutation({
    contract: rpcContract, method: "markRead",
    optimistic({ id }, cache) {
      predictDetail(cache, id, d => ({ ...d, unread: false }));
      for (const input of activeLists) {
        cache.update("listDecisions", input, list => ({
          ...list, items: list.items.map(row => row.id === id ? { ...row, unread: false } : row),
        }));
      }
    },
  });
}
