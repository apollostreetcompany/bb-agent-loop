import type { FunctionGroup, ProjectSignals, SeatSignal, ThreadSignal } from "./signals";

const roles = new Map(Object.entries({
  cos: "Operations", cmo: "Marketing", impl: "Engineering", builder: "Engineering",
  engineer: "Engineering", "product-lead": "Product", review: "Quality", reviewer: "Quality",
  critic: "Quality", check: "Quality", editor: "Editorial", producer: "Production",
  council: "Council", coordinator: "Coordination", lead: "Leadership", oracle: "Architecture",
  social: "Growth", design: "Design", finance: "Finance",
}));

const groups = new Map(Object.entries({
  company: "Leadership", growth: "Growth", ops: "Ops & Engineering", site: "Site",
  video: "Video", core: "Core", desk: "Desk", portfolio: "Portfolio",
  publishing: "Publishing",
}));

export function slug(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "");
}

function title(key: string) {
  return slug(key).replace(/(^|-)(\p{L})/gu, (_, space: string, letter: string) =>
    (space ? " " : "") + letter.toUpperCase()).replaceAll("-", " ");
}

function iconFor(key: string): string {
  switch (key) {
    case "engineering": case "architecture": case "ops": return "code";
    case "marketing": case "finance": case "growth": return "trending-up";
    case "quality": return "shield";
    case "core": case "video": case "production": return "video";
    case "site": return "globe";
    case "product": case "design": case "editorial": return "sparkles";
    default: return "layers";
  }
}

function byKey<T>(rows: T[], key: (row: T) => string): Map<string, T[]> {
  const grouped = new Map<string, T[]>();
  for (const row of rows) {
    const k = key(row);
    const bucket = grouped.get(k);
    if (bucket) bucket.push(row);
    else grouped.set(k, [row]);
  }
  return grouped;
}

export function memberId(seat: Pick<SeatSignal, "key" | "groupId">): string {
  const prefix = seat.groupId + "-";
  return seat.key.startsWith(prefix) ? seat.key.slice(prefix.length) : seat.key;
}

type Card = Pick<FunctionGroup, "key" | "name" | "seats" | "threads"> & { aliases: string[] };

function threadCards(project: ProjectSignals): Card[] {
  const { threads, automations } = project;
  if (!threads.length && !automations.length) return [];
  const name = slug(project.name);
  const topics = byKey(threads, (thread) => {
    const [projectName, topic] = (thread.title ?? "").split("/", 2);
    return topic && slug(projectName) === name ? slug(topic) : "";
  });
  const ranked = [...topics.keys()].filter(Boolean).sort((a, b) =>
    topics.get(b)!.length - topics.get(a)!.length || (a < b ? -1 : 1));
  const card = (key: string, name: string, threads: ThreadSignal[]): Card =>
    ({ key, name, threads, seats: [], aliases: [] });
  if (ranked.length < 2) return [card("active-threads", "Active Threads", threads)];
  const top = ranked.slice(0, 4);
  const cards = top.map(topic => card(topic, title(topic), topics.get(topic)!));
  const other = [...topics].flatMap(([topic, rows]) => top.includes(topic) ? [] : rows);
  if (other.length) cards.push(card("other", "Other", other));
  return cards;
}

function crewCards(project: ProjectSignals): Card[] {
  const crews = byKey(project.seats, seat => seat.crew);
  const bound = new Map(project.threads.map(thread => [thread.id, thread]));
  const cards: Card[] = [];
  function add(key: string, name: string, seats: SeatSignal[], aliases: string[]) {
    const threads: ThreadSignal[] = [];
    for (const { threadId } of seats) {
      if (!threadId) continue;
      const thread = bound.get(threadId);
      if (thread) threads.push(thread);
      bound.delete(threadId);
    }
    cards.push({ key: slug(key), name, seats, threads, aliases });
  }
  for (const [crew, roster] of crews) {
    const divisions = byKey(roster, seat => seat.groupId);
    for (const [groupId, seats] of divisions) {
      if (crews.size === 1 && divisions.size === 1 && seats.length >= 2) {
        for (const seat of seats) {
          const id = memberId(seat);
          const label = roles.get(id) ?? title(id);
          add(label, label, [seat], [id, seat.key, seat.address]);
        }
      } else {
        const id = crews.size > 1 && divisions.size === 1 ? crew : groupId;
        const seat = seats[0];
        const label = id ? groups.get(id) ?? title(id) : roles.get(memberId(seat)) ?? title(memberId(seat));
        add(id || label, label, seats, [crew + "/" + groupId, groupId,
          ...(seats.length === 1 ? [memberId(seat), seat.key, seat.address] : [])]);
      }
    }
  }
  const alerts = [...bound.values()].filter(thread => thread.status === "error" || thread.pendingUnknown
    || thread.interactions.some(item => item.timedOutAt == null));
  if (alerts.length) cards.push({ key: "other-threads", name: "Other Threads", seats: [], threads: alerts, aliases: [] });
  return cards;
}

/** Bind evidence exactly once, before display overrides or sorting can change its owner. */
export function buildTopology(project: ProjectSignals): FunctionGroup[] {
  const cards = project.seats.length ? crewCards(project) : threadCards(project);
  if (!cards.length) return [];
  const byThread = new Map<string, FunctionGroup>();
  const bySeat = new Map<string, FunctionGroup>();
  const bySource = new Map<string, FunctionGroup>();
  const byAlias = new Map<string, FunctionGroup>();
  const aliases = new Map(Object.entries(project.manifest?.functionAliases ?? {}));
  const collisions = byKey(cards, card => card.key);
  const used = new Set<string>();
  const result = cards.map((card): FunctionGroup => {
    const { seats, threads } = card;
    const first = seats[0];
    let key = card.key || "function";
    if (collisions.get(card.key)!.length > 1 && first) {
      key = slug(first.crew + "-" + (seats.length === 1 ? first.key : first.groupId));
    }
    const base = key;
    for (let i = 2; used.has(key); i++) key = base + "-" + i;
    used.add(key);
    const identifiers = [key, ...card.aliases, card.key, slug(card.name)];
    const name = identifiers.map(id => aliases.get(id)).find(Boolean) ?? card.name;
    const fn: FunctionGroup = {
      key, name, seats, threads, iconHint: iconFor(card.key),
      decisions: [], automations: [], customMetrics: [],
    };
    for (const id of [...identifiers, slug(name)]) {
      if (id && !byAlias.has(slug(id))) byAlias.set(slug(id), fn);
    }
    for (const thread of threads) {
      byThread.set(thread.id, fn);
      for (const item of thread.interactions) bySource.set(item.id, fn);
    }
    for (const seat of seats) {
      bySeat.set(seat.address, fn);
      if (seat.threadId) byThread.set(seat.threadId, fn);
      if (seat.question) bySource.set(seat.question.id, fn);
      for (const merge of seat.merges) bySource.set(merge.id, fn);
    }
    return fn;
  });
  for (const fn of result) byAlias.set(fn.key, fn);
  const lead = result.find(fn => fn.seats.some(seat => seat.lead))
    ?? byAlias.get("operations") ?? result[0];
  for (const automation of project.automations) {
    const target = project.seats.length === 1 ? lead : byThread.get(automation.targetThreadId ?? "") ?? lead;
    target.automations.push(automation);
  }
  for (const decision of project.decisions) {
    if (decision.projectId !== project.projectId) continue;
    const target = bySource.get(decision.sourceRef ?? "")
      ?? byThread.get(decision.threadId ?? "") ?? bySeat.get(decision.memberAddress ?? "")
      ?? byAlias.get(slug(decision.functionName ?? "")) ?? lead;
    target.decisions.push(decision);
  }
  for (const metric of project.metrics) {
    if (metric.functionKey) byAlias.get(slug(metric.functionKey))?.customMetrics.push(metric.chip);
  }
  const order = project.manifest?.functionOrder?.map(id => byAlias.get(slug(id))) ?? [];
  const rank = (fn: FunctionGroup) => order.includes(fn) ? order.indexOf(fn) : order.length;
  return order.length ? result.sort((a, b) => rank(a) - rank(b)) : result;
}
