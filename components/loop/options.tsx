import { memo, useLayoutEffect, useRef, useState } from "react";
import type { DecisionDetail, DecisionOption } from "../../lib/contract";
import { Artifact, keyFor } from "../visual/artifact";
import type { CopyEditNotification, PreviewThemeInput } from "../visual/frame";
import type { InspectMode } from "../visual/inspect";
import { sameCopy, Tool } from "../shared/controls";
import { Icon } from "../ui/icon";

export function currentChoice(d: DecisionDetail) {
  return d.reversedToOptionId ?? d.agentChosenOptionId ?? d.selectedOptionId;
}

export function defaultOption(d: DecisionDetail) {
  if (d.status === "expired" || d.status === "decided" || d.status === "reversed" || d.status === "withdrawn") return currentChoice(d);
  return d.options.find(o => o.recommended)?.id ?? d.options[0]?.id ?? null;
}

// A Compare tile is one big pick button. A film never goes in one: the card
// plays it on the stage instead, where pressing play or seeking picks nothing.
export function showsVideo(d: DecisionDetail) {
  return [d.visualArtifact, d.agentUpdateArtifact, ...d.options.map(o => o.preview)].some(a => a?.kind === "video");
}

// A card about one film or picture keeps it on the stage: options that carry another kind of preview (cards,
// text) are not alternatives to look at side by side, so such a card is never laid out as Compare tiles.
export function keepsOwnArtifact(d: DecisionDetail) {
  const main = d.visualArtifact.kind;
  return (main === "video" || main === "image") && d.options.some(o => o.preview && o.preview.kind !== main);
}

export function visibleArtifact(d: DecisionDetail, option?: DecisionOption) {
  if (d.agentUpdateArtifact && (option?.id ?? null) === d.agentChosenOptionId) return d.agentUpdateArtifact;
  // The card's own film or picture stays on the stage unless the option shows the same kind of thing to compare
  // with it. Otherwise a card whose options carry cards or text would never show the film or picture it asks about.
  const main = d.visualArtifact.kind;
  if ((main === "video" || main === "image") && option?.preview && option.preview.kind !== main) return d.visualArtifact;
  return option?.preview ?? d.visualArtifact;
}

function Tag({ decision: d, option }: { decision: DecisionDetail; option: DecisionOption }) {
  if (d.agentChosenOptionId === option.id) return <span className="al-chosen">Agent chose</span>;
  if (d.selectedOptionId === option.id) return <span className="al-rec">Your pick</span>;
  if (option.recommended) return <span className="al-rec">Recommended</span>;
  return null;
}

export function HistoryBanner({ decision: d }: { decision: DecisionDetail }) {
  if (!d.expiredAt && d.status !== "expired") return null;
  const chosen = d.agentChosenOptionKey
    ? `Option ${d.agentChosenOptionKey}${d.agentChosenOptionLabel ? ` (${d.agentChosenOptionLabel})` : ""}`
    : d.agentCustomChoiceLabel;
  const time = d.agentUpdatedAt ?? d.expiredAt;
  return <div className="al-expired" data-testid="expired-banner">
    <div><Icon name="Clock" className="al-icon" />
      <strong>{chosen ? `${d.agentName} chose ${chosen}` : "No agent choice recorded"}</strong>
      {time != null && <time title={new Date(time).toLocaleString()}>{new Date(time).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}</time>}
    </div>
    {d.agentUpdateNote && <p>{d.agentUpdateNote}</p>}
  </div>;
}

type OptionProps = {
  decision: DecisionDetail;
  title: string;
  selected?: DecisionOption;
  select: (id: string) => void;
  inspect: (id: string | null, mode?: InspectMode) => void;
  split: boolean;
  readOnly?: boolean;
  projectTheme?: PreviewThemeInput | null;
  copyResetKey?: number;
  onCopyEdit?: (optionId: string | null, edit: CopyEditNotification) => void;
  onCopyEditError?: (message: string) => void;
  instantCompare?: boolean;
  oneClickStage?: boolean;
  onQuickPick?: (option: DecisionOption) => void;
};

export const Options = memo(function Options({
  decision: d, title, selected, select, inspect, split, readOnly = false, projectTheme, copyResetKey = 0, onCopyEdit, onCopyEditError,
  instantCompare = false, oneClickStage = false, onQuickPick,
}: OptionProps) {
  const compare = !split && d.variant === "compare" && d.options.length > 1 && d.options.length <= 3 && !showsVideo(d) && !keepsOwnArtifact(d);
  const ship = d.variant === "ship" && d.options.length <= 1;
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const described = (instantCompare && hoveredId && d.options.find(o => o.id === hoveredId)) || selected;
  const stage = visibleArtifact(d, selected);
  const summary = described && !sameCopy(described.summary, described.label) ? described.summary.trim() : "";
  const notes = described?.notes && !sameCopy(described.notes, described.label) && !sameCopy(described.notes, summary)
    ? described.notes.trim() : "";
  const note = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const copy = note.current;
    const scroll = copy?.closest<HTMLElement>(".al-card-scroll");
    if (!copy || !scroll || split || d.variant !== "stage") return;
    // A sandbox can report its final height after selection. Move only this
    // card's scroll area, never BB's page or the composer.
    const reveal = () => {
      const bottom = scroll.getBoundingClientRect().bottom;
      const rect = copy.getBoundingClientRect();
      if (rect.height && rect.height + 16 <= scroll.clientHeight && rect.bottom > bottom - 16) {
        scroll.scrollTop += Math.ceil(rect.bottom - bottom + 16);
      }
    };
    reveal();
    const preview = scroll.querySelector(".al-stage");
    if (!preview || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(reveal);
    observer.observe(preview);
    observer.observe(scroll);
    return () => observer.disconnect();
  }, [selected?.id, summary, notes, split, d.variant]);
  return <>
    {compare ? <div className="al-compare" role="group" aria-label="Options" data-instant={instantCompare || undefined}>
      {d.options.map(o => <div key={o.id} className="al-choice" data-selected={o.id === selected?.id}
        data-instant={instantCompare || undefined}
        onMouseEnter={instantCompare ? () => setHoveredId(o.id) : undefined}
        onMouseLeave={instantCompare ? () => setHoveredId(cur => cur === o.id ? null : cur) : undefined}>
        <div className="al-thumbnail" inert>
          <Artifact artifact={o.preview ?? d.visualArtifact} cacheKey={keyFor(d, o)} title={title}
            thumbnail projectTheme={projectTheme} />
        </div>
        <button type="button" data-al-pick="" className="al-pick"
          onClick={() => instantCompare && onQuickPick ? onQuickPick(o) : select(o.id)}
          onFocus={instantCompare ? () => setHoveredId(o.id) : undefined}
          onBlur={instantCompare ? () => setHoveredId(cur => cur === o.id ? null : cur) : undefined}
          data-testid={`option-${o.key}`} aria-pressed={o.id === selected?.id} aria-label={`${o.key} ${o.label}`}>
          <span className="al-option-caption">
            <span className="al-option-label"><kbd className="al-key">{o.key}</kbd><span>{o.label}</span></span>
            {instantCompare
              ? <span className="al-option-tail"><Tag decision={d} option={o} /><span className="al-quick-check" aria-hidden><Icon name="Check" className="al-icon" /></span></span>
              : <Tag decision={d} option={o} />}
          </span>
        </button>
        <Tool name="Maximize2" className="al-enlarge" label={`Inspect ${o.label}`}
          onClick={e => { e.stopPropagation(); inspect(o.id); }} />
      </div>)}
    </div> : <>
      {!split && <div className="al-stage" data-ship={ship} data-kind={stage.kind}>
        <Artifact artifact={stage} title={title} cacheKey={keyFor(d, selected)}
          readOnly={readOnly} projectTheme={projectTheme} copyResetKey={copyResetKey}
          onCopyEdit={!readOnly && onCopyEdit ? (edit => onCopyEdit(selected?.id ?? null, edit)) : undefined}
          onCopyEditError={!readOnly ? onCopyEditError : undefined} />
        {!readOnly && stage.kind === "html" && <Tool name="Type" className="al-enlarge al-stage-edit" label="Edit copy"
          onClick={e => { e.stopPropagation(); inspect(selected?.id ?? null, "edit"); }} />}
        <Tool name="Maximize2" className="al-enlarge" label="Full screen"
          onClick={e => { e.stopPropagation(); inspect(selected?.id ?? null); }} />
      </div>}
      {!ship && <div className="al-takes" role="group" aria-label="Options">
        {d.options.map(o => <div key={o.id} className="al-take-row" data-selected={o.id === selected?.id}>
          <button type="button" className="al-take" data-al-pick=""
            aria-pressed={o.id === selected?.id} data-testid={`option-${o.key}`} onClick={() => select(o.id)}>
            <kbd className="al-key">{o.key}</kbd><span className="al-take-label">{o.label}</span>
            <Tag decision={d} option={o} />
            {!!o.votes && <span className="al-votes"><Icon name="ThumbsUp" className="al-icon" />{o.votes}</span>}
          </button>
          {oneClickStage && onQuickPick && <button type="button" className="al-take-pick"
            aria-label={`Pick ${o.key} ${o.label}`} data-testid={`pick-${o.key}`}
            onClick={e => { e.stopPropagation(); onQuickPick(o); }}>Pick</button>}
        </div>)}
      </div>}
    </>}
    {!ship && described && (summary || notes) && <div className="al-option-note" ref={note} aria-live="polite">
      {compare && summary && !new RegExp(`^option\\s+${described.key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(summary) &&
        <strong>Option {described.key}: </strong>}{summary}
      {notes && <p>{notes}</p>}
    </div>}
  </>;
});
