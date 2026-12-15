import { useEffect, useRef, useState } from "react";
import type { PluginPendingInteractionProps } from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import type { DecisionDetail, DecisionOption, DeliveryReceipt } from "../../lib/contract";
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
};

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

  useEffect(() => {
    if (!localReceipt) return;
    const timeout = window.setTimeout(advance, ADVANCE_DELAY_MS);
    return () => window.clearTimeout(timeout);
  }, [localReceipt]);

  const savingPins = actions.add.isPending || actions.update.isPending;
  const writing = actions.ask.isPending || actions.decide.isPending || actions.reject.isPending ||
    actions.message.isPending || actions.reverse.isPending || actions.send.isPending;

  async function submit(intent: Intent, option: DecisionOption | undefined, value: string, options: SubmitOptions = {}) {
    if (latch.current || savingPins || receipt) return false;
    if ((!option && (intent === "decide" || intent === "reverse")) ||
      (!value.trim() && (intent === "ask" || intent === "message"))) return false;
    setFailure("");
    const label = options.undoable && intent === "decide" && option && !pending
      ? `✓ Sending ${option.key} to ${d.agentName}`
      : intent === "reverse" ? `✓ Reversal sent to ${d.agentName} · switching to ${option?.key}`
      : `✓ Sent to ${d.agentName} · back at work`;
    const key = requestKey();
    const text = value.trim();
    const commentPins = pinInputs(d.commentPins);
    const pins = commentPins.length ? { commentPins } : {};
    const shared = { id: d.id, clientMutationId: key, ...pins };
    const open = () => routes.inbox(d.id);
    const height = card.current?.offsetHeight ?? 0;
    const decideMutate = actions.decide.mutate;

    async function transmit(): Promise<{ delivery: DeliveryReceipt } | void> {
      switch (intent) {
        case "ask": return actions.ask.mutate({ ...shared, question: text });
        case "reject": return actions.reject.mutate({ ...shared, reason: text, close: false });
        case "message": return actions.message.mutate({ ...shared, message: text });
        case "reverse": return actions.reverse.mutate({ ...shared, reversedToOptionId: option!.id, message: text });
        case "comments": return actions.send.mutate({ decisionId: d.id, note: text });
        case "decide": {
          const pick = { optionId: option!.id, ...(text && { note: text }) };
          if (pending) {
            // Pins already live in the decision store. Respect BB's 64 KiB form limit.
            const form = { ...pick, ...pins };
            return pending.submit(new TextEncoder().encode(JSON.stringify(form)).length <= 65_536 ? form : pick);
          }
          return decideMutate({ ...shared, ...pick });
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
          const message = `Saved, but delivery to ${d.agentName} failed.`;
          if (mounted.current) {
            setLocalReceipt(null);
            setFailure(message);
            if (isDelayed) options.onFail?.();
          }
          toast.error(message, { position: "top-center", action: { label: "Open", onClick: open } });
          return false;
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
