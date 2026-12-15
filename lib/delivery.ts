import type { BbPluginApi, JsonValue } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { blockingDecisionId, isTimeout } from "./bridge-interactions";
import type { CommentPin, DecisionDetail, DecisionOption, DeliveryReceipt } from "./contract";
import { DecisionStore, findOption, refuse, type Mutation, type RpcInput } from "./store";

type Result = { decision: DecisionDetail; delivery: DeliveryReceipt; toastMessage: string };
type Send = (d: DecisionDetail) => Promise<DeliveryReceipt>;
type Action = { commit: () => Mutation; send: Send; toast: (d: DecisionDetail) => string };

const delivered = (channel: string, detail: string | null = null): DeliveryReceipt =>
  ({ status: "delivered", channel, detail });
const awaitingProvider = (): DeliveryReceipt =>
  ({ status: "pending", channel: "interaction", detail: "Waiting for the provider" });
const choice = (option: DecisionOption) => `Option ${option.key} (${option.label})`;
const lines = (...parts: (string | undefined | null)[]) => parts.filter(Boolean).join("\n");
const openPins = (d: DecisionDetail) => d.commentPins.filter(p => !p.resolved);

export function formatPins(d: DecisionDetail, pins = openPins(d)) {
  return pins.map((pin: CommentPin, index) => {
    const option = d.options.find(o => o.id === pin.optionId);
    const target = option ? ` [Option ${option.key}]` : "";
    return `Pin #${index + 1} (${pin.xPct}%, ${pin.yPct}%)${target}: ${JSON.stringify(pin.text)}`;
  }).join("\n");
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

export function createDelivery(bb: BbPluginApi, store: DecisionStore) {
  // Serialize only messages about the same decision. A slow recipient cannot
  // reorder a reversal ahead of the original answer, or stall another card.
  const pending = new Map<string, Promise<Result>>();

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
          detail: error instanceof Error ? error.message.slice(0, 500) : "Delivery failed." };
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
    const toastMessage = delivery.status === "delivered" ? toast(saved)
      : delivery.status === "none" ? `Saved #${saved.shortNum}`
      : delivery.status === "pending" ? `Sending #${saved.shortNum}`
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

  function bounded(body: string, d: DecisionDetail, limit: number) {
    if (body.length <= limit) return body;
    const more = `\nFull decision and pins: bb loop show ${d.shortNum} --json`;
    return body.slice(0, limit - more.length - 1) + "…" + more;
  }

  async function message(d: DecisionDetail, body: string, replyTo?: string): Promise<DeliveryReceipt> {
    if (d.memberAddress) {
      const { messages } = await crewCall("sendMessage", {
        projectId: d.projectId, to: d.memberAddress, body: bounded(body, d, 20_000),
        subject: (replyTo ? "Re: " + d.subject : d.subject).slice(0, 200),
        ...(replyTo ? { replyTo } : {}),
      });
      const failure = messages?.find(m => ["rejected", "failed", "stopped_loop"].includes(m.status));
      if (failure || messages?.length === 0) throw new Error(failure?.lastError || failure?.reason || "Crew rejected the message.");
      return delivered("crew", messages?.[0]?.status ?? null);
    }
    if (!d.threadId) return { status: "none", channel: null, detail: "Saved locally. No thread was attached." };
    const result = await bb.sdk.threads.send({
      threadId: d.threadId, mode: "queue-if-active",
      input: [{ type: "text", text: body, mentions: [] }],
    });
    return delivered("thread", result?.delivery ?? null);
  }

  async function answerInteraction(d: DecisionDetail, option: DecisionOption): Promise<DeliveryReceipt> {
    const route = store.interactionRoute(d.id);
    if (!d.threadId || !d.sourceRef || !route) throw new Error("The source interaction is missing.");
    const target = { threadId: d.threadId, interactionId: d.sourceRef };
    let result;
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
      const note = route.allowFreeText === false ? "" : lines(d.humanNote?.trim(), formatPins(d));
      const selected = route.freeTextOnly ? [] : [route.values?.[option.id] ?? option.id];
      const answers = { [route.questionId]: { selected, ...(note ? { freeText: bounded(note, d, 4096) } : {}) } };
      if (route.kind === "user_question") {
        result = await bb.sdk.threads.interactions.resolve({ ...target, resolution: { kind: "user_answer", answers } });
      } else {
        result = await bb.sdk.threads.interactions.respond({ ...target, value: { answers } });
      }
    }
    if (result?.status === "interrupted" || result?.status === "pending")
      throw new Error(result.statusReason || "BB did not accept the answer.");
    if (route.kind === "approval" || route.allowFreeText === false) {
      const annotation = lines(d.humanNote?.trim(), formatPins(d));
      if (annotation) await message(d, lines(`[COMMENTS #${d.shortNum}] ${d.subject}`, annotation));
    }
    return result?.status === "resolving" ? awaitingProvider() : delivered("interaction");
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

  function decide(input: RpcInput<"decide">) {
    return dispatch(input.id, {
      commit: () => {
        const d = store.require(input.id);
        if (d.sourceKind === "bb_interaction") {
          const route = store.interactionRoute(d.id);
          if (route?.otherAnswersRequired) refuse("Answer all required questions together in the thread.");
          if (route?.freeTextOnly && !input.note?.trim()) refuse("Write your answer in the note.");
        }
        return store.markDecided(input);
      },
      send: async d => {
        const option = findOption(d, input.optionId);
        if (d.sourceKind === "native_blocking" && await blocking(d, option)) return delivered("interaction");
        if (d.sourceKind === "bb_interaction") return answerInteraction(d, option);
        if (d.sourceKind === "crew_merge") {
          if (!d.sourceRef) throw new Error("The merge ID is missing.");
          const action = option.id === "approve" ? "approve" : "reject";
          const { merge } = await crewCall("mergeAction", {
            id: d.sourceRef, action, note: bounded(lines(input.note, formatPins(d)), d, 2000),
          });
          if (merge !== undefined && merge?.state !== (action === "approve" ? "merged" : "rejected"))
            throw new Error(merge?.reason || "Crew did not complete the merge action.");
          return delivered("crew_merge");
        }
        const body = lines(`[DECISION #${d.shortNum}] ${d.subject}`, `Selected ${choice(option)}`,
          input.customLabel, input.note, formatPins(d));
        const replyTo = d.sourceKind === "crew_question" && d.sourceRef && !d.sourceRef.startsWith("activity:")
          ? d.sourceRef : undefined;
        return message(d, body, replyTo);
      },
      toast: d => `✓ Sent to ${d.agentName} · back at work`,
    });
  }

  function deliverReversal(d: DecisionDetail) {
    const oldId = d.agentChosenOptionId ?? d.selectedOptionId;
    const previous = oldId ? choice(findOption(d, oldId)) : d.agentCustomChoiceLabel ?? "No choice recorded";
    const target = choice(findOption(d, d.reversedToOptionId!));
    return message(d, lines(
      `[DECISION REVERSED #${d.shortNum}] ${d.subject}`, `Previous choice: ${previous}`,
      `Switch to ${target} immediately.`, d.reversalMessage, formatPins(d),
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
      send: d => message(d, lines(`[QUESTION #${d.shortNum}] ${d.subject}`, input.question, formatPins(d))),
      toast: d => `✓ Question sent to ${d.agentName}`,
    }),
    reject: (input: RpcInput<"reject">) => dispatch(input.id, {
      commit: () => store.markRejected(input),
      send: d => message(d, lines(`[REDIRECT #${d.shortNum}] ${d.subject}`,
        input.close ? "Declined. Stop here." : "Send fresh visual options.", input.reason, formatPins(d))),
      toast: d => `✓ Redirect sent to ${d.agentName}`,
    }),
    sendComments: (input: RpcInput<"sendComments">) => dispatch(input.decisionId, {
      commit: () => store.markCommentsSent(input),
      send: d => message(d, lines(`[COMMENTS #${d.shortNum}] ${d.subject}`, input.note, formatPins(d))),
      toast: d => {
        const count = openPins(d).length;
        return `✓ Sent ${count} comment${count === 1 ? "" : "s"} to ${d.agentName}`;
      },
    }),
    reverse: (input: RpcInput<"reverse">) => dispatch(input.id, {
      commit: () => store.markReversed(input), send: deliverReversal,
      toast: d => `✓ Reversal sent to ${d.agentName} · switching to ${d.reversedToOptionKey}`,
    }),
    messageExpired: (input: RpcInput<"messageExpired">) => dispatch(input.id, {
      commit: () => store.recordExpiredMessage(input),
      send: d => message(d, lines(`[FOLLOW-UP #${d.shortNum}] ${d.subject}`, input.message, formatPins(d))),
      toast: d => `✓ Message sent to ${d.agentName}`,
    }),
  };
}
