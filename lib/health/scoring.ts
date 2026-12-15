import type {
  CompanyHealthDetail, DailyPulsePoint, FunctionHealth, HealthReason, HealthStatus, SeatHealthSummary,
} from "../contract";
import { approvalPoints, collectAsks, decisionPoints, distinctDecisions, seatPointer, type Ask, type Pointer } from "./asks";
import { DAY, HOUR, latest, type FunctionGroup, type ProjectSignals, type ThreadSignal } from "./signals";
import { buildTopology } from "./topology";

function age(ms: number) {
  if (ms >= DAY) return Math.floor(ms / DAY) + "d";
  if (ms >= HOUR) return Math.floor(ms / HOUR) + "h";
  return Math.max(0, Math.floor(ms / 60_000)) + "m";
}

function reason(code: string, points: number, summary: string, pointer: Pointer = {}): HealthReason {
  const { decisionId, seatAddress, threadId } = pointer;
  return { code, deduction: -points, summary,
    ...(decisionId ? { decisionId } : {}), ...(threadId ? { threadId } : {}),
    ...(seatAddress ? { seatAddress } : {}) };
}

function biggestFirst(a: HealthReason, b: HealthReason) {
  return a.deduction - b.deduction || a.code.localeCompare(b.code);
}

// Spend a capped bucket on the largest deductions first. Keep links even
// once the cap has been reached, without charging points past the cap.
function capped(rows: HealthReason[], remaining: number) {
  return rows.sort(biggestFirst).map(row => {
    const deduction = Math.max(-remaining, row.deduction);
    remaining += deduction;
    return { ...row, deduction: deduction || 0 };
  });
}

function decisionBucket(asks: Ask[], now: number) {
  const rows: HealthReason[] = [];
  let young = 0, proceeded = 0, expired = 0, hard = false;
  for (const ask of asks) {
    const elapsed = now - (ask.since ?? now);
    const suffix = ask.since == null ? "" : " " + age(elapsed);
    switch (ask.kind) {
      case "decision": {
        let points = decisionPoints(elapsed, ask.urgent);
        if (points === 8 && young++ > 0) points = 4;
        if (points === 24) hard = true;
        rows.push(reason("decision_waiting", points, "Decision waiting" + suffix, ask));
        break;
      }
      case "approval": {
        const points = approvalPoints(elapsed);
        const blocked = points === 28;
        if (blocked) hard = true;
        rows.push(reason("approval_blocked", points, (blocked ? "Approval blocked" : "Approval waiting") + suffix, ask));
        break;
      }
      case "proceeded":
        expired++;
        rows.push(reason("expired_proceeded", proceeded++ < 3 ? 4 : 0, "Expired decision (agent proceeded)", ask));
        break;
      case "stalled":
        expired++;
        if (elapsed > DAY) hard = true;
        rows.push(reason("expired_stalled", 16, "Decision expired without action", ask));
        break;
      case "merge":
        rows.push(reason("merge_request", elapsed >= DAY ? 12 : 6, "Merge waiting" + suffix, ask));
        break;
      case "conflict":
        hard = true;
        rows.push(reason("merge_conflict", 18, "Merge conflict", ask));
        break;
    }
  }
  return { reasons: capped(rows, 45), hard, expired, open: asks.length - expired };
}

function flowBucket(group: FunctionGroup, now: number, open: number) {
  const { seats, threads, automations } = group;
  const n = Math.max(1, seats.length || threads.length);
  const rows: HealthReason[] = [];
  let hard = false;
  function pointer(id?: string | null): Pointer {
    const seat = seats.find(s => s.threadId === id);
    return seat ? seatPointer(seat) : id ? { threadId: id } : {};
  }
  const errors = threads.filter(t => t.status === "error");
  if (errors.length) {
    const lead = seats.find(seat => seat.lead && errors.some(t => t.id === seat.threadId));
    hard = errors.length === n || !!lead;
    rows.push(reason("thread_error", Math.max(16, Math.round(30 * errors.length / n)),
      errors.length + (errors.length === 1 ? " thread error" : " thread errors"), pointer(lead?.threadId ?? errors[0].id)));
  }
  const loops = seats.filter(s => s.needsYou.includes("loop"));
  if (loops.length) {
    if (loops.length === n && open > 0) hard = true;
    rows.push(reason("stopped_loop", Math.min(26, Math.round(8 + 18 * loops.length / n)),
      loops.length + (loops.length === 1 ? " stopped loop" : " stopped loops"), seatPointer(loops[0])));
  }
  const delivery = threads.reduce((sum, t) => sum + t.deliveryFailures, 0) + seats.reduce((sum, s) => sum + s.held, 0);
  if (delivery) {
    rows.push(reason("delivery_failed", Math.min(10, 4 + delivery),
      delivery + (delivery === 1 ? " message undelivered" : " messages undelivered"),
      pointer(threads.find(t => t.deliveryFailures)?.id ?? seats.find(s => s.held)?.threadId)));
  }
  const overdue = seats.filter(s => s.escalated || s.needsYou.includes("follow-up"));
  const escalations = overdue.reduce((sum, s) => sum + Math.max(1, s.escalated), 0);
  if (escalations) {
    rows.push(reason("follow_up", Math.min(14, 10 * escalations),
      escalations + (escalations === 1 ? " overdue follow-up" : " overdue follow-ups"), seatPointer(overdue[0])));
  }
  const failures = seats.flatMap(seat =>
    seat.work.filter(w => w.state === "failed" && w.at >= now - 7 * DAY && w.at <= now).map(() => seat));
  if (failures.length) {
    rows.push(reason("work_failed", Math.min(8, 4 * failures.length),
      failures.length + (failures.length === 1 ? " work item failed in 7d" : " work items failed in 7d"), seatPointer(failures[0])));
  }
  const failing = automations.filter(a => a.lastRunStatus === "failed");
  if (failing.length) {
    const penalty = failing.reduce((sum, a) => sum + (a.consecutiveFailures >= 3 ? 12 : 10), 0);
    rows.push(reason("automation_failing", Math.min(16, penalty),
      failing.length + (failing.length === 1 ? " automation failing" : " automations failing"),
      pointer(failing[0].targetThreadId ?? seats.find(s => s.lead)?.threadId ?? seats[0]?.threadId)));
  }
  const drift = seats.find(s => s.drift);
  const pressure = seats.find(s => s.context != null && s.context >= (s.lead ? 0.8 : 0.9));
  const provider = threads.find(t => t.providerErrors.some(at => at >= now - DAY && at <= now));
  if (drift) rows.push(reason("model_drift", 4, "Seat model drift", seatPointer(drift)));
  else if (pressure) rows.push(reason("context_pressure", 4, "High context use", seatPointer(pressure)));
  else if (provider) rows.push(reason("provider_error", 4, "Provider error in 24h", pointer(provider.id)));
  return { reasons: capped(rows, 40), hard };
}

export function functionStatus(score: number | null, hard: boolean, open: boolean): HealthStatus {
  if (score == null) return "inactive";
  if (hard || score < 60) return "blocked";
  if (score < 78) return "behind";
  return score < 90 || open ? "next" : "on_track";
}

export function companyStatus(score: number | null, functions: Pick<FunctionHealth, "status">[]): HealthStatus {
  if (score == null) return "inactive";
  if (score < 60) return "blocked";
  const blocked = functions.some(fn => fn.status === "blocked");
  if (score < 78 || (blocked && score < 84)) return "behind";
  return score < 90 || blocked || functions.some(fn => fn.status === "next") ? "next" : "on_track";
}

function threadActivity(thread: ThreadSignal) {
  return latest([thread.updatedAt, ...thread.turns]);
}

function seatDetails(group: FunctionGroup, asks: Ask[]): SeatHealthSummary[] {
  const threads = new Map(group.threads.map(t => [t.id, t]));
  return group.seats.map(seat => {
    const { address, key, crew, role, model, providerId, threadId, drift } = seat;
    const thread = threads.get(threadId ?? "");
    const lastActivityAt = latest([thread && threadActivity(thread), ...seat.work.map(w => w.at)]);
    const needs = new Set(seat.needsYou);
    if (thread?.pendingUnknown && !needs.has("approval")) needs.add("question");
    for (const item of thread?.interactions ?? []) {
      if (item.timedOutAt == null) needs.add(item.kind);
    }
    // Native asks may exist before Crew knows about them. Only mark the
    // actual owner, never every member of a function with an open decision.
    for (const ask of asks) {
      if (ask.seatAddress !== address && (!threadId || ask.threadId !== threadId)) continue;
      if (ask.kind === "decision" && !needs.has("question") && !needs.has("graph-approval")) needs.add("human-question");
      if (ask.kind === "approval") needs.add("approval");
      if (ask.kind === "stalled") needs.add("expired");
      if (ask.kind === "merge") needs.add("merge-request");
      if (ask.kind === "conflict") needs.add("merge-conflict");
    }
    if (thread?.status === "error") needs.add("error");
    const activity = needs.has("error") ? "error" : needs.size ? "needs-you" : seat.activity;
    return { address, key, crew, role, model, providerId, activity, threadId, needsYou: [...needs], drift, lastActivityAt };
  });
}

const day = (at: number) => Math.floor(at / DAY);
function turnCounts(threads: ThreadSignal[], now: number) {
  const days = Array<number>(7).fill(0);
  let total = 0;
  for (const thread of threads) for (const at of thread.turns) {
    if (at > now || at < now - 7 * DAY) continue;
    total++;
    const index = day(at) - day(now) + 6;
    if (index >= 0) days[index]++;
  }
  return { days, total };
}

function scoreFunction(group: FunctionGroup, asks: Ask[], now: number): FunctionHealth {
  const { key, name, iconHint, threads, automations, customMetrics } = group;
  const seats = seatDetails(group, asks);
  const decision = decisionBucket(asks, now);
  const flow = flowBucket(group, now, decision.open);
  const reasons = [...decision.reasons, ...flow.reasons];
  const lastActivityAt = latest([
    ...threads.map(threadActivity), ...seats.map(s => s.lastActivityAt), ...automations.map(a => a.lastSuccessAt),
  ]);
  if (lastActivityAt != null && now - lastActivityAt > 7 * DAY) {
    const quiet = now - lastActivityAt;
    const owner = threads.find(t => threadActivity(t) === lastActivityAt);
    const seat = seats.find(s => s.lastActivityAt === lastActivityAt);
    reasons.push(reason("quiet", quiet > 14 * DAY ? 24 : 8, "Quiet " + age(quiet),
      { threadId: owner?.id ?? seat?.threadId ?? undefined, seatAddress: seat?.address }));
  }
  const hard = decision.hard || flow.hard;
  // Reasons explain the raw points. Compression ranks hard blockers without
  // inventing a second incident for the very same approval or error.
  let raw = reasons.reduce((score, row) => score + row.deduction, 100);
  if (hard && raw >= 60) raw = 52 + Math.round(((raw - 60) * 7) / 40);
  // An enabled job that has never run creates a card, not a measurement.
  const score = lastActivityAt == null && !reasons.length ? null : Math.min(100, Math.max(0, Math.round(raw)));
  const turns = turnCounts(threads, now);
  const peak = Math.max(1, ...turns.days);
  const recent = (at: number | null) => at != null && now - at <= 7 * DAY;
  const activeSeatsCount = seats.length
    ? seats.filter(s => s.activity === "working" || recent(s.lastActivityAt)).length
    : threads.filter(t => t.status === "active" || recent(threadActivity(t))).length;
  return {
    key, name, iconHint, score, status: functionStatus(score, hard, decision.open > 0),
    openDecisionsCount: decision.open, expiredDecisionsCount: decision.expired,
    seatCount: seats.length || threads.length, activeSeatsCount, lastActivityAt,
    turns7d: turns.total, dailyActivity: turns.days.map(value => value / peak),
    reasons: reasons.sort(biggestFirst), seats, customMetrics,
  };
}

function headline(functions: FunctionHealth[], quietDays: number | null, blockingApprovals: number): string {
  if (!functions.length) return "No crew or active threads.";
  if (functions.every(fn => fn.score == null)) return "No completed automation runs.";
  const blocked = functions.filter(fn => fn.status === "blocked");
  if (blocked.length) {
    const first = blocked[0];
    const message = blockingApprovals ? blockingApprovals + (blockingApprovals === 1 ? " approval" : " approvals")
      + " blocking " + first.name : first.name + " blocked";
    if (blocked.length > 1) return blocked.length + " functions blocked, including " + first.name + ".";
    const healthy = functions.filter(fn => fn.status === "on_track").map(fn => fn.name);
    return message + (healthy.length && healthy.length <= 2 ? ", with " + healthy.join(" and ") + " on track." : ".");
  }
  const waiting = functions.reduce((sum, fn) => sum + fn.openDecisionsCount, 0);
  if (waiting) return waiting + (waiting === 1 ? " decision waiting." : " decisions waiting.");
  if (quietDays != null) {
    const error = functions.flatMap(fn => fn.reasons).find(row => row.code === "thread_error");
    return "Quiet " + quietDays + "d" + (error ? ", with " + error.summary : "") + ".";
  }
  const issue = functions.filter(fn => fn.status !== "on_track").sort((a, b) => (a.score ?? 100) - (b.score ?? 100))[0];
  if (issue?.reasons.length) return issue.name + " — " + issue.reasons[0].summary + ".";
  const failing = functions.flatMap(fn => fn.reasons).find(row => row.code === "automation_failing");
  if (failing) return failing.summary + ".";
  return functions.length === 1 ? functions[0].name + " on track." : "All " + functions.length + " functions on track.";
}

function responseTimes(resolved: { at: number; duration: number }[]) {
  if (!resolved.length) return { fastPickPct: null, medianResponseMs: null };
  const values = resolved.map(row => row.duration).sort((a, b) => a - b);
  const middle = Math.floor(values.length / 2);
  return {
    fastPickPct: Math.round(100 * values.filter(ms => ms <= DAY).length / values.length),
    medianResponseMs: Math.round((values[middle] + values[Math.floor((values.length - 1) / 2)]) / 2),
  };
}

/** UTC calendar days make the same response portable across the three hosts.
 * turns7d uses a rolling window, which can include part of an eighth date. */
function pulse(project: ProjectSignals, asks: Ask[], now: number, blocked: boolean) {
  const turns = turnCounts(project.threads, now);
  const resolved: { at: number; duration: number }[] = [];
  for (const d of project.decisions) {
    if (d.status !== "decided" && d.status !== "reversed") continue;
    const at = d.decidedAt ?? (d.status === "reversed" ? d.updatedAt : null);
    if (at != null && at >= now - 30 * DAY && at <= now && at >= d.createdAt) {
      resolved.push({ at, duration: at - d.createdAt });
    }
  }
  const dailyPulse = turns.days.map((count, i): DailyPulsePoint => {
    const date = day(now) - 6 + i;
    const start = date * DAY, end = start + DAY;
    const when = new Date(start);
    return {
      dateIso: when.toISOString().slice(0, 10),
      dayLabel: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][when.getUTCDay()],
      turns: count,
      decisionsResolved: resolved.filter(row => row.at >= start && row.at < end).length,
      hadBlocker: (i === 6 && blocked)
        || asks.some(ask => ask.kind !== "proceeded" && (ask.since ?? now) < end)
        || resolved.some(row => row.at >= start && row.at - row.duration < end)
        || project.threads.some(t => t.status === "error" && t.updatedAt < end),
    };
  });
  return { dailyPulse, turns7d: turns.total, ...responseTimes(resolved) };
}

export function computeCompanyHealth(input: ProjectSignals, now: number): CompanyHealthDetail {
  const decisions = distinctDecisions(input.decisions.filter(d => d.projectId === input.projectId));
  const project = { ...input, decisions };
  const asks: Ask[] = [];
  const functions = buildTopology(project).map(group => {
    const observations = collectAsks(group, now);
    asks.push(...observations);
    return scoreFunction(group, observations, now);
  });
  const scores = functions.flatMap(fn => fn.score == null ? [] : [fn.score]);
  const score = scores.length ? Math.round(scores.reduce((sum, value) => sum + value, 0) / scores.length) : null;
  const lastActivityAt = latest(functions.map(fn => fn.lastActivityAt));
  const isDormant = functions.length > 0 && functions.every(fn =>
    fn.lastActivityAt != null && now - fn.lastActivityAt > 14 * DAY);
  const blocked = functions.some(fn => fn.status === "blocked");
  return {
    projectId: project.projectId, name: project.manifest?.displayName ?? project.name,
    hasCrew: project.seats.length > 0, score, isDormant, status: companyStatus(score, functions),
    headline: headline(functions, isDormant && lastActivityAt != null ? Math.floor((now - lastActivityAt) / DAY) : null,
      asks.filter(a => a.kind === "approval" && a.since != null && approvalPoints(now - a.since) === 28).length),
    agentCount: project.seats.length || project.threads.length,
    openDecisionsCount: functions.reduce((sum, fn) => sum + fn.openDecisionsCount, 0),
    expiredDecisionsCount: functions.reduce((sum, fn) => sum + fn.expiredDecisionsCount, 0),
    ...pulse(project, asks, now, blocked),
    automationsHealthy: project.automations.filter(a => a.lastRunStatus === "succeeded").length,
    automationsTotal: project.automations.length, lastActivityAt, computedAt: now, functions,
    customMetrics: project.metrics.filter(m => !m.functionKey).map(m => m.chip),
  };
}
