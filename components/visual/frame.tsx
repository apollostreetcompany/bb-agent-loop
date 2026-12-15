import { useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { VisualArtifact } from "../../lib/contract";
import "./frame.css";

type Html = Extract<VisualArtifact, { kind: "html" }>;
type FrameProps = {
  artifact: Html | Extract<VisualArtifact, { kind: "preview_url" }>;
  cacheKey: string;
  title: string;
  thumbnail?: boolean;
  priority?: boolean;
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

// Runs only inside the opaque frame. No navigation requests are accepted by BB.
const bridge = `<script>(function () {
  const root = document.documentElement;
  const rules = document.getElementById("bb-theme").sheet.cssRules[0].style;
  root.classList.toggle("dark", rules.colorScheme === "dark");
  window.addEventListener("message", event => {
    const data = event.data;
    if (event.source !== parent || data?.jsonrpc !== "2.0" || data.method !== "${themeMethod}") return;
    const { theme, styles } = data.params;
    root.classList.toggle("dark", theme === "dark");
    rules.cssText = "";
    rules.colorScheme = theme;
    for (const [key, value] of Object.entries(styles.variables)) rules.setProperty(key, value);
  });
  document.addEventListener("click", event => {
    const link = event.target.closest?.("a[href]");
    if (link && !link.getAttribute("href").startsWith("#")) event.preventDefault();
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
    if (window.ResizeObserver) {
      const observer = new ResizeObserver(report);
      observer.observe(root);
      if (document.body) observer.observe(document.body);
    }
    report();
  });
  window.addEventListener("load", report);
})();</script>`;

const heights = new Map<string, number>();
const prepared = new Map<string, { html: string; css: string; srcDoc: string; heightKey: string }>();

function remember<T>(cache: Map<string, T>, key: string, value: T, capacity: number) {
  cache.delete(key);
  cache.set(key, value);
  if (cache.size > capacity) cache.delete(cache.keys().next().value!);
  return value;
}

function prepare(html: string, cacheKey: string) {
  const { css } = snapshot ?? readTheme();
  const cached = prepared.get(cacheKey);
  if (cached && cached.html === html && cached.css === css) return remember(prepared, cacheKey, cached, 8);

  // Only the height uses a digest. A preview is reused on exact equality only.
  let hash = 2166136261;
  for (let i = 0; i < html.length; i++) hash = Math.imul(hash ^ html.charCodeAt(i), 16777619);
  const head = `<meta charset="utf-8"><meta name="referrer" content="no-referrer">
<meta http-equiv="Content-Security-Policy" content="frame-src 'none'; object-src 'none'; base-uri 'none'">
<style id="bb-theme">html{${css}}html{background:var(--background);color:var(--foreground);font:14px/1.5 var(--font-sans,system-ui)}
body{margin:0}code,kbd,pre,samp{font-family:var(--font-mono,monospace)}</style>${bridge}`;
  // An initial head is implicit for fragments. The document can still supply
  // its own html/body attributes and override our base stylesheet.
  const srcDoc = "<!doctype html>" + head + html;
  return remember(prepared, cacheKey, { html, css, srcDoc, heightKey: cacheKey + ":" + hash }, 8);
}

export function prepareFrame(artifact: Html, cacheKey: string): void {
  prepare(artifact.inlineHtml, cacheKey);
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

type InlineProps = Pick<FrameProps, "cacheKey" | "title" | "thumbnail"> & { html: string; height?: number };

function InlineFrame({ html, cacheKey, title, thumbnail, height }: InlineProps) {
  const ref = useRef<HTMLIFrameElement>(null);
  const theme = useSyncExternalStore(subscribe, getTheme);
  // Never regenerate srcDoc on appearance changes; that would lose live interaction state.
  const { srcDoc, heightKey } = useMemo(() => prepare(html, cacheKey), [html, cacheKey]);
  const [measured, setMeasured] = useState<{ key: string; height: number }>();
  const size = measured?.key === heightKey ? measured.height : heights.get(heightKey) ?? height ?? 320;
  const syncTheme = () => ref.current?.contentWindow?.postMessage({
    jsonrpc: "2.0", method: themeMethod, params: theme.params,
  }, "*");
  useLayoutEffect(syncTheme, [theme, heightKey]);
  useLayoutEffect(() => {
    if (thumbnail) return;
    const frame = ref.current!;
    const prior = heights.get(heightKey);
    if (prior !== undefined) remember(heights, heightKey, prior, 200);
    function onMessage(event: MessageEvent) {
      if (event.source !== frame.contentWindow || !event.source || event.origin !== "null") return;
      const { data } = event;
      if (data?.jsonrpc !== "2.0" || data.method !== sizeMethod) return;
      const reported = data.params?.height;
      if (typeof reported !== "number" || !Number.isFinite(reported) || reported <= 0) return;
      const bounded = Math.max(80, Math.min(2400, Math.ceil(reported)));
      remember(heights, heightKey, bounded, 200);
      setMeasured(prev => prev?.key === heightKey && prev.height === bounded ? prev : { key: heightKey, height: bounded });
    }
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [heightKey, thumbnail]);

  return <iframe ref={ref} key={heightKey} title={title} sandbox="allow-scripts allow-forms"
    srcDoc={srcDoc} referrerPolicy="no-referrer" tabIndex={thumbnail ? -1 : undefined}
    style={thumbnail ? undefined : { height: size }} onLoad={syncTheme} />;
}

export function Frame({ artifact, cacheKey, title, thumbnail = false, priority = false }: FrameProps) {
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
          cacheKey={cacheKey} thumbnail={thumbnail} height={artifact.height} />
      : <iframe title={title} src={artifact.url} sandbox="allow-scripts allow-forms"
          referrerPolicy="no-referrer" tabIndex={thumbnail ? -1 : undefined} />}
  </div>;
}
