import { useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { ProjectPreviewTheme, VisualArtifact } from "../../lib/contract";
import "./frame.css";

type Html = Extract<VisualArtifact, { kind: "html" }>;
export type CopyEditNotification = {
  slotId: string;
  label: string;
  before: string;
  after: string;
};
export type PreviewThemeInput = Pick<ProjectPreviewTheme, "lightCss" | "darkCss" | "customCss"> & {
  source?: ProjectPreviewTheme["source"];
};
type FrameProps = {
  artifact: Html | Extract<VisualArtifact, { kind: "preview_url" }>;
  cacheKey: string;
  title: string;
  thumbnail?: boolean;
  priority?: boolean;
  editMode?: boolean;
  readOnly?: boolean;
  projectTheme?: PreviewThemeInput | null;
  copyResetKey?: number;
  onCopyEdit?: (edit: CopyEditNotification) => void;
  onCopyEditError?: (message: string) => void;
};

export function safePreviewUrl(url: string): boolean {
  if (/[\x00-\x20\\\x7f]/.test(url)) return false;
  try {
    if (/^https?:\/\/[^/?#]/i.test(url)) {
      const parsed = new URL(url);
      return !!parsed.hostname && !parsed.username && !parsed.password;
    }
    if (!url.startsWith("/api/v1/plugins/")) return false;
    const path = url.split(/[?#]/, 1)[0];
    return !/%(?:2e|2f|5c|25|00)/i.test(path) && new URL(url, "https://local.invalid").pathname === path;
  } catch {
    return false;
  }
}

const variableNames = [
  "background", "foreground", "card", "card-foreground", "muted", "muted-foreground",
  "subtle-foreground", "border", "primary", "primary-foreground", "secondary",
  "secondary-foreground", "accent", "accent-foreground", "surface-raised", "surface-recessed",
  "input", "ring", "success", "warning", "warning-text", "destructive", "destructive-text",
  "radius", "font-sans", "font-mono", "chart-1", "chart-2", "chart-3", "chart-4", "chart-5",
];
function readTheme() {
  const root = document.documentElement;
  const style = getComputedStyle(root);
  const theme = root.classList.contains("dark") ? "dark" : "light";
  const variables: Record<string, string> = {};
  let css = "color-scheme:" + theme + ";";
  for (const name of variableNames) {
    const key = "--" + name;
    const value = style.getPropertyValue(key).trim().replace(/[;{}<>]/g, "");
    if (!value) continue;
    variables[key] = value;
    css += key + ":" + value + ";";
  }
  return { css, params: { theme, styles: { variables } } };
}

let snapshot: ReturnType<typeof readTheme> | undefined;
let observer: MutationObserver | undefined;
const subscribers = new Set<() => void>();
const getTheme = () => snapshot ??= readTheme();

function subscribe(notify: () => void) {
  subscribers.add(notify);
  if (!observer) {
    observer = new MutationObserver(() => {
      const next = readTheme();
      if (snapshot?.css === next.css) return;
      snapshot = next;
      subscribers.forEach(fn => fn());
    });
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "style"] });
    observer.observe(document.head, { childList: true, subtree: true, characterData: true });
  }
  return () => {
    subscribers.delete(notify);
    if (!subscribers.size) {
      observer?.disconnect();
      observer = undefined;
      snapshot = undefined;
    }
  };
}

const themeMethod = "ui/notifications/host-context-changed";
const sizeMethod = "ui/notifications/size-changed";
const editModeMethod = "ui/notifications/edit-mode";
const copyEditMethod = "ui/notifications/copy-edit";
const copyResetMethod = "ui/notifications/copy-reset";

function sanitizeStyleText(css: string): string {
  return css.replace(/<\/style/gi, "").trim();
}

function wrapTokenBlock(raw: string, selector: string): string {
  const clean = sanitizeStyleText(raw);
  if (!clean) return "";
  const wrapped = /^(?:html(?:\.dark|:not\(\.dark\))?|:root)\s*\{([^{}]*)\}\s*$/i.exec(clean);
  if (wrapped) {
    const inner = wrapped[1].trim();
    return inner ? `${selector}{${inner}}` : "";
  }
  if (clean.includes("{")) return clean;
  return `${selector}{${clean}}`;
}

export function buildProjectThemeCss(theme?: PreviewThemeInput | null): string {
  if (!theme || theme.source === "none") return "";
  const light = sanitizeStyleText(theme.lightCss);
  const dark = sanitizeStyleText(theme.darkCss);
  const custom = sanitizeStyleText(theme.customCss);
  if (!light && !dark && !custom) return "";
  const parts: string[] = [];
  if (light) parts.push(wrapTokenBlock(light, "html:not(.dark)"));
  if (dark) parts.push(wrapTokenBlock(dark, "html.dark"));
  if (custom) parts.push(custom);
  return parts.filter(Boolean).join("");
}

// Runs only inside the opaque frame. No navigation requests are accepted by BB.
function makeBridge(readOnly: boolean) {
  return `<script>(function () {
  const root = document.documentElement;
  const rules = document.getElementById("bb-theme").sheet.cssRules[0].style;
  const readOnly = ${readOnly ? "true" : "false"};
  if (readOnly) root.dataset.bbReadonly = "true";
  root.classList.toggle("dark", rules.colorScheme === "dark");
  const leafSelector = "h1,h2,h3,h4,h5,h6,p,a,button,li,dt,dd,figcaption,label,td,th";
  const blockChildSelector = "div,p,section,article,header,footer,main,nav,aside,ul,ol,li,table,thead,tbody,tr,td,th,h1,h2,h3,h4,h5,h6,form,fieldset,blockquote,pre,figure,figcaption,dl,dt,dd,a,button,input,textarea,select,img,svg,video,canvas,[data-copy-slot]";
  const tagLabels = {
    h1: "Heading 1", h2: "Heading 2", h3: "Heading 3", h4: "Heading 4", h5: "Heading 5", h6: "Heading 6",
    p: "Paragraph", a: "Link", button: "Button", li: "List item", dt: "Term", dd: "Description",
    figcaption: "Caption", label: "Label", td: "Table cell", th: "Table header"
  };
  const normalizeText = s => String(s || "").replace(/\\r\\n?/g, "\\n").split("\\n").map(l => l.replace(/\\s+/g, " ").trim()).filter(Boolean).join("\\n");
  const originals = new WeakMap();
  const edited = new Set();
  let editMode = false;
  let activeEl = null;
  let preSessionText = "";

  function isLeafText(el) {
    if (!el || !el.matches?.(leafSelector)) return false;
    if (el.closest?.("[data-copy-slot]")) return false;
    if (el.querySelector?.(blockChildSelector)) return false;
    return normalizeText(el.textContent).length > 0;
  }
  function markLeaves() {
    if (readOnly) return;
    for (const prev of document.querySelectorAll("[data-bb-editable]")) prev.removeAttribute("data-bb-editable");
    if (!editMode) return;
    for (const el of document.querySelectorAll(leafSelector)) {
      if (isLeafText(el)) el.setAttribute("data-bb-editable", "true");
    }
  }
  function slotMeta(el) {
    const explicit = (el.getAttribute("data-copy-slot") || "").trim();
    if (explicit) {
      const slotId = explicit.slice(0, 120);
      const label = (el.getAttribute("data-copy-label") || el.getAttribute("aria-label") || slotId).trim().slice(0, 120) || slotId;
      return { slotId, label };
    }
    const tag = el.tagName.toLowerCase();
    const sameTag = Array.from(document.querySelectorAll(tag));
    const index = Math.max(1, sameTag.indexOf(el) + 1);
    const idAttr = (el.getAttribute("id") || "").trim();
    const slotId = (idAttr ? ("id-" + idAttr) : (tag + "-" + index)).slice(0, 120);
    const aria = (el.getAttribute("aria-label") || "").trim();
    const base = aria || tagLabels[tag] || tag;
    const label = (aria ? base : (sameTag.length > 1 ? base + " " + index : base)).trim().slice(0, 120);
    return { slotId, label };
  }
  function commitActive() {
    const el = activeEl;
    if (!el) return;
    activeEl = null;
    el.removeAttribute("contenteditable");
    delete el.dataset.bbEditing;
    const before = originals.has(el) ? originals.get(el) : preSessionText;
    const after = normalizeText(el.textContent);
    el.textContent = after;
    if (after !== before) {
      edited.add(el);
      el.dataset.bbEdited = "true";
    } else {
      edited.delete(el);
      delete el.dataset.bbEdited;
    }
    if (after !== preSessionText) {
      const { slotId, label } = slotMeta(el);
      parent.postMessage({ jsonrpc: "2.0", method: "${copyEditMethod}", params: { slotId, label, before, after } }, "*");
      report();
    }
  }
  function revertActive() {
    const el = activeEl;
    if (!el) return;
    activeEl = null;
    el.textContent = preSessionText;
    el.removeAttribute("contenteditable");
    delete el.dataset.bbEditing;
    el.blur?.();
  }
  function startEditing(el) {
    if (activeEl && activeEl !== el) commitActive();
    if (activeEl === el) return;
    const current = normalizeText(el.textContent);
    if (!originals.has(el)) originals.set(el, current);
    preSessionText = current;
    activeEl = el;
    el.setAttribute("contenteditable", "true");
    el.dataset.bbEditing = "true";
    el.focus?.();
  }
  function resetAllEdits() {
    if (activeEl) revertActive();
    for (const el of edited) {
      if (originals.has(el)) el.textContent = originals.get(el);
      delete el.dataset.bbEdited;
    }
    edited.clear();
    report();
  }

  window.addEventListener("message", event => {
    const data = event.data;
    if (event.source !== parent || data?.jsonrpc !== "2.0") return;
    if (data.method === "${themeMethod}") {
      const { theme, styles } = data.params;
      root.classList.toggle("dark", theme === "dark");
      rules.cssText = "";
      rules.colorScheme = theme;
      for (const [key, value] of Object.entries(styles.variables)) rules.setProperty(key, value);
    } else if (data.method === "${editModeMethod}") {
      if (readOnly) return;
      editMode = !!data.params?.enabled;
      root.dataset.bbEditMode = editMode ? "true" : "false";
      markLeaves();
      if (!editMode && activeEl) commitActive();
    } else if (data.method === "${copyResetMethod}") {
      resetAllEdits();
    }
  });
  document.addEventListener("click", event => {
    const target = event.target instanceof Element ? event.target : event.target?.parentElement;
    const link = target?.closest?.("a[href]");
    if (activeEl && target && (target === activeEl || activeEl.contains(target))) {
      if (link) event.preventDefault();
      return;
    }
    if (!readOnly && target) {
      const slotEl = target.closest?.("[data-copy-slot]");
      const leafEl = editMode ? target.closest?.(leafSelector) : null;
      const candidate = slotEl || (leafEl && isLeafText(leafEl) ? leafEl : null);
      if (candidate) {
        event.preventDefault();
        event.stopPropagation();
        startEditing(candidate);
        return;
      }
      if (editMode) {
        if (link || target.closest?.("button, input[type='submit']")) event.preventDefault();
        return;
      }
    }
    if (link && !link.getAttribute("href").startsWith("#")) event.preventDefault();
  }, true);
  document.addEventListener("submit", event => {
    if (editMode || activeEl) event.preventDefault();
  }, true);
  document.addEventListener("keydown", event => {
    if (!activeEl) return;
    const target = event.target instanceof Element ? event.target : event.target?.parentElement;
    if (target !== activeEl && !activeEl.contains(target)) return;
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      const el = activeEl;
      commitActive();
      el.blur?.();
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      revertActive();
    }
  }, true);
  document.addEventListener("focusout", event => {
    if (!activeEl) return;
    if (event.target === activeEl || activeEl.contains(event.target)) {
      const next = event.relatedTarget;
      if (!next || !activeEl.contains(next)) commitActive();
    }
  }, true);
  let last;
  function report() {
    const height = Math.ceil(root.scrollHeight > root.clientHeight
      ? root.scrollHeight : root.getBoundingClientRect().height);
    if (height === last || height <= 0) return;
    last = height;
    parent.postMessage({ jsonrpc: "2.0", method: "${sizeMethod}", params: { height } }, "*");
  }
  document.addEventListener("DOMContentLoaded", () => {
    if (editMode) markLeaves();
    if (window.ResizeObserver) {
      const observer = new ResizeObserver(report);
      observer.observe(root);
      if (document.body) observer.observe(document.body);
    }
    report();
  });
  window.addEventListener("load", report);
})();</script>`;
}

const heights = new Map<string, number>();
const prepared = new Map<string, { html: string; css: string; themeCss: string; readOnly: boolean; srcDoc: string; heightKey: string }>();

function remember<T>(cache: Map<string, T>, key: string, value: T, capacity: number) {
  cache.delete(key);
  cache.set(key, value);
  if (cache.size > capacity) cache.delete(cache.keys().next().value!);
  return value;
}

function prepare(html: string, cacheKey: string, projectTheme?: PreviewThemeInput | null, readOnly = false) {
  const { css } = snapshot ?? readTheme();
  const themeCss = buildProjectThemeCss(projectTheme);
  const cached = prepared.get(cacheKey);
  if (cached && cached.html === html && cached.css === css && cached.themeCss === themeCss && cached.readOnly === readOnly) {
    return remember(prepared, cacheKey, cached, 8);
  }

  // Only the height uses a digest. A preview is reused on exact equality only.
  let hash = 2166136261;
  for (let i = 0; i < html.length; i++) hash = Math.imul(hash ^ html.charCodeAt(i), 16777619);
  const editRules = readOnly ? ""
    : `\nhtml:not([data-bb-readonly="true"]) [data-copy-slot]:hover,html[data-bb-edit-mode="true"] [data-bb-editable="true"]:hover{outline:1.5px dashed #2563eb;outline-offset:2px;cursor:text}\n[data-bb-editing="true"]{outline:2px solid #2563eb!important;outline-offset:2px;border-radius:3px}`;
  const projectStyle = themeCss ? `<style id="bb-project-theme">${themeCss}</style>` : "";
  const head = `<meta charset="utf-8"><meta name="referrer" content="no-referrer">
<meta http-equiv="Content-Security-Policy" content="frame-src 'none'; object-src 'none'; base-uri 'none'">
<style id="bb-theme">html{${css}}html{background:var(--background);color:var(--foreground);font:14px/1.5 var(--font-sans,system-ui)}
body{margin:0}code,kbd,pre,samp{font-family:var(--font-mono,monospace)}${editRules}</style>${projectStyle}${makeBridge(readOnly)}`;
  // An initial head is implicit for fragments. The document can still supply
  // its own html/body attributes and override our base stylesheet.
  const srcDoc = "<!doctype html>" + head + html;
  return remember(prepared, cacheKey, { html, css, themeCss, readOnly, srcDoc, heightKey: cacheKey + ":" + hash }, 8);
}

export function prepareFrame(artifact: Html, cacheKey: string, projectTheme?: PreviewThemeInput | null): void {
  prepare(artifact.inlineHtml, cacheKey, projectTheme);
}

// Slots are shared by the dock, Inbox, Inspect and composer, even across separate React roots.
type Slot = { rank: number; setActive: (active: boolean) => void };
const slots = new Set<Slot>();
const attached = new Set<Slot>();
function allocate() {
  const next = Array.from(slots).sort((a, b) => b.rank - a.rank).slice(0, 4);
  // React inserts earlier siblings before deleting later ones. Retire displaced
  // frames in a separate layout pass so even a transient fifth frame can't mount.
  const retiring = Array.from(attached).some(slot => !next.includes(slot));
  for (const slot of slots) slot.setActive(next.includes(slot) && (!retiring || attached.has(slot)));
}

function useFrameSlot(rank: number) {
  const box = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState(false);
  const slot = useMemo(() => ({ rank, setActive }), [rank]);
  useLayoutEffect(() => {
    if (rank < 0) {
      setActive(false);
      return;
    }
    let mounted = true;
    function show(visible: boolean) {
      if (!mounted || visible === slots.has(slot)) return;
      if (visible) slots.add(slot);
      else {
        slots.delete(slot);
        setActive(false);
      }
      allocate();
    }
    show(true);
    const inView = typeof IntersectionObserver !== "undefined"
      ? new IntersectionObserver(([entry]) => {
          if (!mounted) return;
          if (!entry.isIntersecting && entry.boundingClientRect.height) {
            box.current?.style.setProperty("--al-frame-space", entry.boundingClientRect.height + "px");
          }
          show(entry.isIntersecting);
        }) : undefined;
    inView?.observe(box.current!);
    return () => {
      mounted = false;
      inView?.disconnect();
      if (slots.delete(slot)) allocate();
    };
  }, [slot, rank]);
  useLayoutEffect(() => {
    if (!active || rank < 0) return;
    attached.add(slot);
    return () => {
      attached.delete(slot);
      allocate();
    };
  }, [slot, rank, active]);
  return { box, active };
}

type InlineProps = Pick<FrameProps, "cacheKey" | "title" | "thumbnail" | "editMode" | "readOnly" | "projectTheme" | "copyResetKey" | "onCopyEdit" | "onCopyEditError"> & {
  html: string;
  height?: number;
};

function InlineFrame({
  html, cacheKey, title, thumbnail, height, editMode = false, readOnly = false, projectTheme, copyResetKey = 0, onCopyEdit, onCopyEditError,
}: InlineProps) {
  const ref = useRef<HTMLIFrameElement>(null);
  const onCopyEditRef = useRef(onCopyEdit);
  onCopyEditRef.current = onCopyEdit;
  const onCopyEditErrorRef = useRef(onCopyEditError);
  onCopyEditErrorRef.current = onCopyEditError;
  const theme = useSyncExternalStore(subscribe, getTheme);
  const themeCss = useMemo(() => buildProjectThemeCss(projectTheme), [
    projectTheme?.source, projectTheme?.lightCss, projectTheme?.darkCss, projectTheme?.customCss,
  ]);
  // Never regenerate srcDoc on appearance changes; that would lose live interaction state.
  const { srcDoc, heightKey } = useMemo(
    () => prepare(html, cacheKey, projectTheme, readOnly || !!thumbnail),
    [html, cacheKey, themeCss, readOnly, thumbnail],
  );
  const [measured, setMeasured] = useState<{ key: string; height: number }>();
  const size = measured?.key === heightKey ? measured.height : heights.get(heightKey) ?? height ?? 320;
  const syncTheme = () => ref.current?.contentWindow?.postMessage({
    jsonrpc: "2.0", method: themeMethod, params: theme.params,
  }, "*");
  const syncEditMode = () => {
    if (thumbnail || readOnly) return;
    ref.current?.contentWindow?.postMessage({
      jsonrpc: "2.0", method: editModeMethod, params: { enabled: !!editMode },
    }, "*");
  };
  useLayoutEffect(syncTheme, [theme, heightKey, themeCss]);
  useLayoutEffect(syncEditMode, [editMode, heightKey, thumbnail, readOnly, themeCss]);
  useLayoutEffect(() => {
    if (thumbnail || readOnly || !copyResetKey) return;
    ref.current?.contentWindow?.postMessage({
      jsonrpc: "2.0", method: copyResetMethod, params: {},
    }, "*");
  }, [copyResetKey, thumbnail, readOnly]);
  useLayoutEffect(() => {
    if (thumbnail) return;
    const frame = ref.current!;
    const prior = heights.get(heightKey);
    if (prior !== undefined) remember(heights, heightKey, prior, 200);
    function onMessage(event: MessageEvent) {
      if (event.source !== frame.contentWindow || !event.source || event.origin !== "null") return;
      const { data } = event;
      if (data?.jsonrpc !== "2.0") return;
      if (data.method === sizeMethod) {
        const reported = data.params?.height;
        if (typeof reported !== "number" || !Number.isFinite(reported) || reported <= 0) return;
        const bounded = Math.max(80, Math.min(2400, Math.ceil(reported)));
        remember(heights, heightKey, bounded, 200);
        setMeasured(prev => prev?.key === heightKey && prev.height === bounded ? prev : { key: heightKey, height: bounded });
      } else if (data.method === copyEditMethod && !readOnly) {
        const params = data.params;
        if (!params || typeof params !== "object") return;
        const { slotId, label, before, after } = params as Record<string, unknown>;
        if (typeof slotId !== "string" || !slotId.trim() || slotId.length > 120) return;
        if (typeof label !== "string" || !label.trim() || label.length > 120) return;
        if (typeof before !== "string" || typeof after !== "string") return;
        if (before.length > 4000 || after.length > 4000) {
          onCopyEditErrorRef.current?.("Copy edits are limited to 4,000 characters.");
          return;
        }
        onCopyEditRef.current?.({ slotId: slotId.trim(), label: label.trim(), before, after });
      }
    }
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [heightKey, thumbnail, readOnly]);

  return <iframe ref={ref} key={heightKey} title={title} sandbox="allow-scripts allow-forms"
    srcDoc={srcDoc} referrerPolicy="no-referrer" tabIndex={thumbnail ? -1 : undefined}
    style={thumbnail ? undefined : { height: size }} onLoad={() => { syncTheme(); syncEditMode(); }} />;
}

export function Frame({
  artifact, cacheKey, title, thumbnail = false, priority = false, editMode = false, readOnly = false,
  projectTheme, copyResetKey = 0, onCopyEdit, onCopyEditError,
}: FrameProps) {
  const valid = artifact.kind === "html" || safePreviewUrl(artifact.url);
  const { box, active } = useFrameSlot(!valid ? -1 : priority ? 2 : thumbnail ? 0 : 1);
  useLayoutEffect(() => {
    if (!thumbnail || typeof ResizeObserver === "undefined") return;
    const container = box.current!;
    const sizing = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      if (!width || !height) return;
      const scale = width / 600;
      container.style.setProperty("--al-frame-scale", String(scale));
      container.style.setProperty("--al-frame-height", Math.ceil(height / scale) + "px");
    });
    sizing.observe(container);
    return () => sizing.disconnect();
  }, [thumbnail, box]);

  return <div ref={box} className={thumbnail ? "al-frame al-frame-thumb" : "al-frame"} inert={thumbnail}>
    {!valid ? <span>Preview unavailable</span> : !active ? <span className="al-frame-idle" aria-label={title} />
      : artifact.kind === "html" ? <InlineFrame html={artifact.inlineHtml} title={title}
          cacheKey={cacheKey} thumbnail={thumbnail} height={artifact.height}
          editMode={editMode} readOnly={readOnly} projectTheme={projectTheme}
          copyResetKey={copyResetKey} onCopyEdit={onCopyEdit} onCopyEditError={onCopyEditError} />
      : <iframe title={title} src={artifact.url} sandbox="allow-scripts allow-forms"
          referrerPolicy="no-referrer" tabIndex={thumbnail ? -1 : undefined} />}
  </div>;
}
