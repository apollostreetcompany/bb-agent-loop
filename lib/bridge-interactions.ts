import type { BbPluginApi, PluginThreadEventPayloads } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { sanitizePublicError } from "./artifacts";
import type { createCrewBridge } from "./bridge-crew";
import {
  decisionOptionSchema, type ConversationAnchor, type DecisionOption, type VisualArtifact,
} from "./contract";
import {
  cleanAnchor, clipExcerpt, mergeAnchors,
  type CreateDecisionInput, type DecisionStore, type InteractionRoute, type PermissionSet,
} from "./store";

type Pending = PluginThreadEventPayloads["interaction.pending"];
type Interaction = Pending["interaction"];
type Thread = Pick<Pending["thread"], "id" | "projectId" | "providerId" | "title" | "titleFallback">;
type Approval = Extract<Interaction["payload"], { kind: "approval" }>;
type Content = Pick<CreateDecisionInput, "subject" | "header" | "contextMarkdown" | "variant" |
  "primaryActionVerb" | "options" | "visualArtifact"> & { interaction: InteractionRoute };

const questionSchema = z.object({
  id: z.string().optional(), prompt: z.string().optional(), question: z.string().optional(),
  shortLabel: z.string().optional(), header: z.string().optional(), multiSelect: z.boolean().default(false),
  allowFreeText: z.boolean().default(true), required: z.boolean().default(true),
  options: z.array(z.object({
    value: z.string().optional(), id: z.string().optional(), label: z.string().min(1),
    description: z.string().optional(), preview: z.string().optional(),
  })).default([]),
});
const questions = z.object({ questions: z.array(questionSchema).min(1) });
const ownPayload = z.object({ decisionId: z.string().min(1) });

export function blockingDecisionId(bb: BbPluginApi, interaction: Interaction) {
  if (interaction.origin?.kind !== "plugin" || interaction.origin.pluginId !== bb.pluginId ||
      interaction.origin.rendererId !== "decision-card" || interaction.payload.kind !== "plugin") return null;
  return ownPayload.safeParse(interaction.payload.data).data?.decisionId ?? null;
}

function clip(value: string, limit: number): string {
  const line = value.replace(/\s+/g, " ").trim();
  if (line.length <= limit) return line;
  const space = line.lastIndexOf(" ", limit - 1);
  const end = space >= limit / 2 ? space : limit - 1;
  return line.slice(0, end).replace(/[\uD800-\uDBFF]$/, "") + "…";
}

function cards(items: [string, string, string?][]): VisualArtifact {
  return { kind: "cards", items: items.slice(0, 12).map(([label, value, detail]) => ({
    label: label.slice(0, 120), value: value.slice(0, 200) || "—",
    ...(detail ? { detail: detail.slice(0, 400) } : {}), tone: "neutral",
  })) };
}

function preview(text: string | undefined): VisualArtifact | null {
  const value = text?.trim();
  if (!value) return null;
  const code = /^```([\w+.-]*)\s*\n([\s\S]+)\n```$/.exec(value);
  return code ? { kind: "code", language: code[1].slice(0, 60) || "text", code: code[2].slice(0, 250_000) }
    : { kind: "markdown", markdown: value.slice(0, 100_000) };
}

function questionContent(input: unknown, kind: "user_question" | "ask-user-question"): Content | null {
  const parsed = questions.safeParse(input);
  if (!parsed.success) return null;
  const [q] = parsed.data.questions;
  const prompt = (q.prompt ?? q.question)?.trim();
  if (!prompt) return null;
  const values = new Map<string, string>();
  const options = q.options.map((o, i) => {
    const raw = o.value ?? o.id ?? (kind === "ask-user-question" ? `q0o${i}` : o.label);
    // Some providers use the complete option label as its wire value.
    let id = raw && raw.length <= 64 ? raw : `option_${i}`;
    let suffix = 0;
    while (values.has(id)) id = `option_${i}_${++suffix}`;
    values.set(id, raw);
    const label = o.label.replace(/\s*\(recommended\)\s*/i, " ").trim() || o.label;
    return decisionOptionSchema.parse({
      id, key: i < 26 ? String.fromCharCode(65 + i) : String(i + 1), label: label.slice(0, 120),
      recommended: /\(recommended\)/i.test(o.label), summary: (o.description?.trim() || label).slice(0, 500),
      preview: preview(o.preview),
    });
  });
  if (!options.length) options.push(decisionOptionSchema.parse({
    id: "reply", key: "A", label: "Send reply", summary: "Write your answer in the note.",
  }));
  const kindLabel = (q.shortLabel ?? q.header)?.trim();
  const otherAnswersRequired = kind === "user_question" && parsed.data.questions.slice(1).some(item => item.required);
  const context = [
    q.multiSelect ? "Choose one here or select several in the thread." : "",
    otherAnswersRequired ? "Answer all required questions together in the thread." :
      parsed.data.questions.length > 1 ? `The thread has ${parsed.data.questions.length} questions. This card answers the first.` : "",
    prompt.length > 280 ? prompt : "",
  ].filter(Boolean).join("\n\n");
  const hasPreviews = options.some(o => o.preview);
  return {
    subject: clip(kindLabel || prompt, 120), header: clip(prompt, 280),
    contextMarkdown: context || null,
    variant: options.length === 1 ? "ship" : options.length <= 3 && hasPreviews ? "compare" : "stage",
    primaryActionVerb: options.length === 1 ? options[0].label : null,
    options,
    visualArtifact: kind === "ask-user-question" && hasPreviews
      ? options.find(o => o.preview)!.preview!
      : cards(options.map(o => [o.key, o.label, o.summary === o.label ? undefined : o.summary])),
    interaction: {
      kind, questionId: q.id ?? "q0", multiSelect: q.multiSelect, freeTextOnly: !q.options.length,
      allowFreeText: q.allowFreeText, otherAnswersRequired,
      values: Object.fromEntries(values),
    },
  };
}

const approvalLabels = {
  allow_once: "Allow once", allow_for_session: "Allow for session", deny: "Deny",
};

// Use one row per path. Quoting control characters keeps the display unambiguous
// without altering the permission profile persisted for the actual resolution.
function displayPath(value: string) {
  return /[\p{Cc}\p{Cf}]|^\s|\s$|\s{2}/u.test(value)
    ? JSON.stringify(value).replace(/\p{Cf}/gu, ch => "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0")) : value;
}

function permissionRows({ fileSystem, network }: PermissionSet, session = false) {
  const scope = session ? " for session" : "";
  const rows: [string, string][] = [];
  for (const key of ["read", "write"] as const) {
    const paths = fileSystem?.[key] ?? [];
    const label = (key === "read" ? "Read" : "Write") + scope;
    if (!paths.length) rows.push([label, "None"]);
    else for (const path of paths) rows.push([label, displayPath(path)]);
  }
  rows.push(["Network" + scope, !network ? "Not requested" :
    network.enabled === null ? "Unspecified" : network.enabled ? "Enabled" : "Disabled"]);
  return rows;
}

function accessArtifact(rows: [string, string][]): VisualArtifact {
  if (rows.length <= 12 && rows.every(([, value]) => value.length <= 200)) return cards(rows);
  // A summary must never silently narrow a permission request.
  return { kind: "code", language: "text", title: "Requested access",
    code: rows.map(([label, value]) => `${label}  ${value}`).join("\n") };
}

function approvalContent({ subject, reason, availableDecisions }: Approval): Content | null {
  const options: DecisionOption[] = [];
  for (const id of ["allow_once", "allow_for_session", "deny"] as const) {
    if (availableDecisions.includes(id)) options.push(decisionOptionSchema.parse({
      id, key: String.fromCharCode(65 + options.length), label: approvalLabels[id], summary: approvalLabels[id],
    }));
  }
  if (!options.length) return null;
  let title: string;
  let artifact: VisualArtifact;
  let context: string | null = reason;
  const interaction: InteractionRoute = { kind: "approval" };
  switch (subject.kind) {
    case "command": {
      title = "Run this command?";
      interaction.sessionGrant = subject.sessionGrant;
      const scope = subject.sessionGrant ? permissionRows(subject.sessionGrant, true)
        .map(([label, value]) => `# ${label}  ${value}\n`).join("") : "";
      artifact = { kind: "code", language: "sh", code: scope + subject.command,
        ...(subject.cwd ? { filename: subject.cwd.slice(0, 400), title: subject.cwd.slice(0, 160) } : {}) };
      context = [reason, subject.cwd].filter(Boolean).join("\n\n") || null;
      break;
    }
    case "file_change":
      title = "Allow file changes?";
      interaction.sessionGrant = subject.sessionGrant;
      artifact = accessArtifact([["Write scope", displayPath(subject.writeScope || "Workspace")],
        ...(subject.sessionGrant ? permissionRows(subject.sessionGrant, true) : []), ["Change", reason || subject.itemId]]);
      context = [reason, subject.writeScope].filter(Boolean).join("\n\n") || null;
      break;
    case "plan":
      title = "Approve this plan?";
      artifact = { kind: "markdown", markdown: subject.plan.slice(0, 100_000),
        ...(subject.planFilePath ? { title: subject.planFilePath.slice(0, 160) } : {}) };
      if (subject.plan.length > 100_000) context = subject.plan;
      break;
    case "tool_use":
      title = `Allow ${subject.tool}?`;
      artifact = cards([["Tool", subject.tool], ["Action", subject.presentation?.label.pending || subject.tool,
        subject.presentation?.detail]]);
      break;
    case "permission_grant": {
      title = "Grant these permissions?";
      interaction.permissions = subject.permissions;
      const rows: [string, string][] = [["Tool", subject.toolName || "Provider"], ...permissionRows(subject.permissions)];
      artifact = accessArtifact(rows);
      context = [reason, ...rows.map(([label, value]) => `${label}  ${value}`)].filter(Boolean).join("\n\n");
      break;
    }
  }
  return {
    subject: title.slice(0, 120), header: (reason?.trim() || title).slice(0, 280),
    contextMarkdown: context, variant: "ship", primaryActionVerb: options[0].label,
    options, visualArtifact: artifact, interaction,
  };
}

function toContent({ payload, origin }: Interaction): Content | null {
  if (origin?.kind === "plugin") {
    return origin.pluginId === "ask-user-question" && payload.kind === "plugin"
      ? questionContent(payload.data, "ask-user-question") : null;
  }
  if (payload.kind === "user_question") return questionContent(payload, "user_question");
  if (payload.kind === "approval") return approvalContent(payload);
  return null;
}

function externalChoice(interaction: Interaction, route: InteractionRoute | null) {
  const resolution = interaction.resolution;
  if (!resolution) return undefined;
  if ("decision" in resolution) return resolution.decision;
  if (resolution.kind === "user_answer" && route?.questionId) {
    const selected = resolution.answers[route.questionId]?.selected[0];
    return Object.entries(route.values ?? {}).find(([, value]) => value === selected)?.[0] ?? selected;
  }
}

export type AnchorLookupOptions = {
  interactionId?: string;
  turnId?: string;
  itemId?: string;
  toolName?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
};

type TimelineLike = {
  id?: unknown;
  kind?: unknown;
  workKind?: unknown;
  role?: unknown;
  text?: unknown;
  turnId?: unknown;
  callId?: unknown;
  toolName?: unknown;
  itemId?: unknown;
  interactionId?: unknown;
  messageSeq?: unknown;
  sourceSeqStart?: unknown;
  createdAt?: unknown;
  children?: unknown;
  childRows?: unknown;
};

const asStr = (v: unknown) => typeof v === "string" && v.trim() ? v.trim() : undefined;
const asSeq = (v: unknown) => typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : undefined;
const asTime = (v: unknown) => typeof v === "number" && Number.isFinite(v) ? v : undefined;

function flattenTimeline(rows: unknown[], out: TimelineLike[] = []): TimelineLike[] {
  for (const item of rows) {
    if (!item || typeof item !== "object") continue;
    const row = item as TimelineLike;
    out.push(row);
    if (Array.isArray(row.children)) flattenTimeline(row.children, out);
    if (Array.isArray(row.childRows)) flattenTimeline(row.childRows, out);
  }
  return out;
}

function anchorFromTimeline(rows: unknown[], opts: AnchorLookupOptions): ConversationAnchor | null {
  const flat = flattenTimeline(rows);
  if (!flat.length) return null;
  let interactionRow: TimelineLike | undefined;
  let itemRow: TimelineLike | undefined;
  let toolRow: TimelineLike | undefined;
  let toolRowAnyTurn: TimelineLike | undefined;
  let latestTurn: TimelineLike | undefined;
  const messages: TimelineLike[] = [];
  for (let i = flat.length - 1; i >= 0; i--) {
    const row = flat[i];
    if (!interactionRow && opts.interactionId && asStr(row.interactionId) === opts.interactionId) interactionRow = row;
    if (!itemRow && opts.itemId && (asStr(row.itemId) === opts.itemId || asStr(row.callId) === opts.itemId)) itemRow = row;
    if (opts.toolName && row.kind === "work" && row.workKind === "tool" && asStr(row.toolName) === opts.toolName) {
      if (!toolRowAnyTurn) toolRowAnyTurn = row;
      if (!toolRow && (!opts.turnId || asStr(row.turnId) === opts.turnId)) toolRow = row;
    }
    if (row.kind === "conversation" && asStr(row.text)) messages.push(row);
    if (!latestTurn && asStr(row.turnId)) latestTurn = row;
  }
  const matchedTool = toolRow ?? toolRowAnyTurn;
  const provisionalTurn = asStr((interactionRow ?? itemRow ?? matchedTool)?.turnId) ?? opts.turnId ?? asStr(latestTurn?.turnId);
  const messageRow = (provisionalTurn ? messages.find(m => asStr(m.turnId) === provisionalTurn) : undefined) ?? messages[0];
  const target = interactionRow ?? itemRow ?? matchedTool ?? messageRow ?? latestTurn;
  if (!target && !messageRow) return null;
  return cleanAnchor({
    rowId: asStr(target?.id),
    turnId: asStr(target?.turnId) ?? provisionalTurn,
    messageId: asStr(messageRow?.id),
    itemId: opts.itemId ?? asStr(itemRow?.itemId) ?? asStr(target?.itemId),
    toolCallId: asStr(matchedTool?.callId) ?? (target?.workKind === "tool" ? asStr(target.callId) : undefined),
    interactionId: opts.interactionId ?? asStr(interactionRow?.interactionId),
    seq: asSeq(target?.sourceSeqStart) ?? asSeq(messageRow?.messageSeq) ?? asSeq(messageRow?.sourceSeqStart),
    messageSeq: asSeq(messageRow?.messageSeq),
    timestamp: asTime(target?.createdAt) ?? asTime(messageRow?.createdAt),
    excerpt: clipExcerpt(asStr(messageRow?.text)),
  });
}

function anchorFromEvents(events: unknown[], opts: AnchorLookupOptions): ConversationAnchor | null {
  if (!events.length) return null;
  let matched: Record<string, unknown> | undefined;
  let message: { text: string; seq?: number; createdAt?: number; id?: string; turnId?: string } | undefined;
  let turnId = opts.turnId;
  let toolCallId: string | undefined;
  let itemId = opts.itemId;
  for (const raw of events) {
    if (!raw || typeof raw !== "object") continue;
    const ev = raw as Record<string, unknown>;
    const data = ev.data && typeof ev.data === "object" ? ev.data as Record<string, unknown> : undefined;
    const scope = ev.scope && typeof ev.scope === "object" ? ev.scope as Record<string, unknown> : undefined;
    const evTurn = asStr(scope?.turnId) ?? asStr(data?.turnId);
    if (!turnId && evTurn) turnId = evTurn;
    const item = data?.item && typeof data.item === "object" ? data.item as Record<string, unknown> : undefined;
    const itemType = asStr(item?.type);
    if (!matched && opts.interactionId && asStr(data?.interactionId) === opts.interactionId) matched = ev;
    if (!matched && opts.toolName && itemType === "toolCall" && (asStr(item?.tool) ?? asStr(item?.toolName)) === opts.toolName) {
      matched = ev;
      toolCallId = asStr(item?.callId) ?? asStr(item?.id);
      itemId = itemId ?? asStr(item?.id);
    }
    if (!matched && opts.itemId && (asStr(item?.id) === opts.itemId || asStr(item?.callId) === opts.itemId)) matched = ev;
    if (!message && (itemType === "agentMessage" || itemType === "userMessage")) {
      const text = asStr(item?.text);
      if (text) message = { text, seq: asSeq(ev.seq), createdAt: asTime(ev.createdAt), id: asStr(item?.id) ?? asStr(ev.id), turnId: evTurn };
    }
  }
  const head = matched ?? (events[0] && typeof events[0] === "object" ? events[0] as Record<string, unknown> : undefined);
  return cleanAnchor({
    turnId: turnId ?? message?.turnId,
    messageId: message?.id,
    itemId,
    toolCallId,
    interactionId: opts.interactionId,
    seq: asSeq(head?.seq) ?? message?.seq,
    timestamp: asTime(head?.createdAt) ?? message?.createdAt,
    excerpt: clipExcerpt(message?.text),
  });
}

async function bounded<T>(run: (signal: AbortSignal) => Promise<T>, ms: number, parent?: AbortSignal): Promise<T | null> {
  if (parent?.aborted) return null;
  const controller = new AbortController();
  const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(() => run(signal)).catch(() => null),
      new Promise<null>(resolve => {
        timer = setTimeout(() => { controller.abort(); resolve(null); }, ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function captureThreadAnchor(
  bb: BbPluginApi,
  threadId: string,
  opts: AnchorLookupOptions = {},
): Promise<ConversationAnchor | null> {
  if (!threadId || opts.signal?.aborted) return null;
  const ms = opts.timeoutMs ?? 250;
  return bounded(async signal => {
    try {
      const timeline = await bb.sdk.threads.timeline({
        threadId, segmentLimit: "2", includeNestedRows: "true", signal,
      });
      if (timeline && "rows" in timeline && Array.isArray(timeline.rows)) {
        const found = anchorFromTimeline(timeline.rows, opts);
        if (found) return found;
      }
    } catch { /* Fall through to raw thread events. */ }
    if (signal.aborted) return null;
    try {
      const events = await bb.sdk.threads.events.list({ threadId, order: "desc", limit: "20", signal });
      if (Array.isArray(events)) return anchorFromEvents(events, opts);
    } catch { /* Anchor lookup is best-effort and never blocks creation. */ }
    return null;
  }, ms, opts.signal);
}

export function isTimeout(interaction: Interaction) {
  return interaction.status === "interrupted" && (/time(?:d\s*)?out/i.test(interaction.statusReason ?? "") ||
    (interaction.expiresAt != null && interaction.expiresAt <= Date.now()));
}

export function createInteractionBridge(bb: BbPluginApi, store: DecisionStore, crew: ReturnType<typeof createCrewBridge>) {
  async function projectName(projectId: string) {
    try { return (await bb.sdk.projects.get({ projectId })).name; }
    catch { return projectId; }
  }

  async function ingest(thread: Thread, interaction: Interaction, signal?: AbortSignal) {
    if (thread.id !== interaction.threadId || signal?.aborted) return 0;
    if (interaction.origin?.kind === "plugin" && interaction.origin.pluginId === bb.pluginId) {
      const id = blockingDecisionId(bb, interaction);
      // Our requestInput promise owns settlement. A second row would double-deliver.
      if (id && interaction.status === "pending") {
        const d = store.getDecision(id);
        if (d && d.projectId === thread.projectId) {
          store.linkBlocking(id, thread.id, interaction.id, d.expiresAt === null, {
            rowId: `${thread.id}:form:${interaction.id}`,
            interactionId: interaction.id,
            ...(interaction.turnId ? { turnId: interaction.turnId } : {}),
            timestamp: interaction.createdAt,
          });
        }
      }
      return 0;
    }

    const interrupted = interaction.status === "interrupted";
    const timedOut = isTimeout(interaction);
    let decision = store.bySource("bb_interaction", interaction.id);
    let added = false;
    if (!decision) {
      if (interaction.status !== "pending" && !timedOut) return 0;
      const content = toContent(interaction);
      if (!content) return 0;
      const itemId = interaction.payload.kind === "approval" ? interaction.payload.subject.itemId : undefined;
      const turnId = interaction.turnId ?? undefined;
      const rowKind = interaction.payload.kind === "approval" ? "approval"
        : interaction.payload.kind === "user_question" || (interaction.origin?.kind === "plugin" && interaction.origin.pluginId === "ask-user-question") ? "question"
          : "form";
      const [member, project, captured] = await Promise.all([
        crew.resolveMemberOfThread(thread.id),
        projectName(thread.projectId),
        captureThreadAnchor(bb, thread.id, { interactionId: interaction.id, turnId, itemId, signal }),
      ]);
      if (signal?.aborted) return 0;
      const anchor = mergeAnchors(
        {
          rowId: `${thread.id}:${rowKind}:${interaction.id}`,
          excerpt: clipExcerpt(content.header),
        },
        mergeAnchors(captured, {
          interactionId: interaction.id,
          ...(turnId ? { turnId } : {}),
          ...(itemId ? { itemId } : {}),
          timestamp: interaction.createdAt,
        }),
      );
      decision = store.upsertBridgedDecision({
        ...content, sourceKind: "bb_interaction", sourceRef: interaction.id, anchor, threadId: thread.id,
        providerId: thread.providerId, projectId: thread.projectId, projectName: project,
        agentName: member?.agentName ?? (thread.title || thread.titleFallback || thread.providerId),
        memberAddress: member?.memberAddress, crewName: member?.crewName, functionName: member?.functionName,
        createdAt: interaction.createdAt, expiresAt: interaction.expiresAt ?? null, mode: "blocking",
      });
      added = true;
    }
    if (decision.threadId !== thread.id || decision.projectId !== thread.projectId) return 0;
    if (decision.status === "decided" && decision.deliveryStatus === "pending" && decision.selectedOptionId) {
      if (!interrupted && interaction.status !== "resolved") return 0;
      const fallback = "The provider interrupted the answer.";
      const detail = interrupted
        ? (interaction.statusReason ? sanitizePublicError(new Error(interaction.statusReason), fallback) : fallback)
        : null;
      store.setDeliveryStatus(decision.id, {
        channel: "interaction", status: interrupted ? "failed" : "delivered",
        detail,
      }, timedOut ? "expired" : undefined);
      return 1;
    }
    if (!["open", "in_progress"].includes(decision.status)) return 0;
    if (timedOut) return Number(store.markExpired(decision.id).changed);
    if (interaction.status === "resolved" || interrupted) {
      const option = externalChoice(interaction, store.interactionRoute(decision.id));
      store.markExternallyDecided(decision.id, interrupted ? "Dismissed in thread" : "Answered in thread", option);
      return 1;
    }
    return Number(added);
  }

  async function reconcile(thread: Thread | string, signal?: AbortSignal) {
    const id = typeof thread === "string" ? thread : thread.id;
    const tracked = store.pendingInteractionRefs(id);
    const interactions = [...await bb.sdk.threads.interactions.list({ threadId: id, signal })];
    // BB 0.49's list endpoint returns only pending and resolving interactions.
    // A missing row is a reason to look it up, never evidence of an answer.
    const listed = new Set(interactions.map(i => i.id));
    for (const interactionId of tracked) {
      if (listed.has(interactionId) || signal?.aborted) continue;
      try {
        const settled = await bb.sdk.threads.interactions.get({ threadId: id, interactionId, signal });
        if (settled.id === interactionId) interactions.push(settled);
      } catch { /* Preserve the row and retry on the next sync. */ }
    }
    if (!interactions.length || signal?.aborted) return 0;
    let info = typeof thread === "string" ? null : thread;
    if (!info) {
      try { info = await bb.sdk.threads.get({ threadId: id, signal }); }
      catch {
        const tracked = store.listOpenBridged("bb_interaction").find(d => d.threadId === id);
        if (!tracked) return 0;
        info = { id, projectId: tracked.projectId, title: tracked.agentName, titleFallback: null,
          providerId: tracked.providerId ?? tracked.agentName };
      }
    }
    let changes = 0;
    for (const interaction of interactions) {
      if (signal?.aborted) break;
      try {
        changes += await ingest(info, interaction, signal);
      } catch (error) {
        if (!signal?.aborted) bb.log.warn(`Could not sync interaction ${interaction.id}: ${String(error).slice(0, 200)}`);
      }
    }
    return changes;
  }

  async function sync(projectId?: string | null, signal?: AbortSignal, discover = true) {
    // Reconcile tracked threads even when the last interaction disappeared from the pending index.
    const threads = new Map<string, Thread | string>();
    for (const id of store.trackedThreads(projectId)) threads.set(id, id);
    if (discover) {
      const limit = 100;
      for (let offset = 0; !signal?.aborted; offset += limit) {
        let page;
        try {
          page = await bb.sdk.threads.list({ projectId: projectId ?? undefined, limit, offset, includeHidden: true, signal });
        } catch { break; }
        for (const thread of page) {
          if (thread.hasPendingInteraction && (!projectId || thread.projectId === projectId)) threads.set(thread.id, thread);
        }
        if (page.length < limit) break;
      }
    }
    const queue = [...threads.values()];
    let changes = 0;
    async function worker() {
      while (queue.length && !signal?.aborted) {
        const thread = queue.pop()!;
        try {
          const count = await reconcile(thread, signal);
          changes += count;
        } catch {
          // A deleted thread or unavailable host is not a human answer.
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(6, queue.length) }, worker));
    return changes;
  }
  return { ingest, reconcile, sync };
}
