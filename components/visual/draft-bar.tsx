import type { CopyEditDiff, DecisionOption } from "../../lib/contract";
import { Icon } from "../ui/icon";
import { imageSource } from "./artifact";
import "./draft-bar.css";

type OptionRef = Pick<DecisionOption, "id" | "key">;

function clip(text: string, limit = 34): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > limit ? flat.slice(0, limit - 1) + "…" : flat;
}

export function copyEditLabel(edit: CopyEditDiff, options: readonly OptionRef[] = []): string {
  const opt = edit.optionId ? options.find(o => o.id === edit.optionId) : undefined;
  return opt ? `Option ${opt.key} / ${edit.label}` : edit.label;
}

export function CopyDiffStrip({
  edits, options = [], onReset,
}: {
  edits: CopyEditDiff[];
  options?: readonly OptionRef[];
  onReset: () => void;
}) {
  if (!edits.length) return null;
  return <div className="al-copy-strip" data-testid="copy-edits-strip">
    <span className="al-copy-strip-label">
      <Icon name="Type" className="al-icon" /> Copy edits ({edits.length})
    </span>
    <div className="al-copy-pills">
      {edits.map(edit => {
        const opt = edit.optionId ? options.find(o => o.id === edit.optionId) : undefined;
        const context = copyEditLabel(edit, options);
        return (
          <span key={`${edit.optionId ?? "main"}:${edit.slotId}`} className="al-copy-pill"
            title={`${context}: "${edit.before}" -> "${edit.after}"`}>
            {opt && <span className="al-copy-opt">Option {opt.key}</span>}
            <del>&ldquo;{clip(edit.before)}&rdquo;</del>
            <span className="al-copy-arrow" aria-hidden>→</span>
            <ins>&ldquo;{clip(edit.after)}&rdquo;</ins>
          </span>
        );
      })}
    </div>
    <button type="button" className="al-action al-copy-reset" onClick={onReset}>Reset</button>
  </div>;
}

export function SketchChip({ dataUri, onRemove }: { dataUri: string | null; onRemove: () => void }) {
  if (!dataUri || !imageSource(dataUri)) return null;
  return <div className="al-sketch-chip" data-testid="sketch-chip">
    <img src={dataUri} alt="Attached sketch" />
    <span>Sketch attached</span>
    <button type="button" className="al-action al-sketch-remove" onClick={onRemove}>Remove</button>
  </div>;
}

export function DraftBar({
  copyEdits, options = [], onResetCopyEdits, sketchDataUri, onRemoveSketch, hideSketch = false,
}: {
  copyEdits: CopyEditDiff[];
  options?: readonly OptionRef[];
  onResetCopyEdits: () => void;
  sketchDataUri: string | null;
  onRemoveSketch: () => void;
  hideSketch?: boolean;
}) {
  const showSketch = !hideSketch && !!sketchDataUri;
  if (!copyEdits.length && !showSketch) return null;
  return <div className="al-draft-bar" data-testid="draft-attachments">
    <CopyDiffStrip edits={copyEdits} options={options} onReset={onResetCopyEdits} />
    {showSketch && <SketchChip dataUri={sketchDataUri} onRemove={onRemoveSketch} />}
  </div>;
}
