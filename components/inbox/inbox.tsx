import { useDeferredValue, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { DecisionSummary, DecisionTab } from "../../lib/contract";
import { Agent, Clear, ReadState, Tool, decisionCopy, relative, useClock, useKeys } from "../shared/controls";
import { PAGE_SIZE, tabFor, useCounts, useDetail, useList, useMarkRead, usePreviews } from "../shared/decisions";
import { setScope, useRoutes, useScope } from "../shared/navigation";
import { DecisionCard } from "../loop/card";
import { useArrival } from "../loop/queue";
import { Icon } from "../ui/icon";
import "./inbox.css";

const tabs = [
  ["needs_you", "Needs you"],
  ["in_progress", "In progress"],
  ["expired_decided", "Expired & Decided"],
] as const;
const rowHeight = 52;
const noRows: DecisionSummary[] = [];

function statusLabel(item: DecisionSummary) {
  if (item.deliveryStatus === "failed") return "Delivery failed";
  switch (item.status) {
    case "expired": {
      const key = item.agentChosenOptionKey || item.agentCustomChoiceLabel;
      return key ? `Expired · Chose ${key}` : "Expired";
    }
    case "reversed": return `Reversed to ${item.reversedToOptionKey}`;
    case "withdrawn": return "Withdrawn";
    case "decided": return item.selectedOptionKey ? `Decided · ${item.selectedOptionKey}` : "Decided";
    case "in_progress": return "In progress";
    default: return item.urgency === "urgent" || item.optionCount < 2 ? "Waiting on you" : `${item.optionCount} options`;
  }
}

function Rows({ items, current, onHighlight, open, viewKey }:{
  items: DecisionSummary[]; current: number; onHighlight: (index: number) => void; open: (index: number) => void; viewKey: string;
}) {
  const scroll = useRef<HTMLDivElement>(null);
  const [window, move] = useState({ top: 0, height: 800 });
  const now = useClock();
  const virtual = items.length > 50;
  const start = virtual ? Math.max(0, Math.floor(window.top / rowHeight) - 6) : 0;
  const end = virtual ? Math.ceil((window.top + window.height) / rowHeight) + 6 : items.length;
  useLayoutEffect(() => {
    const element = scroll.current!;
    element.scrollTop = 0;
    const update = () => move({ top: element.scrollTop, height: element.clientHeight || 800 });
    update();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, [viewKey]);
  useLayoutEffect(() => {
    const element = scroll.current;
    if (!element || current < 0) return;
    const y = current * rowHeight;
    if (y < element.scrollTop) element.scrollTop = y;
    else if (y + rowHeight > element.scrollTop + element.clientHeight) element.scrollTop = y + rowHeight - element.clientHeight;
  }, [current]);

  return <div className="al-rows" ref={scroll} role="list" aria-label="Decisions"
    onScroll={event => { if (virtual) move({ top: event.currentTarget.scrollTop, height: event.currentTarget.clientHeight }); }}>
    <div style={{ height: items.length * rowHeight, paddingTop: start * rowHeight }}>
      {items.slice(start, end).map((item, i) => {
        const at = item.reversedAt ?? item.agentUpdatedAt ?? item.expiredAt ?? item.decidedAt ?? item.updatedAt;
        const index = i + start;
        const label = statusLabel(item);
        const { title, prompt } = decisionCopy(item.subject, item.header);
        return <div key={item.id} role="listitem" aria-posinset={index + 1} aria-setsize={items.length}>
          <button type="button" className="al-row" data-current={index === current} data-unread={item.unread}
            data-status={item.status} data-al-pick="" onClick={() => open(index)} onFocus={() => onHighlight(index)}>
            <span className="al-row-who">
              <i aria-label={item.unread ? "Unread" : undefined} /><Agent name={item.agentName} providerId={item.providerId} />
              <span title={item.agentName}>{item.agentName}</span>
            </span>
            <span className="al-row-what">
              <strong title={title}>{title}</strong>
              {prompt && <span title={prompt}>{prompt}</span>}
            </span>
            <span className="al-project" title={item.projectName}>{item.projectName}</span>
            <span className="al-row-status" title={label}>{label}</span>
            {item.urgency === "urgent" ? <Icon name="Signal" className="al-icon al-urgent" aria-label="Urgent" /> : <span />}
            <time title={new Date(at).toLocaleString()}>{relative(at, now)}</time>
          </button>
        </div>;
      })}
    </div>
  </div>;
}

function Detail({ id, full, items, move }: { id: string; full: boolean; items: DecisionSummary[]; move: (delta: number) => void }) {
  const routes = useRoutes();
  const { decision, error, refetch } = useDetail(id);
  const index = items.findIndex(row => row.id === id);
  const warm = usePreviews(index >= 0 ? [id, items[index + 1]?.id, items[index - 1]?.id].filter(Boolean) : []);
  const d = decision === undefined ? warm?.[id] : decision;
  const { mutate } = useMarkRead();
  const seen = useRef("");
  useEffect(() => {
    if (!d || seen.current === id) return;
    seen.current = id;
    if (index < 0) setScope({ tab: tabFor(d.status), offset: 0 });
    if (d.unread) void mutate({ id }).catch(() => { seen.current = ""; });
  }, [d, id, index, mutate]);
  useKeys(!d, key => {
    if (key !== "escape") return false;
    routes.inbox();
    return true;
  });
  return <>
    <div className="al-crumbs">
      <button type="button" className="al-action" onClick={() => routes.inbox()}><Icon name="ArrowLeft" className="al-icon" />Inbox</button>
      <Tool name="ChevronUp" label="Previous decision" disabled={!items.length} onClick={() => move(-1)} />
      <Tool name="ChevronDown" label="Next decision" disabled={!items.length} onClick={() => move(1)} />
    </div>
    {d ? <DecisionCard key={id} decision={d} surface="inbox" onClose={() => routes.inbox()} onStep={move}
      fullscreen={full} onFullChange={open => open ? routes.inspect(id) : routes.inbox(id, true)}
      onSwitch={() => routes.loop(d.status === "open" ? id : "")} /> :
      <ReadState error={error} retry={refetch} missing={decision === null ? "Decision unavailable" : undefined} />}
  </>;
}

export function Inbox({ id, full }: { id: string; full: boolean }) {
  const { tab, projectId, search, expiredOnly, offset } = useScope();
  const [highlight, setHighlight] = useState(-1);
  const [searching, setSearching] = useState(!!search);
  const searchInput = useRef<HTMLInputElement>(null);
  const routes = useRoutes();
  const cue = useArrival();
  const counts = useCounts().data;
  const deferred = useDeferredValue(search.trim());
  const filter = { projectId, search: deferred };
  const query = useList({ ...filter, tab, expiredOnly, offset });
  const items = query.data?.items ?? noRows;
  const total = query.data?.total ?? 0;
  const filtered = !!projectId || !!deferred;
  const waiting = useList({ ...filter, tab: "needs_you", limit: 1 }, filtered && tab !== "needs_you");
  const working = useList({ ...filter, tab: "in_progress", limit: 1 }, filtered && tab !== "in_progress");
  const history = useList({ ...filter, tab: "expired_decided", limit: 1 }, filtered && tab !== "expired_decided");
  const totals = {
    needs_you: filtered ? waiting.data?.total : counts?.needsYou,
    in_progress: filtered ? working.data?.total : counts?.inProgress,
    expired_decided: filtered ? history.data?.total : counts && counts.decided + counts.expired,
  };
  const viewKey = JSON.stringify({ tab, projectId, deferred, expiredOnly, offset });
  useEffect(() => { setHighlight(-1); }, [viewKey]);
  useEffect(() => {
    if (offset && query.data && offset >= total) setScope({ offset: Math.max(0, offset - PAGE_SIZE) });
  }, [total, query.data, offset]);

  function changeTab(next: DecisionTab) { setScope({ tab: next, expiredOnly: false, offset: 0 }); }
  function open(index: number) {
    if (!items[index]) return;
    setHighlight(index);
    routes.inbox(items[index].id, !!id);
  }
  function move(delta: number) {
    if (!items.length) return;
    const current = id ? items.findIndex(item => item.id === id) : highlight;
    const index = current < 0 ? (delta < 0 ? items.length - 1 : 0) : (current + delta + items.length) % items.length;
    if (id) open(index);
    else setHighlight(index);
  }
  useKeys(!id, key => {
    if (key === "l") { routes.loop(tab === "needs_you" ? items[highlight]?.id : ""); return true; }
    if (key === "/" && !searching) { setSearching(true); return true; }
    if (key === "escape" && searching) { setSearching(false); setScope({ search: "", offset: 0 }); return true; }
    if (!items.length) return false;
    if (key === "enter") open(Math.max(0, highlight));
    else if (key === "f" || key === " ") routes.inspect(items[highlight]?.id ?? items[0].id);
    else if (key === "j" || key === "arrowdown" || key === "arrowright") move(1);
    else if (key === "k" || key === "arrowup" || key === "arrowleft") move(-1);
    else return false;
    return true;
  });
  return <section className="al-inbox" data-testid="decisions-inbox">
    <div className="al-list-view" hidden={!!id}>
      <div className="al-list-tools">
        <div className="al-tabs" role="tablist" aria-label="Decision status">
          {tabs.map(([key, label]) => <button type="button" key={key} role="tab" aria-selected={tab === key}
            onClick={() => changeTab(key)}>{label} <span key={cue}>{(tab === key ? query.data?.total : totals[key]) ?? "—"}</span></button>)}
        </div>
        {tab === "expired_decided" && <button type="button" className="al-action" aria-pressed={expiredOnly}
          onClick={() => setScope({ expiredOnly: !expiredOnly, offset: 0 })}>Expired only</button>}
        <Tool name="Search" label="Search decisions" aria-expanded={searching} onClick={() => {
          if (searching) setScope({ search: "", offset: 0 });
          setSearching(!searching);
        }} />
      </div>
      {searching && <input ref={searchInput} type="search" autoFocus maxLength={200} className="al-field"
        aria-label="Search decisions" placeholder="Subject, project or agent" value={search}
        onChange={e => setScope({ search: e.target.value, offset: 0 })} />}
      {items.length ? <Rows viewKey={viewKey} items={items} current={highlight} onHighlight={setHighlight} open={open} /> :
        !query.data ? <ReadState error={query.error} retry={query.refetch} /> :
          <div className="al-empty">{deferred ? "No matches" : tab === "needs_you" ? <Clear /> :
            tab === "in_progress" ? "Nothing in progress" : expiredOnly ? "No expired decisions" : "No past decisions"}</div>}
      {(offset > 0 || total > PAGE_SIZE) && <div className="al-pages">
        <Tool name="ChevronLeft" label="Previous page" disabled={offset === 0} onClick={() => setScope({ offset: offset - PAGE_SIZE })} />
        <span>{offset + 1}–{offset + items.length} of {total}</span>
        <Tool name="ChevronRight" label="Next page" disabled={offset + PAGE_SIZE >= total} onClick={() => setScope({ offset: offset + PAGE_SIZE })} />
      </div>}
    </div>
    {id && <Detail id={id} full={full} items={items} move={move} />}
  </section>;
}
