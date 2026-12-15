import { useEffect, useRef, useState } from "react";
import { useRealtime } from "@get-bb/plugin-sdk/app";
import type { DecisionSummary } from "../../lib/contract";
import { useOneClick, useRoutes, useScope, setScope } from "../shared/navigation";
import { PAGE_SIZE, useDetail, useList, usePreviews } from "../shared/decisions";
import { Clear, OneClickToggle, ReadState, Tool, useKeys } from "../shared/controls";
import { Icon } from "../ui/icon";
import { prewarm } from "../visual/artifact";
import { DecisionCard } from "./card";
import { flushPendingPick, undoPendingPick, usePendingPick, type PendingOwner, type PendingPickSnapshot } from "./undo-queue";
import "./queue.css";

const empty: DecisionSummary[] = [];
export function useArrival() {
  const [cue, setCue] = useState(0);
  useRealtime("decisions-changed", () => setCue(n => n + 1));
  return cue;
}

export function UndoBar({ pending, onUndo }: { pending: PendingPickSnapshot; onUndo: () => void }) {
  return <div className="al-undo-bar" role="status" data-testid="undo-bar">
    <span><span className="al-check">✓</span> {pending.label.slice(2)}</span>
    <button type="button" className="al-outline al-undo-btn" onClick={onUndo}>
      <Icon name="Undo2" className="al-icon" /> Undo
    </button>
  </div>;
}

type QueueProps = {
  items: DecisionSummary[];
  total?: number;
  id: string;
  activate: (id: string) => void;
  close: () => void;
  dock?: boolean;
  popup?: boolean;
  oneClick?: boolean;
  onJump?: () => void;
  page?: (delta: number) => boolean;
};

export function ActiveCard({ items, total, id, activate, close, dock = false, popup = false, oneClick = false, onJump, page }: QueueProps) {
  const routes = useRoutes();
  const query = useDetail(id);
  const index = items.findIndex(item => item.id === id);
  const position = useRef(0);
  if (index >= 0) position.current = index;
  const following = items.length > 1 ? items[(index + 1) % items.length] : undefined;
  const cached = usePreviews([id, ...(following ? [following.id] : [])]);
  const d = query.decision === undefined ? cached?.[id] : query.decision;
  const owner: PendingOwner = popup || dock ? "popup" : "loop";
  useEffect(() => {
    const next = following && cached?.[following.id];
    if (next) prewarm(next);
  }, [following, cached]);

  function step(delta: number) {
    if (!items.length) return;
    void flushPendingPick({ owner, advance: false });
    const next = index + delta;
    if ((next >= items.length || next < 0) && page?.(delta)) return;
    activate(items[(next + items.length) % items.length].id);
  }
  function advance() {
    const remaining = items.filter(item => item.id !== id);
    const next = remaining[position.current] ?? remaining[0];
    if (next) activate(next.id);
    else if (!page?.(-1)) activate("");
  }
  useKeys(!d, key => {
    if (key === "escape") { close(); return true; }
    return false;
  }, { popup });
  if (!d) return <div className="al-queue-loading">
    <ReadState error={query.error} retry={query.refetch} missing={query.decision === null ? "Decision unavailable" : undefined} />
    <Tool name="X" label="Close card" onClick={close} />
  </div>;
  const surface = popup ? "popup" : dock ? "dock" : "loop";
  const hasNext = items.some(item => item.id !== id) || (total ?? items.length) > 1;
  return <DecisionCard key={d.id} decision={d} surface={surface} oneClick={oneClick} hasNext={hasNext}
    onClose={close} onStep={step} onAdvance={advance} onJump={onJump}
    onSwitch={() => {
      void flushPendingPick({ owner, advance: false });
      if (popup) {
        close();
        routes.loop(id);
      } else if (dock) {
        routes.loop(id);
      } else {
        routes.inbox(id);
      }
    }} />;
}

export function Loop() {
  const { projectId, loopFrom } = useScope();
  const [oneClick, setOneClick] = useOneClick();
  const [id, activate] = useState(loopFrom);
  const [offset, setOffset] = useState(0);
  const routes = useRoutes();
  const cue = useArrival();
  const pending = usePendingPick();
  const ownPending = pending && pending.owner === "loop" ? pending : null;
  const query = useList({ projectId, offset });
  const rawItems = query.data?.items ?? empty;
  const rawTotal = query.data?.total ?? 0;
  const hiddenPending = ownPending?.advanced && rawItems.some(row => row.id === ownPending.id) ? ownPending.id : null;
  const items = hiddenPending ? rawItems.filter(row => row.id !== hiddenPending) : rawItems;
  const total = hiddenPending ? Math.max(0, rawTotal - 1) : rawTotal;
  const active = id || items[0]?.id;
  const index = items.findIndex(row => row.id === active);
  useEffect(() => {
    if (loopFrom) setScope({ loopFrom: "" });
  }, []);
  useEffect(() => () => { void flushPendingPick({ owner: "loop", advance: false }); }, []);
  // Keep the chosen card mounted throughout its optimistic receipt even when
  // it vanishes from the live queue in the same render.
  useEffect(() => { if (!id && active) activate(active); }, [active, id]);

  function openInbox(target = "") {
    void flushPendingPick({ owner: "loop", advance: false });
    routes.inbox(target);
  }
  function page(delta: number) {
    const next = offset + delta * PAGE_SIZE;
    if (next < 0 || next >= rawTotal && next !== 0) return false;
    void flushPendingPick({ owner: "loop", advance: false });
    setOffset(next);
    activate("");
    return true;
  }
  function move(delta: number) {
    const next = index + delta;
    if ((next >= items.length || next < 0) && page(delta)) return;
    if (items.length) {
      void flushPendingPick({ owner: "loop", advance: false });
      activate(items[(next + items.length) % items.length].id);
    }
  }
  function handleUndo() {
    if (!ownPending) return;
    const restored = undoPendingPick(ownPending.id);
    if (restored) activate(restored.id);
  }
  useKeys(!active, key => {
    if (key !== "l" && key !== "escape") return false;
    openInbox();
    return true;
  });
  return <section className="al-loop" aria-label="Rapid triage">
    <div className="al-loop-bar">
      <OneClickToggle enabled={oneClick} onChange={setOneClick} />
    </div>
    {active ? <ActiveCard id={active} items={items} total={total} activate={activate} page={page}
      oneClick={oneClick} close={() => openInbox(active)} /> :
      query.data ? <div className="al-loop-empty">
        <Clear />
        <button type="button" className="al-outline" onClick={() => openInbox()}>
          <Icon name="Inbox" className="al-icon" /> Open Inbox
        </button>
      </div> : <ReadState error={query.error} retry={query.refetch} />}
    {ownPending?.advanced && <UndoBar pending={ownPending} onUndo={handleUndo} />}
    {total > 1 && <div className="al-queue-controls">
      <Tool name="ChevronLeft" label="Previous card" onClick={() => move(-1)} />
      <span key={cue}>{index < 0 ? `${total} waiting` : `${offset + index + 1} of ${total}`}</span>
      <Tool name="ChevronRight" label="Next card" onClick={() => move(1)} />
    </div>}
  </section>;
}
