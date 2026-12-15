import * as Dialog from "@radix-ui/react-dialog";
import { useState } from "react";
import { experimental_ProviderIcon as ProviderIcon, experimental_useRpcQuery, useBbNavigate } from "@get-bb/plugin-sdk/app";
import { rpcContract, type FunctionHealth, type DecisionSummary } from "../../lib/contract";
import { usePortalScopeProps } from "../../lib/portal-scope";
import { botIconName, Icon } from "../ui/icon";
import { Evidence, percentage, statusLabel } from "./signals";

type DrillDown = {
  projectId: string;
  group: FunctionHealth;
  onDecision: (id: string, projectId: string) => void;
};

function belongsTo(item: DecisionSummary, group: FunctionHealth) {
  if (group.reasons.some(reason => reason.decisionId === item.id)) return true;
  if (group.seats.some(seat =>
    (seat.threadId && seat.threadId === item.threadId) || seat.address === item.memberAddress
  )) return true;
  const name = item.functionName?.trim().toLowerCase();
  return !!name && (group.name.toLowerCase() === name || group.key.toLowerCase() === name);
}

// Fetch only when a function is open. The list RPC has a project filter, no
// function filter; keep older project pages reachable even on sparse matches.
function RelatedDecisions({ projectId, group, onDecision, expired }: DrillDown & { expired: boolean }) {
  const [offset, setOffset] = useState(0);
  const limit = 200;
  const { data, error, refetch } = experimental_useRpcQuery({
    contract: rpcContract,
    method: "listDecisions",
    input: { projectId, tab: expired ? "expired_decided" : "needs_you", expiredOnly: expired, limit, offset },
  });
  const items = data?.items.filter(item => item.projectId === projectId && belongsTo(item, group));
  if (!error && !items?.length && !offset && data && data.total <= limit) return null;
  return (
    <section>
      <h3>{expired ? "Expired" : "Needs you"}</h3>
      {error && <button type="button" onClick={() => void refetch()}>Retry loading decisions</button>}
      {!data && !error && <span role="status">Loading decisions…</span>}
      {items?.map(item => (
        <button type="button" key={item.id} onClick={() => onDecision(item.id, projectId)}>
          <span>{item.subject}</span>
          <Icon name="ChevronRight" aria-hidden />
        </button>
      ))}
      {data && !items?.length && <span>No matching decisions on this page.</span>}
      {offset > 0 && <button type="button" onClick={() => setOffset(offset - limit)}>Previous page</button>}
      {data && data.total > offset + limit &&
        <button type="button" onClick={() => setOffset(offset + limit)}>Next page</button>}
    </section>
  );
}

export function FunctionDrawer({ group, projectId, onDecision, onClose, trigger }: DrillDown & {
  onClose: () => void;
  trigger: HTMLElement;
}) {
  const scope = usePortalScopeProps();
  const navigate = useBbNavigate();
  const openThread = (id: string) => {
    onClose();
    navigate.toThread(id, { split: true });
  };
  const openDecision = (id: string) => {
    onClose();
    onDecision(id, projectId);
  };

  return (
    <Dialog.Root open onOpenChange={open => { if (!open) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Overlay {...scope} data-al-root="" className="al-company-veil" />
        <Dialog.Content {...scope} data-al-root="" className="al-company-drawer"
          onEscapeKeyDown={event => { event.preventDefault(); onClose(); }}
          onCloseAutoFocus={event => { event.preventDefault(); trigger.focus({ preventScroll: true }); }}>
          <header>
            <Dialog.Title>{group.name}</Dialog.Title>
            <Dialog.Close aria-label="Close function details"><Icon name="X" aria-hidden /></Dialog.Close>
          </header>
          <Dialog.Description>
            {percentage(group.score)} {group.score === null ? "Inactive" : statusLabel[group.status]}
          </Dialog.Description>

          {group.reasons.length > 0 && (
            <section>
              <h3>What changed the score</h3>
              {group.reasons.map(({ summary, deduction, decisionId, threadId, seatAddress, code }, index) => {
                const thread = threadId ?? group.seats.find(seat => seat.address === seatAddress)?.threadId;
                const key = `${code}:${index}`;
                const content = <><span>{summary}</span>{deduction < 0 && <strong>{deduction}</strong>}</>;
                const activate = decisionId ? () => openDecision(decisionId)
                  : thread ? () => openThread(thread) : null;
                return activate
                  ? <button key={key} type="button" onClick={activate}>{content}<Icon name="ArrowUpRight" aria-hidden /></button>
                  : <div key={key}>{content}</div>;
              })}
            </section>
          )}
          {group.openDecisionsCount > 0 &&
            <RelatedDecisions group={group} projectId={projectId} onDecision={openDecision} expired={false} />}
          {group.expiredDecisionsCount > 0 &&
            <RelatedDecisions group={group} projectId={projectId} onDecision={openDecision} expired />}
          {group.seats.length > 0 && (
            <section>
              <h3>Agents</h3>
              {group.seats.map(({ address, providerId, role, activity, threadId, needsYou }) => {
                const content = (
                  <>
                    <span className="al-company-provider" aria-hidden>
                      {providerId
                        ? <ProviderIcon providerKind="agent" provider={{ id: providerId }} fallback={botIconName} />
                        : <Icon name="Code" />}
                    </span>
                    <span>
                      {address}
                      <small>{[role, activity, ...needsYou.map(item => item.replaceAll("-", " "))].filter(Boolean).join(", ")}</small>
                    </span>
                  </>
                );
                return threadId
                  ? <button type="button" className="al-company-agent" key={address} onClick={() => openThread(threadId)}>
                      {content}<Icon name="ArrowUpRight" aria-hidden />
                    </button>
                  : <div className="al-company-agent" key={address}>{content}</div>;
              })}
            </section>
          )}
          <Evidence metrics={group.customMetrics} />
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
