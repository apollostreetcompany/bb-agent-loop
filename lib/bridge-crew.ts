import { createHash } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { decisionOptionSchema, type DecisionOption, type DecisionSummary, type VisualArtifact } from "./contract";
import { cleanAnchor, clipExcerpt, type CreateDecisionInput, type DecisionStore } from "./store";

// Only project the fields we consume from Crew 0.1.1. An unavailable or
// malformed response is not evidence that the human answered a question.
const crewSchema = z.object({
  id: z.string().optional(),
  projectId: z.string().min(1),
  projectName: z.string().nullish(),
  name: z.string().min(1),
  status: z.string().optional(),
});
const activityMemberSchema = z.object({
  address: z.string().min(1),
  key: z.string().optional(),
  crewName: z.string().optional(),
  threadId: z.string().nullish(),
  needsYou: z.array(z.string()).default([]),
  question: z.string().nullish(),
});
const memberSchema = z.object({
  address: z.string().min(1),
  key: z.string().optional(),
  crew: z.string().optional(),
  projectId: z.string().optional(),
  lead: z.boolean().optional(),
  threadId: z.string().nullish(),
  provider: z.string().nullish(),
  actualProvider: z.string().nullish(),
});
const messageSchema = z.object({
  id: z.string().min(1),
  chainId: z.string().optional(),
  openQuestion: z.boolean(),
  fromAddress: z.string().trim().optional(),
  fromCrew: z.string().nullish(),
  subject: z.string().optional(),
  body: z.string().optional(),
  priority: z.enum(["normal", "urgent"]).optional(),
  createdAt: z.number().optional(),
});
const mergeSchema = z.object({
  id: z.string().min(1),
  state: z.enum(["open", "returned", "merged", "rejected"]),
  crew: z.string().trim().optional(),
  branch: z.string().trim().optional(),
  base: z.string().trim().optional(),
  reason: z.string().nullish(),
  createdAt: z.number().optional(),
});
const crewsResult = z.object({ crews: z.array(crewSchema), error: z.null().optional() });
const messagesResult = z.object({ messages: z.array(messageSchema), error: z.null().optional() });
const mergesResult = z.object({ merges: z.array(mergeSchema), error: z.null().optional() });
const activityResult = z.object({ members: z.array(activityMemberSchema), error: z.null().optional() });
const rosterResult = z.object({ members: z.array(memberSchema), error: z.null().optional() });
const memberResult = z.object({ member: memberSchema.nullable(), error: z.null().optional() });
type Crew = z.infer<typeof crewSchema>;
type Member = z.infer<typeof memberSchema>;
type Message = z.infer<typeof messageSchema>;

export interface CrewMember {
  memberAddress: string;
  crewName: string | null;
  agentName: string;
  functionName: string | null;
  threadId: string | null;
  projectId?: string;
}

const functions = new Map(Object.entries({
  cos: "Operations", impl: "Engineering", engineer: "Engineering", builder: "Engineering",
  cmo: "Marketing", "product-lead": "Product", review: "Quality", reviewer: "Quality",
  critic: "Quality", check: "Quality", editor: "Editorial", producer: "Production",
  council: "Council", coordinator: "Coordination", lead: "Leadership", oracle: "Architecture",
  social: "Growth", design: "Design", finance: "Finance", company: "Leadership",
  ops: "Ops & Engineering", core: "Core",
}));

export function deriveFunctionName(seat: string): string {
  const key = seat.split("@")[0].trim().toLowerCase().replace(/[_\s]+/g, "-");
  const parts = key.split("-").filter(Boolean);
  const role = parts.at(-1) ?? "";
  return functions.get(key) ?? functions.get(parts.slice(-2).join("-"))
    ?? (role === "lead" ? functions.get(parts[0]) : undefined)
    ?? functions.get(role) ?? functions.get(parts[0])
    ?? parts.map(word => word[0].toUpperCase() + word.slice(1)).join(" ");
}

// Keep line breaks for option parsing and numbered references such as #14.
function plainText(markdown: string): string {
  return markdown
    .replace(/!?\[([^\[\]\n]*)\]\((?:[^()\n]|\([^()\n]*\))*\)/g, "$1")
    .replace(/[*`]+|__+/g, "")
    .replace(/^[ \t]*#{1,6}(?:[ \t]+|$)/gm, "")
    .replace(/(?<=\s)#{1,6}(?=[ \t]*$)/gm, "")
    .trim();
}

function compact(value: string, limit: number): string {
  const line = value.replace(/\s+/g, " ").trim();
  if (line.length <= limit) return line;
  const space = line.lastIndexOf(" ", limit - 1);
  const end = space >= limit / 2 ? space : limit - 1;
  return line.slice(0, end).replace(/[\uD800-\uDBFF]$/, "") + "…";
}

function option(id: string, key: string, label: string, summary: string, recommended = false): DecisionOption {
  return decisionOptionSchema.parse({ id, key, label, summary, recommended });
}

function questionChoices(body: string) {
  // Markers may start a line or follow the prompt in the same paragraph.
  const markers = [...body.matchAll(/(?:^|[\s;|])(?:[-+] +)?(?:option[ \t]+)?([a-z]|\d+)[.):][ \t]+/gi)];
  if (markers.length < 2 || markers.length > 5) return null;
  const options: DecisionOption[] = [];
  for (const [i, marker] of markers.entries()) {
    const token = marker[1].toLowerCase();
    const key = String.fromCharCode(65 + i);
    if (token !== key.toLowerCase() && token !== String(i + 1)) return null;
    const content = body.slice(marker.index! + marker[0].length, markers[i + 1]?.index)
      .trim().replace(/[;|]$/, "").trim();
    const recommended = /\(recommended\)/i.test(content);
    const text = content.replace(/\(recommended\)/gi, "").trim();
    const [name, ...description] = text.split(/\r?\n|:\s+|\s+[—–-]\s+/);
    if (!name.trim()) return null;
    options.push(option(token, key, compact(name, 120), compact(description.join(" ").trim() || text, 500), recommended));
  }
  return { prompt: body.slice(0, markers[0].index).trim(), options };
}

function normalizeCopy(value: string) {
  return value.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
}

function stripEndPunct(value: string) {
  return value.replace(/[.?!]+$/, "").trimEnd();
}

function sameOrAbbreviation(shortText: string, fullText: string) {
  const a = normalizeCopy(shortText);
  const b = normalizeCopy(fullText);
  if (!a || !b) return false;
  if (a === b || stripEndPunct(a) === stripEndPunct(b)) return true;
  const truncated = a.endsWith("...");
  const stem = truncated ? a.slice(0, -3).trimEnd() : a;
  return stem.length >= 20 && (truncated || a.length >= 100) && b.startsWith(stem);
}

function question(message: Message, address: string) {
  const contextMarkdown = message.body?.trim() ? message.body : message.subject ?? "";
  const title = plainText(message.subject ?? "");
  const body = plainText(contextMarkdown) || title || "How should I proceed?";
  const comparison = questionChoices(body);
  const rawSubject = title || comparison?.prompt || body.split("\n", 1)[0];
  const rawPrompt = comparison?.prompt ?? body;
  const subject = compact(rawSubject, 120);
  const header = compact(rawPrompt, 280) || subject;
  const options = comparison?.options ?? [
    option("approve", "A", "Approve / Proceed", "Approve / Proceed"),
    option("reply", "B", "Reply with direction", "Reply with direction"),
  ];
  const rawFirstSentence = body.split(/(?<=[.!?])\s+|\r?\n\r?\n/, 1)[0].trim();
  const repeatsHeading =
    sameOrAbbreviation(rawFirstSentence, rawSubject) ||
    sameOrAbbreviation(rawFirstSentence, rawPrompt) ||
    sameOrAbbreviation(subject, rawFirstSentence) ||
    sameOrAbbreviation(header, rawFirstSentence);
  const visualArtifact: VisualArtifact = {
    kind: "cards",
    items: comparison ? options.map(o => ({
      label: `Option ${o.key}`, value: compact(o.label, 32),
      ...(o.summary === o.label ? {} : { detail: compact(o.summary, 48) }),
      tone: o.recommended ? "positive" : "neutral",
    })) : [
      ...(repeatsHeading ? [] : [{ label: "Question", value: compact(rawFirstSentence, 40), tone: "neutral" as const }]),
      { label: "From", value: compact(plainText(address) || "Crew", 40), tone: "neutral" as const },
    ],
  };
  return { subject, header, options, visualArtifact, contextMarkdown, urgency: message.priority };
}

function mergeRequest(rawBranch: string, rawBase: string, rawCrew: string, reason?: string | null) {
  const branch = plainText(rawBranch) || rawBranch;
  const base = plainText(rawBase) || rawBase;
  const crewName = plainText(rawCrew) || rawCrew;
  const subject = compact(`Merge ${branch} into ${base}?`, 120);
  const visualArtifact: VisualArtifact = {
    kind: "cards",
    items: [
      { label: "Branch", value: compact(branch, 32), tone: "neutral" },
      { label: "Base", value: compact(base, 40), tone: "neutral" },
      { label: "Crew", value: compact(crewName, 40), tone: "neutral" },
      { label: "Status", value: "Open", tone: "neutral" },
    ],
  };
  return {
    subject,
    header: compact(plainText(reason ?? "") || subject, 280),
    contextMarkdown: reason,
    variant: "ship" as const,
    primaryActionVerb: "Approve & Merge",
    visualArtifact,
    options: [
      option("approve", "A", "Approve & Merge", "Approve & Merge"),
      option("reject", "B", "Return for changes", "Return for changes"),
    ],
  };
}

const messageLimit = 200;
const crewMessageLimit = 500;
const ACTIVITY_REF_PREFIX = "activity:";

function parseActivityQuestion(raw: string): { subject?: string; body: string } {
  const trimmed = raw.trim();
  const split = trimmed.indexOf(": ");
  if (split > 0 && split <= 180) {
    const subject = trimmed.slice(0, split).trim();
    const body = trimmed.slice(split + 2).trim();
    if (subject && body) return { subject, body };
  }
  return { body: trimmed };
}

export function createCrewBridge(bb: BbPluginApi, store: DecisionStore) {
  async function read<T>(method: string, input: Record<string, string | number | boolean | null>,
    schema: z.ZodType<T>, signal?: AbortSignal): Promise<T | null> {
    if (signal?.aborted) return null;
    try {
      const result = await bb.sdk.plugins.callRpc({
        pluginId: "crew", method, input, outputSchema: z.unknown(), signal,
      });
      return schema.parse(result);
    } catch {
      return null;
    }
  }

  const memberships = new Map<string, { expires: number; value: Promise<CrewMember | null> }>();
  function resolveMemberOfThread(threadId: string): Promise<CrewMember | null> {
    const cached = memberships.get(threadId);
    if (cached && cached.expires > Date.now()) return cached.value;
    memberships.delete(threadId);
    if (memberships.size >= 512) memberships.delete(memberships.keys().next().value!);
    const value = read("memberOfThread", { threadId }, memberResult).then(result => {
      if (!result && memberships.get(threadId)?.value === value) memberships.delete(threadId);
      const m = result?.member;
      if (!m) return null;
      const key = m.key || m.address.split("@")[0];
      return {
        memberAddress: m.address, crewName: m.crew ?? m.address.split("@")[1] ?? null,
        agentName: key, functionName: deriveFunctionName(key), projectId: m.projectId, threadId,
      };
    });
    memberships.set(threadId, { expires: Date.now() + 30_000, value });
    return value;
  }

  // Keep only hashes for currently active rows. Repeated polls must not
  // reacquire SQLite's write lock or deserialize full decision histories.
  const observed = new Map<string, { hash: string; chainId?: string }>();
  async function syncProject(crews: Crew[], existing: DecisionSummary[], signal?: AbortSignal) {
    const { projectId } = crews[0];
    const projectName = crews.find(c => c.projectName)?.projectName ?? projectId;
    const activeCrews = crews.filter(c => c.status !== "stopped");
    const [log, requests, activities] = await Promise.all([
      read("listMessages", { projectId, limit: messageLimit }, messagesResult, signal),
      read("listMerges", { projectId, all: false }, mergesResult, signal),
      Promise.all(activeCrews.map(async c => [c.name, await read("getActivity", { projectId, name: c.name }, activityResult, signal)] as const)),
    ]);
    const messages = new Map(log?.messages.map(m => [m.id, m]));
    const merges = new Map(requests?.merges.map(m => [m.id, m]));
    const activityCheckedCrews = new Set<string>();
    const activityQuestions = new Map<string, { crewName: string; member: z.infer<typeof activityMemberSchema> }>();
    for (const [crewName, act] of activities) {
      if (!act) continue;
      activityCheckedCrews.add(crewName);
      for (const m of act.members) {
        if (m.needsYou.includes("human-question")) activityQuestions.set(m.address, { crewName, member: m });
      }
    }
    function addressOf(m: Message) {
      if (!m.fromAddress) return null;
      const crewName = m.fromAddress.split("@")[1]
        ?? crews.find(c => c.id === m.fromCrew)?.name ?? m.fromCrew ?? null;
      return m.fromAddress.includes("@") || !crewName ? m.fromAddress : `${m.fromAddress}@${crewName}`;
    }
    const openQuestionAddresses = new Set<string>();
    for (const m of messages.values()) {
      const addr = m.openQuestion ? addressOf(m) : null;
      if (addr) openQuestionAddresses.add(addr);
    }
    // Pull per-crew delivered history for any active human-question that fell
    // behind the project-wide 200-message window due to inter-agent traffic.
    const crewsToRescue = new Set<string>();
    for (const [addr, { crewName }] of activityQuestions) {
      if (!openQuestionAddresses.has(addr)) crewsToRescue.add(crewName);
    }
    if (crewsToRescue.size > 0 && !signal?.aborted) {
      const rescued = await Promise.all([...crewsToRescue].map(name =>
        read("listMessages", { projectId, crew: name, status: "delivered", limit: crewMessageLimit }, messagesResult, signal)));
      for (const feed of rescued) {
        for (const m of feed?.messages ?? []) {
          if (m.openQuestion) {
            messages.set(m.id, m);
            const addr = addressOf(m);
            if (addr) openQuestionAddresses.add(addr);
          }
        }
      }
    }
    const truncated = log && log.messages.length >= messageLimit;
    if (truncated) {
      // Crew's feed has no offset. Recheck known older questions by chain
      // instead of mistaking newer traffic for a human answer.
      for (const d of existing) {
        if (d.sourceKind !== "crew_question" || !d.sourceRef || messages.has(d.sourceRef)) continue;
        const chainId = observed.get(d.id)?.chainId ?? store.sourceChain(d.id);
        if (!chainId) continue;
        const history = await read("listMessages", { projectId, chainId, limit: messageLimit }, messagesResult, signal);
        const message = history?.messages.find(m => m.id === d.sourceRef);
        if (message) messages.set(message.id, message);
      }
    }
    const previous = new Map(existing.map(d => [d.sourceKind + ":" + d.sourceRef, d]));
    const rosters = new Map<string, Promise<Member[]>>();
    function roster(name: string) {
      if (!rosters.has(name)) rosters.set(name, read("getCrew", { projectId, name }, rosterResult, signal)
        .then(result => result?.members ?? []));
      return rosters.get(name)!;
    }

    let changes = 0;
    function save(input: CreateDecisionInput, chainId?: string) {
      if (signal?.aborted) return;
      const prior = previous.get(input.sourceKind + ":" + input.sourceRef);
      if (prior?.status === "in_progress") return;
      const hash = createHash("sha256").update(JSON.stringify(input)).digest("hex");
      if (prior && observed.get(prior.id)?.hash === hash) return;
      const decision = store.upsertBridgedDecision({ ...input, sourceChainId: chainId });
      if (decision.status === "open") {
        observed.set(decision.id, { hash, chainId });
        if (decision.version !== prior?.version) changes++;
      }
    }

    for (const m of messages.values()) {
      if (!m.openQuestion || !m.fromAddress || signal?.aborted) continue;
      // fromCrew is the source database ID. The name in the address survives a shift.
      const crewName = m.fromAddress.split("@")[1]
        ?? crews.find(c => c.id === m.fromCrew)?.name ?? m.fromCrew ?? null;
      const address = m.fromAddress.includes("@") || !crewName ? m.fromAddress : `${m.fromAddress}@${crewName}`;
      const members = crewName ? await roster(crewName) : [];
      const member = members.find(seat => seat.address === address)
        ?? (await read("resolveMember", { projectId, address }, memberResult, signal))?.member;
      const prior = previous.get("crew_question:" + m.id);
      const key = member?.key || address.split("@")[0];
      const parsed = question(m, address);
      save({
        projectId, projectName, crewName, memberAddress: member?.address ?? address,
        agentName: key, threadId: member ? member.threadId : prior?.threadId,
        providerId: member?.actualProvider ?? member?.provider ?? prior?.providerId,
        functionName: deriveFunctionName(key), sourceKind: "crew_question", sourceRef: m.id,
        anchor: cleanAnchor({
          messageId: m.id,
          timestamp: m.createdAt,
          excerpt: clipExcerpt(m.body?.trim() || m.subject || parsed.header),
        }),
        createdAt: m.createdAt, ...parsed,
      }, m.chainId);
    }
    // Ultra-old human questions that even fell behind the per-crew 500-message
    // window still surface in getActivity with their subject/body.
    for (const [address, { crewName, member: act }] of activityQuestions) {
      if (openQuestionAddresses.has(address) || signal?.aborted) continue;
      const members = await roster(crewName);
      const member = members.find(seat => seat.address === address)
        ?? (await read("resolveMember", { projectId, address }, memberResult, signal))?.member;
      const ref = ACTIVITY_REF_PREFIX + address;
      const prior = previous.get("crew_question:" + ref);
      const key = member?.key || act.key || address.split("@")[0];
      const parsed = parseActivityQuestion(act.question || "Needs your decision.");
      const synthetic: Message = {
        id: ref, openQuestion: true, fromAddress: address, fromCrew: crewName,
        subject: parsed.subject, body: parsed.body,
      };
      save({
        projectId, projectName, crewName, memberAddress: member?.address ?? address,
        agentName: key, threadId: member?.threadId ?? act.threadId ?? prior?.threadId,
        providerId: member?.actualProvider ?? member?.provider ?? prior?.providerId,
        functionName: deriveFunctionName(key), sourceKind: "crew_question", sourceRef: ref,
        anchor: cleanAnchor({
          timestamp: prior?.anchor?.timestamp ?? prior?.createdAt,
          excerpt: clipExcerpt(act.question ?? parsed.body),
        }),
        createdAt: prior?.createdAt, ...question(synthetic, address),
        contextMarkdown: act.question ?? parsed.body,
      });
    }
    for (const merge of merges.values()) {
      if (merge.state !== "open" || !merge.crew || !merge.base || !merge.branch || signal?.aborted) continue;
      const crewName = merge.crew;
      const lead = (await roster(crewName)).find(m => m.lead);
      const prior = previous.get("crew_merge:" + merge.id);
      const key = lead?.key ?? prior?.agentName ?? crewName;
      save({
        projectId, projectName, crewName, memberAddress: lead?.address ?? prior?.memberAddress,
        agentName: key, threadId: lead ? lead.threadId : prior?.threadId,
        providerId: lead?.actualProvider ?? lead?.provider ?? prior?.providerId,
        functionName: deriveFunctionName(key), sourceKind: "crew_merge", sourceRef: merge.id,
        anchor: cleanAnchor({
          itemId: merge.id,
          timestamp: merge.createdAt,
          excerpt: clipExcerpt(merge.reason ?? `Merge ${merge.branch} into ${merge.base}`),
        }),
        createdAt: merge.createdAt, ...mergeRequest(merge.branch, merge.base, crewName, merge.reason),
      });
    }

    if (signal?.aborted) return changes;
    for (const d of existing) {
      if (!d.sourceRef) continue;
      if (d.sourceKind === "crew_question") {
        if (d.sourceRef.startsWith(ACTIVITY_REF_PREFIX)) {
          const addr = d.sourceRef.slice(ACTIVITY_REF_PREFIX.length);
          const replacedByMsg = openQuestionAddresses.has(addr);
          const clearedInActivity = d.crewName != null && activityCheckedCrews.has(d.crewName) && !activityQuestions.has(addr);
          if (!replacedByMsg && !clearedInActivity) continue;
          if (store.getDecision(d.id)?.status !== "open") continue;
          store.markExternallyDecided(d.id, replacedByMsg ? "Replaced by full crew message" : "Answered in Crew");
        } else {
          const message = messages.get(d.sourceRef);
          const stillOpenInActivity = d.memberAddress != null && activityQuestions.has(d.memberAddress);
          const clearedInActivity = d.crewName != null && activityCheckedCrews.has(d.crewName)
            && d.memberAddress != null && !activityQuestions.has(d.memberAddress);
          // At exactly the cap, older questions may have fallen out of view.
          if (!log || message?.openQuestion || (!message && stillOpenInActivity) || (!message && truncated && !clearedInActivity)) continue;
          // Crew clears the old question on any human message, including our
          // own clarification or pinned feedback. Those stay in progress.
          if (store.getDecision(d.id)?.status !== "open") continue;
          store.markExternallyDecided(d.id, "Answered in Crew");
        }
      } else {
        const state = merges.get(d.sourceRef)?.state;
        // A returned merge still needs the human. Only the open list is uncapped.
        if (!requests || state === "open" || state === "returned") continue;
        if (state === "merged") store.markExternallyDecided(d.id, "Merged in Crew", "approve");
        else if (state === "rejected") store.markExternallyDecided(d.id, "Rejected in Crew", "reject");
        else store.markExternallyDecided(d.id, "Closed in Crew");
      }
      changes++;
    }
    return changes;
  }

  async function sync(projectId?: string | null, signal?: AbortSignal) {
    const result = await read("listCrews", { projectId: null }, crewsResult, signal);
    if (!result || signal?.aborted) return 0;
    const projects = new Map<string, Crew[]>();
    for (const crew of result.crews) {
      if (projectId && crew.projectId !== projectId) continue;
      const group = projects.get(crew.projectId) ?? [];
      group.push(crew);
      projects.set(crew.projectId, group);
    }
    const existing = [...store.listOpenBridged("crew_question"), ...store.listOpenBridged("crew_merge")];
    const active = new Set(existing.map(d => d.id));
    for (const id of observed.keys()) if (!active.has(id)) observed.delete(id);
    const batches = projects.values();
    let count = 0;
    // Share the iterator across workers to cap concurrent project reads.
    await Promise.all(Array.from({ length: Math.min(4, projects.size) }, async () => {
      for (const crews of batches) {
        if (signal?.aborted) return;
        const rows = existing.filter(d => d.projectId === crews[0].projectId);
        const changed = await syncProject(crews, rows, signal);
        count += changed;
      }
    }));
    return count;
  }

  return { sync, resolveMemberOfThread };
}
