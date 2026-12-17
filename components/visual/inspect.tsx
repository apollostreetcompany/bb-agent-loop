import { useEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { toast } from "sonner";
import type { CommentPin, CopyEditDiff, DecisionDetail, DecisionOption, VisualArtifact } from "../../lib/contract";
import { usePortalScopeProps } from "../../lib/portal-scope";
import { decisionCopy, editable, relative, sameCopy, Tool } from "../shared/controls";
import { requestKey, type Actions } from "../shared/decisions";
import { Icon } from "../ui/icon";
import { Artifact, artifactTitle, imageSource, keyFor } from "./artifact";
import { DraftBar } from "./draft-bar";
import type { CopyEditNotification, PreviewThemeInput } from "./frame";
import { Sketchpad } from "./sketchpad";
import "./inspect.css";

export type InspectMode = "interact" | "edit" | "comment" | "draw";
type Draft = Pick<CommentPin, "optionId" | "xPct" | "yPct" | "viewportW" | "viewportH" | "text"> & {
  editing?: string;
};
type InspectProps = {
  decision: DecisionDetail;
  artifact: VisualArtifact;
  option?: DecisionOption;
  actions: Actions;
  fullscreen: boolean;
  initialMode?: InspectMode;
  projectTheme?: PreviewThemeInput | null;
  copyEdits?: CopyEditDiff[];
  copyResetKey?: number;
  sketchDataUri?: string | null;
  onCopyEdit?: (optionId: string | null, edit: CopyEditNotification) => void;
  onCopyEditError?: (message: string) => void;
  onResetCopyEdits?: () => void;
  onSketchChange?: (dataUri: string | null) => void;
  onFull: (mode?: InspectMode) => void;
  onClose: () => void;
  onOption: (id: string | null) => void;
  onSend: (note: string) => void;
};
const devices = { Desktop: "Monitor", Tablet: "Tablet", Mobile: "Smartphone" };
type Device = keyof typeof devices;
const percent = (n: number) => Math.max(0, Math.min(100, n * 100));
const pixels = (n: number) => Math.max(1, Math.min(10_000, Math.round(n)));

export function Inspect({
  decision: d, artifact, option, actions, fullscreen, initialMode = "interact", projectTheme,
  copyEdits = [], copyResetKey = 0, sketchDataUri = null, onCopyEdit, onCopyEditError, onResetCopyEdits, onSketchChange,
  onFull, onClose, onOption, onSend,
}: InspectProps) {
  const scope = usePortalScopeProps();
  const readOnly = d.status === "decided" || d.status === "reversed" || d.status === "withdrawn";
  const expired = d.status === "expired";
  const canEditCopy = !readOnly && !expired && artifact.kind === "html";
  const canComment = !readOnly;
  const canDraw = !readOnly && !expired;
  const clampMode = (requested: InspectMode): InspectMode => {
    if (requested === "edit" && !canEditCopy) return "interact";
    if (requested === "comment" && !canComment) return "interact";
    if (requested === "draw" && !canDraw) return "interact";
    return requested;
  };
  const [device, setDevice] = useState<Device>("Desktop");
  const [mode, setMode] = useState<InspectMode>(() => clampMode(initialMode));
  const [drawer, showDrawer] = useState(false);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [note, setNote] = useState("");
  const [focused, focus] = useState<string>();
  const draftField = useRef<HTMLTextAreaElement>(null);
  const plane = useRef<HTMLDivElement>(null);
  const popover = useRef<HTMLFormElement>(null);
  const pins = d.commentPins;
  const open = pins.filter(pin => !pin.resolved);
  const count = open.length;
  const saving = actions.add.isPending || actions.update.isPending;
  const canSendComments = !readOnly;
  const hasDraftFeedback = expired ? count > 0 : (count > 0 || copyEdits.length > 0 || !!sketchDataUri);
  const canSend = canSendComments && hasDraftFeedback && !saving && !actions.send.isPending && !draft;
  const commenting = mode === "comment" && canComment;
  const drawing = mode === "draw" && canDraw;
  const editingCopy = mode === "edit" && canEditCopy;
  const { title } = decisionCopy(d.subject, d.header);
  const explicitTitle = artifactTitle(artifact) ||
    (artifact.kind === "code" || artifact.kind === "diff" ? artifact.filename?.trim() : undefined);
  const distinctTitle = explicitTitle && !sameCopy(explicitTitle, title) ? explicitTitle : "";
  const accessibleTitle = explicitTitle || title;
  const visibleTitle = fullscreen ? accessibleTitle : distinctTitle;
  const imageBackgroundUrl = artifact.kind === "image" && imageSource(artifact.assetUrl) ? artifact.assetUrl : undefined;

  useEffect(() => {
    setMode(clampMode(initialMode));
  }, [initialMode]);

  useEffect(() => {
    setMode(current => clampMode(current));
  }, [canEditCopy, canComment, canDraw]);

  useEffect(() => {
    if (draft) {
      draftField.current?.focus({ preventScroll: true });
      popover.current?.scrollIntoView?.({ block: "nearest" });
    }
  }, [!!draft, draft?.editing, fullscreen]);

  function switchMode(next: InspectMode) {
    if (draft && next !== "comment") {
      draftField.current?.focus();
      return;
    }
    setMode(clampMode(next));
  }

  function place(e: MouseEvent<HTMLButtonElement>) {
    if (draft) { draftField.current?.focus(); return; }
    const { left, top, width, height } = e.currentTarget.getBoundingClientRect();
    const keyboard = !e.detail && !e.clientX && !e.clientY;
    setDraft({
      optionId: option?.id ?? null,
      xPct: keyboard || !width ? 50 : percent((e.clientX - left) / width),
      yPct: keyboard || !height ? 50 : percent((e.clientY - top) / height),
      viewportW: pixels(width), viewportH: pixels(height), text: "",
    });
  }

  function locate(pin: CommentPin, edit = false, reply = false) {
    if (draft) { draftField.current?.focus(); return; }
    if (pin.optionId !== (option?.id ?? null)) onOption(pin.optionId);
    focus(pin.id);
    setMode("comment");
    if (edit || reply) {
      const { optionId, xPct, yPct, viewportW, viewportH } = pin;
      setDraft({ optionId, xPct, yPct, viewportW, viewportH,
        text: edit ? pin.text : `@${pin.author} `, editing: edit ? pin.id : undefined });
      if (!fullscreen || window.innerWidth < 760) showDrawer(false);
    } else {
      requestAnimationFrame(() => {
        const markers = plane.current?.querySelectorAll<HTMLElement>("[data-pin-id]");
        Array.from(markers ?? []).find(el => el.dataset.pinId === pin.id)?.scrollIntoView?.({ block: "nearest" });
      });
    }
  }

  async function save() {
    if (!draft?.text.trim() || saving) return;
    const { editing, ...pin } = draft;
    const text = pin.text.trim();
    const pinId = editing ?? requestKey();
    setDraft(null);
    focus(pinId);
    showDrawer(true);
    try {
      if (editing) await actions.update.mutate({ decisionId: d.id, pinId, text });
      else await actions.add.mutate({ decisionId: d.id, pinId, ...pin, text });
    } catch {
      setDraft(draft);
      showDrawer(false);
      toast.error("Comment couldn’t be saved. Try again.", { position: "top-center" });
    }
  }

  function update(pin: CommentPin, remove = false) {
    if (saving) return;
    void actions.update.mutate({ decisionId: d.id, pinId: pin.id, ...(remove ? { remove } : { resolved: !pin.resolved }) })
      .catch(() => toast.error("Comment couldn’t be updated.", { position: "top-center" }));
  }

  function escape(event: globalThis.KeyboardEvent) {
    event.preventDefault();
    if (editable(event.target) && event.target instanceof HTMLElement) event.target.blur();
    else if (draft) setDraft(null);
    else if (drawer) showDrawer(false);
    else if (drawing) setMode("interact");
    else if (fullscreen) onClose();
    else setMode("interact");
  }
  function keys(e: KeyboardEvent) {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.altKey) {
      e.preventDefault();
      if (draft) void save();
      else if (canSend) onSend(note);
    } else if (e.key === "Escape" && !fullscreen && !e.metaKey && !e.ctrlKey && !e.altKey) {
      escape(e.nativeEvent);
    }
  }

  const localOnly = !d.threadId && !d.memberAddress;
  const hasAttachments = !expired && (copyEdits.length > 0 || !!sketchDataUri);
  const sendLabel = count > 0 && !hasAttachments
    ? (localOnly
      ? `Save ${count} ${count === 1 ? "comment" : "comments"}`
      : `Send ${count} ${count === 1 ? "comment" : "comments"} to ${d.agentName}`)
    : (localOnly ? "Save feedback" : `Send feedback to ${d.agentName}`);

  const content = <div className="al-inspect" data-full={fullscreen} data-mode={mode} onKeyDown={keys}>
    <div className="al-inspect-bar">
      <div className="al-art-title" title={visibleTitle || undefined}>{visibleTitle}</div>
      {!drawing && <div className="al-devices" role="group" aria-label="Viewport">
        {(Object.keys(devices) as Device[]).map(label => <Tool key={label} name={devices[label]} label={label}
          aria-pressed={device === label} onClick={() => setDevice(label)} />)}
      </div>}
      <div className="al-inspect-tools">
        {!fullscreen && canEditCopy && <button className="al-action" type="button" onClick={() => onFull("edit")}>
          <Icon name="Type" className="al-icon" /> Edit copy
        </button>}
        <button className="al-action" type="button" aria-expanded={drawer} onClick={() => showDrawer(!drawer)}>
          <Icon name="MessageCircle" className="al-icon" /> Comments ({count})
        </button>
        {!fullscreen && <button className="al-action" type="button" onClick={() => onFull(mode)}>
          <Icon name="Maximize2" className="al-icon" /> Full screen
        </button>}
        <Tool name="X" label={fullscreen ? "Close full screen" : "Close preview"} onClick={onClose} />
      </div>
    </div>
    {!expired && (copyEdits.length > 0 || !!sketchDataUri) && <div className="al-inspect-drafts">
      <DraftBar copyEdits={copyEdits} options={d.options} onResetCopyEdits={() => onResetCopyEdits?.()}
        sketchDataUri={sketchDataUri} onRemoveSketch={() => onSketchChange?.(null)} />
    </div>}
    <div className="al-inspect-layout" data-drawer={drawer}>
      <div className="al-viewport">
        <div className="al-viewport-scroll" hidden={drawing}>
          <div className="al-plane" ref={plane} data-device={device} data-kind={artifact.kind}>
            <div inert={commenting} className="al-plane-content">
              <Artifact artifact={artifact} title={accessibleTitle} cacheKey={keyFor(d, option)} priority hideTitle
                editMode={editingCopy} readOnly={readOnly || expired} projectTheme={projectTheme} copyResetKey={copyResetKey}
                onCopyEdit={canEditCopy && onCopyEdit ? (edit => onCopyEdit(option?.id ?? null, edit)) : undefined}
                onCopyEditError={canEditCopy ? onCopyEditError : undefined} />
            </div>
            {commenting && <>
              <button type="button" data-testid="comment-pin-layer" className="al-pin-layer"
                aria-label="Place a comment" onClick={place} />
              {pins.map((pin, index) => !pin.resolved && pin.optionId === (option?.id ?? null) &&
                <button key={pin.id} type="button" data-pin-id={pin.id} className="al-marker"
                  style={{ left: `${pin.xPct}%`, top: `${pin.yPct}%` }} title={pin.text} aria-pressed={pin.id === focused}
                  aria-label={`Comment ${index + 1}: ${pin.text}`} onClick={() => { focus(pin.id); showDrawer(true); }}>
                  {index + 1}
                </button>)}
              {draft && <>
                {!draft.editing && <span className="al-marker" style={{ left: `${draft.xPct}%`, top: `${draft.yPct}%` }}>{pins.length + 1}</span>}
                <form ref={popover} className="al-pin-composer" aria-label="Pin comment"
                  style={{ left: `clamp(8px, calc(${draft.xPct}% - 120px), max(8px, 100% - 268px))`,
                    top: `clamp(6px, calc(${draft.yPct}% + 8px), max(6px, 100% - 140px))` }}
                  onSubmit={e => { e.preventDefault(); void save(); }}>
                  <textarea ref={draftField} aria-label="Comment text" placeholder="What should change here?"
                    className="al-field" maxLength={2000} rows={2} value={draft.text}
                    onChange={e => setDraft({ ...draft, text: e.target.value })} />
                  <div><button type="button" className="al-action" onClick={() => setDraft(null)}>Cancel</button>
                    <button className="al-primary" disabled={!draft.text.trim() || saving}>{draft.editing ? "Save" : "Add comment"}</button>
                  </div>
                </form>
              </>}
            </>}
          </div>
        </div>
        {drawing && <div className="al-draw-stage">
          <Sketchpad backgroundUrl={imageBackgroundUrl} initialSketchUri={sketchDataUri}
            onAttach={uri => { onSketchChange?.(uri); setMode("interact"); }}
            onCancel={() => setMode("interact")} />
        </div>}
        {!readOnly && <div role="group" aria-label="Preview mode" className="al-mode">
          <button type="button" aria-pressed={mode === "interact"} onClick={() => switchMode("interact")}>
            <Icon name="MousePointer2" className="al-icon" /> Interact
          </button>
          {canEditCopy && <button type="button" aria-pressed={mode === "edit"} onClick={() => switchMode("edit")}>
            <Icon name="Type" className="al-icon" /> Edit
          </button>}
          {canComment && <button type="button" aria-pressed={mode === "comment"} onClick={() => switchMode("comment")}>
            <Icon name="MessageCircle" className="al-icon" /> Comment
          </button>}
          {canDraw && <button type="button" aria-pressed={mode === "draw"} onClick={() => switchMode("draw")}>
            <Icon name="Pencil" className="al-icon" /> Draw
          </button>}
        </div>}
      </div>
      {drawer && <aside className="al-comments" aria-label="Comments">
        <div className="al-comments-bar"><strong>Comments ({pins.length})</strong>
          <Tool name="X" label="Close comments" onClick={() => showDrawer(false)} /></div>
        <div className="al-comment-list">
          {!pins.length && (readOnly
            ? <p className="al-comment-empty">No comments</p>
            : <button type="button" className="al-outline" onClick={() => { setMode("comment"); showDrawer(false); }}>Place a comment</button>)}
          {pins.map((pin, index) => <article className="al-comment" key={pin.id} data-focused={focused === pin.id} data-resolved={pin.resolved}>
            <div>
              {readOnly || pin.resolved
                ? <span className="al-pin-ref"><span>{index + 1}</span>{pin.author}</span>
                : <button type="button" className="al-pin-ref" onClick={() => locate(pin)} title="Show pin">
                    <span>{index + 1}</span>{pin.author}
                  </button>}
              <time title={new Date(pin.createdAt).toLocaleString()}>{relative(pin.createdAt)}</time>
              {!readOnly && <>
                <Tool name="Reply" label={`Reply to comment ${index + 1}`} onClick={() => locate(pin, false, true)} />
                <Tool name={pin.resolved ? "Undo2" : "Check"} label={`${pin.resolved ? "Reopen" : "Resolve"} comment ${index + 1}`}
                  onClick={() => update(pin)} disabled={saving} />
              </>}
            </div>
            <p>{pin.text}</p>
            {(pin.resolved || !readOnly) && <div className="al-comment-controls">
              {pin.resolved && <span>Resolved</span>}
              {!readOnly && <>
                <button type="button" onClick={() => locate(pin, true)}>Edit</button>
                <button type="button" disabled={saving} onClick={() => update(pin, true)}>Remove</button>
              </>}
            </div>}
          </article>)}
        </div>
        {canSendComments && hasDraftFeedback && <form onSubmit={e => { e.preventDefault(); if (canSend) onSend(note); }} className="al-send-comments">
          <textarea value={note} className="al-field" maxLength={4000} rows={2} placeholder="Add a note" aria-label="Comment note"
            onChange={e => setNote(e.target.value)} />
          <button className="al-outline" disabled={!canSend}>{sendLabel} <kbd className="al-return">⌘⏎</kbd></button>
        </form>}
      </aside>}
    </div>
  </div>;
  if (!fullscreen) return content;
  return <Dialog.Root open onOpenChange={open => { if (!open) onClose(); }}>
    <Dialog.Portal>
      <Dialog.Content {...scope} data-al-root="" className="al-full" data-testid="artifact-fullscreen"
        aria-describedby={undefined} onEscapeKeyDown={escape}>
        <Dialog.Title className="sr-only">Inspect {accessibleTitle}</Dialog.Title>
        {content}
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}
