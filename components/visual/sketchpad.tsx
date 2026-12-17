import { useCallback, useEffect, useRef, useState, type ChangeEvent, type PointerEvent } from "react";
import { Icon } from "../ui/icon";
import "./sketchpad.css";

export const SKETCH_WIDTH = 900;
export const SKETCH_HEIGHT = 520;
export const MAX_SKETCH_BYTES = 5 * 1024 * 1024;
const MAX_DATA_URI_CHARS = 7_000_000;
const MAX_UNDO_STEPS = 25;
const ACCEPTED_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);

type ToolKind = "pen" | "eraser";
type ColorId = "ink" | "blue" | "red";
type Thickness = "thin" | "thick";

type Point = { x: number; y: number };
type Stroke = { tool: ToolKind; color: string; width: number; points: Point[] };
type BackgroundLayer = { img: HTMLImageElement | null; src: string };
type Snapshot = { strokes: Stroke[]; bg: BackgroundLayer | null };

const COLORS: ReadonlyArray<{ id: ColorId; label: string; hex: string }> = [
  { id: "ink", label: "Ink", hex: "#161616" },
  { id: "blue", label: "Blue", hex: "#2563EB" },
  { id: "red", label: "Red", hex: "#DC2626" },
];

export function dataUriBytes(uri: string): number {
  const comma = uri.indexOf(",");
  if (comma < 0) return uri.length;
  const payload = uri.slice(comma + 1).replace(/\s+/g, "");
  const padding = payload.endsWith("==") ? 2 : payload.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((payload.length * 3) / 4) - padding);
}

export function readImageFileAsDataUri(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    if (file.type && !ACCEPTED_TYPES.has(file.type)) {
      reject(new Error("Only PNG, JPEG, or WebP images are supported."));
      return;
    }
    if (file.size > MAX_SKETCH_BYTES) {
      reject(new Error("Image exceeds the 5 MiB limit."));
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const value = typeof reader.result === "string" ? reader.result : "";
      if (!value || !/^data:image\/(?:png|jpeg|webp);base64,/i.test(value)) {
        reject(new Error("Image could not be read."));
        return;
      }
      if (dataUriBytes(value) > MAX_SKETCH_BYTES || value.length > MAX_DATA_URI_CHARS) {
        reject(new Error("Image exceeds the 5 MiB limit."));
        return;
      }
      resolve(value);
    };
    reader.onerror = () => reject(new Error("Image could not be read."));
    reader.readAsDataURL(file);
  });
}

function drawFit(ctx: CanvasRenderingContext2D, img: HTMLImageElement, w: number, h: number) {
  const iw = img.naturalWidth || img.width;
  const ih = img.naturalHeight || img.height;
  if (!iw || !ih) return;
  const scale = Math.min(w / iw, h / ih);
  const dw = iw * scale;
  const dh = ih * scale;
  ctx.drawImage(img, (w - dw) / 2, (h - dh) / 2, dw, dh);
}

function isUntaintedImage(img: HTMLImageElement): boolean {
  try {
    const probe = document.createElement("canvas");
    probe.width = 2;
    probe.height = 2;
    const pctx = probe.getContext?.("2d");
    if (!pctx) return true;
    pctx.drawImage(img, 0, 0, 2, 2);
    probe.toDataURL("image/png");
    return true;
  } catch {
    return false;
  }
}

function paintStrokes(ctx: CanvasRenderingContext2D, strokes: Stroke[]) {
  for (const stroke of strokes) {
    if (!stroke.points.length) continue;
    ctx.save();
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.lineWidth = stroke.width;
    if (stroke.tool === "eraser") {
      ctx.globalCompositeOperation = "destination-out";
      ctx.strokeStyle = "#000000";
      ctx.fillStyle = "#000000";
    } else {
      ctx.globalCompositeOperation = "source-over";
      ctx.strokeStyle = stroke.color;
      ctx.fillStyle = stroke.color;
    }
    if (stroke.points.length === 1) {
      ctx.beginPath();
      ctx.arc(stroke.points[0].x, stroke.points[0].y, stroke.width / 2, 0, Math.PI * 2);
      ctx.fill();
    } else {
      ctx.beginPath();
      ctx.moveTo(stroke.points[0].x, stroke.points[0].y);
      for (let i = 1; i < stroke.points.length; i++) {
        ctx.lineTo(stroke.points[i].x, stroke.points[i].y);
      }
      ctx.stroke();
    }
    ctx.restore();
  }
}

export type SketchpadProps = {
  backgroundUrl?: string;
  initialSketchUri?: string | null;
  onAttach: (dataUri: string) => void;
  onCancel: () => void;
};

export function Sketchpad({ backgroundUrl, initialSketchUri, onAttach, onCancel }: SketchpadProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const strokeLayerRef = useRef<HTMLCanvasElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [tool, setTool] = useState<ToolKind>("pen");
  const [color, setColor] = useState<ColorId>("ink");
  const [thickness, setThickness] = useState<Thickness>("thin");
  const [error, setError] = useState("");
  const [hint, setHint] = useState("");

  const strokesRef = useRef<Stroke[]>([]);
  const bgRef = useRef<BackgroundLayer | null>(null);
  const undoRef = useRef<Snapshot[]>([]);
  const activeStrokeRef = useRef<Stroke | null>(null);
  const [undoDepth, setUndoDepth] = useState(0);
  const [hasInk, setHasInk] = useState(false);

  const redraw = useCallback(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext?.("2d");
    if (!canvas || !ctx) return;
    ctx.save();
    ctx.globalCompositeOperation = "source-over";
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, SKETCH_WIDTH, SKETCH_HEIGHT);
    if (bgRef.current?.img) drawFit(ctx, bgRef.current.img, SKETCH_WIDTH, SKETCH_HEIGHT);
    const list = activeStrokeRef.current ? [...strokesRef.current, activeStrokeRef.current] : strokesRef.current;
    if (list.length) {
      let layer = strokeLayerRef.current;
      if (!layer) {
        layer = document.createElement("canvas");
        layer.width = SKETCH_WIDTH;
        layer.height = SKETCH_HEIGHT;
        strokeLayerRef.current = layer;
      }
      const sctx = layer.getContext?.("2d");
      if (sctx) {
        sctx.clearRect(0, 0, SKETCH_WIDTH, SKETCH_HEIGHT);
        paintStrokes(sctx, list);
        ctx.drawImage(layer, 0, 0);
      } else {
        paintStrokes(ctx, list);
      }
    }
    ctx.restore();
  }, []);

  const syncFlags = useCallback(() => {
    setUndoDepth(undoRef.current.length);
    setHasInk(strokesRef.current.length > 0 || !!bgRef.current);
  }, []);

  const pushHistory = useCallback(() => {
    undoRef.current = [
      ...undoRef.current.slice(-(MAX_UNDO_STEPS - 1)),
      { strokes: strokesRef.current.map(s => ({ ...s, points: [...s.points] })), bg: bgRef.current },
    ];
    setUndoDepth(undoRef.current.length);
  }, []);

  const loadImageUri = useCallback((uri: string, recordUndo: boolean) => {
    if (recordUndo) pushHistory();
    setError("");
    setHint("");
    const layer: BackgroundLayer = { img: null, src: uri };
    bgRef.current = layer;
    if (recordUndo) strokesRef.current = [];
    syncFlags();
    const img = new Image();
    img.onload = () => {
      if (bgRef.current !== layer) return;
      if (!isUntaintedImage(img)) {
        bgRef.current = null;
        syncFlags();
        redraw();
        return;
      }
      layer.img = img;
      redraw();
    };
    img.onerror = () => {
      if (bgRef.current !== layer) return;
      bgRef.current = null;
      syncFlags();
      redraw();
    };
    img.src = uri;
    redraw();
  }, [pushHistory, redraw, syncFlags]);

  // Load initial sketch or artifact background image cleanly.
  useEffect(() => {
    const source = initialSketchUri || backgroundUrl;
    if (!source) {
      redraw();
      return;
    }
    let cancelled = false;
    if (initialSketchUri) {
      bgRef.current = { img: null, src: initialSketchUri };
      syncFlags();
    }
    const img = new Image();
    try {
      const parsed = new URL(source, location.href);
      if (parsed.origin !== location.origin && !source.startsWith("data:")) {
        img.crossOrigin = "anonymous";
      }
    } catch { /* Same-origin or data URI. */ }
    img.onload = () => {
      if (cancelled) return;
      if (!isUntaintedImage(img)) {
        // Cross-origin image would taint toDataURL; fall back to clean canvas.
        redraw();
        return;
      }
      bgRef.current = { img, src: source };
      syncFlags();
      redraw();
    };
    img.onerror = () => { if (!cancelled) redraw(); };
    img.src = source;
    redraw();
    return () => { cancelled = true; };
  }, [backgroundUrl, initialSketchUri, redraw, syncFlags]);

  const ingestFile = useCallback(async (file: Blob) => {
    setError("");
    setHint("");
    try {
      const uri = await readImageFileAsDataUri(file);
      loadImageUri(uri, true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Image could not be loaded.");
    }
  }, [loadImageUri]);

  const undo = useCallback(() => {
    const prev = undoRef.current.pop();
    if (!prev) return;
    strokesRef.current = prev.strokes;
    bgRef.current = prev.bg;
    setError("");
    syncFlags();
    redraw();
  }, [redraw, syncFlags]);

  const clear = useCallback(() => {
    if (!strokesRef.current.length && !bgRef.current) return;
    pushHistory();
    strokesRef.current = [];
    bgRef.current = null;
    setError("");
    syncFlags();
    redraw();
  }, [pushHistory, redraw, syncFlags]);

  // Global Cmd/Ctrl+V clipboard image paste & Cmd/Ctrl+Z undo while Sketchpad is active.
  useEffect(() => {
    function onPaste(event: ClipboardEvent) {
      const items = Array.from(event.clipboardData?.items ?? []);
      const imageItem = items.find(item => item.type.startsWith("image/"));
      const file = imageItem?.getAsFile() ?? Array.from(event.clipboardData?.files ?? []).find(f => f.type.startsWith("image/"));
      if (!file) return;
      event.preventDefault();
      void ingestFile(file);
    }
    function onKeyDown(event: KeyboardEvent) {
      if ((event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "z") {
        if (!undoRef.current.length) return;
        event.preventDefault();
        undo();
      }
    }
    window.addEventListener("paste", onPaste);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("paste", onPaste);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [ingestFile, undo]);

  async function pasteFromClipboard() {
    setError("");
    setHint("");
    const read = navigator.clipboard?.read;
    if (typeof read !== "function") {
      setHint("Press Cmd+V to paste an image");
      return;
    }
    try {
      const items = await read.call(navigator.clipboard);
      for (const item of items) {
        const type = item.types.find(t => ACCEPTED_TYPES.has(t));
        if (!type) continue;
        const blob = await item.getType(type);
        await ingestFile(blob);
        return;
      }
      setHint("Copy an image first, then paste it here.");
    } catch {
      setHint("Press Cmd+V to paste an image");
    }
  }

  function handleFileChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (file) void ingestFile(file);
  }

  function pointFor(event: PointerEvent<HTMLCanvasElement>): Point {
    const canvas = canvasRef.current!;
    const rect = canvas.getBoundingClientRect();
    const w = rect.width || SKETCH_WIDTH;
    const h = rect.height || SKETCH_HEIGHT;
    return {
      x: Math.max(0, Math.min(SKETCH_WIDTH, ((event.clientX - rect.left) / w) * SKETCH_WIDTH)),
      y: Math.max(0, Math.min(SKETCH_HEIGHT, ((event.clientY - rect.top) / h) * SKETCH_HEIGHT)),
    };
  }

  function onPointerDown(event: PointerEvent<HTMLCanvasElement>) {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    setError("");
    setHint("");
    const hex = COLORS.find(c => c.id === color)?.hex ?? "#161616";
    const width = tool === "eraser" ? (thickness === "thick" ? 28 : 14) : (thickness === "thick" ? 8 : 3);
    activeStrokeRef.current = { tool, color: hex, width, points: [pointFor(event)] };
    redraw();
  }

  function onPointerMove(event: PointerEvent<HTMLCanvasElement>) {
    if (!activeStrokeRef.current) return;
    activeStrokeRef.current.points.push(pointFor(event));
    redraw();
  }

  function finishStroke() {
    const stroke = activeStrokeRef.current;
    if (!stroke) return;
    activeStrokeRef.current = null;
    pushHistory();
    strokesRef.current = [...strokesRef.current, stroke];
    syncFlags();
    redraw();
  }

  function attach() {
    setError("");
    const canvas = canvasRef.current;
    if (!canvas) return;
    let uri = "";
    try {
      const ctx = canvas.getContext?.("2d");
      if (ctx) {
        redraw();
        uri = canvas.toDataURL("image/png");
      } else {
        const exported = typeof canvas.toDataURL === "function" ? canvas.toDataURL("image/png") : "";
        uri = exported && exported !== "data:," ? exported : (bgRef.current?.src ?? "");
      }
    } catch {
      // If an external image tainted the canvas unexpectedly, drop background and re-export strokes cleanly.
      bgRef.current = null;
      redraw();
      try {
        uri = canvas.toDataURL("image/png");
      } catch {
        setError("Sketch could not be exported.");
        return;
      }
    }
    if (!uri || !/^data:image\/(?:png|jpeg|webp);base64,/i.test(uri)) {
      setError("Draw or paste an image first.");
      return;
    }
    if (dataUriBytes(uri) > MAX_SKETCH_BYTES || uri.length > MAX_DATA_URI_CHARS) {
      setError("Image exceeds the 5 MiB limit.");
      return;
    }
    onAttach(uri);
  }

  return <div className="al-sketchpad" data-testid="sketchpad">
    <div className="al-sketch-toolbar" role="toolbar" aria-label="Drawing tools">
      <div className="al-sketch-group" role="group" aria-label="Tool">
        <button type="button" className="al-action" aria-pressed={tool === "pen"} onClick={() => setTool("pen")}>
          <Icon name="Pencil" className="al-icon" /> Pen
        </button>
        <button type="button" className="al-action" aria-pressed={tool === "eraser"} onClick={() => setTool("eraser")}>
          <Icon name="Eraser" className="al-icon" /> Eraser
        </button>
      </div>
      <div className="al-sketch-group" role="group" aria-label="Color">
        {COLORS.map(item => (
          <button key={item.id} type="button" className="al-swatch" data-color={item.id}
            aria-label={item.label} title={item.label} aria-pressed={color === item.id}
            onClick={() => { setColor(item.id); setTool("pen"); }} />
        ))}
      </div>
      <div className="al-sketch-group" role="group" aria-label="Stroke width">
        <button type="button" className="al-action" aria-pressed={thickness === "thin"} onClick={() => setThickness("thin")}>Thin</button>
        <button type="button" className="al-action" aria-pressed={thickness === "thick"} onClick={() => setThickness("thick")}>Thick</button>
      </div>
      <div className="al-sketch-group" role="group" aria-label="Image">
        <button type="button" className="al-action" onClick={() => { void pasteFromClipboard(); }}>
          <Icon name="Clipboard" className="al-icon" /> Paste
        </button>
        <button type="button" className="al-action" onClick={() => fileInputRef.current?.click()}>
          <Icon name="ImagePlus" className="al-icon" /> Upload
        </button>
        <input ref={fileInputRef} type="file" accept="image/png,image/jpeg,image/webp" className="sr-only"
          aria-label="Upload image" onChange={handleFileChange} />
      </div>
      <div className="al-sketch-group" role="group" aria-label="Canvas history">
        <button type="button" className="al-action" disabled={undoDepth === 0} onClick={undo}>
          <Icon name="Undo2" className="al-icon" /> Undo
        </button>
        <button type="button" className="al-action" disabled={!hasInk} onClick={clear}>
          <Icon name="Trash2" className="al-icon" /> Clear
        </button>
      </div>
    </div>
    <div className="al-sketch-stage">
      <canvas ref={canvasRef} className="al-sketch-canvas" width={SKETCH_WIDTH} height={SKETCH_HEIGHT}
        aria-label="Sketch canvas" data-tool={tool}
        onPointerDown={onPointerDown} onPointerMove={onPointerMove}
        onPointerUp={finishStroke} onPointerCancel={finishStroke} />
    </div>
    <div className="al-sketch-footer">
      <span className="al-sketch-status" role={error ? "alert" : "status"}>
        {error || hint || "Draw on the canvas or press Cmd+V to paste a screenshot"}
      </span>
      <div className="al-sketch-actions">
        <button type="button" className="al-action" onClick={onCancel}>Cancel</button>
        <button type="button" className="al-primary" disabled={!hasInk} onClick={attach}>Attach sketch</button>
      </div>
    </div>
  </div>;
}
