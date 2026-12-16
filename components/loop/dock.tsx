import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { experimental_useSidebarThreads, useBbContext } from "@get-bb/plugin-sdk/app";
import type { DecisionDetail, DecisionSummary } from "../../lib/contract";
import { usePortalScopeProps } from "../../lib/portal-scope";
import { Agent, Clear, OneClickToggle, ReadState, Tool, decisionCopy, useClock, useKeys } from "../shared/controls";
import { PAGE_SIZE, useCounts, useList, usePreviews } from "../shared/decisions";
import { setProject, useOneClick, useRoutes } from "../shared/navigation";
import { Icon } from "../ui/icon";
import { Artifact, imageSource, keyFor } from "../visual/artifact";
import { ActiveCard, UndoBar, useArrival } from "./queue";
import { flushPendingPick, undoPendingPick, usePendingPick } from "./undo-queue";
import { keepsOwnArtifact, visibleArtifact } from "./options";

const empty: DecisionSummary[] = [];

function Miniature({ d, detail }: { d: DecisionSummary; detail?: DecisionDetail | null }) {
  const { title, prompt } = decisionCopy(d.subject, d.header);
  const options = d.optionPreviews.slice(0, d.variant === "ship" ? 1 : d.variant === "compare" ? 3 : 4);
  const single = !options.length || d.variant === "ship" || (!!detail && !detail.options.some(o => o.preview));
  if (detail && (single || keepsOwnArtifact(detail))) {
    const option = detail.options[0];
    const artifact = visibleArtifact(detail, option);
    return <Artifact artifact={artifact} cacheKey={keyFor(detail, option)} title={title} thumbnail hideTitle />;
  }
  return <div className="al-mini-grid" data-variant={d.variant}>
    {options.map(thumb => {
      const option = detail?.options.find(o => o.id === thumb.id);
      return <span className="al-mini-piece" key={thumb.id} data-recommended={thumb.recommended}>
        {thumb.thumbnailUrl && imageSource(thumb.thumbnailUrl)
          ? <img alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer" src={thumb.thumbnailUrl} />
          : detail && option?.preview
            ? <Artifact artifact={option.preview} cacheKey={keyFor(detail, option)} title={title} thumbnail hideTitle />
            : <span><b>{thumb.key}</b>{thumb.label}</span>}
      </span>;
    })}
    {!options.length && <span className="al-mini-piece">{prompt ? <span>{prompt}</span> : null}</span>}
  </div>;
}

type DockTrayProps = {
  minimized: boolean;
  minimize: (minimized: boolean) => void;
  popupOpen: boolean;
  popupId: string;
  openPopup: (id?: string) => void;
  closePopup: () => void;
  setPopupId: (id: string) => void;
};

export function DockTray({ minimized, minimize, popupOpen, popupId, openPopup, closePopup, setPopupId }: DockTrayProps) {
  const { threadId, projectId } = useBbContext();
  const { threads, projects } = experimental_useSidebarThreads();
  const portalScope = usePortalScopeProps();
  const [oneClick, setOneClick] = useOneClick();
  const [only, setOnly] = useState(false);
  const [dismissed, dismiss] = useState(false);
  const [offset, setOffset] = useState(0);
  const dialogRef = useRef<HTMLDivElement>(null);
  const previousFocus = useRef<HTMLElement | null>(null);
  const counts = useCounts().data;
  const routes = useRoutes();
  const cue = useArrival();
  const pending = usePendingPick();
  const ownPending = pending && pending.owner === "popup" ? pending : null;
  const hasContext = !!(threadId || projectId);
  const filter = only && threadId ? { threadId } : only && projectId ? { projectId } : {};
  const count = threadId ? counts?.byThread[threadId] : projectId ? counts?.byProject[projectId] : undefined;
  const query = useList({ ...filter, offset }, !minimized || popupOpen);
  const rawItems = query.data?.items ?? empty;
  const rawTotal = query.data?.total ?? 0;
  const hiddenPending = ownPending?.advanced && rawItems.some(row => row.id === ownPending.id) ? ownPending.id : null;
  const visibleItems = hiddenPending ? rawItems.filter(row => row.id !== hiddenPending) : rawItems;
  const visibleTotal = hiddenPending ? Math.max(0, rawTotal - 1) : rawTotal;
  const active = popupOpen ? (popupId || visibleItems[0]?.id || "") : "";
  const activeIndex = visibleItems.findIndex(row => row.id === active);
  const context = rawItems.find(item => threadId ? item.threadId === threadId : item.projectId === projectId);
  const contextName = threadId ? context?.agentName ?? threads.find(t => t.id === threadId)?.displayTitle ?? "This thread"
    : context?.projectName ?? projects.find(p => p.id === projectId)?.name ?? "This project";
  const now = useClock(!minimized && rawItems.some(i => i.expiresAt !== null));
  const previews = usePreviews(!popupOpen && !minimized ? rawItems.slice(0, 4).filter(row =>
    !row.optionPreviews.length || row.optionPreviews.some(o => !o.thumbnailUrl)).map(row => row.id) : []);
  const label = only && hasContext ? count ?? 0 : counts?.needsYou ?? 0;

  const prevContext = useRef({ threadId, projectId });
  useEffect(() => {
    if (prevContext.current.threadId === threadId && prevContext.current.projectId === projectId) return;
    prevContext.current = { threadId, projectId };
    setOnly(false);
    setOffset(0);
    closePopup();
  }, [threadId, projectId, closePopup]);

  useEffect(() => {
    if (popupOpen && !popupId && active) setPopupId(active);
  }, [popupOpen, popupId, active, setPopupId]);

  useEffect(() => {
    if (popupOpen) {
      previousFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      dialogRef.current?.focus({ preventScroll: true });
      return () => {
        const target = previousFocus.current;
        previousFocus.current = null;
        if (target && target.isConnected && !target.closest('[data-al-popup]')) {
          target.focus({ preventScroll: true });
        }
      };
    }
  }, [popupOpen]);

  useEffect(() => {
    if (label > 0 || only || popupOpen) { dismiss(false); return; }
    if (counts && !minimized) {
      const timeout = window.setTimeout(() => dismiss(true), 4000);
      return () => window.clearTimeout(timeout);
    }
  }, [label, only, popupOpen, !!counts, minimized]);

  useEffect(() => {
    if (!minimized || popupOpen) dismiss(false);
  }, [minimized, popupOpen]);

  useEffect(() => () => { void flushPendingPick({ owner: "popup", advance: false }); }, []);

  function dismissPopup(restoreFocus = true) {
    if (!restoreFocus) previousFocus.current = null;
    void flushPendingPick({ owner: "popup", advance: false });
    closePopup();
  }
  function inbox() {
    dismissPopup(false);
    setProject(only ? projectId : null);
    routes.inbox();
  }
  function toggleOnly() {
    void flushPendingPick({ owner: "popup", advance: false });
    setOnly(current => !current);
    setOffset(0);
    setPopupId("");
  }
  function page(delta: number) {
    const next = offset + delta * PAGE_SIZE;
    if (next < 0 || (next >= rawTotal && next !== 0)) return false;
    void flushPendingPick({ owner: "popup", advance: false });
    setOffset(next);
    setPopupId("");
    return true;
  }
  function move(delta: number) {
    if (!visibleItems.length) return;
    const next = activeIndex + delta;
    if ((next >= visibleItems.length || next < 0) && page(delta)) return;
    void flushPendingPick({ owner: "popup", advance: false });
    setPopupId(visibleItems[(next + visibleItems.length) % visibleItems.length].id);
  }
  function handleUndo() {
    if (!ownPending) return;
    const restored = undoPendingPick(ownPending.id);
    if (restored) setPopupId(restored.id);
  }

  useKeys(popupOpen && !active, key => {
    if (key === "escape") { dismissPopup(); return true; }
    return false;
  }, { popup: true });

  const hideDock = !counts || (!only && !counts.needsYou && (dismissed || minimized));
  const showEmpty = !active && (!!query.data || (!!counts && !label));
  const contextLabel = threadId ? "This thread only" : "This project only";
  const contextCount = count ?? (context ? 1 : 0);

  const modal = popupOpen && typeof document !== "undefined" ? createPortal(
    <div {...portalScope} data-al-root="" data-al-popup=""
      className="al-popup-backdrop fixed inset-0 z-40"
      onClick={event => { if (event.target === event.currentTarget) dismissPopup(); }}>
      <div ref={dialogRef} data-al-popup="" className="al-popup-shell" role="dialog" aria-modal="true"
        aria-label="Loop triage" data-testid="loop-popup" tabIndex={-1}>
        <div className="al-popup-bar">
          <div className="al-popup-left">
            {hasContext ? <button type="button" className="al-popup-filter" aria-pressed={only} onClick={toggleOnly}>
              {contextLabel} <span>{contextCount}</span>
            </button> : <span className="al-popup-title">Loop</span>}
          </div>
          {visibleTotal > 0 && <div className="al-popup-nav">
            <Tool name="ChevronLeft" label="Previous card" disabled={visibleTotal <= 1} onClick={() => move(-1)} />
            <span key={cue}>{activeIndex < 0 ? `${visibleTotal} waiting` : `${offset + activeIndex + 1} of ${visibleTotal}`}</span>
            <Tool name="ChevronRight" label="Next card" disabled={visibleTotal <= 1} onClick={() => move(1)} />
          </div>}
          <div className="al-popup-right">
            <OneClickToggle enabled={oneClick} onChange={setOneClick} />
            {!showEmpty && <Tool name="Inbox" label="Open Inbox" onClick={inbox} />}
            <Tool name="X" label="Close Loop" onClick={() => dismissPopup()} />
          </div>
        </div>
        <div className="al-popup-body">
          {active ? <ActiveCard popup id={active} items={visibleItems} total={visibleTotal}
            activate={setPopupId}
            page={page} oneClick={oneClick} close={() => dismissPopup()} onJump={() => dismissPopup(false)} />
            : showEmpty ? <div className="al-loop-empty">
              <Clear />
              <button type="button" className="al-outline" onClick={inbox}>
                <Icon name="Inbox" className="al-icon" /> Open Inbox
              </button>
            </div>
            : <ReadState error={query.error} retry={query.refetch} />}
        </div>
        {ownPending?.advanced && <UndoBar pending={ownPending} onUndo={handleUndo} />}
      </div>
    </div>,
    document.body,
  ) : null;

  if (hideDock && !modal) return null;

  return <>
    {!hideDock && <div className="al-dock" data-testid="loop-dock" aria-label="Floating Loop Dock">
      {!popupOpen && !only && !counts.needsYou ? <Clear onClick={() => dismiss(true)} /> :
        minimized ? <div className="al-minimized-pill">
          <button type="button" className="al-minimized" onClick={() => openPopup()}>Loop · {counts.needsYou}</button>
          <Tool name="ChevronUp" className="al-minimized-expand" label="Expand Loop tray" onClick={() => minimize(false)} />
        </div> :
        <div className="al-tray">
          {hasContext && <div className="al-front">
            <div><Agent peek name={contextName} providerId={context?.providerId} /><strong title={contextName}>{contextName}</strong></div>
            <button type="button" aria-pressed={only} onClick={toggleOnly}>
              {contextLabel} <span>{contextCount}</span>
            </button>
          </div>}
          <div className="al-minis">
            {rawItems.map(d => {
              const mins = d.expiresAt && Math.ceil((d.expiresAt - now) / 60_000);
              return <button type="button" className="al-mini" key={d.id} aria-label={d.subject}
                aria-expanded={popupOpen && active === d.id} onClick={() => openPopup(d.id)}>
                <Agent peek name={d.agentName} providerId={d.providerId} />
                <span className="al-mini-title"><span>{d.subject}</span><i /></span>
                <span className="al-mini-visual" inert><Miniature d={d} detail={previews?.[d.id]} /></span>
                <span className="al-mini-footer">{mins != null && mins <= 60 ? (mins > 0 ? `Expires in ${mins}m` : "Due now") :
                  d.optionCount > 1 ? `${d.optionCount} takes in` : d.agentName}</span>
              </button>;
            })}
            {query.error && !query.data && <button type="button" className="al-action" onClick={query.refetch}>Retry</button>}
            {query.data && !rawTotal && <span className="al-empty-filter"><span className="al-check">✓</span> All clear</span>}
            {(offset > 0 || rawTotal > PAGE_SIZE) && <div className="al-mini-pages">
              <Tool name="ChevronLeft" label="Previous cards" disabled={!offset} onClick={() => setOffset(offset - PAGE_SIZE)} />
              <Tool name="ChevronRight" label="More cards" disabled={offset + PAGE_SIZE >= rawTotal} onClick={() => setOffset(offset + PAGE_SIZE)} />
            </div>}
          </div>
          <div className="al-dock-tools">
            <span className="al-mini-count" aria-label={`${rawTotal} waiting`}>
              <i key={cue} />{rawTotal}
            </span>
            <Tool name="Maximize2" label="Pop out" onClick={() => openPopup()} />
            <Tool name="ChevronDown" label="Minimize Loop" onClick={() => minimize(true)} />
            <Tool name="Inbox" label="Open Inbox" onClick={inbox} />
          </div>
        </div>}
    </div>}
    {modal}
  </>;
}
