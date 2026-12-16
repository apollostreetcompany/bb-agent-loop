import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import {
  experimental_copyToClipboard, experimental_useAppPanel, experimental_usePluginId, experimental_useQuestionFormHost, Markdown,
  useBbNavigate, type PluginPendingInteractionProps,
} from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import { cn } from "../../lib/utils";
import type { DecisionDetail, DecisionOption } from "../../lib/contract";
import { hasAnchorTarget, setPendingAnchor } from "../shared/anchor";
import { Agent, Tool, decisionCopy, sameCopy, useClock, useKeys } from "../shared/controls";
import { Icon } from "../ui/icon";
import { Inspect } from "../visual/inspect";
import { currentChoice, defaultOption, HistoryBanner, keepsOwnArtifact, Options, showsVideo, visibleArtifact } from "./options";
import { consumeRestoredDraft, flushPendingPick } from "./undo-queue";
import { useDispatch, type Intent } from "./use-dispatch";
import "./card.css";

type Editor = "note" | "ask" | "reject";
type CardProps = {
  decision: DecisionDetail;
  surface: "loop" | "popup" | "dock" | "pending" | "inbox";
  pending?: PluginPendingInteractionProps;
  onClose: () => void;
  onStep?: (delta: number) => void;
  onSwitch?: () => void;
  onAdvance?: () => void;
  onJump?: () => void;
  oneClick?: boolean;
  hasNext?: boolean;
  fullscreen?: boolean;
  onFullChange?: (open: boolean) => void;
};

function status(d: DecisionDetail) {
  if (d.status === "reversed" || d.reversedToOptionKey) return `Reversed to ${d.reversedToOptionKey}`;
  if (d.status === "withdrawn") return "Withdrawn";
  if (d.status === "decided") return d.selectedOptionKey ? `Decided · ${d.selectedOptionKey}` : "Decided";
  if (d.status === "expired") {
    const label = d.agentChosenOptionKey ?? d.agentCustomChoiceLabel;
    return label ? `Expired · Agent chose ${label}` : "Expired";
  }
  if (d.status === "in_progress") return "In progress";
  return `Waiting on you · #${d.shortNum} · ~${d.estimatedMinutes} min`;
}

function Status({ d }: { d: DecisionDetail }) {
  const now = useClock(d.status === "open" && d.expiresAt != null);
  const minutes = d.expiresAt ? Math.ceil((d.expiresAt - now) / 60_000) : null;
  return <span className="al-card-status" data-status={d.status}>
    <span>{status(d)}</span>
    {d.status === "open" && minutes !== null && minutes <= 15 && <time>{minutes > 0 ? `${minutes}m left` : "Due now"}</time>}
  </span>;
}

function stripMarkdown(text: string): string {
  let out = text
    .replace(/^\s*(?:#{1,6}\s+|>\s+|[-*+]\s+|\d+[.)]\s+)+/, "")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/(`{1,3})([^`]+)\1/g, "$2")
    .replace(/\s+#+\s*$/, "");
  for (let prev = ""; prev !== out;) {
    prev = out;
    out = out
      .replace(/(\*\*|\*|~~)(.+?)\1/g, "$2")
      .replace(/(?<!\w)(__|_)(?!\s)(.+?)(?<!\s)\1(?!\w)/g, "$2");
  }
  return out.trim();
}

function CatchUp({ d, title, subtitle, showJump, jumpToContext, jumpLabel }: {
  d: DecisionDetail; title: string; subtitle: string | null; showJump: boolean; jumpToContext: () => void; jumpLabel: string;
}) {
  const baseRepeats = (text: string) => [title, subtitle, d.subject, d.header].some(seen => !!seen && sameCopy(text, seen));
  const rawExcerpt = d.anchor?.excerpt?.trim() ?? "";
  const anchorExcerpt = rawExcerpt && !baseRepeats(stripMarkdown(rawExcerpt)) ? rawExcerpt : "";
  const repeats = (text: string) => {
    const plain = stripMarkdown(text);
    return baseRepeats(plain) || (!!anchorExcerpt && sameCopy(plain, stripMarkdown(anchorExcerpt)));
  };
  const lines = d.contextMarkdown?.split(/\n+/).map(line => line.trim()).filter(line => line && !repeats(line)).slice(0, 3) ?? [];
  const fallback: string[] = [];
  function addSummary(summary: string) {
    const text = summary.trim();
    if (text && !repeats(text) && !fallback.some(seen => sameCopy(text, seen))) fallback.push(text);
  }
  if (!lines.length && !anchorExcerpt) {
    for (const event of d.events.slice(-3)) addSummary(event.summary);
    if (!fallback.length) {
      for (const option of d.options.slice(0, 3)) {
        if (!sameCopy(option.summary, option.label)) addSummary(option.summary);
      }
    }
  }
  return <div className="al-catchup">
    {anchorExcerpt && <blockquote className="al-anchor-excerpt">{anchorExcerpt}</blockquote>}
    {!!lines.length && <Markdown content={lines.join("\n")} />}
    {!!fallback.length && <ul>{fallback.map(line => <li key={line}>{line}</li>)}</ul>}
    {showJump && <button type="button" className="al-action al-jump" title={jumpLabel} aria-label={jumpLabel} onClick={jumpToContext}>
      Jump to context <Icon name="ArrowUpRight" className="al-icon" />
    </button>}
  </div>;
}

function History({ d }: { d: DecisionDetail }) {
  return <div className="al-history">
    {d.humanNote && <p>{d.humanNote}</p>}
    {d.reversalMessage && <p>{d.reversalMessage}</p>}
    {d.progressLines.map((line, i) => <div key={i} data-step={line.kind}>
      <Icon name={line.kind === "thinking" ? "Loader" : line.kind === "reply" ? "MessageCircle" : "Check"} className="al-icon" />
      <span>{line.text}</span>
    </div>)}
    {!!d.events.length && <details><summary>History ({d.events.length})</summary>
      {d.events.map(event => <p key={event.id}>{event.summary}</p>)}
    </details>}
  </div>;
}

function PendingKeys({ choose, submit, cancel, enabled }: {
  choose: (index: number) => boolean; submit: () => void; cancel: () => void; enabled: boolean;
}) {
  const host = experimental_useQuestionFormHost();
  useEffect(() => {
    if (!enabled) return;
    // While the player has focus, its keys play, pause and seek. They never answer or dismiss the form.
    const onPlayer = () => !!document.activeElement?.closest("video, audio");
    const offChoice = host.registerChoiceHandler(index => index >= 0 && index < 9 && !onPlayer() && choose(index));
    const offAction = host.registerActionHandler(action => {
      if (onPlayer()) return false;
      if (action === "submit") submit();
      else if (action === "cancel") cancel();
      else return false;
      return true;
    });
    return () => { offChoice(); offAction(); };
  }, [host, choose, submit, cancel, enabled]);
  return null;
}

export function DecisionCard({ decision: d, surface, onClose, onStep, onSwitch, onAdvance, onJump, pending,
  oneClick = false, hasNext = false, fullscreen, onFullChange }: CardProps) {
  const inbox = surface === "inbox";
  const popup = surface === "popup";
  const [localInspect, showInspect] = useState(false);
  const full = fullscreen ?? localInspect;
  const setFull = onFullChange ?? showInspect;
  const container = useRef<HTMLDivElement>(null);
  const [sideView, showSplit] = useState(inbox);
  const [narrow, setNarrow] = useState(false);
  const split = sideView && !narrow;
  // A narrow panel needs the inline preview back. Unmounting the unused
  // renderer also returns its slot to the shared four-frame budget.
  useLayoutEffect(() => {
    if (!inbox || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => setNarrow(entry.contentRect.width <= 730));
    observer.observe(container.current!);
    return () => observer.disconnect();
  }, [inbox]);
  const restored = useRef(consumeRestoredDraft(d.id));
  const [selection, pick] = useState<{ version: number; status: string; id: string | null } | undefined>(() =>
    restored.current ? { version: d.version, status: d.status, id: restored.current.optionId } : undefined);
  const [context, showContext] = useState(false);
  const [more, showMore] = useState(false);
  const [editor, edit] = useState<Editor | null>(() => restored.current?.note ? "note" : null);
  const [drafts, setDrafts] = useState(() => ({
    note: restored.current?.note ?? "", ask: "", reject: "", message: "",
  }));
  const field = useRef<HTMLInputElement>(null);
  const navigate = useBbNavigate();
  const panel = experimental_useAppPanel();
  const pluginId = experimental_usePluginId();
  const { title, prompt: subtitle } = decisionCopy(d.subject, d.header);
  const chosen = currentChoice(d);
  const selectedId = selection?.version === d.version && selection.status === d.status ? selection.id : defaultOption(d);
  const selected = d.options.find(o => o.id === selectedId);
  const historical = d.status === "expired" || d.status === "decided" || d.status === "withdrawn";
  const reversing = historical && d.status !== "withdrawn" && !!selected && selected.id !== chosen;
  const ship = d.variant === "ship";
  const activeEditor = !historical && d.status !== "reversed" && (editor ?? (d.variant === "stage" ? "note" : null));
  const intent: Intent = historical ? (reversing ? "reverse" : "message") :
    activeEditor === "ask" || activeEditor === "reject" ? activeEditor : "decide";
  const draft = historical ? "message" : activeEditor || "note";
  const text = drafts[draft];
  const isCompare = !split && d.variant === "compare" && d.options.length > 1 && d.options.length <= 3 && !showsVideo(d) && !keepsOwnArtifact(d);
  const oneClickActive = oneClick && (surface === "loop" || surface === "popup" || surface === "dock") &&
    d.status === "open" && !pending && intent === "decide";
  const instantCompare = oneClickActive && isCompare && d.options.length === 2;
  const oneClickStage = oneClickActive && !isCompare && !(ship && d.options.length <= 1);
  const owner = surface === "loop" ? "loop" : "popup";

  const { submit, card, actions, receipt, failure, busy, advance, undo } = useDispatch(d, () => {
    if (full) setFull(false);
    showMore(false);
  }, onAdvance, pending);

  function select(id: string | null) { pick({ id, status: d.status, version: d.version }); }
  function quickPick(option: DecisionOption) {
    if (busy || receipt || d.status !== "open") return;
    const savedNote = drafts.note;
    const savedOptionId = option.id;
    select(option.id);
    const restore = () => {
      consumeRestoredDraft(d.id);
      pick({ id: savedOptionId, status: d.status, version: d.version });
      if (savedNote) {
        setDrafts(current => ({ ...current, note: savedNote }));
        edit("note");
      }
    };
    void submit("decide", option, savedNote, {
      undoable: true, owner, hasNext, onUndo: restore, onFail: restore,
    }).then(ok => {
      if (ok) { edit(null); setDrafts(current => ({ ...current, note: "" })); }
    });
  }
  function choose(index: number, allowInstant = false) {
    const option = d.options[index];
    if (busy || receipt || d.status === "reversed" || d.status === "withdrawn" || !option) return false;
    if (allowInstant && instantCompare) {
      quickPick(option);
      return true;
    }
    select(option.id);
    return true;
  }
  function inspect(id: string | null) { select(id); setFull(true); }
  function focusEditor(kind: Editor) {
    if (d.status === "reversed" || d.status === "withdrawn") return;
    if (!historical) edit(kind);
    if (field.current) field.current.focus();
  }
  useEffect(() => { if (editor) field.current?.focus(); }, [editor]);

  const jumpLabel = d.anchor?.timestamp != null
    ? `Jump to context (${new Date(d.anchor.timestamp).toLocaleString()})`
    : "Jump to context";

  function jumpToContext() {
    if (!d.threadId) return;
    void flushPendingPick({ advance: false });
    if (hasAnchorTarget(d.anchor)) setPendingAnchor(d.threadId, d.anchor);
    onJump?.();
    navigate.toThread(d.threadId);
  }

  function openAgent() {
    if (!d.threadId) return;
    void flushPendingPick({ advance: false });
    if ((inbox || surface === "loop") && panel.openTab({
      tab: { context: { kind: "nav-panel", panelId: "decisions" }, availability: "action", id: "agent-thread" },
      params: { threadId: d.threadId }, title: d.agentName,
    })) return;
    navigate.toThread(d.threadId, { split: true });
  }

  const disabled = busy || !!receipt || d.status === "reversed" || d.status === "withdrawn" ||
    (intent === "message" && (d.status !== "expired" || !text.trim())) ||
    (intent === "decide" && !selected) || (intent === "ask" && !text.trim());
  function commit() {
    if (disabled) return;
    void submit(intent, selected, text).then(ok => {
      if (ok) { edit(null); setDrafts(current => ({ ...current, [draft]: "" })); }
    });
  }

  useKeys(!pending && !full, (key, e) => {
    if (e.target instanceof Element && e.target.closest(".al-inspect") && key === "escape") return false;
    if (key === "escape") {
      if (more) showMore(false);
      else if (context) showContext(false);
      else if (editor) edit(null);
      else onClose();
      return true;
    }
    if (receipt && onAdvance && !(key === " " && e.target instanceof Element && e.target.closest("button")) &&
        (key.length === 1 || key === "enter" || key.startsWith("arrow"))) {
      advance();
      return true;
    }
    if (key === "l" && onSwitch) { void flushPendingPick({ advance: false }); onSwitch(); return true; }
    if (onStep && ["j", "k", "arrowright", "arrowleft", "arrowdown", "arrowup"].includes(key)) {
      onStep(["j", "arrowright", "arrowdown"].includes(key) ? 1 : -1);
      return true;
    }
    if (key === " " || key === "f" || key === "i") { setFull(true); return true; }
    if (key === "c" && (e.shiftKey || !d.options.some(o => o.key.toLowerCase() === "c"))) {
      showContext(!context);
      return true;
    }
    if (/^[a-e]$/.test(key)) return choose(d.options.findIndex(o => o.key.toLowerCase() === key), key === "a" || key === "b");
    if (/^[1-5]$/.test(key)) return choose(Number(key) - 1, false);
    if (key === "enter") { commit(); return true; }
    if (key === "n") { focusEditor("note"); return true; }
    if (key === "q" || key === "?") { focusEditor("ask"); return true; }
    if (key === "x" && !historical) { focusEditor("reject"); return true; }
    return false;
  }, { popup });

  async function copyLink() {
    const url = new URL(`/plugins/${encodeURIComponent(pluginId)}/decisions/inbox/${encodeURIComponent(d.id)}`, location.href);
    const copied = await experimental_copyToClipboard({ text: url.href }).catch(() => false);
    if (copied) toast.success("Link copied", { position: "top-center" });
    else toast.error("Couldn’t copy the link.", { position: "top-center" });
  }

  const label = intent === "reverse" ? `Reverse to ${selected?.key}` :
    intent === "message" ? "Send message" : intent === "ask" ? "Send question" :
    intent === "reject" ? "Send redirect" : ship ? (selected === d.options[0] && d.primaryActionVerb || selected?.label || "Ship it") :
    selected ? `Go with ${selected.key}` : "Pick an option";
  const prompt = reversing ? "Note for reversal…" :
    historical ? `Message ${d.agentName}${selected ? ` about Option ${selected.key}` : ""}…` :
    intent === "ask" ? `Ask ${d.agentName}…` : intent === "reject" ? `Tell ${d.agentName} what to try instead…` : "Add a note";
  const sent = receipt && <div role="status" className="al-sent" style={{ minHeight: receipt.height || 280 }}>
    <div className="al-sent-inner">
      <span><span className="al-check">✓</span> {receipt.label.slice(2)}</span>
      {receipt.undoable && <button type="button" className="al-outline al-undo-btn" onClick={undo}>
        <Icon name="Undo2" className="al-icon" /> Undo
      </button>}
    </div>
  </div>;
  const contextControl = <button type="button" className="al-action al-catch" aria-expanded={context} title="Catch me up (Shift+C)"
    onClick={() => showContext(!context)}><Icon name="Sparkles" className="al-icon" /> Catch me up</button>;
  const inspectProps = {
    decision: d, artifact: visibleArtifact(d, selected), option: selected, actions, fullscreen: full,
    onOption: select, onFull: () => setFull(true), onClose: () => full ? setFull(false) : showSplit(false),
    onSend: (note: string) => {
      if (d.status === "expired") void submit("message", selected, note.trim() || "See my pinned comments.");
      else void submit("comments", selected, note);
    },
  };
  const input = <input ref={field} className="al-field" value={text} maxLength={4000} placeholder={prompt}
    aria-label={prompt} key={draft} autoComplete="off" onChange={e => setDrafts({ ...drafts, [draft]: e.target.value })}
    onKeyDown={(e: KeyboardEvent<HTMLInputElement>) => {
      if (e.nativeEvent.isComposing) return;
      if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && !e.altKey) { e.preventDefault(); commit(); }
    }} />;
  const canReverse = d.options.some(o => o.id !== chosen);
  const footer = <form className={cn("al-actions", inbox && "al-floating")} onSubmit={e => { e.preventDefault(); commit(); }}>
    {d.status === "reversed" || d.status === "withdrawn" ? <button type="button" className="al-action" onClick={onClose}>Back to Inbox</button> :
      historical ? <>
        {(reversing || d.status === "expired") && input}
        {!reversing && d.status === "decided" && d.threadId &&
          <button type="button" className="al-action" onClick={openAgent}>Open BB Thread</button>}
      </> : <>
        {intent !== "ask" && intent !== "reject" &&
          <button type="button" className="al-action" onClick={() => focusEditor("ask")}>Ask</button>}
        {activeEditor ? input : <button type="button" className="al-action" onClick={() => focusEditor("note")}>Note</button>}
        {editor && <Tool name="X" label="Close editor" onClick={() => edit(null)} />}
        {!editor && <button type="button" className={d.variant === "stage" ? "al-action" : "al-outline"} onClick={() => focusEditor("reject")}>
          {ship ? "Not yet" : "None of these"}
        </button>}
      </>}
    {d.status !== "reversed" && d.status !== "withdrawn" && (d.status !== "decided" || reversing) &&
      <button className={intent === "message" ? "al-outline" : "al-primary"} type="submit" disabled={disabled}
        data-testid={reversing ? "reversal-cta" : ship && d.options.length === 1 ? `option-${selected?.key}` : undefined}>
        {label} <kbd aria-hidden className="al-return">⏎</kbd>
      </button>}
  </form>;

  return <div ref={container} className={cn("al-decision", inbox && "al-detail")} data-surface={surface} data-split={split && !receipt}>
    {pending && <PendingKeys choose={choose} submit={commit} cancel={onClose} enabled={!full && !receipt} />}
    <div className="al-card-column">
      {!inbox && <div className="al-folder">
        <Agent peek name={d.agentName} providerId={d.providerId} />
        <strong>{d.agentName}</strong><span>{d.projectName}</span>
      </div>}
      <div className="al-card" ref={card} data-testid="loop-card" data-variant={d.variant}>
        {sent || <>
          <div className="al-card-scroll">
            <div className="al-card-tools">
              {!inbox && <Status d={d} />}
              {contextControl}
              {d.threadId && <Tool name="MessagesSquare" label="Open agent thread" onClick={openAgent} />}
              <div className="al-more" onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) showMore(false); }}>
                <Tool name="MoreHorizontal" label="More actions" aria-expanded={more} onClick={() => showMore(!more)} />
                {more && <div className="al-menu" onClick={() => showMore(false)}>
                  {d.threadId && <button type="button" onClick={jumpToContext} title={jumpLabel} aria-label={jumpLabel}>Jump to context</button>}
                  {d.threadId && <button type="button" onClick={openAgent}>Open BB Thread</button>}
                  <button type="button" onClick={copyLink}>Copy link</button>
                  {onStep && <button type="button" onClick={() => onStep(1)}>Skip for now</button>}
                </div>}
              </div>
              {!inbox && !popup && <Tool name="X" label={pending ? "Cancel" : "Close card"} onClick={onClose} />}
            </div>
            <div className="al-subject"><h2>{title}</h2>
              {d.version > 1 && <button type="button" className="al-action" onClick={() => showContext(!context)}
                title="Show changes">v{d.version}<Icon name="ChevronDown" className="al-icon" /></button>}
            </div>
            {inbox && <div className="al-meta">
              <span className="al-project">{d.projectName}</span>
              <Agent name={d.agentName} providerId={d.providerId} />{d.agentName}
              <Status d={d} />
              {d.threadId && <button type="button" className="al-action al-jump" title={jumpLabel} aria-label={jumpLabel} onClick={jumpToContext}>
                Jump to context <Icon name="ArrowUpRight" className="al-icon" />
              </button>}
            </div>}
            {subtitle && <p className="al-prompt">{subtitle}</p>}
            {context && <CatchUp d={d} title={title} subtitle={subtitle} showJump={!inbox && !!d.threadId} jumpToContext={jumpToContext} jumpLabel={jumpLabel} />}
            <HistoryBanner decision={d} />
            {d.status === "withdrawn" && <div className="al-expired al-withdrawn" data-testid="withdrawn-banner">
              <div><Icon name="X" className="al-icon" />
                <strong>Withdrawn by {d.agentName}</strong>
              </div>
              {d.withdrawnReason && !sameCopy(d.withdrawnReason, "Withdrawn") && <p>{d.withdrawnReason}</p>}
            </div>}
            {(failure || d.deliveryStatus === "failed") && <div className="al-failure" role="alert">
              {failure || d.deliveryError || "Delivery failed."}
              {d.threadId && <button type="button" className="al-action" onClick={openAgent}>Open thread</button>}
            </div>}
            <Options decision={d} title={title} selected={selected} select={select} inspect={inspect} split={split}
              instantCompare={instantCompare} oneClickStage={oneClickStage} onQuickPick={quickPick} />
            {historical && !reversing && canReverse && d.status !== "withdrawn" && <small className="al-reverse-hint">Pick another option above to reverse</small>}
            {inbox && !narrow && !split && <button className="al-outline" type="button" onClick={() => showSplit(true)}>Side view</button>}
            {(inbox || d.status !== "open") && <History d={d} />}
          </div>
          {footer}
        </>}
      </div>
    </div>
    {!receipt && (split || full) && <Inspect {...inspectProps} />}
  </div>;
}
