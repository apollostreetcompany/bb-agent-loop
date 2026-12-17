import type { BbPluginApi, JsonValue } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { ArtifactInputError, redactLocalPaths, sanitizePublicError, type createArtifacts } from "./artifacts";
import { blockingDecisionId, isTimeout } from "./bridge-interactions";
import {
  CRITIQUE_TAG_LABELS,
  type CommentPin,
  type CopyEditDiff,
  type CritiqueTag,
  type DecisionDetail,
  type DecisionOption,
  type DeliveryReceipt,
  type RedirectDirection,
} from "./contract";
import { DecisionStore, dedupeTags, findOption, normalizeCopyEdits, refuse, type Mutation, type RpcInput } from "./store";

type Result = { decision: DecisionDetail; delivery: DeliveryReceipt; toastMessage: string };
type SavedSketch = { artifactId: string; url: string; filePath: string };
type Send = (d: DecisionDetail) => Promise<DeliveryReceipt>;
type Action = { commit: () => Mutation; send: Send; toast: (d: DecisionDetail, delivery: DeliveryReceipt) => string };

const delivered = (channel: string, detail: string | null = null): DeliveryReceipt =>
  ({ status: "delivered", channel, detail });
const awaitingProvider = (): DeliveryReceipt =>
  ({ status: "pending", channel: "interaction", detail: "Waiting for the provider" });
const PARTIAL_DELIVERY_MESSAGES = new Set([
  "Approval recorded. Feedback delivery failed.",
  "Approval pending. Feedback delivery failed.",
  "Denial recorded. Feedback delivery failed.",
  "Denial pending. Feedback delivery failed.",
  "Answer recorded. Feedback delivery failed.",
  "Answer pending. Feedback delivery failed.",
]);
const choice = (option: DecisionOption) => `Option ${option.key} (${option.label})`;
const lines = (...parts: (string | undefined | null)[]) => parts.filter(Boolean).join("\n");
const openPins = (d: DecisionDetail) => d.commentPins.filter(p => !p.resolved);

export function formatPins(d: DecisionDetail, pins = openPins(d), transform?: (value: string) => string) {
  const clean = transform ?? ((value: string) => value);
  const positions = new Map(d.commentPins.map((pin, index) => [pin.id, index + 1]));
  return pins.map((pin: CommentPin, index) => {
    const number = positions.get(pin.id) ?? (index + 1);
    const option = d.options.find(o => o.id === pin.optionId);
    const target = option ? ` [Option ${option.key}]` : "";
    return `Pin #${number} (${pin.xPct}%, ${pin.yPct}%)${target}: ${JSON.stringify(clean(pin.text))}`;
  }).join("\n");
}

export function formatCopyEdits(
  d: Pick<DecisionDetail, "options">,
  copyEdits: CopyEditDiff[],
  transform?: (value: string) => string,
) {
  const clean = transform ?? ((value: string) => value);
  return copyEdits.map((edit) => {
    const option = edit.optionId ? d.options.find(o => o.id === edit.optionId) : null;
    const slot = clean(edit.slotId);
    const target = option ? `Option ${option.key} / ${slot}` : slot;
    return `Copy edit [${target}]: ${JSON.stringify(clean(edit.before))} -> ${JSON.stringify(clean(edit.after))}`;
  }).join("\n");
}

export function formatRedirectDirection(direction?: RedirectDirection) {
  if (direction === "rethink") {
    return "Direction: Rethink from scratch — drop this layout and propose a new approach.";
  }
  if (direction === "refine") {
    return "Direction: Refine — keep the current approach and address the feedback.";
  }
  return null;
}

export function formatCritiqueTags(tags?: CritiqueTag[]) {
  const unique = dedupeTags(tags);
  if (!unique.length) return null;
  return `Issues: ${unique.map(t => CRITIQUE_TAG_LABELS[t]).join(", ")}`;
}

export function expiryInstructions(d: DecisionDetail) {
  const fallback = d.fallbackOptionId ? findOption(d, d.fallbackOptionId) : null;
  return lines(
    `[DECISION EXPIRED #${d.shortNum}] ${d.subject}`,
    fallback ? `Planned fallback: ${choice(fallback)} [${fallback.id}].` : null,
    "Proceed with your best judgment. Record your choice so the human can review or reverse it.",
    `Call decision_update_expired(decision_id: "${d.id}", chosen_option_id: ${JSON.stringify(fallback?.id ?? "...")}, summary: "...").`,
    "For a different approach, use custom_choice_label in place of chosen_option_id.",
  );
}

const crewResult = z.object({
  error: z.string().nullish(),
  messages: z.array(z.object({ status: z.string(), reason: z.string().nullish(), lastError: z.string().nullish() })).optional(),
  merge: z.object({ state: z.string(), reason: z.string().nullish() }).nullish(),
});

function receiptFrom(d: DecisionDetail): DeliveryReceipt {
  const event = [...d.events].reverse().find(e => e.eventType.startsWith("delivery_"));
  return { status: d.deliveryStatus, channel: typeof event?.payload.channel === "string" ? event.payload.channel : null,
    detail: d.deliveryError ?? (typeof event?.payload.detail === "string" ? event.payload.detail : null) };
}

export function createDelivery(bb: BbPluginApi, store: DecisionStore, artifacts?: ReturnType<typeof createArtifacts>) {
  // Serialize only messages about the same decision. A slow recipient cannot
  // reorder a reversal ahead of the original answer, or stall another card.
  const pending = new Map<string, Promise<Result>>();

  async function persistSketch(dataUri?: string): Promise<SavedSketch | null> {
    if (!dataUri) return null;
    if (!artifacts) refuse("Sketch storage is unavailable.");
    try {
      const saved = await artifacts.saveSketchDataUri(dataUri);
      return { artifactId: saved.artifactId, url: saved.url, filePath: saved.filePath };
    } catch (error) {
      if (error instanceof ArtifactInputError) refuse(error.message);
      refuse("Could not save the sketch image. Try again.");
    }
  }

  async function complete({ commit, send, toast }: Action): Promise<Result> {
    const { decision, changed, receipt } = commit();
    let delivery = receipt ?? receiptFrom(decision);
    let saved = decision;
    if (changed) {
      let recovery: "reopen" | "expired" | undefined;
      try {
        delivery = await send(decision);
      } catch (error) {
        delivery = { status: "failed", channel: null,
          detail: sanitizePublicError(error, "Delivery failed. Check BB server logs for details.") };
        if (decision.sourceKind === "bb_interaction" && decision.status === "decided" &&
            decision.threadId && decision.sourceRef && decision.selectedOptionId) {
          // A transport failure can happen before or after the host commits.
          // Only make a retry possible if BB still has the unanswered prompt.
          try {
            const current = await bb.sdk.threads.interactions.get({
              threadId: decision.threadId, interactionId: decision.sourceRef,
            });
            if (current.status === "pending") recovery = "reopen";
            if (current.status === "resolving") delivery = awaitingProvider();
            if (current.status === "interrupted" && isTimeout(current)) recovery = "expired";
          } catch { /* No confirmation. Do not send a second approval. */ }
        }
      }
      saved = store.setDeliveryStatus(decision.id, delivery, recovery);
      if (saved.deliveryStatus !== delivery.status) delivery = receiptFrom(saved);
    }
    const toastMessage = delivery.status === "delivered" ? toast(saved, delivery)
      : delivery.status === "none" ? `Saved #${saved.shortNum}`
      : delivery.status === "pending" ? `Sending #${saved.shortNum}`
      : delivery.detail && PARTIAL_DELIVERY_MESSAGES.has(delivery.detail) ? delivery.detail
      : `Saved #${saved.shortNum}. Delivery failed.`;
    return { decision: saved, delivery, toastMessage };
  }

  function dispatch(key: string, action: Action) {
    const id = store.require(key).id;
    const previous = pending.get(id);
    const next = previous ? previous.then(() => complete(action), () => complete(action)) : complete(action);
    pending.set(id, next);
    const release = () => { if (pending.get(id) === next) pending.delete(id); };
    void next.then(release, release);
    return next;
  }

  async function crewCall(method: "sendMessage" | "mergeAction", input: JsonValue) {
    const raw = await bb.sdk.plugins.callRpc({ pluginId: "crew", method, input, outputSchema: z.unknown() });
    const response = crewResult.parse(raw);
    if (response.error) throw new Error(response.error);
    if (method === "sendMessage" ? !response.messages : !response.merge)
      throw new Error("Crew did not acknowledge the request.");
    return response;
  }

  function boundedWithStatus(body: string, d: DecisionDetail, limit: number, requiredSuffix?: string | null) {
    const suffix = requiredSuffix?.trim() ? `\n${requiredSuffix.trim()}` : "";
    const full = suffix ? (body ? `${body}${suffix}` : suffix.slice(1)) : body;
    if (full.length <= limit) return { text: full, truncated: false };
    const more = `\nTruncated. Full decision, edits, and pins: bb loop show ${d.shortNum} --json${suffix}`;
    const headLimit = Math.max(0, limit - more.length - 1);
    return { text: (headLimit > 0 ? body.slice(0, headLimit) + "…" : "") + more, truncated: true };
  }

  async function message(d: DecisionDetail, body: string, replyTo?: string, sketch?: SavedSketch | null): Promise<DeliveryReceipt> {
    if (d.memberAddress) {
      const crewSized = boundedWithStatus(redactLocalPaths(body), d, 20_000, sketch ? `Sketch: ${sketch.url}` : null);
      const safeSubject = redactLocalPaths(d.subject);
      const { messages } = await crewCall("sendMessage", {
        projectId: d.projectId, to: d.memberAddress, body: crewSized.text,
        subject: (replyTo ? "Re: " + safeSubject : safeSubject).slice(0, 200),
        ...(replyTo ? { replyTo } : {}),
      });
      const failure = messages?.find(m => ["rejected", "failed", "stopped_loop"].includes(m.status));
      if (failure || messages?.length === 0) throw new Error(failure?.lastError || failure?.reason || "Crew rejected the message.");
      const status = messages?.[0]?.status ?? null;
      const detail = crewSized.truncated
        ? (status === "queued" ? "queued:truncated" : "truncated")
        : status;
      return delivered("crew", detail);
    }
    if (!d.threadId) return { status: "none", channel: null, detail: "Saved locally. No thread was attached." };
    if (sketch) {
      const textWithRef = lines(body, `Sketch attached: ${sketch.url}`);
      try {
        const result = await bb.sdk.threads.send({
          threadId: d.threadId, mode: "queue-if-active",
          input: [
            { type: "text", text: textWithRef, mentions: [] },
            { type: "localImage", path: sketch.filePath },
          ],
        });
        return delivered("thread", result?.delivery ?? null);
      } catch {
        const fallbackBody = lines(body, `Sketch attachment failed. Open the image here: ${sketch.url}`);
        const result = await bb.sdk.threads.send({
          threadId: d.threadId, mode: "queue-if-active",
          input: [{ type: "text", text: fallbackBody, mentions: [] }],
        });
        return delivered("thread", result?.delivery ?? null);
      }
    }
    const result = await bb.sdk.threads.send({
      threadId: d.threadId, mode: "queue-if-active",
      input: [{ type: "text", text: body, mentions: [] }],
    });
    return delivered("thread", result?.delivery ?? null);
  }

  async function answerInteraction(
    d: DecisionDetail,
    option: DecisionOption,
    copyEdits: CopyEditDiff[] = [],
    sketch?: SavedSketch | null,
  ): Promise<DeliveryReceipt> {
    const route = store.interactionRoute(d.id);
    if (!d.threadId || !d.sourceRef || !route) throw new Error("The source interaction is missing.");
    const target = { threadId: d.threadId, interactionId: d.sourceRef };
    let result;
    let truncated = false;
    if (route.kind === "approval") {
      const decision = z.enum(["allow_once", "allow_for_session", "deny"]).parse(option.id);
      // This profile came from the immutable BB interaction displayed on the
      // card. No RPC or tool parameter can add a path or widen the scope.
      const resolution = decision === "deny" ? { decision } : {
        decision, grantedPermissions: route.permissions ?? (decision === "allow_for_session" ? route.sessionGrant ?? null : null),
      };
      result = await bb.sdk.threads.interactions.resolve({ ...target, resolution });
    } else {
      if (!route.questionId) throw new Error("The original question ID is missing.");
      const noteBody = route.allowFreeText === false ? ""
        : lines(d.humanNote?.trim(), formatCopyEdits(d, copyEdits), formatPins(d));
      const sized = route.allowFreeText === false
        ? { text: "", truncated: false }
        : boundedWithStatus(noteBody, d, 4096, sketch ? `Sketch: ${sketch.url}` : null);
      truncated = sized.truncated;
      const freeText = sized.text;
      const selected = route.freeTextOnly ? [] : [route.values?.[option.id] ?? option.id];
      const answers = { [route.questionId]: { selected, ...(freeText ? { freeText } : {}) } };
      if (route.kind === "user_question") {
        result = await bb.sdk.threads.interactions.resolve({ ...target, resolution: { kind: "user_answer", answers } });
      } else {
        result = await bb.sdk.threads.interactions.respond({ ...target, value: { answers } });
      }
    }
    if (result?.status === "interrupted" || result?.status === "pending")
      throw new Error(result.statusReason || "BB did not accept the answer.");
    const pendingProvider = result?.status === "resolving";
    let queued = false;
    if (route.kind === "approval" || route.allowFreeText === false) {
      const clean = d.memberAddress ? redactLocalPaths : undefined;
      const annotation = lines(
        clean ? clean(d.humanNote?.trim() ?? "") : d.humanNote?.trim(),
        formatCopyEdits(d, copyEdits, clean),
        formatPins(d, openPins(d), clean),
      );
      if (annotation || sketch) {
        try {
          const followUp = await message(d, lines(`[COMMENTS #${d.shortNum}] ${clean ? clean(d.subject) : d.subject}`, annotation), undefined, sketch);
          if (followUp.detail === "truncated" || followUp.detail === "queued:truncated") truncated = true;
          if (followUp.detail === "queued" || followUp.detail === "queued:truncated") queued = true;
        } catch {
          const subject = route.kind === "approval"
            ? (option.id === "deny" ? "Denial" : "Approval")
            : "Answer";
          const state = pendingProvider ? "pending" : "recorded";
          return { status: "failed", channel: "interaction", detail: `${subject} ${state}. Feedback delivery failed.` };
        }
      }
    }
    const detail = truncated ? (queued ? "queued:truncated" : "truncated") : (queued ? "queued" : null);
    return pendingProvider ? awaitingProvider() : delivered("interaction", detail);
  }

  async function blocking(d: DecisionDetail, option: DecisionOption) {
    if (!d.threadId) return false;
    const threadId = d.threadId;
    let interactionId = d.sourceRef;
    if (!interactionId) {
      // A click can beat the async interaction.pending event.
      const current = await bb.sdk.threads.interactions.list({ threadId });
      interactionId = current.find(i => i.status === "pending" && blockingDecisionId(bb, i) === d.id)?.id ?? null;
    }
    if (!interactionId) return false;
    const target = { threadId, interactionId };
    const pins = openPins(d);
    const value = {
      optionId: option.id, ...(d.humanNote ? { note: d.humanNote } : {}),
      ...(pins.length ? { commentPins: pins } : {}),
      ...(d.copyEdits.length ? { copyEdits: d.copyEdits } : {}),
      ...(d.sketchUrl ? { sketchUrl: d.sketchUrl } : {}),
    };
    try {
      const result = await bb.sdk.threads.interactions.respond({
        ...target, value: Buffer.byteLength(JSON.stringify(value)) <= 64 * 1024 ? value : { optionId: option.id },
      });
      return result?.status !== "interrupted";
    } catch (error) {
      // Do not duplicate an answer on an ambiguous network failure.
      if (error instanceof Error && /expired|settled|already resolved|not pending|not found|interrupted|timed? out/i.test(error.message))
        return false;
      try {
        const current = await bb.sdk.threads.interactions.get(target);
        if (current.status === "interrupted") return false;
        if (current.status === "resolved") return true;
      } catch { /* Keep the original delivery error. */ }
      throw error;
    }
  }

  function withSketch(dataUri: string | undefined, run: (sketch: SavedSketch | null) => Promise<Result>): Promise<Result> {
    if (!dataUri) return run(null);
    return persistSketch(dataUri).then(run);
  }

  function decide(input: RpcInput<"decide">) {
    const copyEdits = normalizeCopyEdits(input.copyEdits);
    return withSketch(input.sketchDataUri, (sketch) => dispatch(input.id, {
      commit: () => {
        const d = store.require(input.id);
        if (d.sourceKind === "bb_interaction") {
          const route = store.interactionRoute(d.id);
          if (route?.otherAnswersRequired) refuse("Answer all required questions together in the thread.");
          if (route?.freeTextOnly && !input.note?.trim()) refuse("Write your answer in the note.");
        }
        return store.markDecided({ ...input, sketchArtifactId: sketch?.artifactId ?? null });
      },
      send: async d => {
        const option = findOption(d, input.optionId);
        if (d.sourceKind === "native_blocking" && await blocking(d, option)) return delivered("interaction");
        if (d.sourceKind === "bb_interaction") return answerInteraction(d, option, copyEdits, sketch);
        if (d.sourceKind === "crew_merge") {
          if (!d.sourceRef) throw new Error("The merge ID is missing.");
          const action = option.id === "approve" ? "approve" : "reject";
          const mergeNote = boundedWithStatus(
            redactLocalPaths(lines(
              input.note ? redactLocalPaths(input.note) : null,
              formatCopyEdits(d, copyEdits, redactLocalPaths),
              formatPins(d, openPins(d), redactLocalPaths),
            )),
            d,
            2000,
            sketch ? `Sketch: ${sketch.url}` : null,
          );
          const { merge } = await crewCall("mergeAction", {
            id: d.sourceRef, action,
            note: mergeNote.text,
          });
          if (merge !== undefined && merge?.state !== (action === "approve" ? "merged" : "rejected"))
            throw new Error(merge?.reason || "Crew did not complete the merge action.");
          return delivered("crew_merge", mergeNote.truncated ? "truncated" : null);
        }
        const clean = d.memberAddress ? redactLocalPaths : undefined;
        const body = lines(
          `[DECISION #${d.shortNum}] ${clean ? clean(d.subject) : d.subject}`,
          `Selected ${choice(option)}`,
          input.customLabel ? (clean ? clean(input.customLabel) : input.customLabel) : null,
          input.note ? (clean ? clean(input.note) : input.note) : null,
          formatCopyEdits(d, copyEdits, clean),
          formatPins(d, openPins(d), clean),
        );
        const replyTo = d.sourceKind === "crew_question" && d.sourceRef && !d.sourceRef.startsWith("activity:")
          ? d.sourceRef : undefined;
        return message(d, body, replyTo, sketch);
      },
      toast: (d, receipt) => receipt.detail === "queued:truncated"
        ? `✓ Queued abbreviated feedback for ${d.agentName} (full details saved)`
        : receipt.detail === "truncated"
          ? `✓ Sent abbreviated feedback to ${d.agentName} (full details saved)`
          : receipt.detail === "queued"
            ? `✓ Queued for ${d.agentName}`
            : `✓ Sent to ${d.agentName}`,
    }));
  }

  function deliverReversal(d: DecisionDetail) {
    const oldId = d.agentChosenOptionId ?? d.selectedOptionId;
    const previous = oldId ? choice(findOption(d, oldId)) : d.agentCustomChoiceLabel ?? "No choice recorded";
    const target = choice(findOption(d, d.reversedToOptionId!));
    const clean = d.memberAddress ? redactLocalPaths : undefined;
    return message(d, lines(
      `[DECISION REVERSED #${d.shortNum}] ${clean ? clean(d.subject) : d.subject}`,
      `Previous choice: ${previous}`,
      `Switch to ${target} immediately.`,
      d.reversalMessage ? (clean ? clean(d.reversalMessage) : d.reversalMessage) : null,
      formatPins(d, openPins(d), clean),
    ));
  }

  function deliverExpiryNotice(id: string, now: number) {
    return dispatch(id, {
      commit: () => store.markExpired(id, now, true),
      send: d => message(d, expiryInstructions(d)), toast: d => `Expired #${d.shortNum}`,
    });
  }

  function normalizeCopy(value: string) {
    return value.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
  }

  function stripEndPunct(value: string) {
    return value.replace(/[.?!]+$/, "").trimEnd();
  }

  function sameOrAbbreviation(subject: string, header: string) {
    const a = normalizeCopy(subject);
    const b = normalizeCopy(header);
    if (!a || !b) return false;
    if (a === b || stripEndPunct(a) === stripEndPunct(b)) return true;
    const truncated = a.endsWith("...");
    const stem = truncated ? a.slice(0, -3).trimEnd() : a;
    return stem.length >= 20 && (truncated || a.length >= 100) && b.startsWith(stem);
  }

  async function push(d: DecisionDetail) {
    if (d.urgency !== "urgent") return;
    try {
      const duplicate = sameOrAbbreviation(d.subject, d.header);
      const title = duplicate && normalizeCopy(d.header).length > normalizeCopy(d.subject).length ? d.header : d.subject;
      const body = duplicate ? d.agentName : d.header;
      await bb.sdk.plugins.callRpc({
        pluginId: "push-notifications", method: "notifications.send",
        input: { title, ...(stripEndPunct(normalizeCopy(body)) === stripEndPunct(normalizeCopy(title)) ? {} : { body }), threadId: d.threadId },
        outputSchema: z.unknown(),
      });
    } catch { /* The decision is durable even without a notification provider. */ }
  }

  return {
    decide, deliverExpiryNotice, push,
    ask: (input: RpcInput<"ask">) => dispatch(input.id, {
      commit: () => store.markAsked(input),
      send: d => {
        const clean = d.memberAddress ? redactLocalPaths : undefined;
        return message(d, lines(
          `[QUESTION #${d.shortNum}] ${clean ? clean(d.subject) : d.subject}`,
          clean ? clean(input.question) : input.question,
          formatPins(d, openPins(d), clean),
        ));
      },
      toast: (d, receipt) => receipt.detail === "queued:truncated"
        ? `✓ Queued abbreviated question for ${d.agentName} (full details saved)`
        : receipt.detail === "truncated"
          ? `✓ Sent abbreviated question to ${d.agentName} (full details saved)`
          : receipt.detail === "queued"
            ? `✓ Question queued for ${d.agentName}`
            : `✓ Question sent to ${d.agentName}`,
    }),
    reject: (input: RpcInput<"reject">) => {
      const copyEdits = normalizeCopyEdits(input.copyEdits);
      return withSketch(input.sketchDataUri, (sketch) => dispatch(input.id, {
        commit: () => store.markRejected({ ...input, sketchArtifactId: sketch?.artifactId ?? null }),
        send: d => {
          const clean = d.memberAddress ? redactLocalPaths : undefined;
          const reason = input.reason?.trim() || null;
          return message(d, lines(
            `[REDIRECT #${d.shortNum}] ${clean ? clean(d.subject) : d.subject}`,
            input.close ? "Declined. Stop here." : "Send fresh visual options.",
            formatRedirectDirection(input.direction),
            formatCritiqueTags(input.tags),
            reason ? (clean ? clean(reason) : reason) : null,
            formatCopyEdits(d, copyEdits, clean),
            formatPins(d, openPins(d), clean),
          ), undefined, sketch);
        },
        toast: (d, receipt) => receipt.detail === "queued:truncated"
          ? `✓ Queued abbreviated redirect for ${d.agentName} (full details saved)`
          : receipt.detail === "truncated"
            ? `✓ Sent abbreviated redirect to ${d.agentName} (full details saved)`
            : receipt.detail === "queued"
              ? `✓ Redirect queued for ${d.agentName}`
              : `✓ Redirect sent to ${d.agentName}`,
      }));
    },
    sendComments: (input: RpcInput<"sendComments">) => {
      const copyEdits = normalizeCopyEdits(input.copyEdits);
      return withSketch(input.sketchDataUri, (sketch) => dispatch(input.decisionId, {
        commit: () => store.markCommentsSent({ ...input, sketchArtifactId: sketch?.artifactId ?? null }),
        send: d => {
          const clean = d.memberAddress ? redactLocalPaths : undefined;
          return message(d, lines(
            `[COMMENTS #${d.shortNum}] ${clean ? clean(d.subject) : d.subject}`,
            input.note ? (clean ? clean(input.note) : input.note) : null,
            formatCopyEdits(d, copyEdits, clean),
            formatPins(d, openPins(d), clean),
          ), undefined, sketch);
        },
        toast: (d, receipt) => {
          if (receipt.detail === "queued:truncated") {
            return `✓ Queued abbreviated feedback for ${d.agentName} (full details saved)`;
          }
          if (receipt.detail === "truncated") {
            return `✓ Sent abbreviated feedback to ${d.agentName} (full details saved)`;
          }
          const queued = receipt.detail === "queued";
          const verb = queued ? "Queued" : "Sent";
          const prep = queued ? "for" : "to";
          const count = openPins(d).length;
          if (count > 0) return `✓ ${verb} ${count} comment${count === 1 ? "" : "s"} ${prep} ${d.agentName}`;
          if (copyEdits.length > 0 && sketch) return `✓ ${verb} edits and sketch ${prep} ${d.agentName}`;
          if (copyEdits.length > 0) return `✓ ${verb} ${copyEdits.length} copy edit${copyEdits.length === 1 ? "" : "s"} ${prep} ${d.agentName}`;
          return `✓ ${verb} sketch ${prep} ${d.agentName}`;
        },
      }));
    },
    reverse: (input: RpcInput<"reverse">) => dispatch(input.id, {
      commit: () => store.markReversed(input), send: deliverReversal,
      toast: (d, receipt) => receipt.detail === "queued:truncated"
        ? `✓ Queued abbreviated reversal for ${d.agentName} (full details saved)`
        : receipt.detail === "truncated"
          ? `✓ Sent abbreviated reversal to ${d.agentName} (full details saved)`
          : receipt.detail === "queued"
            ? `✓ Reversal queued for ${d.agentName}`
            : `✓ Reversal sent to ${d.agentName}`,
    }),
    messageExpired: (input: RpcInput<"messageExpired">) => dispatch(input.id, {
      commit: () => store.recordExpiredMessage(input),
      send: d => {
        const clean = d.memberAddress ? redactLocalPaths : undefined;
        return message(d, lines(
          `[FOLLOW-UP #${d.shortNum}] ${clean ? clean(d.subject) : d.subject}`,
          clean ? clean(input.message) : input.message,
          formatPins(d, openPins(d), clean),
        ));
      },
      toast: (d, receipt) => receipt.detail === "queued:truncated"
        ? `✓ Queued abbreviated message for ${d.agentName} (full details saved)`
        : receipt.detail === "truncated"
          ? `✓ Sent abbreviated message to ${d.agentName} (full details saved)`
          : receipt.detail === "queued"
            ? `✓ Message queued for ${d.agentName}`
            : `✓ Message sent to ${d.agentName}`,
    }),
  };
}
