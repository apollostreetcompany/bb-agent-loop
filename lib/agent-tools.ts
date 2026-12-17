import {
  experimental_PluginRpcRefusal,
  type BbPluginApi,
  type PluginAgentToolContentPart,
  type PluginAgentToolContext,
  type PluginAgentToolResult,
  type PluginCliContext,
} from "@get-bb/plugin-sdk";
import { z } from "zod";
import { ArtifactInputError, artifactInputSchema, readsPath, redactLocalPaths, sanitizePublicError, type createArtifacts } from "./artifacts";
import type { createCrewBridge } from "./bridge-crew";
import { captureThreadAnchor } from "./bridge-interactions";
import {
  decisionModeSchema, decisionOptionSchema, decisionStatusSchema, decisionUrgencySchema,
  decisionVariantSchema, rpcContract,
  type ConversationAnchor, type CritiqueTag, type DecisionDetail, type DecisionSummary, type RedirectDirection,
} from "./contract";
import { expiryInstructions } from "./delivery";
import { DecisionStore, mergeAnchors, parseRedirectPayload, refuse } from "./store";

const text = (max: number, min = 1) => z.string().trim().min(min).max(max);
const optionSchema = decisionOptionSchema.extend({
  id: text(64), key: z.enum(["A", "B", "C", "D", "E"]).optional(),
  label: text(120), summary: text(500), preview: artifactInputSchema.nullish(),
});
type Choice = z.infer<typeof optionSchema>;
function keyFor(o: Choice, index: number) {
  return o.key ?? String.fromCharCode(65 + index);
}

function defaultVariant(options: Choice[]) {
  if (options.length >= 2 && options.length <= 3 && options.every(o => o.preview)) return "compare";
  if (options.length <= 2 && /^(?:approve|ship|merge|allow|publish|deploy|proceed|launch|release)\b/i.test(options[0].label))
    return "ship";
  return "stage";
}

export const decisionRequestSchema = z.strictObject({
  subject: text(120, 3), header: text(280, 5), context_markdown: text(8000).optional(),
  estimated_minutes: z.number().int().min(1).max(30).default(1),
  variant: decisionVariantSchema.optional(), primary_action_verb: text(80).optional(),
  visual_artifact: artifactInputSchema, options: z.array(optionSchema).min(1).max(5),
  mode: decisionModeSchema.default("async"), expires_in_minutes: z.number().positive().max(10080).nullish(),
  fallback_option_id: text(64).optional(), urgency: decisionUrgencySchema.default("normal"),
  function_name: text(80).optional(),
}).superRefine(({ options, variant, fallback_option_id }, ctx) => {
  const n = options.length;
  if (n === 1 && (variant ?? defaultVariant(options)) !== "ship")
    ctx.addIssue({ code: "custom", path: ["options"], message: "Compare and stage need at least two options." });
  for (const [field, values] of [
    ["ID", options.map(o => o.id)], ["key", options.map(keyFor)],
    ["label", options.map(o => o.label.normalize("NFKC").replace(/\s+/g, " ").toLowerCase())],
  ] as const) {
    if (new Set(values).size < n)
      ctx.addIssue({ code: "custom", path: ["options"], message: `Each option needs a distinct ${field}.` });
  }
  if (fallback_option_id && !options.some(o => o.id === fallback_option_id))
    ctx.addIssue({ code: "custom", path: ["fallback_option_id"], message: "Use an ID from options." });
});

const updateSchema = z.strictObject({
  decision_id: text(64), chosen_option_id: text(64).optional(), custom_choice_label: text(160).optional(),
  summary: text(4000), artifact: artifactInputSchema.optional(),
}).refine(i => Boolean(i.chosen_option_id) !== Boolean(i.custom_choice_label),
  "Provide either chosen_option_id or custom_choice_label.");

const statusSchema = z.strictObject({
  decision_id: text(64).optional(), status: decisionStatusSchema.optional(),
  limit: z.number().int().min(1).max(10).default(5),
});

const withdrawSchema = z.strictObject({ decision_id: text(64), reason: text(500) });

type RequestContext = PluginCliContext & { projectId: string };
export type RequestOptions = { anchor?: ConversationAnchor | null; fromCli?: boolean };
export type WithdrawCaller = { projectId?: string | null; threadId?: string | null };
type AgentDecision = Pick<
  DecisionDetail,
  keyof DecisionSummary | "humanNote" | "commentPins" | "copyEdits" | "sketchUrl"
> & {
  events?: DecisionDetail["events"];
  redirectDirection?: RedirectDirection | null;
  critiqueTags?: CritiqueTag[];
  sketchArtifactId?: string | null;
};
const MAX_FORM_BYTES = 64 * 1024;
const MAX_WAIT = 7 * 24 * 60 * 60 * 1000;
const MAX_TOOL_IMAGE_BYTES = 10 * 1024 * 1024;
const tools = ["decision_request", "decision_update_expired", "decision_status", "decision_withdraw"];
const instructions = [
  "Use decision_request by default whenever the tool is available, for every human choice and approval in every crew seat and thread.",
  'Replace prose walls and crew_send(to: "human", kind: "question") with decision_request. Reserve crew_send(to: "human", kind: "info") for updates that need no reply.',
  "Present decisions visually so the reviewer can scan and pick without reading a long message.",
  "Default to 2 visual options (A vs B) whenever possible: give both Option A and Option B their own preview (self-contained HTML/SVG mockup, image screenshot, diff, code, or structured cards), write a crisp label and a short distinct tradeoff summary for each, and set recommended: true on your pick.",
  "Make Option A and Option B two distinct approaches rather than minor tweaks of one layout. After a rethink redirect, drop the rejected layout and propose a new approach, and apply returned copy edits.",
  "Use 3 to 5 options only when the choice is genuinely irreducible. Use a single option with variant: ship only for single-action approval gates (use 2 options when you need a recorded decline).",
  "Give every request a short subject, a one-sentence header question, and a visual_artifact.",
  "Use mode: async to keep working on independent tasks, or mode: blocking only when the answer gates your next step.",
  "After expiry, proceed with your best judgment and immediately call decision_update_expired with your choice and summary. Follow any reversal immediately.",
  "If the human must watch a film, send it as a video visual_artifact. Withdraw a card that no longer applies with decision_withdraw.",
  "See the agent-loop skill for compact 2-option visual JSON templates.",
].join(" ");
const decisionRequestInstructions = [
  "Shape every decision_request as a visual 2-option comparison (A vs B) whenever the choice can be framed that way.",
  "Diverge first: make Option A and Option B two distinct approaches rather than minor tweaks of one layout. After a rethink redirect, drop the rejected layout and propose a new approach.",
  "When the options are alternatives to look at, attach a preview to both Option A and Option B for side-by-side comparison in Compare view (stacking on narrow screens; split Inbox shows the selected option's preview): use html (self-contained CSS/SVG mockup, no external URLs or redirect tags), image (path on the invoking machine, HTTPS URL, or dataUri), diff (unified patch), code, or cards (key/value tradeoff metrics).",
  'In HTML mockups, tag editable text with data-copy-slot="<id>" (and optional data-copy-label) so the reviewer can edit wording inline into whitespace-normalized before -> after diffs (up to 50 edits, 4,000 chars/side), and style with CSS variables (var(--background), var(--foreground), var(--primary), var(--card), var(--border), var(--radius)) which inherit the project\'s .bb/preview.json tokens when present.',
  "Keep visual_artifact concrete and visual (comparison cards, screenshot, diff, or mockup) instead of a prose dump, and do not repeat the same text across subject, header, and option summaries.",
  "Each option needs a distinct id, short label, concrete tradeoff summary, and recommended: true on the option you endorse.",
  "Only send 3 to 5 options when alternatives cannot be narrowed to two, and only send 1 option with variant: ship and primary_action_verb for a single-action approval gate (use 2 options when you need a recorded decline).",
  "A question about one film, picture or page (GO or NO GO, is it ready) carries it as visual_artifact and gives the options no previews.",
  "When the human must watch something before choosing, make visual_artifact a video ({ kind: \"video\", path (absolute, on BB's server machine) or url, title, caption, poster }) and give the options no previews; the card plays it in place and a tap on the player never picks.",
  "When a response includes copy_edits or an attached sketch image, apply the returned copy edits and visual redlines in your next pass. Both decision_status (capped at 20 edits, 500 chars/side, 5 pins, 500-char notes, with no truncation flag) and blocking decision_request (abbreviated above 64 KiB) can truncate long text; run bb loop show <id> --json whenever full wording matters.",
].join(" ");

function receipt(d: DecisionSummary) {
  return {
    decision_id: d.id, short_num: d.shortNum, status: d.status, expires_at: d.expiresAt,
    panel_path: `/plugins/agent-loop/decisions/decision/${d.id}`,
  };
}

function redirectMeta(d: AgentDecision) {
  if (d.redirectDirection !== undefined || d.critiqueTags !== undefined) {
    return { direction: d.redirectDirection ?? null, tags: d.critiqueTags ?? [] };
  }
  const event = d.events ? [...d.events].reverse().find(e => e.eventType === "rejected") : undefined;
  return parseRedirectPayload(event?.payload);
}

function compact(d: AgentDecision) {
  const pins = d.commentPins.filter(p => !p.resolved);
  const copyEdits = d.copyEdits ?? [];
  const redirect = redirectMeta(d);
  return {
    ...receipt(d), subject: d.subject, selected_option_id: d.selectedOptionId,
    selected_option_label: d.selectedOptionLabel, note: d.humanNote?.slice(0, 500) ?? null,
    agent_chosen_option_id: d.agentChosenOptionId, custom_choice_label: d.agentCustomChoiceLabel,
    summary: d.agentUpdateNote?.slice(0, 500) ?? null,
    reversed_to_option_id: d.reversedToOptionId, reversed_to_option_label: d.reversedToOptionLabel,
    reversal_message: d.reversalMessage?.slice(0, 1000) ?? null,
    pins: pins.slice(0, 5).map(p => ({ option_id: p.optionId, x: p.xPct, y: p.yPct, text: p.text.slice(0, 240) })),
    pin_count: pins.length,
    copy_edits: copyEdits.slice(0, 20).map(e => ({
      option_id: e.optionId, slot_id: e.slotId, label: e.label,
      before: e.before.slice(0, 500), after: e.after.slice(0, 500),
    })),
    redirect_direction: redirect.direction,
    critique_tags: redirect.tags,
    sketch_url: d.sketchUrl ?? null,
    delivery_status: d.deliveryStatus,
  };
}

function formPayload(d: DecisionDetail) {
  const { id: decisionId, shortNum, subject, header, variant, options, visualArtifact } = d;
  const payload = { decisionId, shortNum, subject, header, variant, options, visualArtifact };
  if (Buffer.byteLength(JSON.stringify(payload)) <= MAX_FORM_BYTES) return payload;
  // Preserve full fidelity in getDecision and use the stable ID for the inline
  // renderer. Never truncate a diff, HTML document, or UTF-8 sequence.
  return {
    ...payload,
    options: options.map(({ id, key, label, recommended }) => decisionOptionSchema.parse({
      id, key, label, recommended, summary: label,
    })),
    visualArtifact: {
      kind: "cards", items: options.map(o => ({ label: o.key, value: o.label, tone: "neutral" })),
    },
  };
}

function safeToolError(error: unknown): string {
  if (error instanceof z.ZodError) {
    return redactLocalPaths(error.issues[0].message).slice(0, 500);
  }
  if (error instanceof experimental_PluginRpcRefusal || error instanceof ArtifactInputError) {
    return sanitizePublicError(error, "Unable to complete the request.");
  }
  return sanitizePublicError(error, "Could not complete the request due to a file or storage error.");
}

async function asTool(run: () => Promise<unknown>): Promise<PluginAgentToolResult> {
  try { return JSON.stringify(await run()); }
  catch (error) {
    return { isError: true, content: [{ type: "text" as const, text: safeToolError(error) }] };
  }
}

export function registerAgentTools(bb: BbPluginApi, store: DecisionStore, crew: ReturnType<typeof createCrewBridge>,
  artifacts: ReturnType<typeof createArtifacts>) {
  const waits = new Map<string, AbortController>();

  async function asToolWithImages(
    run: () => Promise<{ data: unknown; sketchArtifactIds?: (string | null | undefined)[] }>,
  ): Promise<PluginAgentToolResult> {
    try {
      const { data, sketchArtifactIds } = await run();
      const text = JSON.stringify(data);
      const ids = [...new Set((sketchArtifactIds ?? []).filter((id): id is string => Boolean(id)))].slice(0, 3);
      if (!ids.length) return text;
      const images: PluginAgentToolContentPart[] = [];
      let totalBytes = 0;
      for (const id of ids) {
        const asset = await artifacts.readSketchAsset(id).catch(() => null);
        if (!asset || totalBytes + asset.bytes.length > MAX_TOOL_IMAGE_BYTES) continue;
        totalBytes += asset.bytes.length;
        images.push({ type: "image", data: asset.bytes.toString("base64"), mimeType: asset.mimeType });
      }
      return images.length ? { content: [{ type: "text", text }, ...images] } : text;
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: safeToolError(error) }] };
    }
  }

  async function caller(ctx: RequestContext, needsPath: boolean) {
    const { threadId, projectId } = ctx;
    async function threadInfo() {
      if (!threadId) return null;
      try { return await bb.sdk.threads.get({ threadId }); }
      catch { return null; }
    }
    async function projectInfo() {
      try { return await bb.sdk.projects.get({ projectId }); }
      catch { return null; }
    }
    const [thread, member, project] = await Promise.all([
      threadInfo(), threadId ? crew.resolveMemberOfThread(threadId) : null, projectInfo(),
    ]);
    if ((thread?.projectId && thread.projectId !== projectId) || (member?.projectId && member.projectId !== projectId))
      refuse("The thread belongs to another project.", "forbidden");
    const source = project?.sources?.find(s => s.isDefault) ?? project?.sources?.[0];
    let location: { hostId?: string; cwd?: string } = {};
    if (needsPath) {
      const environment = thread?.environmentId
        ? await bb.sdk.environments.get({ environmentId: thread.environmentId }) : null;
      // A project's default checkout can be on a different machine. Never
      // substitute it for the host or working directory of a known thread.
      const hostId = threadId ? environment?.hostId : source?.hostId;
      const cwd = threadId ? ctx.cwd ?? environment?.path ?? undefined : source?.path;
      if (environment?.projectId && environment.projectId !== projectId)
        refuse("The file's environment belongs to another project.", "forbidden");
      if (!hostId) refuse("Could not locate the file's machine. Attach a URL, or an image data URI.");
      location = { hostId, cwd };
    }
    return {
      location, origin: {
        threadId: threadId ?? null, projectId, projectName: project?.name ?? projectId,
        memberAddress: member?.memberAddress, crewName: member?.crewName,
        agentName: member?.agentName ?? (thread?.title || thread?.titleFallback || thread?.providerId || (threadId ? "Agent" : "CLI")),
        providerId: thread?.providerId, functionName: member?.functionName,
      },
    };
  }

  async function waitForAnswer(d: DecisionDetail, ctx: RequestContext) {
    const controller = new AbortController();
    waits.set(d.id, controller);
    const signal = ctx.signal ? AbortSignal.any([ctx.signal, controller.signal]) : controller.signal;
    try {
      while (!signal.aborted) {
        const response = await bb.ui.requestInput({
          threadId: d.threadId!, rendererId: "decision-card", title: d.subject,
          payload: formPayload(d), timeoutMs: d.expiresAt == null ? MAX_WAIT : Math.max(1, d.expiresAt - Date.now()),
          describeSubmission(value) {
            const optionId = z.object({ optionId: z.string() }).safeParse(value).data?.optionId;
            const option = d.options.find(o => o.id === optionId);
            return { title: option ? `Chose ${option.key} (${option.label})` : d.subject };
          },
        }, { signal });
        const current = store.require(d.id);
        if (current.status !== "open") break;
        if (response.outcome === "submitted") {
          const value = z.object({
            optionId: text(64).optional(), option_id: text(64).optional(), note: z.string().max(4000).nullish(),
            commentPins: rpcContract.decide.input.shape.commentPins,
            copyEdits: rpcContract.decide.input.shape.copyEdits,
            sketchDataUri: rpcContract.decide.input.shape.sketchDataUri,
          }).parse(response.value);
          let savedSketch: Awaited<ReturnType<typeof artifacts.saveSketchDataUri>> | null = null;
          if (value.sketchDataUri) {
            try {
              savedSketch = await artifacts.saveSketchDataUri(value.sketchDataUri);
            } catch (error) {
              refuse(error instanceof ArtifactInputError ? error.message : "Could not save the sketch image. Try again.");
            }
          }
          const pick = rpcContract.decide.input.parse({
            id: d.id, optionId: value.optionId ?? value.option_id, note: value.note ?? undefined,
            commentPins: value.commentPins, copyEdits: value.copyEdits,
          });
          store.markDecided({ ...pick, sketchArtifactId: savedSketch?.artifactId ?? null }, true);
        } else if (response.reason === "timeout") {
          // The host caps each form at seven days. Renew a deliberately timeless request.
          if (d.expiresAt == null) continue;
          store.markExpired(d.id);
        } else if (response.reason === "user") {
          store.markExternallyDecided(d.id, "Dismissed in thread");
        }
        break;
      }
    } finally {
      waits.delete(d.id);
    }
    const final = store.require(d.id);
    if (final.status === "expired")
      return { ...receipt(final), fallback_option_id: final.fallbackOptionId, instructions: expiryInstructions(final) };
    const result = { ...compact(final), note: final.humanNote,
      ...(final.selectedOptionId ? { option_id: final.selectedOptionId } : { cancelled: true }) };
    const pins = final.commentPins.filter(p => !p.resolved);
    const full = {
      ...result,
      pins,
      copy_edits: final.copyEdits.map(e => ({
        option_id: e.optionId, slot_id: e.slotId, label: e.label, before: e.before, after: e.after,
      })),
    };
    return Buffer.byteLength(JSON.stringify(full)) <= MAX_FORM_BYTES ? full
      : { ...result, full_comments: `bb loop show ${final.shortNum} --json` };
  }

  async function request(input: unknown, ctx: RequestContext, opts?: RequestOptions) {
    const data = decisionRequestSchema.parse(input);
    const { mode, options, visual_artifact: visual, expires_in_minutes: expires } = data;
    if (mode === "blocking" && !ctx.threadId) refuse("Blocking requests need a thread.");
    const needsPath = [visual, ...options.map(o => o.preview)].some(readsPath);
    const [{ location, origin }, capturedAnchor] = await Promise.all([
      caller(ctx, needsPath),
      ctx.threadId ? captureThreadAnchor(bb, ctx.threadId, {
        toolName: opts?.fromCli ? undefined : "decision_request",
        turnId: opts?.anchor?.turnId,
        signal: ctx.signal,
      }) : Promise.resolve(null),
    ]);
    ctx.signal?.throwIfAborted();
    const [visualArtifact, choices] = await Promise.all([
      artifacts.ingest(visual, location),
      Promise.all(options.map(async (o, index) => decisionOptionSchema.parse({
        ...o, key: keyFor(o, index), preview: o.preview ? await artifacts.ingest(o.preview, location) : null,
      }))),
    ]);
    ctx.signal?.throwIfAborted();
    const variant = data.variant ?? defaultVariant(options);
    const minutes = expires ?? (mode === "blocking" ? 30 : 60);
    const anchor = mergeAnchors(capturedAnchor, opts?.anchor);
    const d = store.createDecision({
      ...origin, sourceKind: mode === "blocking" ? "native_blocking" : "native_async", anchor,
      mode, variant, subject: data.subject, header: data.header, contextMarkdown: data.context_markdown,
      estimatedMinutes: data.estimated_minutes, urgency: data.urgency, functionName: data.function_name ?? origin.functionName,
      primaryActionVerb: data.primary_action_verb ?? (variant === "ship" ? choices[0].label : null),
      visualArtifact, options: choices, fallbackOptionId: data.fallback_option_id,
      expiresAt: expires === null ? null : Date.now() + Math.max(1, Math.round(minutes * 60_000)),
    });
    return mode === "async" ? receipt(d) : waitForAnswer(d, ctx);
  }

  async function owned(id: string, ctx: PluginAgentToolContext) {
    const d = store.require(id);
    if (ctx.projectId === d.projectId && ctx.threadId === d.threadId) return d;
    if (ctx.projectId === d.projectId && d.memberAddress) {
      const member = await crew.resolveMemberOfThread(ctx.threadId);
      if (member?.memberAddress === d.memberAddress && (!member.projectId || member.projectId === ctx.projectId)) return d;
    }
    return refuse("Only the originating thread or current crew seat can update this decision.", "forbidden");
  }

  // Only the asker may take its own card back: the same thread, the same crew
  // seat after a handover, or a terminal for a card sent from a terminal.
  async function withdraw(id: string, reason: string, by: WithdrawCaller) {
    const d = store.require(id);
    let asker = !by.projectId || by.projectId === d.projectId;
    if (asker && !by.threadId) asker = !d.threadId && !d.memberAddress;
    else if (asker && by.threadId !== d.threadId) {
      const member = d.memberAddress ? await crew.resolveMemberOfThread(by.threadId!) : null;
      asker = !!member && member.memberAddress === d.memberAddress && (!member.projectId || member.projectId === d.projectId);
    }
    if (!asker) refuse("Only the thread or crew seat that asked can withdraw this decision.", "forbidden");
    if (d.sourceKind !== "native_async" && d.sourceKind !== "native_blocking")
      refuse("Only a decision sent with decision_request or bb loop ask can be withdrawn.", "conflict");
    return { ...compact(store.markWithdrawn(d.id, reason)), withdrawn: true };
  }

  bb.agents.registerTool({
    name: tools[0], parameters: decisionRequestSchema,
    description: "Ask a human to choose visually. Default to 2 options (A vs B) with a preview on both, distinct tradeoffs, and one recommended pick. Use blocking only when work must wait.",
    instructions: decisionRequestInstructions,
    presentation: { label: { pending: "Requesting a decision", completed: "Requested a decision" } },
    execute: (input, ctx) => asToolWithImages(async () => {
      const data = await request(input, ctx);
      const sketchId = store.sketchArtifactId(data.decision_id);
      return { data, sketchArtifactIds: sketchId ? [sketchId] : [] };
    }),
  });
  bb.agents.registerTool({
    name: tools[1], parameters: updateSchema,
    description: "Record what you chose after expiry, why, and an optional updated visual. Use an original option ID or a custom label.",
    execute: (input, ctx) => asTool(async () => {
      const d = await owned(input.decision_id, ctx);
      const visual = input.artifact;
      const location = readsPath(visual) ? (await caller(ctx, true)).location : undefined;
      const artifact = visual ? await artifacts.ingest(visual, location) : undefined;
      const updated = store.recordAgentExpiredUpdate({
        id: d.id, chosenOptionId: input.chosen_option_id, customChoiceLabel: input.custom_choice_label,
        summary: input.summary, artifact,
      });
      return compact(updated);
    }),
  });
  bb.agents.registerTool({
    name: tools[2], parameters: statusSchema, presentation: { suppress: true },
    description: "Check recent choices, notes, pins, copy edits, redirects, sketches and reversal instructions for the current thread, crew seat, or threadless decisions in the current project.",
    execute: (input, ctx) => asToolWithImages(async () => {
      const member = await crew.resolveMemberOfThread(ctx.threadId);
      const visible = store.forAgent(ctx.projectId, ctx.threadId, member?.memberAddress ?? null, input.limit,
        input.status, input.decision_id);
      return {
        data: { decisions: visible.map(compact) },
        sketchArtifactIds: visible.map(v => v.sketchArtifactId),
      };
    }),
  });
  bb.agents.registerTool({
    name: tools[3], parameters: withdrawSchema,
    description: "Withdraw your own open decision when it no longer applies, with a short reason. It takes the card out of Needs you and records no choice.",
    presentation: { label: { pending: "Withdrawing a decision", completed: "Withdrew a decision" } },
    execute: (input, ctx) => asTool(() => withdraw(input.decision_id, input.reason, ctx)),
  });
  bb.agents.configure(ctx => ({ tools: ctx.origin.pluginId === "side-chat" ? [] : tools, skills: ["agent-loop"] }));
  bb.agents.contributeInstructions(() => instructions);

  return {
    request,
    withdraw,
    changed(d: DecisionDetail) {
      // A redirect queues its own message. Release the form so the thread can take that turn.
      if (d.status !== "open" && !(d.status === "decided" && d.selectedOptionId && d.deliveryStatus === "pending"))
        waits.get(d.id)?.abort();
    },
    dispose() {
      for (const controller of waits.values()) controller.abort();
      waits.clear();
    },
  };
}
