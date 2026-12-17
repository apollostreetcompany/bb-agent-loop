import { useEffect, useRef, useState } from "react";
import type { JsonValue, PluginPendingInteractionProps } from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import type {
  CopyEditDiff, CritiqueTag, DecisionDetail, DecisionOption, DeliveryReceipt, RedirectDirection,
} from "../../lib/contract";
import { pinInputs, requestKey, useDecisionActions } from "../shared/decisions";
import { useRoutes } from "../shared/navigation";
import {
  ADVANCE_DELAY_MS, flushPendingPick, schedulePendingPick, undoPendingPick,
  updatePendingCallbacks, usePendingPick, type PendingOwner,
} from "./undo-queue";

export type Intent = "decide" | "ask" | "reject" | "reverse" | "message" | "comments";
export type Receipt = { label: string; height: number; undoable?: boolean };
export type SubmitOptions = {
  undoable?: boolean;
  owner?: PendingOwner;
  hasNext?: boolean;
  onUndo?: () => void;
  onFail?: () => void;
  direction?: RedirectDirection;
  tags?: CritiqueTag[];
  copyEdits?: CopyEditDiff[];
  sketchDataUri?: string | null;
};

const PARTIAL_DELIVERY_FAILURES = new Set([
  "Approval recorded. Feedback delivery failed.",
  "Approval pending. Feedback delivery failed.",
  "Denial recorded. Feedback delivery failed.",
  "Denial pending. Feedback delivery failed.",
  "Answer recorded. Feedback delivery failed.",
  "Answer pending. Feedback delivery failed.",
]);

function receiptLabelFor(
  d: DecisionDetail,
  intent: Intent,
  result: { delivery: DeliveryReceipt; toastMessage?: string },
): string {
  const { delivery } = result;
  if (delivery.status === "none") return "✓ Saved locally";
  if (delivery.status === "pending") return `✓ Sending to ${d.agentName}`;
  if (delivery.status === "delivered" && delivery.detail === "queued:truncated") {
    return `✓ Queued abbreviated feedback for ${d.agentName} (full details saved)`;
  }
  if (delivery.status === "delivered" && delivery.detail === "truncated") {
    return `✓ Sent abbreviated feedback to ${d.agentName} (full details saved)`;
  }
  if (delivery.status === "delivered" && delivery.detail === "queued") {
    return intent === "reverse" ? `✓ Reversal queued for ${d.agentName}` : `✓ Queued for ${d.agentName}`;
  }
  return intent === "reverse" ? `✓ Reversal sent to ${d.agentName}` : `✓ Sent to ${d.agentName}`;
}

export function useDispatch(d: DecisionDetail, onDispatch: () => void, onAdvance?: () => void,
    pending?: PluginPendingInteractionProps) {
  const actions = useDecisionActions(d);
  const routes = useRoutes();
  const queued = usePendingPick();
  const [localReceipt, setLocalReceipt] = useState<Receipt | null>(null);
  const [failure, setFailure] = useState("");
  const card = useRef<HTMLDivElement>(null);
  const latch = useRef(false);
  const mounted = useRef(true);
  const next = useRef(onAdvance);
  next.current = onAdvance;
  const undoHandler = useRef<(() => void) | undefined>(undefined);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const ownQueued = queued && queued.id === d.id && !queued.advanced ? queued : null;
  const receipt: Receipt | null = ownQueued
    ? { label: ownQueued.label, height: ownQueued.height, undoable: true }
    : localReceipt;

  useEffect(() => {
    if (!ownQueued) return;
    updatePendingCallbacks(d.id, {
      onUndo: () => { if (mounted.current) undoHandler.current?.(); },
      onAdvance: () => { next.current?.(); },
    });
  }, [ownQueued?.id, d.id]);

  function advance() {
    if (ownQueued) {
      void flushPendingPick({ owner: ownQueued.owner, advance: false });
      next.current?.();
      return;
    }
    setLocalReceipt(null);
    next.current?.();
  }

  function undo() {
    if (!ownQueued) return;
    undoPendingPick(d.id);
  }

  const hasLocalReceipt = !!localReceipt;
  useEffect(() => {
    if (!hasLocalReceipt) return;
    const timeout = window.setTimeout(advance, ADVANCE_DELAY_MS);
    return () => window.clearTimeout(timeout);
  }, [hasLocalReceipt]);

  const savingPins = actions.add.isPending || actions.update.isPending;
  const writing = actions.ask.isPending || actions.decide.isPending || actions.reject.isPending ||
    actions.message.isPending || actions.reverse.isPending || actions.send.isPending;

  async function submit(intent: Intent, option: DecisionOption | undefined, value: string, options: SubmitOptions = {}) {
    if (latch.current || savingPins || receipt) return false;
    if ((!option && (intent === "decide" || intent === "reverse")) ||
      (!value.trim() && (intent === "ask" || intent === "message"))) return false;
    setFailure("");
    const localOnly = !d.threadId && !d.memberAddress && !(intent === "decide" && d.sourceKind === "crew_merge");
    const label = localOnly
      ? (options.undoable && intent === "decide" && option && !pending ? `✓ Saving ${option.key}` : "✓ Saving locally")
      : options.undoable && intent === "decide" && option && !pending
        ? `✓ Sending ${option.key} to ${d.agentName}`
        : intent === "reverse" ? `✓ Sending reversal to ${d.agentName}`
        : `✓ Sending to ${d.agentName}`;
    const fallbackConfirmed = localOnly
      ? "✓ Saved locally"
      : intent === "reverse" ? `✓ Reversal sent to ${d.agentName}`
      : `✓ Sent to ${d.agentName}`;
    const key = requestKey();
    const text = value.trim();
    const commentPins = pinInputs(d.commentPins);
    const pins = commentPins.length ? { commentPins } : {};
    const copyEditsPayload = options.copyEdits?.length ? { copyEdits: options.copyEdits } : {};
    const sketchPayload = options.sketchDataUri ? { sketchDataUri: options.sketchDataUri } : {};
    const redirectPayload = {
      ...(options.direction ? { direction: options.direction } : {}),
      ...(options.tags?.length ? { tags: options.tags } : {}),
    };
    const shared = { id: d.id, clientMutationId: key, ...pins };
    const open = () => routes.inbox(d.id);
    const height = card.current?.offsetHeight ?? 0;
    const decideMutate = actions.decide.mutate;

    async function transmit(): Promise<{ delivery: DeliveryReceipt; toastMessage?: string } | void> {
      switch (intent) {
        case "ask": return actions.ask.mutate({ ...shared, question: text });
        case "reject": return actions.reject.mutate({
          ...shared, reason: text, ...redirectPayload, ...copyEditsPayload, ...sketchPayload, close: false,
        });
        case "message": return actions.message.mutate({ ...shared, message: text });
        case "reverse": return actions.reverse.mutate({ ...shared, reversedToOptionId: option!.id, message: text });
        case "comments": return actions.send.mutate({
          decisionId: d.id, note: text, ...copyEditsPayload, ...sketchPayload,
        });
        case "decide": {
          const pick: Record<string, JsonValue> = { optionId: option!.id, ...(text && { note: text }) };
          if (pending) {
            const form: Record<string, JsonValue> = { ...pick };
            if (commentPins.length) form.commentPins = commentPins as unknown as JsonValue;
            if (options.copyEdits?.length) form.copyEdits = options.copyEdits as unknown as JsonValue;
            if (options.sketchDataUri) form.sketchDataUri = options.sketchDataUri;
            if (new TextEncoder().encode(JSON.stringify(form)).length <= 65_536) {
              return pending.submit(form);
            }
            // Pins already live in the decision store, so a pin-only overflow can safely submit pick.
            if (!options.copyEdits?.length && !options.sketchDataUri) {
              return pending.submit(pick);
            }
            // Large copy edits or sketches exceed BB's 64 KiB form cap: commit via the decide RPC so
            // the store persists the full attachments and resolves the blocking interaction server-side.
            return decideMutate({ ...shared, optionId: option!.id, ...(text && { note: text }), ...copyEditsPayload, ...sketchPayload });
          }
          return decideMutate({ ...shared, optionId: option!.id, ...(text && { note: text }), ...copyEditsPayload, ...sketchPayload });
        }
      }
    }

    let dispatched = false;
    async function execute(isDelayed: boolean): Promise<boolean> {
      if (dispatched) return true;
      dispatched = true;
      try {
        const result = await transmit();
        if (result?.delivery.status === "failed") {
          const detail = result.delivery.detail?.trim() ?? "";
          const message = PARTIAL_DELIVERY_FAILURES.has(detail)
            ? detail
            : `Saved, but delivery to ${d.agentName} failed.`;
          if (mounted.current) {
            setLocalReceipt(null);
            setFailure(message);
            if (isDelayed) options.onFail?.();
          }
          toast.error(message, { position: "top-center", action: { label: "Open", onClick: open } });
          return false;
        }
        const settled = result ? receiptLabelFor(d, intent, result) : fallbackConfirmed;
        if (settled !== label) {
          if (!isDelayed && mounted.current) {
            setLocalReceipt(prev => prev ? { ...prev, label: settled } : prev);
          } else if (isDelayed && result?.delivery.status === "delivered" &&
              (result.delivery.detail === "truncated" || result.delivery.detail === "queued:truncated")) {
            toast.success(settled, { position: "top-center" });
          }
        }
        return true;
      } catch {
        const message = `Couldn’t send to ${d.agentName}. Check the decision and try again.`;
        if (mounted.current) {
          setLocalReceipt(null);
          setFailure(message);
          if (isDelayed) options.onFail?.();
        }
        toast.error(message, { position: "top-center", action: { label: "Open", onClick: open } });
        return false;
      } finally {
        latch.current = false;
      }
    }

    if (options.undoable && intent === "decide" && option && !pending) {
      undoHandler.current = options.onUndo;
      onDispatch();
      schedulePendingPick({
        id: d.id,
        owner: options.owner ?? "loop",
        agentName: d.agentName,
        optionId: option.id,
        optionKey: option.key,
        optionLabel: option.label,
        note: value,
        label,
        height,
        execute: () => execute(true),
        onUndo: () => { if (mounted.current) undoHandler.current?.(); },
        onAdvance: () => { next.current?.(); },
      }, { hasNext: !!options.hasNext });
      return true;
    }

    void flushPendingPick({ advance: false });
    latch.current = true;
    // All submit paths own a visible card. Its receipt is the success notice.
    setLocalReceipt({ label, height });
    onDispatch();
    return execute(false);
  }

  return { card, actions, receipt, failure, busy: writing || savingPins, advance, undo, submit };
}
