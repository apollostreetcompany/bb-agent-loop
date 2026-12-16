import type { HealthDecisionSnapshot } from "./index";
import { DAY, HOUR, type FunctionGroup, type SeatSignal } from "./signals";

export type Pointer = { decisionId?: string; threadId?: string; seatAddress?: string };
export type Ask = Pointer & {
  kind: "decision" | "approval" | "merge" | "conflict" | "proceeded" | "stalled";
  since?: number;
  urgent?: boolean;
};

export function seatPointer(seat: SeatSignal): Pointer {
  return { seatAddress: seat.address, ...(seat.threadId ? { threadId: seat.threadId } : {}) };
}

export function decisionPoints(elapsed: number, urgent?: boolean): number {
  if (elapsed > 3 * DAY || (urgent && elapsed > 12 * HOUR)) return 24;
  return elapsed >= DAY ? 14 : 8;
}

export function approvalPoints(elapsed: number): number {
  return elapsed >= 12 * HOUR ? 28 : elapsed >= 2 * HOUR ? 16 : 8;
}

export function distinctDecisions(rows: HealthDecisionSnapshot[]): HealthDecisionSnapshot[] {
  // A later snapshot can close an ask. Never collapse two native asks just
  // because the same agent opened them in the same thread.
  const ids = new Set<string>();
  const sources = new Set<string>();
  return [...rows].sort((a, b) => b.updatedAt - a.updatedAt).filter(row => {
    if (ids.has(row.id) || (row.sourceRef && sources.has(row.sourceRef))) return false;
    ids.add(row.id);
    if (row.sourceRef) sources.add(row.sourceRef);
    return true;
  });
}

type Channel = "crew" | "interaction" | "merge";
type Entry = { ask: Ask; matched: Set<Channel>; source?: string; sourceKind?: string };
const bridges = { crew: "crew_question", interaction: "bb_interaction", merge: "crew_merge" };

function sameLocation(a: Pointer, b: Pointer) {
  return (a.threadId && a.threadId === b.threadId) || (a.seatAddress && a.seatAddress === b.seatAddress);
}

function points(ask: Ask, now: number) {
  const elapsed = now - (ask.since ?? now);
  return ask.kind === "approval" ? approvalPoints(elapsed) : decisionPoints(elapsed, ask.urgent);
}

/** Reconcile observations one-to-one. Exact source IDs win over location
 * matches. An actual pending approval carries the clock for the frozen turn. */
export function collectAsks(group: FunctionGroup, now: number): Ask[] {
  const entries: Entry[] = [];
  const exact = new Map<string, Entry>();
  const closed = new Set<string>();
  const seats = new Map(group.seats.map(s => [s.threadId, s]));
  for (const d of group.decisions) {
    if (d.status === "decided" || d.status === "reversed" || d.status === "withdrawn") {
      if (d.sourceRef) closed.add(d.sourceRef);
      continue;
    }
    // An in-progress clarification is back with the agent. Count it only
    // when an independent source still says the human has to act.
    if (d.status === "in_progress") continue;
    const seat = (d.threadId && seats.get(d.threadId)) || group.seats.find(s => s.address === d.memberAddress);
    const ask: Ask = {
      decisionId: d.id,
      ...(d.threadId ? { threadId: d.threadId } : {}),
      ...(d.memberAddress ? { seatAddress: d.memberAddress } : {}),
      ...(seat ? seatPointer(seat) : {}),
      kind: d.sourceKind === "crew_merge" ? "merge" : "decision",
      since: d.createdAt, urgent: d.urgency === "urgent",
    };
    if (d.status === "expired") {
      ask.kind = d.agentChosenOptionId || d.agentCustomChoiceLabel ? "proceeded" : "stalled";
      ask.since = d.expiredAt ?? d.updatedAt;
    }
    const entry: Entry = { ask, matched: new Set(), source: d.sourceRef ?? undefined, sourceKind: d.sourceKind };
    entries.push(entry);
    if (d.sourceRef) exact.set(d.sourceRef, entry);
    exact.set(d.id, entry);
  }

  function observe(channel: Channel, observation: Ask, source?: string) {
    if (source && closed.has(source)) return;
    let entry = source ? exact.get(source) : undefined;
    if (!entry) {
      entry = entries.find(({ ask, matched, sourceKind, source: id }) => {
        if (matched.has(channel) || (id && source && sourceKind === bridges[channel])) return false;
        if (ask.kind === "proceeded" || ask.kind === "stalled" || observation.kind === "stalled") return false;
        if ((ask.kind === "merge" || ask.kind === "conflict") !== (channel === "merge")) return false;
        return sameLocation(observation, ask);
      });
    }
    if (!entry) {
      entry = { ask: observation, matched: new Set() };
      entries.push(entry);
    }
    entry.matched.add(channel);
    if (source) exact.set(source, entry);
    const ask = entry.ask;
    if (ask.kind === "proceeded" || ask.kind === "stalled") return;
    ask.threadId ??= observation.threadId;
    ask.seatAddress ??= observation.seatAddress;
    // Location alone does not establish that an old decision was answered.
    // Retain the stronger evidence, charging only once for a possible mirror.
    if (observation.kind === "approval" && ask.kind === "decision" && points(ask, now) > points(observation, now)) return;
    if (observation.kind !== "decision") {
      ask.kind = observation.kind;
      ask.since = observation.since ?? ask.since;
    } else if (ask.kind === "decision" && observation.since != null) {
      ask.since = Math.min(ask.since ?? observation.since, observation.since);
    }
    ask.urgent ||= observation.urgent;
  }

  for (const seat of group.seats) {
    const pointer = seatPointer(seat);
    const needs = seat.needsYou;
    if (needs.includes("human-question") || needs.includes("graph-approval")) {
      const q = seat.question;
      observe("crew", { ...pointer, kind: "decision", since: q?.createdAt, urgent: q?.urgent }, q?.id);
    }
    const conflict = needs.includes("merge-conflict");
    for (const [index, merge] of seat.merges.entries()) {
      observe("merge", { ...pointer, kind: merge.conflict || (conflict && !index) ? "conflict" : "merge",
        since: merge.createdAt }, merge.id);
    }
    if (!seat.merges.length && (needs.includes("merge-request") || conflict)) {
      observe("merge", { ...pointer, kind: conflict ? "conflict" : "merge" });
    }
  }
  for (const thread of group.threads) {
    const seat = seats.get(thread.id);
    const pointer = seat ? seatPointer(seat) : { threadId: thread.id };
    let pending = false;
    for (const item of thread.interactions) {
      if (item.timedOutAt != null) {
        const timeout = item.timedOutAt;
        if (!thread.turns.some(at => at > timeout)) {
          observe("interaction", { ...pointer, kind: "stalled", since: timeout }, item.id);
        }
      } else {
        pending = true;
        observe("interaction", { ...pointer, kind: item.kind === "approval" ? "approval" : "decision",
          since: item.createdAt }, item.id);
      }
    }
    const approval = seat?.needsYou.includes("approval");
    if (!pending && (thread.pendingUnknown || approval || seat?.needsYou.includes("question"))) {
      observe("interaction", { ...pointer, kind: approval ? "approval" : "decision" });
    }
  }
  // Both bridges can have independently persisted the same live ask, with
  // different RPC IDs. Pair across those channels only, never within one.
  const active = (kind: string) => entries.filter(e => e.sourceKind === kind
    && (e.ask.kind === "decision" || e.ask.kind === "approval"));
  const interactions = active(bridges.interaction);
  const duplicates = new Set<Entry>();
  for (const crew of active(bridges.crew)) {
    const index = interactions.findIndex(item => sameLocation(item.ask, crew.ask));
    if (index < 0) continue;
    const [item] = interactions.splice(index, 1);
    duplicates.add(points(crew.ask, now) > points(item.ask, now) ? item : crew);
  }
  return entries.filter(entry => !duplicates.has(entry)).map(entry => entry.ask)
    .sort((a, b) => (a.since ?? Infinity) - (b.since ?? Infinity));
}
