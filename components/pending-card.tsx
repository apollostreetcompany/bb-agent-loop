import type { PluginPendingInteractionProps } from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import { DecisionCard } from "./loop/card";
import { ReadState } from "./shared/controls";
import { useDetail } from "./shared/decisions";

export function PendingDecisionCard(props: PluginPendingInteractionProps) {
  const { interaction, cancel } = props;
  const payload = interaction.payload;
  const value = payload && typeof payload === "object" && !Array.isArray(payload) ? payload.decisionId : null;
  const id = typeof value === "string" && value.length <= 64 ? value : "";
  const { decision, refetch, error } = useDetail(id);
  const close = () => void cancel().catch(() => toast.error("Couldn’t dismiss the question.", { position: "top-center" }));
  // The question payload may contain a compact preview to fit BB's form size
  // limit. Use the same full record as Inbox and never settle a different thread.
  return <div data-al-root="" data-question-form="" className="al-pending">
    {decision?.mode === "blocking" && decision.threadId === interaction.threadId && decision.id === id
      ? <DecisionCard key={id} decision={decision} surface="pending" pending={props} onClose={close} />
      : <>
        <ReadState error={error} retry={refetch} missing={decision !== undefined ? "Decision unavailable" : undefined} />
        <button type="button" className="al-action" onClick={close}>Dismiss</button>
      </>}
  </div>;
}
