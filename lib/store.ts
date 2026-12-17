import { createHash, randomUUID } from "node:crypto";
import { experimental_PluginRpcRefusal, type BbPluginApi, type PluginRpcHandlers, type PluginThreadEventPayloads } from "@get-bb/plugin-sdk";
import {
  commentPinSchema,
  conversationAnchorSchema,
  copyEditDiffSchema,
  critiqueTagSchema,
  decisionOptionSchema,
  redirectDirectionSchema,
  visualArtifactSchema,
  type CommentPin,
  type CommentPinInput,
  type ConversationAnchor,
  type CopyEditDiff,
  type CritiqueTag,
  type DecisionCounts,
  type DecisionDetail,
  type DecisionEvent,
  type DecisionOption,
  type DecisionSourceKind,
  type DecisionStatus,
  type DecisionSummary,
  type DeliveryReceipt,
  type ProgressLine,
  type RedirectDirection,
  type RpcContract,
} from "./contract";
import type { HealthDecisionSnapshot, HealthDecisionSource } from "./health";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;
export type RpcInput<K extends keyof RpcContract> = Parameters<PluginRpcHandlers<RpcContract>[K]>[0];

// BB records a hash for each migration at its array index. Only append here.
export const MIGRATIONS: readonly string[] = [
  `CREATE TABLE sequence_counters (name TEXT PRIMARY KEY, value INTEGER NOT NULL);
   CREATE TABLE decisions (
     id TEXT PRIMARY KEY, short_num INTEGER NOT NULL UNIQUE, version INTEGER NOT NULL DEFAULT 1,
     project_id TEXT NOT NULL, project_name TEXT NOT NULL, thread_id TEXT, crew_name TEXT,
     member_address TEXT, agent_name TEXT NOT NULL, provider_id TEXT, function_name TEXT,
     source_kind TEXT NOT NULL, source_ref TEXT, variant TEXT NOT NULL, primary_action_verb TEXT,
     subject TEXT NOT NULL, header TEXT NOT NULL, estimated_minutes INTEGER NOT NULL DEFAULT 1,
     urgency TEXT NOT NULL DEFAULT 'normal', mode TEXT NOT NULL DEFAULT 'async',
     status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','in_progress','decided','expired','reversed')),
     unread INTEGER NOT NULL DEFAULT 1,
     fallback_option_id TEXT, selected_option_id TEXT, human_note TEXT,
     agent_chosen_option_id TEXT, agent_custom_choice_label TEXT, agent_update_note TEXT,
     agent_updated_at INTEGER, reversed_to_option_id TEXT, reversal_message TEXT, reversed_at INTEGER,
     delivery_status TEXT NOT NULL DEFAULT 'none', delivery_error TEXT, delivery_mutation_id TEXT,
     expires_at INTEGER, decided_at INTEGER, expired_at INTEGER,
     created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
     option_previews_json TEXT NOT NULL, comment_pin_count INTEGER NOT NULL DEFAULT 0,
     comment_pins_json TEXT NOT NULL DEFAULT '[]', progress_lines_json TEXT NOT NULL DEFAULT '[]',
     source_chain_id TEXT, interaction_json TEXT, context_markdown TEXT, visual_artifact_json TEXT NOT NULL,
     options_json TEXT NOT NULL, agent_update_artifact_json TEXT
   );
   CREATE UNIQUE INDEX decisions_source_uniq ON decisions(source_kind, source_ref) WHERE source_ref IS NOT NULL;
   CREATE INDEX decisions_open ON decisions(urgency DESC, expires_at IS NULL, expires_at, created_at DESC, short_num DESC) WHERE status='open';
   CREATE INDEX decisions_expires ON decisions(expires_at) WHERE status='open' AND expires_at IS NOT NULL;
   CREATE INDEX decisions_history ON decisions(COALESCE(reversed_at, agent_updated_at, expired_at, decided_at, updated_at) DESC, short_num DESC)
     WHERE status IN ('decided','expired','reversed');
   CREATE INDEX decisions_status ON decisions(status, updated_at DESC, short_num DESC);
   CREATE INDEX decisions_project ON decisions(project_id, status, updated_at DESC);
   CREATE INDEX decisions_thread ON decisions(thread_id, status, updated_at DESC);
   CREATE INDEX decisions_updated ON decisions(updated_at DESC, short_num DESC);
   CREATE INDEX decisions_counts ON decisions(status, urgency, expires_at, unread, agent_updated_at, project_id, thread_id);
   CREATE TABLE decision_events (
     id TEXT PRIMARY KEY, decision_id TEXT NOT NULL REFERENCES decisions(id),
     actor_kind TEXT NOT NULL, actor_id TEXT NOT NULL, event_type TEXT NOT NULL, summary TEXT NOT NULL,
     payload_json TEXT NOT NULL, created_at INTEGER NOT NULL
   );
   CREATE INDEX decision_events_by_decision ON decision_events(decision_id, created_at);
   CREATE TABLE artifacts (
     id TEXT PRIMARY KEY, sha256 TEXT NOT NULL, mime_type TEXT NOT NULL, storage_kind TEXT NOT NULL,
     content_text TEXT, file_path TEXT, size_bytes INTEGER NOT NULL, created_at INTEGER NOT NULL,
     UNIQUE(sha256, mime_type)
   );
   CREATE TABLE mutation_receipts (
     client_mutation_id TEXT PRIMARY KEY, decision_id TEXT NOT NULL REFERENCES decisions(id),
     fingerprint TEXT NOT NULL, created_at INTEGER NOT NULL, delivery_json TEXT
   );`,
  `ALTER TABLE decisions ADD COLUMN anchor_json TEXT;`,
  `CREATE TABLE _decisions_temp AS SELECT * FROM decisions;
   CREATE TABLE _decision_events_temp AS SELECT * FROM decision_events;
   CREATE TABLE _mutation_receipts_temp AS SELECT * FROM mutation_receipts;
   DROP TABLE decision_events;
   DROP TABLE mutation_receipts;
   DROP TABLE decisions;
   CREATE TABLE decisions (
     id TEXT PRIMARY KEY, short_num INTEGER NOT NULL UNIQUE, version INTEGER NOT NULL DEFAULT 1,
     project_id TEXT NOT NULL, project_name TEXT NOT NULL, thread_id TEXT, crew_name TEXT,
     member_address TEXT, agent_name TEXT NOT NULL, provider_id TEXT, function_name TEXT,
     source_kind TEXT NOT NULL, source_ref TEXT, variant TEXT NOT NULL, primary_action_verb TEXT,
     subject TEXT NOT NULL, header TEXT NOT NULL, estimated_minutes INTEGER NOT NULL DEFAULT 1,
     urgency TEXT NOT NULL DEFAULT 'normal', mode TEXT NOT NULL DEFAULT 'async',
     status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','in_progress','decided','expired','reversed','withdrawn')),
     unread INTEGER NOT NULL DEFAULT 1,
     fallback_option_id TEXT, selected_option_id TEXT, human_note TEXT,
     agent_chosen_option_id TEXT, agent_custom_choice_label TEXT, agent_update_note TEXT,
     agent_updated_at INTEGER, reversed_to_option_id TEXT, reversal_message TEXT, reversed_at INTEGER,
     delivery_status TEXT NOT NULL DEFAULT 'none', delivery_error TEXT, delivery_mutation_id TEXT,
     expires_at INTEGER, decided_at INTEGER, expired_at INTEGER,
     created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
     option_previews_json TEXT NOT NULL, comment_pin_count INTEGER NOT NULL DEFAULT 0,
     comment_pins_json TEXT NOT NULL DEFAULT '[]', progress_lines_json TEXT NOT NULL DEFAULT '[]',
     source_chain_id TEXT, interaction_json TEXT, context_markdown TEXT, visual_artifact_json TEXT NOT NULL,
     options_json TEXT NOT NULL, agent_update_artifact_json TEXT, anchor_json TEXT,
     withdrawn_at INTEGER, withdrawn_reason TEXT
   );
   CREATE TABLE decision_events (
     id TEXT PRIMARY KEY, decision_id TEXT NOT NULL REFERENCES decisions(id),
     actor_kind TEXT NOT NULL, actor_id TEXT NOT NULL, event_type TEXT NOT NULL, summary TEXT NOT NULL,
     payload_json TEXT NOT NULL, created_at INTEGER NOT NULL
   );
   CREATE TABLE mutation_receipts (
     client_mutation_id TEXT PRIMARY KEY, decision_id TEXT NOT NULL REFERENCES decisions(id),
     fingerprint TEXT NOT NULL, created_at INTEGER NOT NULL, delivery_json TEXT
   );
   INSERT INTO decisions (
     id, short_num, version, project_id, project_name, thread_id, crew_name, member_address, agent_name, provider_id, function_name,
     source_kind, source_ref, variant, primary_action_verb, subject, header, estimated_minutes, urgency, mode, status,
     unread, fallback_option_id, selected_option_id, human_note, agent_chosen_option_id, agent_custom_choice_label,
     agent_update_note, agent_updated_at, reversed_to_option_id, reversal_message, reversed_at, delivery_status,
     delivery_error, delivery_mutation_id, expires_at, decided_at, expired_at, created_at, updated_at, option_previews_json,
     comment_pin_count, comment_pins_json, progress_lines_json, source_chain_id, interaction_json, context_markdown,
     visual_artifact_json, options_json, agent_update_artifact_json, anchor_json
   ) SELECT id, short_num, version, project_id, project_name, thread_id, crew_name, member_address, agent_name, provider_id, function_name,
     source_kind, source_ref, variant, primary_action_verb, subject, header, estimated_minutes, urgency, mode, status,
     unread, fallback_option_id, selected_option_id, human_note, agent_chosen_option_id, agent_custom_choice_label,
     agent_update_note, agent_updated_at, reversed_to_option_id, reversal_message, reversed_at, delivery_status,
     delivery_error, delivery_mutation_id, expires_at, decided_at, expired_at, created_at, updated_at, option_previews_json,
     comment_pin_count, comment_pins_json, progress_lines_json, source_chain_id, interaction_json, context_markdown,
     visual_artifact_json, options_json, agent_update_artifact_json, anchor_json FROM _decisions_temp;
   INSERT INTO decision_events SELECT * FROM _decision_events_temp;
   INSERT INTO mutation_receipts SELECT * FROM _mutation_receipts_temp;
   UPDATE decisions SET status = 'withdrawn' 
     WHERE status = 'decided' AND selected_option_id IS NULL 
     AND EXISTS (SELECT 1 FROM decision_events e WHERE e.decision_id = decisions.id AND e.event_type = 'withdrawn');
   DROP TABLE _decisions_temp;
   DROP TABLE _decision_events_temp;
   DROP TABLE _mutation_receipts_temp;
   CREATE UNIQUE INDEX decisions_source_uniq ON decisions(source_kind, source_ref) WHERE source_ref IS NOT NULL;
   CREATE INDEX decisions_open ON decisions(urgency DESC, expires_at IS NULL, expires_at, created_at DESC, short_num DESC) WHERE status='open';
   CREATE INDEX decisions_expires ON decisions(expires_at) WHERE status='open' AND expires_at IS NOT NULL;
   CREATE INDEX decisions_history ON decisions(COALESCE(reversed_at, agent_updated_at, expired_at, decided_at, updated_at) DESC, short_num DESC)
     WHERE status IN ('decided','expired','reversed','withdrawn');
   CREATE INDEX decisions_status ON decisions(status, updated_at DESC, short_num DESC);
   CREATE INDEX decisions_project ON decisions(project_id, status, updated_at DESC);
   CREATE INDEX decisions_thread ON decisions(thread_id, status, updated_at DESC);
   CREATE INDEX decisions_updated ON decisions(updated_at DESC, short_num DESC);
   CREATE INDEX decisions_counts ON decisions(status, urgency, expires_at, unread, agent_updated_at, project_id, thread_id);
   CREATE INDEX decision_events_by_decision ON decision_events(decision_id, created_at);`,
  `ALTER TABLE decisions ADD COLUMN copy_edits_json TEXT NOT NULL DEFAULT '[]';
   ALTER TABLE decisions ADD COLUMN sketch_artifact_id TEXT;`,
];

type Approval = Extract<PluginThreadEventPayloads["interaction.pending"]["interaction"]["payload"], { kind: "approval" }>;
export type PermissionSet = Extract<Approval["subject"], { kind: "permission_grant" }>["permissions"];

export type InteractionRoute = {
  kind: "approval" | "ask-user-question" | "user_question";
  questionId?: string;
  multiSelect?: boolean;
  freeTextOnly?: boolean;
  allowFreeText?: boolean;
  otherAnswersRequired?: boolean;
  permissions?: PermissionSet;
  sessionGrant?: PermissionSet | null;
  values?: Record<string, string>;
};

export type CreateDecisionInput = Pick<DecisionDetail,
  "projectId" | "projectName" | "agentName" | "sourceKind" | "subject" | "header" | "visualArtifact" | "options"
> & Partial<Pick<DecisionDetail,
  "threadId" | "crewName" | "memberAddress" | "providerId" | "functionName" | "sourceRef" | "anchor" | "variant" |
  "primaryActionVerb" | "contextMarkdown" | "estimatedMinutes" | "urgency" | "mode" | "expiresAt" |
  "createdAt" | "fallbackOptionId"
>> & { interaction?: InteractionRoute; sourceChainId?: string };

export function refuse(message: string, code: "not_found" | "conflict" | "forbidden" | "invalid" = "invalid"): never {
  throw new experimental_PluginRpcRefusal({ code, message });
}

export function findOption(decision: Pick<DecisionDetail, "options">, id: string): DecisionOption {
  return decision.options.find((option) => option.id === id) ?? refuse("Choose an option on this decision.");
}

function identifier(prefix: string) {
  return prefix + "_" + randomUUID().replaceAll("-", "");
}

export function clipExcerpt(raw: string | null | undefined, max = 240): string | undefined {
  if (!raw) return undefined;
  const text = raw
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!?\[([^\[\]\n]*)\]\((?:[^()\n]|\([^()\n]*\))*\)/g, "$1")
    .replace(/[*`]+|__+/g, "")
    .replace(/^[ \t]*#{1,6}(?:[ \t]+|$)/gm, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return undefined;
  if (text.length <= max) return text;
  const space = text.lastIndexOf(" ", max - 1);
  const end = space >= max / 2 ? space : max - 1;
  return text.slice(0, end).replace(/[\uD800-\uDBFF]$/, "") + "…";
}

export function cleanAnchor(value: ConversationAnchor | null | undefined): ConversationAnchor | null {
  if (!value) return null;
  const parsed = conversationAnchorSchema.parse(value);
  const out: ConversationAnchor = {};
  if (parsed.rowId?.trim()) out.rowId = parsed.rowId.trim();
  if (parsed.turnId?.trim()) out.turnId = parsed.turnId.trim();
  if (parsed.messageId?.trim()) out.messageId = parsed.messageId.trim();
  if (parsed.itemId?.trim()) out.itemId = parsed.itemId.trim();
  if (parsed.toolCallId?.trim()) out.toolCallId = parsed.toolCallId.trim();
  if (parsed.interactionId?.trim()) out.interactionId = parsed.interactionId.trim();
  if (parsed.seq !== undefined) out.seq = parsed.seq;
  if (parsed.messageSeq !== undefined) out.messageSeq = parsed.messageSeq;
  if (parsed.timestamp !== undefined) out.timestamp = parsed.timestamp;
  const excerpt = parsed.excerpt?.replace(/\s+/g, " ").trim();
  if (excerpt) out.excerpt = excerpt.slice(0, 400);
  return Object.keys(out).length ? out : null;
}

export function mergeAnchors(
  base: ConversationAnchor | null | undefined,
  override: ConversationAnchor | null | undefined,
): ConversationAnchor | null {
  const a = cleanAnchor(base);
  const b = cleanAnchor(override);
  if (!a) return b;
  if (!b) return a;
  return cleanAnchor({ ...a, ...b });
}

// Materialize just the image references and labels when the source options change.
// List and health reads never deserialize an HTML document, diff, or event history.
const summaryColumns = `id, short_num AS shortNum, version, project_id AS projectId,
 project_name AS projectName, thread_id AS threadId, crew_name AS crewName, member_address AS memberAddress,
 agent_name AS agentName, provider_id AS providerId, function_name AS functionName, source_kind AS sourceKind,
 source_ref AS sourceRef, anchor_json AS anchorJson, variant, primary_action_verb AS primaryActionVerb, subject, header,
 estimated_minutes AS estimatedMinutes, urgency, mode, status, unread, option_previews_json AS previews,
 selected_option_id AS selectedOptionId, agent_chosen_option_id AS agentChosenOptionId,
 agent_custom_choice_label AS agentCustomChoiceLabel, agent_update_note AS agentUpdateNote,
 agent_updated_at AS agentUpdatedAt, reversed_to_option_id AS reversedToOptionId,
 reversal_message AS reversalMessage, reversed_at AS reversedAt, withdrawn_at AS withdrawnAt, withdrawn_reason AS withdrawnReason, comment_pin_count AS commentPinCount,
 delivery_status AS deliveryStatus, expires_at AS expiresAt, decided_at AS decidedAt,
 expired_at AS expiredAt, created_at AS createdAt, updated_at AS updatedAt`;

type SummaryRow = Omit<DecisionSummary, "anchor" | "unread" | "optionCount" | "optionPreviews" |
  "selectedOptionKey" | "selectedOptionLabel" | "agentChosenOptionKey" | "agentChosenOptionLabel" |
  "reversedToOptionKey" | "reversedToOptionLabel"> & { anchorJson: string | null; unread: number; previews: string };
type DetailRow = SummaryRow & {
  contextMarkdown: string | null; artifact: string; choices: string; fallbackOptionId: string | null;
  humanNote: string | null; pins: string; copyEditsJson: string; sketchArtifactId: string | null;
  updateArtifact: string | null; deliveryError: string | null; lines: string;
};
const detailColumns = `${summaryColumns}, context_markdown AS contextMarkdown, visual_artifact_json AS artifact,
 options_json AS choices, fallback_option_id AS fallbackOptionId, human_note AS humanNote,
 comment_pins_json AS pins, copy_edits_json AS copyEditsJson, sketch_artifact_id AS sketchArtifactId,
 agent_update_artifact_json AS updateArtifact, delivery_error AS deliveryError,
 progress_lines_json AS lines`;

function summary({ anchorJson, previews, unread, ...row }: SummaryRow): DecisionSummary {
  const optionPreviews: DecisionSummary["optionPreviews"] = JSON.parse(previews);
  const selected = optionPreviews.find(o => o.id === row.selectedOptionId);
  const chosen = optionPreviews.find(o => o.id === row.agentChosenOptionId);
  const target = optionPreviews.find(o => o.id === row.reversedToOptionId);
  return {
    ...row, anchor: anchorJson ? JSON.parse(anchorJson) as ConversationAnchor : null,
    unread: !!unread, optionCount: optionPreviews.length, optionPreviews,
    selectedOptionKey: selected?.key ?? null, selectedOptionLabel: selected?.label ?? null,
    agentChosenOptionKey: chosen?.key ?? null, agentChosenOptionLabel: chosen?.label ?? null,
    reversedToOptionKey: target?.key ?? null, reversedToOptionLabel: target?.label ?? null,
  };
}

function assetUrl(pluginId: string, artifactId: string | null | undefined): string | null {
  return artifactId ? `/api/v1/plugins/${pluginId}/http/asset?id=${artifactId}` : null;
}

function detail(
  { artifact, choices, updateArtifact, pins, copyEditsJson, sketchArtifactId, lines, ...row }: DetailRow,
  events: DecisionEvent[],
  pluginId: string,
): DecisionDetail {
  return {
    ...summary(row), events, visualArtifact: JSON.parse(artifact), options: JSON.parse(choices),
    commentPins: JSON.parse(pins), copyEdits: JSON.parse(copyEditsJson || "[]"),
    sketchUrl: assetUrl(pluginId, sketchArtifactId),
    progressLines: JSON.parse(lines),
    agentUpdateArtifact: updateArtifact ? JSON.parse(updateArtifact) : null,
    contextMarkdown: row.contextMarkdown, humanNote: row.humanNote, deliveryError: row.deliveryError,
    fallbackOptionId: row.fallbackOptionId,
  };
}

type Changes = Record<string, string | number | null>;
function sourceFields(input: CreateDecisionInput) {
  const options = input.options.map(o => decisionOptionSchema.parse(o));
  if (!options.length || new Set(options.map(o => o.id)).size !== options.length)
    refuse("Each option needs a distinct ID.");
  if (input.fallbackOptionId != null) findOption({ options }, input.fallbackOptionId);
  const previews = options.map(({ id, key, label, recommended, preview }) => ({
    id, key, label, recommended,
    thumbnailUrl: preview?.kind === "image" ? preview.assetUrl : preview?.kind === "video" ? preview.posterUrl ?? null : null,
  }));
  return {
    project_id: input.projectId, project_name: input.projectName, thread_id: input.threadId ?? null,
    crew_name: input.crewName ?? null, member_address: input.memberAddress ?? null, agent_name: input.agentName,
    provider_id: input.providerId ?? null, function_name: input.functionName ?? null,
    source_kind: input.sourceKind, source_ref: input.sourceRef ?? null, variant: input.variant ?? "stage",
    source_chain_id: input.sourceChainId ?? null,
    primary_action_verb: input.primaryActionVerb ?? null, subject: input.subject, header: input.header,
    context_markdown: input.contextMarkdown ?? null, estimated_minutes: input.estimatedMinutes ?? 1,
    urgency: input.urgency ?? "normal", mode: input.mode ?? "async", expires_at: input.expiresAt ?? null,
    visual_artifact_json: JSON.stringify(visualArtifactSchema.parse(input.visualArtifact)),
    options_json: JSON.stringify(options), option_previews_json: JSON.stringify(previews),
    fallback_option_id: input.fallbackOptionId ?? null,
    interaction_json: input.interaction ? JSON.stringify(input.interaction) : null,
    anchor_json: (() => {
      const anchor = cleanAnchor(input.anchor);
      return anchor ? JSON.stringify(anchor) : null;
    })(),
  };
}

type Actor = DecisionEvent["actorKind"];
type EventSpec = { type: string; summary: string; actor?: Actor; payload?: DecisionEvent["payload"] };
type Change = EventSpec & { fields: Changes; delivery?: boolean };
export type Mutation = { decision: DecisionDetail; changed: boolean; receipt?: DeliveryReceipt };
type Changed = (decision: DecisionDetail) => void;
type Receipt = { clientMutationId?: string; id: string };
const historyDate = "COALESCE(reversed_at, agent_updated_at, expired_at, decided_at, updated_at)";
const reviewWindow = 24 * 60 * 60 * 1000;

function shortNum(key: string): number | null {
  if (!/^#?\d+$/.test(key)) return null;
  const n = Number(key.replace(/^#/, ""));
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

export type WithSketch<T> = T & { sketchArtifactId?: string | null };

export class DecisionStore implements HealthDecisionSource {
  constructor(
    private readonly db: Database,
    private readonly onChange?: Changed,
    private readonly pluginId = "agent-loop",
  ) {}

  listDecisionsForHealth(projectId?: string): HealthDecisionSnapshot[] {
    return this.db.prepare<unknown[], HealthDecisionSnapshot>(`SELECT id, project_id AS projectId,
      thread_id AS threadId, member_address AS memberAddress, function_name AS functionName,
      source_kind AS sourceKind, source_ref AS sourceRef, urgency, status,
      agent_chosen_option_id AS agentChosenOptionId, agent_custom_choice_label AS agentCustomChoiceLabel,
      created_at AS createdAt, decided_at AS decidedAt, expired_at AS expiredAt, updated_at AS updatedAt
      FROM decisions${projectId ? " WHERE project_id=?" : ""}`).all(...(projectId ? [projectId] : []));
  }

  counts(now = Date.now()): DecisionCounts {
    const totals = this.db.prepare<[number, number, number], Omit<DecisionCounts, "byProject" | "byThread">>(`SELECT
      count(*) FILTER(WHERE status='open') AS needsYou,
      count(*) FILTER(WHERE status='open' AND urgency='urgent') AS urgent,
      count(*) FILTER(WHERE status='open' AND expires_at BETWEEN ? AND ?) AS expiringSoon,
      count(*) FILTER(WHERE status='in_progress') AS inProgress,
      count(*) FILTER(WHERE status='expired') AS expired,
      count(*) FILTER(WHERE status='expired' AND (unread=1 OR agent_updated_at>=?)) AS expiredNeedsReview,
      count(*) FILTER(WHERE status IN ('decided','reversed')) AS decided,
      count(*) FILTER(WHERE status='withdrawn') AS withdrawn FROM decisions`)
      .get(now, now + 900_000, now - reviewWindow)!;
    const group = (column: "project_id" | "thread_id") => Object.fromEntries(
      this.db.prepare<[], { key: string; n: number }>(`SELECT ${column} AS key, count(*) AS n FROM decisions
        WHERE status='open' AND ${column} IS NOT NULL GROUP BY ${column}`).all().map(r => [r.key, r.n]));
    return { ...totals, byProject: group("project_id"), byThread: group("thread_id") };
  }

  listDecisions(input: Partial<RpcInput<"listDecisions">> = {}) {
    const { tab = "needs_you", projectId, threadId, expiredOnly, search, limit = 100, offset = 0 } = input;
    const where: string[] = [];
    const args: string[] = [];
    let order = "updated_at DESC, short_num DESC";
    if (tab === "needs_you") {
      where.push("status='open'");
      order = "urgency DESC, expires_at IS NULL, expires_at, created_at DESC, short_num DESC";
    } else if (tab === "in_progress") where.push("status='in_progress'");
    else if (tab === "expired_decided") {
      where.push(expiredOnly ? "status='expired'" : "status IN ('decided','expired','reversed','withdrawn')");
      order = historyDate + " DESC, short_num DESC";
    } else if (expiredOnly) where.push("status='expired'");
    if (projectId) { where.push("project_id=?"); args.push(projectId); }
    if (threadId) { where.push("thread_id=?"); args.push(threadId); }
    if (search?.trim()) {
      const term = search.trim().replace(/[\\%_]/g, "\\$&");
      const columns = ["subject", "header", "agent_name", "project_name", "member_address", "'#'||short_num"];
      where.push("(" + columns.map(c => `${c} LIKE ? ESCAPE '\\'`).join(" OR ") + ")");
      args.push(...columns.map(() => `%${term}%`));
    }
    const filter = where.length ? " WHERE " + where.join(" AND ") : "";
    const total = this.db.prepare(`SELECT count(*) FROM decisions${filter}`).pluck().get(...args) as number;
    const items = this.db.prepare<unknown[], SummaryRow>(`SELECT ${summaryColumns} FROM decisions${filter}
      ORDER BY ${order} LIMIT ? OFFSET ?`).all(...args, Math.min(200, Math.max(1, limit)), Math.max(0, offset)).map(summary);
    return { items, total };
  }

  listOpenBridged(kind: DecisionSourceKind): DecisionSummary[] {
    return this.db.prepare<[string], SummaryRow>(`SELECT ${summaryColumns} FROM decisions WHERE
      source_kind=? AND status IN ('open','in_progress')`).all(kind).map(summary);
  }

  pendingInteractionRefs(threadId: string): string[] {
    return this.db.prepare<[string], string>(`SELECT source_ref FROM decisions
      WHERE thread_id=? AND source_kind='bb_interaction' AND source_ref IS NOT NULL
        AND (status IN ('open','in_progress') OR (status='decided' AND delivery_status='pending'))`).pluck().all(threadId);
  }

  trackedThreads(projectId?: string | null): string[] {
    return this.db.prepare<unknown[], string>(`SELECT DISTINCT thread_id FROM decisions
      WHERE source_kind='bb_interaction' AND thread_id IS NOT NULL
        AND (status IN ('open','in_progress') OR (status='decided' AND delivery_status='pending'))
        ${projectId ? "AND project_id=?" : ""}`).pluck().all(...(projectId ? [projectId] : []));
  }

  sourceChain(id: string) {
    return this.db.prepare<[string], string | null>("SELECT source_chain_id FROM decisions WHERE id=?").pluck().get(id);
  }

  forAgent(projectId: string, threadId: string, seat: string | null, limit: number, status?: DecisionStatus, key?: string) {
    const args: (string | number | null)[] = [projectId, threadId, seat];
    let filter = "project_id=? AND (thread_id=? OR member_address=? OR (thread_id IS NULL AND member_address IS NULL))";
    if (status) { filter += " AND status=?"; args.push(status); }
    if (key) {
      const num = shortNum(key);
      filter += num ? " AND short_num=?" : " AND id=?";
      args.push(num ?? key);
    }
    type Row = SummaryRow & { note: string | null; pins: string; copyEditsJson: string; sketchArtifactId: string | null };
    const rows = this.db.prepare<unknown[], Row>(`SELECT ${summaryColumns}, human_note AS note,
        comment_pins_json AS pins, copy_edits_json AS copyEditsJson, sketch_artifact_id AS sketchArtifactId
        FROM decisions WHERE ${filter} ORDER BY updated_at DESC, short_num DESC LIMIT ?`)
      .all(...args, limit);
    const redirects = this.latestRedirects(rows.map(r => r.id));
    return rows.map(({ note, pins, copyEditsJson, sketchArtifactId, ...row }) => {
      const redirect = redirects.get(row.id) ?? { direction: null, tags: [] };
      return {
        ...summary(row),
        humanNote: note,
        commentPins: JSON.parse(pins) as CommentPin[],
        copyEdits: JSON.parse(copyEditsJson || "[]") as CopyEditDiff[],
        sketchUrl: assetUrl(this.pluginId, sketchArtifactId),
        sketchArtifactId,
        redirectDirection: redirect.direction,
        critiqueTags: redirect.tags,
      };
    });
  }

  private latestRedirects(ids: string[]) {
    const map = new Map<string, { direction: RedirectDirection | null; tags: CritiqueTag[] }>();
    if (!ids.length) return map;
    const rows = this.db.prepare<string[], { decisionId: string; json: string }>(
      `SELECT decision_id AS decisionId, payload_json AS json FROM decision_events
       WHERE decision_id IN (${ids.map(() => "?")}) AND event_type = 'rejected'
       ORDER BY decision_id, rowid DESC`,
    ).all(...ids);
    for (const row of rows) {
      if (map.has(row.decisionId)) continue;
      map.set(row.decisionId, parseRedirectPayload(JSON.parse(row.json)));
    }
    return map;
  }

  private events(ids: string[]) {
    const grouped = new Map<string, DecisionEvent[]>();
    if (!ids.length) return grouped;
    const rows = this.db.prepare<string[], Omit<DecisionEvent, "payload"> & { json: string }>(
      `SELECT id, decision_id AS decisionId, actor_kind AS actorKind, actor_id AS actorId, event_type AS eventType,
       summary, payload_json AS json, created_at AS createdAt FROM decision_events
       WHERE decision_id IN (${ids.map(() => "?")}) ORDER BY decision_id, rowid`).all(...ids);
    for (const { json, ...event } of rows) {
      const events = grouped.get(event.decisionId) ?? [];
      events.push({ ...event, payload: JSON.parse(json) });
      grouped.set(event.decisionId, events);
    }
    return grouped;
  }

  getDecision(key: string): DecisionDetail | null {
    const num = shortNum(key);
    const row = this.db.prepare<[number | string], DetailRow>(
      `SELECT ${detailColumns} FROM decisions WHERE ${num ? "short_num" : "id"}=?`).get(num ?? key);
    return row ? detail(row, this.events([row.id]).get(row.id) ?? [], this.pluginId) : null;
  }

  getDecisionsByIds(keys: string[]): Record<string, DecisionDetail | null> {
    if (!keys.length) return {};
    const nums = keys.map(shortNum).filter(n => n != null);
    const matches = nums.length ? ` OR short_num IN (${nums.map(() => "?")})` : "";
    const rows = this.db.prepare<unknown[], DetailRow>(
      `SELECT ${detailColumns} FROM decisions WHERE id IN (${keys.map(() => "?")})${matches}`).all(...keys, ...nums);
    const events = this.events(rows.map(r => r.id));
    const results = new Map<string | number, DecisionDetail>();
    for (const row of rows) {
      const result = detail(row, events.get(row.id) ?? [], this.pluginId);
      results.set(row.id, result);
      results.set(row.shortNum, result);
    }
    return Object.fromEntries(keys.map(k => [k, results.get(shortNum(k) ?? k) ?? null]));
  }

  sketchArtifactId(id: string): string | null {
    const raw = this.db.prepare<[string], string | null>("SELECT sketch_artifact_id FROM decisions WHERE id=?").pluck().get(id);
    return typeof raw === "string" && raw ? raw : null;
  }

  require(key: string): DecisionDetail {
    return this.getDecision(key) ?? refuse(`Decision "${key}" was not found.`, "not_found");
  }

  bySource(source: DecisionSourceKind, ref: string) {
    const id = this.db.prepare("SELECT id FROM decisions WHERE source_kind=? AND source_ref=?").pluck().get(source, ref);
    return typeof id === "string" ? this.getDecision(id) : null;
  }

  interactionRoute(id: string): InteractionRoute | null {
    const raw = this.db.prepare("SELECT interaction_json FROM decisions WHERE id=?").pluck().get(id);
    return typeof raw === "string" ? JSON.parse(raw) : null;
  }

  nextExpiringAt(): number | null {
    return this.db.prepare<[], number | null>("SELECT min(expires_at) FROM decisions WHERE status='open' AND expires_at IS NOT NULL")
      .pluck().get() ?? null;
  }

  due(now: number, projectId?: string | null): string[] {
    return this.db.prepare<unknown[], string>(`SELECT id FROM decisions WHERE status='open' AND expires_at<=?
      ${projectId ? "AND project_id=?" : ""} ORDER BY expires_at`).pluck().all(now, ...(projectId ? [projectId] : []));
  }

  private record(id: string, owner: string, event: EventSpec, now: number) {
    const actor = event.actor ?? "human";
    this.db.prepare(`INSERT INTO decision_events
      (id,decision_id,actor_kind,actor_id,event_type,summary,payload_json,created_at)
      VALUES(?,?,?,?,?,?,?,?)`).run(identifier("evt"), id, actor, actor === "agent" ? owner : actor,
        event.type, event.summary, JSON.stringify(event.payload ?? {}), now);
  }

  // Only internal, fixed column names reach these statements. All values use bindings.
  private patch(id: string, fields: Changes, now: number) {
    const setters = Object.keys(fields).map(column => column + "=?");
    this.db.prepare(`UPDATE decisions SET ${setters.join(",")}, version=version+1, updated_at=? WHERE id=?`)
      .run(...Object.values(fields), now, id);
  }

  private write(fn: () => Mutation): Mutation {
    const result = this.db.transaction(fn).immediate();
    if (result.changed) this.onChange?.(result.decision);
    return result;
  }

  private insert(input: CreateDecisionInput, fields: Changes, bridged: boolean): Mutation {
    const id = identifier("dec");
    const now = Date.now();
    const num = this.db.prepare<[], number>(`INSERT INTO sequence_counters(name,value) VALUES('decision',1)
      ON CONFLICT(name) DO UPDATE SET value=value+1 RETURNING value`).pluck().get()!;
    const values = { id, short_num: num, created_at: input.createdAt ?? now, updated_at: now, ...fields };
    this.db.prepare(`INSERT INTO decisions (${Object.keys(values)}) VALUES (${Object.keys(values).map(() => "?")})`)
      .run(...Object.values(values));
    this.record(id, input.memberAddress ?? input.threadId ?? input.agentName, {
      type: bridged ? "bridged" : "created", actor: bridged ? "system" : "agent",
      summary: bridged ? "Added to Inbox" : "Decision requested",
      payload: { sourceKind: input.sourceKind, ...(input.interaction ? {
        kind: input.interaction.kind, multiSelect: input.interaction.multiSelect ?? false,
      } : {}) },
    }, input.createdAt ?? now);
    return { decision: this.require(id), changed: true };
  }

  createDecision(input: CreateDecisionInput) {
    const fields = sourceFields(input);
    return this.write(() => this.insert(input, fields, false)).decision;
  }

  upsertBridgedDecision(input: CreateDecisionInput) {
    if (!input.sourceRef) refuse("A bridged decision needs its source ID.");
    const fields = sourceFields(input);
    return this.write(() => {
      const row = this.db.prepare<unknown[], Changes>("SELECT * FROM decisions WHERE source_kind=? AND source_ref=?")
        .get(input.sourceKind, fields.source_ref);
      if (!row) return this.insert(input, fields, true);
      const id = String(row.id);
      const changed = row.status === "open" && Object.entries(fields).some(([k, v]) => v !== row[k]);
      if (changed) {
        const now = Date.now();
        this.patch(id, { ...fields, unread: 1 }, now);
        this.record(id, input.agentName, { type: "source_updated", actor: "system", summary: "Updated from source" }, now);
      }
      return { decision: this.require(id), changed };
    }).decision;
  }

  // Claim the mutation and commit the event in the same synchronous transaction.
  // External effects are only dispatched by the caller who won the claim.
  private change(key: string, build: (d: DecisionDetail, now: number) => Change | null,
    receipt?: { action: string; input: Receipt }): Mutation {
    return this.write(() => {
      const d = this.require(key);
      const now = Date.now();
      const mutationId = receipt?.input.clientMutationId;
      if (receipt && mutationId != null) {
        if (!mutationId.trim()) refuse("Provide a nonempty mutation ID.");
        const fingerprint = createHash("sha256")
          .update(JSON.stringify([receipt.action, { ...receipt.input, id: d.id }])).digest("hex");
        const inserted = this.db.prepare(`INSERT INTO mutation_receipts
          (client_mutation_id, decision_id, fingerprint, created_at) VALUES (?,?,?,?)
          ON CONFLICT(client_mutation_id) DO NOTHING`).run(mutationId, d.id, fingerprint, now);
        if (!inserted.changes) {
          const previous = this.db.prepare<[string], { fingerprint: string; delivery_json: string | null }>(
            "SELECT fingerprint, delivery_json FROM mutation_receipts WHERE client_mutation_id=?").get(mutationId)!;
          if (previous.fingerprint !== fingerprint) refuse("That mutation ID was already used for another action.", "conflict");
          const saved: DeliveryReceipt = previous.delivery_json ? JSON.parse(previous.delivery_json)
            : { status: "pending", channel: null, detail: null };
          return { decision: d, changed: false, receipt: saved };
        }
      }
      const event = build(d, now);
      if (!event) return { decision: d, changed: false };
      const fields = event.delivery ? { ...event.fields, delivery_status: "pending", delivery_error: null,
        delivery_mutation_id: mutationId ?? null } : event.fields;
      this.patch(d.id, fields, now);
      this.record(d.id, d.memberAddress ?? d.threadId ?? d.agentName, event, now);
      return { decision: this.require(d.id), changed: true };
    });
  }

  linkBlocking(id: string, threadId: string, ref: string, renew = false, anchorPatch?: ConversationAnchor | null) {
    return this.change(id, d => {
      if (d.sourceKind !== "native_blocking" || d.threadId !== threadId || d.sourceRef === ref ||
          (d.sourceRef && !renew) || !isActive(d)) return null;
      const oldFormRow = d.sourceRef ? `${threadId}:form:${d.sourceRef}` : null;
      const base = d.anchor && oldFormRow && d.anchor.rowId === oldFormRow
        ? { ...d.anchor, rowId: undefined } : d.anchor;
      const merged = mergeAnchors(mergeAnchors(anchorPatch, base), { interactionId: ref });
      const anchorChanged = JSON.stringify(merged) !== JSON.stringify(d.anchor);
      return {
        fields: { source_ref: ref, ...(anchorChanged ? { anchor_json: merged ? JSON.stringify(merged) : null } : {}) },
        actor: "system", type: "interaction_linked", summary: "Opened in thread",
      };
    }).decision;
  }

  markDecided(input: WithSketch<RpcInput<"decide">>, fromComposer = false): Mutation {
    const receiptInput = receiptSnapshot(input);
    return this.change(input.id, (d, now) => {
      if (!isActive(d) && fromComposer) return null;
      requireActive(d);
      const option = findOption(d, input.optionId);
      const { fields: editFields, actionEdits } = copyEditFields(d, input.copyEdits);
      const sketchId = input.sketchArtifactId?.trim() || null;
      return {
        fields: {
          ...pinFields(d, input.commentPins, now), ...editFields,
          ...(sketchId ? { sketch_artifact_id: sketchId } : {}),
          status: "decided", selected_option_id: option.id,
          human_note: input.note ?? null, decided_at: now, unread: 0,
          ...(fromComposer ? { delivery_status: "delivered", delivery_error: null } : {}),
        },
        type: "decided", summary: `Chose ${option.key} (${input.customLabel?.trim() || option.label})`,
        payload: {
          optionId: option.id, note: input.note ?? null, customLabel: input.customLabel ?? null,
          ...(actionEdits.length ? { copyEdits: actionEdits } : {}),
          ...(sketchId ? { sketchArtifactId: sketchId } : {}),
        },
        delivery: !fromComposer,
      };
    }, { action: "decide", input: receiptInput });
  }

  markExternallyDecided(id: string, message: string, optionId?: string) {
    return this.change(id, (d, now) => {
      if (!isActive(d)) return null;
      const choice = d.options.find(o => o.id === optionId);
      return {
        fields: { status: "decided", selected_option_id: choice?.id ?? null, unread: 0, decided_at: now },
        actor: "system", type: "decided", summary: message, payload: { optionId: choice?.id ?? null },
      };
    }).decision;
  }

  // The asking agent takes its card back. The card closes with no option chosen,
  // like a form dismissed in its thread, and the reason is kept as its own event.
  markWithdrawn(id: string, reason: string) {
    return this.change(id, (d, now) => {
      if (!isActive(d)) refuse("Only an open decision can be withdrawn.", "conflict");
      const text = reason.trim();
      if (!text) refuse("Give a reason for withdrawing.");
      return {
        fields: { status: "withdrawn", selected_option_id: null, unread: 0, withdrawn_at: now, withdrawn_reason: text },
        actor: "agent", type: "withdrawn", summary: `Withdrawn: ${text}`, payload: { reason: text },
      };
    }).decision;
  }

  markAsked(input: RpcInput<"ask">): Mutation {
    return this.change(input.id, (d, now) => {
      requireActive(d);
      if (!input.question.trim()) refuse("Enter a question.");
      return {
        fields: { ...pinFields(d, input.commentPins, now), status: "in_progress", unread: 0, human_note: input.question },
        type: "asked", summary: "Asked for clarification", payload: { question: input.question }, delivery: true,
      };
    }, { action: "ask", input });
  }

  markRejected(input: WithSketch<RpcInput<"reject">>): Mutation {
    const receiptInput = receiptSnapshot(input);
    return this.change(input.id, (d, now) => {
      requireActive(d);
      const { fields: editFields, actionEdits } = copyEditFields(d, input.copyEdits);
      const sketchId = input.sketchArtifactId?.trim() || null;
      const tags = dedupeTags(input.tags);
      const reason = input.reason?.trim() ? input.reason : null;
      return {
        fields: {
          ...pinFields(d, input.commentPins, now), ...editFields,
          ...(sketchId ? { sketch_artifact_id: sketchId } : {}),
          status: input.close ? "decided" : "in_progress",
          decided_at: input.close ? now : null, unread: 0, human_note: reason,
        },
        type: "rejected", summary: input.close ? "Declined" : "Requested new options",
        payload: {
          reason, close: input.close,
          ...(input.direction ? { direction: input.direction } : {}),
          ...(tags.length ? { tags } : {}),
          ...(actionEdits.length ? { copyEdits: actionEdits } : {}),
          ...(sketchId ? { sketchArtifactId: sketchId } : {}),
        },
        delivery: true,
      };
    }, { action: "reject", input: receiptInput });
  }

  addCommentPin({ decisionId, pinId, ...input }: RpcInput<"addCommentPin">) {
    const id = pinId ?? identifier("pin");
    const { decision } = this.change(decisionId, (d, now) => {
      requirePinEditable(d);
      const fields = pinFields(d, [{ ...input, id }], now);
      if (fields.comment_pins_json === JSON.stringify(d.commentPins)) return null;
      return { fields, type: "comment_pinned", summary: "Pinned a comment", payload: { pinId: id, ...input } };
    });
    return { decision, pin: decision.commentPins.find(pin => pin.id === id)! };
  }

  updateCommentPin(input: RpcInput<"updateCommentPin">) {
    return this.change(input.decisionId, d => {
      requirePinEditable(d);
      const existing = d.commentPins.find(pin => pin.id === input.pinId);
      if (!existing) refuse("Comment pin not found.", "not_found");
      if (input.text != null && !input.text.trim()) refuse("Enter a comment.");
      const pins = input.remove ? d.commentPins.filter(pin => pin !== existing) : d.commentPins.map(pin =>
        pin !== existing ? pin : { ...pin, text: input.text ?? pin.text, resolved: input.resolved ?? pin.resolved });
      if (JSON.stringify(pins) === JSON.stringify(d.commentPins)) return null;
      return {
        fields: { comment_pins_json: JSON.stringify(pins), comment_pin_count: pins.length },
        type: input.remove ? "comment_removed" : "comment_updated",
        summary: input.remove ? "Removed a comment" : "Updated a comment", payload: { ...input },
      };
    }).decision;
  }

  markCommentsSent(input: WithSketch<RpcInput<"sendComments">>): Mutation {
    return this.change(input.decisionId, d => {
      requireActive(d);
      const pins = d.commentPins.filter(pin => !pin.resolved);
      const { fields: editFields, actionEdits } = copyEditFields(d, input.copyEdits);
      const sketchId = input.sketchArtifactId?.trim() || null;
      if (!pins.length && !actionEdits.length && !sketchId) {
        refuse("Pin a comment, edit copy, or attach a sketch before sending.");
      }
      const previous = [...d.events].reverse().find(e => !e.eventType.startsWith("delivery_") && e.eventType !== "read");
      if (previous?.eventType === "comments_sent"
        && previous.payload.note === (input.note ?? null)
        && JSON.stringify(previous.payload.copyEdits ?? []) === JSON.stringify(actionEdits)
        && (previous.payload.sketchArtifactId ?? null) === sketchId
        && d.deliveryStatus !== "failed") return null;
      return {
        fields: {
          ...editFields,
          ...(sketchId ? { sketch_artifact_id: sketchId } : {}),
          status: "in_progress", unread: 0, human_note: input.note ?? null,
        },
        type: "comments_sent", summary: "Requested changes",
        payload: {
          pinIds: pins.map(pin => pin.id), note: input.note ?? null,
          ...(actionEdits.length ? { copyEdits: actionEdits } : {}),
          ...(sketchId ? { sketchArtifactId: sketchId } : {}),
        },
        delivery: true,
      };
    });
  }

  markExpired(id: string, now = Date.now(), notify = false): Mutation {
    return this.change(id, d => {
      if (d.status !== "open" && !(d.sourceKind === "bb_interaction" && d.status === "in_progress")) return null;
      return {
        fields: { status: "expired", expired_at: now, unread: 1 },
        actor: "system", type: "expired", summary: "Decision expired", delivery: notify && d.mode === "async",
      };
    });
  }

  recordAgentExpiredUpdate(input: RpcInput<"updateExpired">) {
    return this.change(input.id, (d, now) => {
      requireNotWithdrawn(d);
      if (d.status !== "expired" && d.status !== "open") refuse("This decision is already settled.", "conflict");
      const label = input.customChoiceLabel?.trim();
      if (Number(!!input.chosenOptionId) + Number(!!label) !== 1 || !input.summary.trim())
        refuse("Provide a summary and either an option ID or a custom choice.");
      const option = input.chosenOptionId ? findOption(d, input.chosenOptionId) : null;
      if (d.status === "open") this.record(d.id, d.agentName,
        { actor: "system", type: "expired", summary: "Agent proceeded before an answer" }, now);
      return {
        fields: {
          status: "expired", expired_at: d.expiredAt ?? now, unread: 1, agent_updated_at: now,
          agent_chosen_option_id: option?.id ?? null, agent_custom_choice_label: label || null,
          agent_update_note: input.summary, agent_update_artifact_json: input.artifact ? JSON.stringify(input.artifact) : null,
        },
        actor: "agent", type: "agent_updated_expired", summary: `Agent chose ${option?.key ?? label}`,
        payload: { chosenOptionId: option?.id ?? null, customChoiceLabel: label || null, summary: input.summary },
      };
    }).decision;
  }

  markReversed(input: RpcInput<"reverse">): Mutation {
    return this.change(input.id, (d, now) => {
      requireNotWithdrawn(d);
      if (d.status !== "expired" && d.status !== "decided") refuse("Reverse a decided or expired decision.", "conflict");
      const target = findOption(d, input.reversedToOptionId);
      const previous = d.agentChosenOptionId ?? d.selectedOptionId;
      if (previous === target.id) refuse("Pick a different option to reverse the decision.");
      return {
        fields: {
          ...pinFields(d, input.commentPins, now), status: "reversed", reversed_to_option_id: target.id,
          reversal_message: input.message ?? null, reversed_at: now, unread: 0,
        },
        type: "reversed", summary: `Reversed to ${target.key} (${target.label})`,
        payload: { supersedesOptionId: previous, customChoiceLabel: d.agentCustomChoiceLabel,
          reversedToOptionId: target.id, message: input.message ?? null }, delivery: true,
      };
    }, { action: "reverse", input });
  }

  recordExpiredMessage(input: RpcInput<"messageExpired">): Mutation {
    return this.change(input.id, (d, now) => {
      if (d.status !== "expired") refuse("This decision has not expired.", "conflict");
      if (!input.message.trim()) refuse("Enter a message.");
      return {
        fields: { ...pinFields(d, input.commentPins, now), unread: 0, human_note: input.message },
        type: "expired_message", summary: "Followed up on the choice", payload: { message: input.message }, delivery: true,
      };
    }, { action: "messageExpired", input });
  }

  markRead(id: string) {
    this.change(id, d => d.unread ? { fields: { unread: 0 }, type: "read", summary: "Marked as read" } : null);
    return { ok: true as const };
  }

  appendProgressLine(id: string, line: ProgressLine) {
    return this.change(id, d => ({
      fields: { progress_lines_json: JSON.stringify([...d.progressLines.slice(-49), line]) },
      type: "progress", actor: "agent", summary: line.text, payload: { kind: line.kind },
    })).decision;
  }

  setDeliveryStatus(id: string, delivery: DeliveryReceipt, recovery?: "reopen" | "expired") {
    return this.change(id, (d, now) => {
      // A thread notification may already have finalized an in-flight resolve call.
      if (d.deliveryStatus !== "pending") return null;
      this.db.prepare(`UPDATE mutation_receipts SET delivery_json=? WHERE client_mutation_id =
        (SELECT delivery_mutation_id FROM decisions WHERE id=?)`).run(JSON.stringify(delivery), d.id);
      const fields: Changes = { delivery_status: delivery.status, delivery_error: delivery.status === "failed" ? delivery.detail : null };
      if (recovery && d.status === "decided") {
        Object.assign(fields, { status: recovery === "expired" ? "expired" : "open",
          unread: 1, selected_option_id: null, decided_at: null });
        if (recovery === "expired") {
          fields.expired_at = now;
          this.record(d.id, d.agentName, { actor: "system", type: "expired", summary: "Decision expired" }, now);
        }
      }
      const summary = delivery.status !== "delivered"
        ? (delivery.detail ?? "Delivery pending")
        : delivery.detail === "queued:truncated"
          ? "Queued abbreviated feedback"
          : delivery.detail === "queued"
            ? "Queued"
            : delivery.detail === "truncated"
              ? "Sent abbreviated feedback"
              : "Delivered";
      return {
        fields, type: delivery.status === "delivered" ? "delivery_ok" : `delivery_${delivery.status}`,
        actor: "system", summary,
        payload: { ...delivery },
      };
    }).decision;
  }
}

function isActive(d: { status: DecisionStatus }) {
  return d.status === "open" || d.status === "in_progress";
}

function requireActive(d: DecisionDetail) {
  if (d.status === "withdrawn") refuse("This decision was withdrawn.", "conflict");
  if (!isActive(d)) refuse("This decision is closed. Use reverse to change the choice.", "conflict");
}

function requireNotWithdrawn(d: DecisionDetail) {
  if (d.status === "withdrawn") refuse("This decision was withdrawn.", "conflict");
}

function requirePinEditable(d: DecisionDetail) {
  requireNotWithdrawn(d);
  if (d.status === "decided" || d.status === "reversed") {
    refuse("This decision is closed.", "conflict");
  }
}

function pinFields(d: DecisionDetail, inputs: CommentPinInput[] | undefined, now: number): Changes {
  if (!inputs?.length) return {};
  const pins = new Map(d.commentPins.map(pin => [pin.id, pin]));
  for (const input of inputs) {
    if (!input.text.trim()) refuse("Enter a comment.");
    if (input.optionId != null) findOption(d, input.optionId);
    const id = input.id ?? identifier("pin");
    const previous = pins.get(id);
    const pin: CommentPin = commentPinSchema.parse({ ...previous, ...input, id, createdAt: previous?.createdAt ?? now });
    pins.set(id, pin);
  }
  if (pins.size > 50) refuse("A decision can hold up to 50 pins.");
  return { comment_pins_json: JSON.stringify([...pins.values()]), comment_pin_count: pins.size };
}

export function normalizeCopyEdits(inputs: CopyEditDiff[] | undefined, existing: CopyEditDiff[] = []): CopyEditDiff[] {
  const merged = new Map<string, CopyEditDiff>();
  for (const item of existing) {
    const parsed = copyEditDiffSchema.parse(item);
    if (parsed.before !== parsed.after) merged.set(`${parsed.optionId ?? ""}::${parsed.slotId}`, parsed);
  }
  for (const item of inputs ?? []) {
    const parsed = copyEditDiffSchema.parse(item);
    const key = `${parsed.optionId ?? ""}::${parsed.slotId}`;
    const prev = merged.get(key);
    const before = prev ? prev.before : parsed.before;
    if (before === parsed.after) merged.delete(key);
    else merged.set(key, { optionId: parsed.optionId, slotId: parsed.slotId, label: parsed.label, before, after: parsed.after });
  }
  if (merged.size > 50) refuse("A decision can hold up to 50 copy edits.");
  return [...merged.values()];
}

function copyEditFields(d: DecisionDetail, inputs: CopyEditDiff[] | undefined): { fields: Changes; actionEdits: CopyEditDiff[] } {
  if (inputs === undefined) return { fields: {}, actionEdits: [] };
  for (const item of inputs) {
    if (item.optionId != null) findOption(d, item.optionId);
  }
  const actionEdits = normalizeCopyEdits(inputs);
  const merged = normalizeCopyEdits(inputs, d.copyEdits);
  return { fields: { copy_edits_json: JSON.stringify(merged) }, actionEdits };
}

export function dedupeTags(tags: CritiqueTag[] | undefined): CritiqueTag[] {
  if (!tags?.length) return [];
  const seen = new Set<CritiqueTag>();
  const out: CritiqueTag[] = [];
  for (const tag of tags) {
    if (!seen.has(tag)) {
      seen.add(tag);
      out.push(tag);
    }
  }
  return out;
}

export function parseRedirectPayload(payload: Record<string, unknown> | undefined): {
  direction: RedirectDirection | null;
  tags: CritiqueTag[];
} {
  if (!payload) return { direction: null, tags: [] };
  const dir = redirectDirectionSchema.safeParse(payload.direction);
  const rawTags = Array.isArray(payload.tags) ? payload.tags : [];
  const tags: CritiqueTag[] = [];
  for (const item of rawTags) {
    const parsed = critiqueTagSchema.safeParse(item);
    if (parsed.success && !tags.includes(parsed.data)) tags.push(parsed.data);
  }
  return { direction: dir.success ? dir.data : null, tags };
}

function receiptSnapshot<T extends Receipt & { sketchDataUri?: string; sketchArtifactId?: string | null }>(input: T): Receipt {
  if (!("sketchDataUri" in input)) return input;
  const { sketchDataUri: _omitted, ...rest } = input;
  return rest;
}
