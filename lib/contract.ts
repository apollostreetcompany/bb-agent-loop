// Canonical shared Zod 4 RPC & domain contract for bb-plugin-agent-loop (pluginId: "agent-loop").
//
// Imported by server.ts, lib/*, lib/health/*, and app.tsx (schema-only / type-only).
// Do NOT import Node-only modules here so frontend bundles stay browser-clean.
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

// ---------------------------------------------------------------------------
// Visual Artifacts (strictly non-prose, safe preview payloads)

export const artifactToneSchema = z.enum(["neutral", "positive", "warning", "critical"]);
export type ArtifactTone = z.infer<typeof artifactToneSchema>;

export const visualCardItemSchema = z.object({
  label: z.string().min(1).max(120),
  value: z.string().min(1).max(200),
  detail: z.string().max(400).optional(),
  tone: artifactToneSchema.default("neutral"),
});
export type VisualCardItem = z.infer<typeof visualCardItemSchema>;

export const visualArtifactSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("html"),
    title: z.string().max(160).optional(),
    /** Sanitized HTML document/fragment for opaque-origin srcDoc iframe (sandbox="allow-scripts allow-forms"). */
    inlineHtml: z.string().min(1).max(250_000),
    artifactId: z.string().max(64).optional(),
    /** Exact-match BB plugin HTTP preview route (/api/v1/plugins/<id>/http/preview?artifactId=...). */
    previewUrl: z.string().max(500).optional(),
    height: z.number().int().min(80).max(2400).optional(),
  }),
  z.object({
    kind: z.literal("image"),
    alt: z.string().min(1).max(300),
    caption: z.string().max(400).optional(),
    artifactId: z.string().max(64).optional(),
    /** Immutable hash-addressed asset URL (/api/v1/plugins/<id>/http/asset?id=...) or safe image URL. */
    assetUrl: z.string().min(1).max(2000),
    width: z.number().int().positive().max(10_000).optional(),
    height: z.number().int().positive().max(10_000).optional(),
  }),
  z.object({
    kind: z.literal("diff"),
    title: z.string().max(160).optional(),
    filename: z.string().max(400).optional(),
    diff: z.string().min(1).max(250_000),
  }),
  z.object({
    kind: z.literal("code"),
    title: z.string().max(160).optional(),
    filename: z.string().max(400).optional(),
    language: z.string().min(1).max(60),
    code: z.string().min(1).max(250_000),
  }),
  z.object({
    kind: z.literal("markdown"),
    title: z.string().max(160).optional(),
    markdown: z.string().min(1).max(100_000),
  }),
  z.object({
    kind: z.literal("cards"),
    title: z.string().max(160).optional(),
    items: z.array(visualCardItemSchema).min(1).max(12),
  }),
  z.object({
    kind: z.literal("preview_url"),
    title: z.string().max(160).optional(),
    url: z.string().min(1).max(2000),
  }),
  z.object({
    kind: z.literal("video"),
    title: z.string().max(160).optional(),
    caption: z.string().max(400).optional(),
    artifactId: z.string().max(64).optional(),
    /** Hash-addressed ranged route (/api/v1/plugins/<id>/http/video?id=...) or an HTTP(S) URL. */
    url: z.string().min(1).max(2000),
    /** Still shown before playback and in thumbnails (/http/asset?id=... or an HTTP(S) URL). */
    posterUrl: z.string().min(1).max(2000).optional(),
  }),
]);
export type VisualArtifact = z.infer<typeof visualArtifactSchema>;

// ---------------------------------------------------------------------------
// Decisions, Options, Comment Pins, & Audit Events

export const decisionStatusSchema = z.enum(["open", "in_progress", "decided", "expired", "reversed", "withdrawn"]);
export type DecisionStatus = z.infer<typeof decisionStatusSchema>;

export const decisionTabSchema = z.enum(["needs_you", "in_progress", "expired_decided", "all"]);
export type DecisionTab = z.infer<typeof decisionTabSchema>;

export const decisionVariantSchema = z.enum(["compare", "stage", "ship"]);
export type DecisionVariant = z.infer<typeof decisionVariantSchema>;

export const decisionSourceKindSchema = z.enum([
  "native_async",
  "native_blocking",
  "crew_question",
  "crew_merge",
  "bb_interaction",
]);
export type DecisionSourceKind = z.infer<typeof decisionSourceKindSchema>;

export const decisionUrgencySchema = z.enum(["normal", "urgent"]);
export type DecisionUrgency = z.infer<typeof decisionUrgencySchema>;

export const decisionModeSchema = z.enum(["async", "blocking"]);
export type DecisionMode = z.infer<typeof decisionModeSchema>;

export const deliveryStatusSchema = z.enum(["none", "pending", "delivered", "failed"]);
export type DeliveryStatus = z.infer<typeof deliveryStatusSchema>;

export const decisionOptionSchema = z.object({
  id: z.string().min(1).max(64),
  key: z.string().min(1).max(8), // "A", "B", "C", "D", "E"
  label: z.string().min(1).max(120),
  summary: z.string().min(1).max(500),
  notes: z.string().max(2000).nullable().default(null),
  recommended: z.boolean().default(false),
  votes: z.number().int().min(0).max(999).default(0),
  preview: visualArtifactSchema.nullable().default(null),
});
export type DecisionOption = z.infer<typeof decisionOptionSchema>;

export const commentPinSchema = z.object({
  id: z.string().min(1).max(64),
  optionId: z.string().max(64).nullable().default(null),
  xPct: z.number().min(0).max(100),
  yPct: z.number().min(0).max(100),
  viewportW: z.number().int().positive().max(10_000).nullable().default(null),
  viewportH: z.number().int().positive().max(10_000).nullable().default(null),
  author: z.string().min(1).max(80).default("You"),
  text: z.string().min(1).max(2000),
  resolved: z.boolean().default(false),
  createdAt: z.number(),
});
export type CommentPin = z.infer<typeof commentPinSchema>;

export const commentPinInputSchema = z.object({
  id: z.string().min(1).max(64).optional(),
  optionId: z.string().max(64).nullable().optional(),
  xPct: z.number().min(0).max(100),
  yPct: z.number().min(0).max(100),
  viewportW: z.number().int().positive().max(10_000).nullable().optional(),
  viewportH: z.number().int().positive().max(10_000).nullable().optional(),
  text: z.string().min(1).max(2000),
});
export type CommentPinInput = z.infer<typeof commentPinInputSchema>;

export const copyEditDiffSchema = z.object({
  optionId: z.string().max(64).nullable().default(null),
  slotId: z.string().min(1).max(120),
  label: z.string().min(1).max(120),
  before: z.string().max(4000),
  after: z.string().max(4000),
});
export type CopyEditDiff = z.infer<typeof copyEditDiffSchema>;

export const redirectDirectionSchema = z.enum(["refine", "rethink"]);
export type RedirectDirection = z.infer<typeof redirectDirectionSchema>;

export const critiqueTagSchema = z.enum([
  "too_wordy",
  "too_busy",
  "wrong_tone",
  "off_brand",
  "ai_slop",
  "too_generic",
]);
export type CritiqueTag = z.infer<typeof critiqueTagSchema>;

export const CRITIQUE_TAG_LABELS: Record<CritiqueTag, string> = {
  too_wordy: "Too wordy",
  too_busy: "Too busy",
  wrong_tone: "Wrong tone",
  off_brand: "Off-brand",
  ai_slop: "AI slop",
  too_generic: "Too generic",
};

export const sketchDataUriSchema = z.string().max(7_000_000);

export const projectPreviewThemeSchema = z.object({
  projectId: z.string(),
  lightCss: z.string(),
  darkCss: z.string(),
  customCss: z.string(),
  source: z.enum(["file", "none"]),
});
export type ProjectPreviewTheme = z.infer<typeof projectPreviewThemeSchema>;

export const decisionEventSchema = z.object({
  id: z.string(),
  decisionId: z.string(),
  actorKind: z.enum(["human", "agent", "system"]),
  actorId: z.string(),
  eventType: z.string(),
  summary: z.string(),
  payload: z.record(z.string(), z.unknown()).default({}),
  createdAt: z.number(),
});
export type DecisionEvent = z.infer<typeof decisionEventSchema>;

export const progressLineSchema = z.object({
  text: z.string(),
  at: z.number(),
  kind: z.enum(["step", "thinking", "reply"]).default("step"),
});
export type ProgressLine = z.infer<typeof progressLineSchema>;

export const optionPreviewThumbSchema = z.object({
  id: z.string(),
  key: z.string(),
  label: z.string(),
  recommended: z.boolean().default(false),
  thumbnailUrl: z.string().nullable().default(null),
});
export type OptionPreviewThumb = z.infer<typeof optionPreviewThumbSchema>;

/** Deterministic point-in-conversation pointer for jumping back to a decision's source context. */
export const conversationAnchorSchema = z.object({
  rowId: z.string().min(1).max(240).optional(),
  turnId: z.string().min(1).max(160).optional(),
  messageId: z.string().min(1).max(240).optional(),
  itemId: z.string().min(1).max(200).optional(),
  toolCallId: z.string().min(1).max(200).optional(),
  interactionId: z.string().min(1).max(200).optional(),
  /** Event or timeline sourceSeqStart (range-matched by BB's searchMessageSeq; may be a work/tool row). */
  seq: z.number().int().min(0).optional(),
  /** Exact TimelineConversationRow.messageSeq (safe for BB's #msg=<messageSeq> hash anchor). */
  messageSeq: z.number().int().min(0).optional(),
  timestamp: z.number().finite().optional(),
  excerpt: z.string().max(400).optional(),
});
export type ConversationAnchor = z.infer<typeof conversationAnchorSchema>;

/** Lightweight list row (omits heavy HTML/diff blobs for <150ms list loads). */
export const decisionSummarySchema = z.object({
  id: z.string(),
  shortNum: z.number().int().positive(),
  version: z.number().int().positive().default(1),
  projectId: z.string(),
  projectName: z.string(),
  threadId: z.string().nullable(),
  crewName: z.string().nullable(),
  memberAddress: z.string().nullable(),
  agentName: z.string(),
  providerId: z.string().nullable().default(null),
  functionName: z.string().nullable(),
  sourceKind: decisionSourceKindSchema,
  sourceRef: z.string().nullable(),
  anchor: conversationAnchorSchema.nullable().default(null),
  variant: decisionVariantSchema,
  primaryActionVerb: z.string().nullable().default(null),
  subject: z.string(),
  header: z.string(),
  estimatedMinutes: z.number().int().min(1).max(60),
  urgency: decisionUrgencySchema,
  mode: decisionModeSchema,
  status: decisionStatusSchema,
  unread: z.boolean(),
  optionCount: z.number().int().min(0),
  optionPreviews: z.array(optionPreviewThumbSchema).default([]),
  selectedOptionId: z.string().nullable(),
  selectedOptionKey: z.string().nullable(),
  selectedOptionLabel: z.string().nullable(),
  agentChosenOptionId: z.string().nullable(),
  agentChosenOptionKey: z.string().nullable(),
  agentChosenOptionLabel: z.string().nullable(),
  agentCustomChoiceLabel: z.string().nullable(),
  agentUpdateNote: z.string().nullable(),
  agentUpdatedAt: z.number().nullable(),
  reversedToOptionId: z.string().nullable(),
  reversedToOptionKey: z.string().nullable(),
  reversedToOptionLabel: z.string().nullable(),
  reversalMessage: z.string().nullable(),
  reversedAt: z.number().nullable(),
  commentPinCount: z.number().int().min(0),
  deliveryStatus: deliveryStatusSchema,
  expiresAt: z.number().nullable(),
  withdrawnAt: z.number().nullable().default(null),
  withdrawnReason: z.string().max(1000).nullable().default(null),
  decidedAt: z.number().nullable(),
  expiredAt: z.number().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type DecisionSummary = z.infer<typeof decisionSummarySchema>;

export const decisionDetailSchema = decisionSummarySchema.extend({
  contextMarkdown: z.string().nullable(),
  visualArtifact: visualArtifactSchema,
  options: z.array(decisionOptionSchema),
  fallbackOptionId: z.string().nullable(),
  humanNote: z.string().nullable(),
  commentPins: z.array(commentPinSchema),
  copyEdits: z.array(copyEditDiffSchema).default([]),
  sketchUrl: z.string().nullable().default(null),
  agentUpdateArtifact: visualArtifactSchema.nullable(),
  events: z.array(decisionEventSchema),
  deliveryError: z.string().nullable(),
  progressLines: z.array(progressLineSchema).default([]),
});
export type DecisionDetail = z.infer<typeof decisionDetailSchema>;

export const decisionCountsSchema = z.object({
  needsYou: z.number().int().min(0),
  urgent: z.number().int().min(0),
  expiringSoon: z.number().int().min(0),
  inProgress: z.number().int().min(0),
  expired: z.number().int().min(0),
  expiredNeedsReview: z.number().int().min(0),
  decided: z.number().int().min(0),
  withdrawn: z.number().int().min(0).default(0),
  byProject: z.record(z.string(), z.number().int().min(0)).default({}),
  byThread: z.record(z.string(), z.number().int().min(0)).default({}),
});
export type DecisionCounts = z.infer<typeof decisionCountsSchema>;

export const deliveryReceiptSchema = z.object({
  status: deliveryStatusSchema,
  channel: z.string().nullable().default(null),
  detail: z.string().nullable().default(null),
});
export type DeliveryReceipt = z.infer<typeof deliveryReceiptSchema>;

// ---------------------------------------------------------------------------
// Company & Function Health (aligned with METRICS_SPEC.md §6 & DESIGN_SPEC.md §7)

export const healthStatusSchema = z.enum(["on_track", "next", "behind", "blocked", "inactive"]);
export type HealthStatus = z.infer<typeof healthStatusSchema>;

export const metricProvenanceSchema = z.enum(["measured", "owner-reported", "cited-not-observed"]);
export type MetricProvenance = z.infer<typeof metricProvenanceSchema>;

export const healthReasonSchema = z.object({
  code: z.string(),
  deduction: z.number().int().max(0),
  summary: z.string(),
  decisionId: z.string().optional(),
  threadId: z.string().optional(),
  seatAddress: z.string().optional(),
});
export type HealthReason = z.infer<typeof healthReasonSchema>;

export const dailyPulsePointSchema = z.object({
  dateIso: z.string(),
  dayLabel: z.string(),
  turns: z.number().int().min(0),
  decisionsResolved: z.number().int().min(0),
  hadBlocker: z.boolean(),
});
export type DailyPulsePoint = z.infer<typeof dailyPulsePointSchema>;

export const seatHealthSummarySchema = z.object({
  address: z.string(),
  key: z.string(),
  crew: z.string(),
  role: z.string(),
  model: z.string().nullable(),
  providerId: z.string().nullable(),
  activity: z.string(),
  threadId: z.string().nullable(),
  needsYou: z.array(z.string()),
  drift: z.boolean(),
  lastActivityAt: z.number().nullable(),
});
export type SeatHealthSummary = z.infer<typeof seatHealthSummarySchema>;

export const customMetricChipSchema = z.object({
  key: z.string(),
  label: z.string(),
  value: z.string(),
  delta: z.string().optional(),
  provenance: metricProvenanceSchema,
  href: z.string().optional(),
  observedAt: z.number(),
  expiresAt: z.number().nullable().optional(),
  stale: z.boolean().default(false),
});
export type CustomMetricChip = z.infer<typeof customMetricChipSchema>;

export const functionHealthSchema = z.object({
  key: z.string(),
  name: z.string(),
  iconHint: z.string(),
  score: z.number().int().min(0).max(100).nullable(),
  status: healthStatusSchema,
  openDecisionsCount: z.number().int().min(0),
  expiredDecisionsCount: z.number().int().min(0),
  seatCount: z.number().int().min(0),
  activeSeatsCount: z.number().int().min(0),
  turns7d: z.number().int().min(0),
  dailyActivity: z.array(z.number().min(0).max(1)),
  lastActivityAt: z.number().nullable(),
  reasons: z.array(healthReasonSchema),
  seats: z.array(seatHealthSummarySchema),
  customMetrics: z.array(customMetricChipSchema).default([]),
});
export type FunctionHealth = z.infer<typeof functionHealthSchema>;

export const companyHealthSummarySchema = z.object({
  projectId: z.string(),
  name: z.string(),
  hasCrew: z.boolean(),
  isDormant: z.boolean(),
  score: z.number().int().min(0).max(100).nullable(),
  status: healthStatusSchema,
  openDecisionsCount: z.number().int().min(0),
  expiredDecisionsCount: z.number().int().min(0),
  agentCount: z.number().int().min(0),
  lastActivityAt: z.number().nullable(),
});
export type CompanyHealthSummary = z.infer<typeof companyHealthSummarySchema>;

export const companyHealthDetailSchema = z.object({
  projectId: z.string(),
  name: z.string(),
  hasCrew: z.boolean(),
  isDormant: z.boolean(),
  score: z.number().int().min(0).max(100).nullable(),
  status: healthStatusSchema,
  headline: z.string(),
  agentCount: z.number().int().min(0),
  openDecisionsCount: z.number().int().min(0),
  expiredDecisionsCount: z.number().int().min(0),
  fastPickPct: z.number().min(0).max(100).nullable(),
  medianResponseMs: z.number().int().min(0).nullable(),
  dailyPulse: z.array(dailyPulsePointSchema),
  turns7d: z.number().int().min(0),
  automationsHealthy: z.number().int().min(0),
  automationsTotal: z.number().int().min(0),
  lastActivityAt: z.number().nullable(),
  computedAt: z.number(),
  functions: z.array(functionHealthSchema),
  customMetrics: z.array(customMetricChipSchema).default([]),
});
export type CompanyHealthDetail = z.infer<typeof companyHealthDetailSchema>;

// ---------------------------------------------------------------------------
// Realtime Channel Names & Cache Tag Helpers

export const REALTIME_DECISIONS_CHANNEL = "decisions-changed";
export const REALTIME_HEALTH_CHANNEL = "health-changed";

export const TAGS = {
  decisions: "decisions",
  counts: "decisions:counts",
  list: "decisions:list",
  tab: (tab: DecisionTab) => `decisions:tab:${tab}`,
  project: (projectId: string) => `project:${projectId}`,
  decision: (id: string) => `decision:${id}`,
  healthAll: "health:all",
  healthProject: (projectId: string) => `health:${projectId}`,
  previewThemeAll: "preview-theme:all",
  previewTheme: (projectId: string) => `preview-theme:${projectId}`,
} as const;

// ---------------------------------------------------------------------------
// Canonical RPC Contract (bb.rpc.register + experimental_useRpcQuery/Mutation)

export const rpcContract = defineRpcContract({
  counts: {
    experimental_description: "Live badge & dock counts across all decisions.",
    input: z.object({}).default({}),
    output: decisionCountsSchema,
    tags: () => [TAGS.decisions, TAGS.counts],
  },

  listDecisions: {
    experimental_description: "List decisions by project, thread, or status.",
    input: z.object({
      tab: decisionTabSchema.default("needs_you"),
      projectId: z.string().min(1).nullable().optional(),
      threadId: z.string().min(1).nullable().optional(),
      search: z.string().max(200).optional(),
      expiredOnly: z.boolean().default(false),
      limit: z.number().int().min(1).max(200).default(100),
      offset: z.number().int().min(0).default(0),
    }),
    output: z.object({
      items: z.array(decisionSummarySchema),
      total: z.number().int().min(0),
    }),
    tags: (input) => [
      TAGS.decisions,
      TAGS.list,
      TAGS.tab(input.tab),
      ...(input.projectId ? [TAGS.project(input.projectId)] : []),
    ],
  },

  getDecision: {
    experimental_description: "Fetch a single full decision with visual artifacts, pins, and history.",
    input: z.object({ id: z.string().min(1).max(64) }),
    output: z.object({ decision: decisionDetailSchema.nullable() }),
    tags: (input) => [TAGS.decision(input.id)],
  },

  getDecisionsByIds: {
    experimental_description: "Fetch full decisions by ID for Inbox previews.",
    input: z.object({ keys: z.array(z.string().min(1).max(64)).max(50) }),
    output: z.record(z.string(), decisionDetailSchema.nullable()),
    keyTags: (key) => [TAGS.decision(key)],
  },

  decide: {
    experimental_description: "Commit a human option pick (+ optional note, pins, copy edits, & sketch) and deliver to agent/seat.",
    input: z.object({
      id: z.string().min(1).max(64),
      optionId: z.string().min(1).max(64),
      note: z.string().max(4000).optional(),
      customLabel: z.string().max(200).optional(),
      commentPins: z.array(commentPinInputSchema).max(50).optional(),
      copyEdits: z.array(copyEditDiffSchema).max(50).optional(),
      sketchDataUri: sketchDataUriSchema.optional(),
      clientMutationId: z.string().max(64).optional(),
    }),
    output: z.object({
      decision: decisionDetailSchema,
      delivery: deliveryReceiptSchema,
      toastMessage: z.string(),
    }),
  },

  ask: {
    experimental_description: "Ask the agent a clarifying question without resolving the decision.",
    input: z.object({
      id: z.string().min(1).max(64),
      question: z.string().min(1).max(4000),
      commentPins: z.array(commentPinInputSchema).max(50).optional(),
      clientMutationId: z.string().max(64).optional(),
    }),
    output: z.object({
      decision: decisionDetailSchema,
      delivery: deliveryReceiptSchema,
      toastMessage: z.string(),
    }),
  },

  reject: {
    experimental_description: "Trigger 'None of these' / 'Not yet' redirect back to the agent.",
    input: z.object({
      id: z.string().min(1).max(64),
      reason: z.string().max(4000).optional(),
      direction: redirectDirectionSchema.optional(),
      tags: z.array(critiqueTagSchema).max(6).optional(),
      commentPins: z.array(commentPinInputSchema).max(50).optional(),
      copyEdits: z.array(copyEditDiffSchema).max(50).optional(),
      sketchDataUri: sketchDataUriSchema.optional(),
      close: z.boolean().default(false),
      clientMutationId: z.string().max(64).optional(),
    }),
    output: z.object({
      decision: decisionDetailSchema,
      delivery: deliveryReceiptSchema,
      toastMessage: z.string(),
    }),
  },

  addCommentPin: {
    experimental_description: "Drop a spatial comment pin on a decision's visual artifact.",
    input: z.object({
      decisionId: z.string().min(1).max(64),
      optionId: z.string().max(64).nullable().optional(),
      xPct: z.number().min(0).max(100),
      yPct: z.number().min(0).max(100),
      viewportW: z.number().int().positive().max(10_000).nullable().optional(),
      viewportH: z.number().int().positive().max(10_000).nullable().optional(),
      text: z.string().min(1).max(2000),
      pinId: z.string().min(1).max(64).optional(),
    }),
    output: z.object({
      decision: decisionDetailSchema,
      pin: commentPinSchema,
    }),
  },

  updateCommentPin: {
    experimental_description: "Edit, resolve, or remove an existing comment pin.",
    input: z.object({
      decisionId: z.string().min(1).max(64),
      pinId: z.string().min(1).max(64),
      text: z.string().min(1).max(2000).optional(),
      resolved: z.boolean().optional(),
      remove: z.boolean().default(false),
    }),
    output: z.object({
      decision: decisionDetailSchema,
    }),
  },

  sendComments: {
    experimental_description: "Send unresolved pinned comments, copy edits, or a sketch to the agent and move card to In progress.",
    input: z.object({
      decisionId: z.string().min(1).max(64),
      note: z.string().max(4000).optional(),
      copyEdits: z.array(copyEditDiffSchema).max(50).optional(),
      sketchDataUri: sketchDataUriSchema.optional(),
    }),
    output: z.object({
      decision: decisionDetailSchema,
      delivery: deliveryReceiptSchema,
      toastMessage: z.string(),
    }),
  },

  reverse: {
    experimental_description: "Reverse an expired or decided card to another option and notify the agent immediately.",
    input: z.object({
      id: z.string().min(1).max(64),
      reversedToOptionId: z.string().min(1).max(64),
      message: z.string().max(4000).optional(),
      commentPins: z.array(commentPinInputSchema).max(50).optional(),
      clientMutationId: z.string().max(64).optional(),
    }),
    output: z.object({
      decision: decisionDetailSchema,
      delivery: deliveryReceiptSchema,
      toastMessage: z.string(),
    }),
  },

  messageExpired: {
    experimental_description: "Send a follow-up message to the agent about an expired decision without switching options.",
    input: z.object({
      id: z.string().min(1).max(64),
      message: z.string().min(1).max(4000),
      commentPins: z.array(commentPinInputSchema).max(50).optional(),
      clientMutationId: z.string().max(64).optional(),
    }),
    output: z.object({
      decision: decisionDetailSchema,
      delivery: deliveryReceiptSchema,
      toastMessage: z.string(),
    }),
  },

  updateExpired: {
    experimental_description: "Record the option an agent chose after a decision expired.",
    input: z.object({
      id: z.string().min(1).max(64),
      chosenOptionId: z.string().min(1).max(64).optional(),
      customChoiceLabel: z.string().min(1).max(160).optional(),
      summary: z.string().min(1).max(4000),
      artifact: visualArtifactSchema.optional(),
    }),
    output: z.object({
      decision: decisionDetailSchema,
    }),
  },

  markRead: {
    experimental_description: "Clear the unread dot on a decision row.",
    input: z.object({ id: z.string().min(1).max(64) }),
    output: z.object({ ok: z.literal(true) }),
  },

  getCompanyHealth: {
    experimental_description: "Compute live Company & Function Health across BB projects.",
    input: z.object({
      projectId: z.string().min(1).nullable().optional(),
      includeDormant: z.boolean().default(false),
    }),
    output: z.object({
      companies: z.array(companyHealthSummarySchema),
      activeProjectId: z.string().nullable(),
      detail: companyHealthDetailSchema.nullable(),
    }),
    tags: (input) => [
      TAGS.healthAll,
      ...(input.projectId ? [TAGS.healthProject(input.projectId)] : []),
    ],
  },

  setProjectMetric: {
    experimental_description: "Attach an optional evidence metric chip to a project or function.",
    input: z.object({
      projectId: z.string().min(1),
      functionKey: z.string().min(1).max(80).nullable().optional(),
      key: z.string().min(1).max(80),
      label: z.string().min(1).max(120),
      value: z.string().min(1).max(80),
      delta: z.string().max(40).optional(),
      provenance: metricProvenanceSchema.default("measured"),
      href: z.string().max(500).optional(),
      ttlHours: z.number().min(1).max(24 * 90).default(48),
    }),
    output: z.object({ ok: z.literal(true) }),
  },

  deleteProjectMetric: {
    experimental_description: "Remove a custom project metric chip.",
    input: z.object({
      projectId: z.string().min(1),
      functionKey: z.string().min(1).max(80).nullable().optional(),
      key: z.string().min(1).max(80),
    }),
    output: z.object({ ok: z.literal(true) }),
  },

  getProjectPreviewTheme: {
    experimental_description: "Load optional per-project preview design tokens and CSS files stored inside the project folder from .bb/preview.json.",
    input: z.object({ projectId: z.string().min(1) }),
    output: projectPreviewThemeSchema,
    tags: (input) => [TAGS.previewThemeAll, TAGS.previewTheme(input.projectId)],
  },

  syncNow: {
    experimental_description: "Force an immediate reconciliation with crew questions, BB interactions, and expiry.",
    input: z.object({ projectId: z.string().min(1).nullable().optional() }).default({}),
    output: z.object({
      syncedCrew: z.number().int().min(0),
      syncedInteractions: z.number().int().min(0),
      expiredCount: z.number().int().min(0),
    }),
  },
});

export type RpcContract = typeof rpcContract;
