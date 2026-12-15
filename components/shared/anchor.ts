import { useEffect, useSyncExternalStore } from "react";
import { useBbContext } from "@get-bb/plugin-sdk/app";
import type { ConversationAnchor } from "../../lib/contract";

export type PendingAnchor = ConversationAnchor & {
  threadId: string;
  createdAt: number;
};

const STORAGE_KEY = "agent-loop:pending-anchor";
export const ANCHOR_TTL_MS = 15_000;
export const ANCHOR_OBSERVER_MS = 8_000;
export const ANCHOR_HIGHLIGHT_MS = 2_400;
const RECENTER_DELAYS_MS = [120, 280, 550];

let pending: PendingAnchor | null = null;
const listeners = new Set<() => void>();
const activeHighlights = new WeakMap<HTMLElement, () => void>();
let cancelActiveRecenter: (() => void) | null = null;

function notify() {
  listeners.forEach(cb => cb());
}

export function hasAnchorTarget(anchor: ConversationAnchor | null | undefined): anchor is ConversationAnchor {
  if (!anchor) return false;
  return !!(
    anchor.rowId ||
    anchor.turnId ||
    anchor.messageId ||
    anchor.itemId ||
    anchor.toolCallId ||
    anchor.interactionId ||
    anchor.seq != null ||
    anchor.messageSeq != null ||
    anchor.excerpt?.trim()
  );
}

function removeStored() {
  try { sessionStorage.removeItem(STORAGE_KEY); } catch { /* Ignore storage restrictions. */ }
}

export function clearPendingAnchor() {
  const had = pending !== null;
  pending = null;
  removeStored();
  if (had) notify();
}

export function readPendingAnchor(now = Date.now()): PendingAnchor | null {
  if (!pending) {
    try {
      const raw = sessionStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<PendingAnchor>;
        if (parsed && typeof parsed.threadId === "string" && parsed.threadId && typeof parsed.createdAt === "number") {
          pending = parsed as PendingAnchor;
        } else {
          removeStored();
        }
      }
    } catch {
      removeStored();
    }
  }
  if (!pending) return null;
  if (now - pending.createdAt > ANCHOR_TTL_MS || !pending.threadId) {
    pending = null;
    removeStored();
    return null;
  }
  return pending;
}

export function setPendingAnchor(threadId: string, anchor: ConversationAnchor | null | undefined) {
  if (!threadId || !hasAnchorTarget(anchor)) {
    clearPendingAnchor();
    return;
  }
  const entry: PendingAnchor = { ...anchor, threadId, createdAt: Date.now() };
  pending = entry;
  try { sessionStorage.setItem(STORAGE_KEY, JSON.stringify(entry)); } catch { /* Module store fallback. */ }
  notify();
}

function subscribe(callback: () => void) {
  listeners.add(callback);
  return () => { listeners.delete(callback); };
}

function usePendingAnchor(): PendingAnchor | null {
  return useSyncExternalStore(subscribe, () => readPendingAnchor(), () => null);
}

function cssEscape(value: string): string {
  return typeof CSS !== "undefined" && typeof CSS.escape === "function"
    ? CSS.escape(value)
    : value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function isIgnoredElement(el: Element): boolean {
  return !!el.closest('[data-al-root], [data-bb-portaled-overlay], [aria-modal="true"]');
}

function isSpacer(el: Element): boolean {
  return el.hasAttribute("data-timeline-window-spacer") || el.hasAttribute("data-timeline-virtual-spacer");
}

function normalizeExcerpt(text: string): string {
  return text
    .normalize("NFKC")
    .replace(/[`*_~#>]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function threadIdFromPath(pathname: string): string | null {
  const match = /^\/(?:projects\/[^/]+\/)?threads\/([^/]+)\/?$/.exec(pathname);
  if (!match?.[1]) return null;
  try { return decodeURIComponent(match[1]); } catch { return match[1]; }
}

function queryRowById(root: ParentNode, id: string): HTMLElement | null {
  const el = root.querySelector<HTMLElement>(`[data-timeline-row-id="${cssEscape(id)}"]`);
  return el && !isIgnoredElement(el) && !isSpacer(el) ? el : null;
}

export function findAnchorElement(anchor: PendingAnchor, root: ParentNode = document): HTMLElement | null {
  const t = anchor.threadId;

  // 1. Exact BB 0.49.0 timeline row IDs (data-timeline-row-id).
  const exactIds: string[] = [];
  if (anchor.rowId) exactIds.push(anchor.rowId);
  if (anchor.messageId) {
    exactIds.push(anchor.messageId, `${t}:assistant:${anchor.messageId}`);
  }
  if (anchor.toolCallId) {
    exactIds.push(`${t}:tool:${anchor.toolCallId}`, `${t}:tool-call:${anchor.toolCallId}`, `${t}:delegation:${anchor.toolCallId}`);
  }
  if (anchor.interactionId) {
    exactIds.push(`${t}:approval:${anchor.interactionId}`, `${t}:question:${anchor.interactionId}`, `${t}:form:${anchor.interactionId}`);
  }
  if (anchor.itemId) {
    exactIds.push(anchor.itemId, `${t}:provider-input:${anchor.itemId}`);
  }
  if (anchor.messageSeq != null) {
    exactIds.push(`${t}:assistant:legacy:${anchor.messageSeq}`, `${t}:user-seed:${anchor.messageSeq}`);
  }
  if (anchor.seq != null) {
    exactIds.push(`${t}:assistant:legacy:${anchor.seq}`, `${t}:user-seed:${anchor.seq}`, `${t}:error:${anchor.seq}`);
  }
  if (anchor.turnId) {
    exactIds.push(`${t}:${anchor.turnId}:turn`);
  }
  for (const id of exactIds) {
    const found = queryRowById(root, id);
    if (found) return found;
  }

  // 2. Pattern match on rendered timeline rows belonging to this thread.
  const rows = Array.from(root.querySelectorAll<HTMLElement>("[data-timeline-row-id]"))
    .filter(el => !isIgnoredElement(el) && !isSpacer(el));
  const threadRows = rows.filter(el => {
    const id = el.dataset.timelineRowId ?? "";
    return id.startsWith(`${t}:`) || id === anchor.itemId || id === anchor.rowId;
  });
  const pool = threadRows.length ? threadRows : rows;

  const byRowId = (predicate: (id: string) => boolean) =>
    pool.find(el => predicate(el.dataset.timelineRowId ?? "")) ?? null;

  if (anchor.toolCallId) {
    const suffix = `:${anchor.toolCallId}`;
    const hit = byRowId(id => id.endsWith(suffix) || id.includes(`${suffix}:`));
    if (hit) return hit;
  }
  if (anchor.interactionId) {
    const suffix = `:${anchor.interactionId}`;
    const hit = byRowId(id => id.endsWith(suffix) || id.includes(`${suffix}:`));
    if (hit) return hit;
  }
  if (anchor.messageId) {
    const suffix = `:${anchor.messageId}`;
    const hit = byRowId(id => id.endsWith(suffix) || id.includes(`${suffix}:`));
    if (hit) return hit;
  }
  if (anchor.itemId) {
    const suffix = `:${anchor.itemId}`;
    const hit = byRowId(id => id === anchor.itemId || id.endsWith(suffix) || id.includes(`${suffix}:`));
    if (hit) return hit;
  }
  if (anchor.turnId) {
    const turnPrefix = `${t}:${anchor.turnId}:`;
    const hit = byRowId(id => id.startsWith(`${turnPrefix}turn`)) ?? byRowId(id => id.startsWith(turnPrefix));
    if (hit) return hit;
  }

  // 3. Direct data-* attributes (forward compatibility with newer BB builds / fixtures).
  const directSelectors: [string, string | undefined][] = [
    ["data-message-id", anchor.messageId],
    ["data-tool-call-id", anchor.toolCallId],
    ["data-interaction-id", anchor.interactionId],
    ["data-item-id", anchor.itemId],
    ["data-turn-id", anchor.turnId],
    ["data-message-seq", anchor.messageSeq != null ? String(anchor.messageSeq) : undefined],
  ];
  for (const [attr, value] of directSelectors) {
    if (!value) continue;
    const candidates = root.querySelectorAll<HTMLElement>(`[${attr}="${cssEscape(value)}"]`);
    for (const el of Array.from(candidates)) {
      if (!isIgnoredElement(el) && !el.closest("nav, aside")) return el;
    }
  }

  // 4. Normalized excerpt text match, picking the most specific matching element.
  const normalized = anchor.excerpt ? normalizeExcerpt(anchor.excerpt) : "";
  const hasIds = !!(anchor.rowId || anchor.turnId || anchor.messageId || anchor.itemId || anchor.toolCallId || anchor.interactionId);
  const minLen = hasIds ? 12 : 6;
  if (normalized.length >= minLen) {
    const needles = [normalized.slice(0, 120)];
    if (normalized.length > 60) needles.push(normalized.slice(0, 60));
    const candidates = pool.length
      ? pool
      : Array.from(root.querySelectorAll<HTMLElement>("[data-thread-window] [data-message-column], [data-thread-window] article, [data-thread-window] p, main article"))
          .filter(el => !isIgnoredElement(el) && !el.closest("nav, aside"));
    for (const needle of needles) {
      let best: { el: HTMLElement; length: number } | null = null;
      for (const el of Array.from(candidates)) {
        const text = normalizeExcerpt(el.textContent ?? "");
        if (!text.includes(needle)) continue;
        if (!best || text.length < best.length) best = { el, length: text.length };
      }
      if (best) return best.el;
    }
  }

  return null;
}

export function highlightAnchorElement(el: HTMLElement): () => void {
  activeHighlights.get(el)?.();
  const saved = {
    outline: el.style.outline,
    outlineOffset: el.style.outlineOffset,
    borderRadius: el.style.borderRadius,
    backgroundColor: el.style.backgroundColor,
    transition: el.style.transition,
  };
  const reduced = typeof window !== "undefined" && !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  const dark = typeof document !== "undefined" && document.documentElement.classList.contains("dark");
  const accent = dark ? "#7BD6BC" : "#1D574B";
  const hadFlash = el.classList.contains("bb-search-flash");

  el.dataset.alAnchorHighlight = "true";
  if (!hadFlash) el.classList.add("bb-search-flash");
  el.style.outline = `2px solid ${accent}`;
  el.style.outlineOffset = "4px";
  if (!el.style.borderRadius) el.style.borderRadius = "10px";
  el.style.backgroundColor = dark ? "rgba(123, 214, 188, 0.12)" : "rgba(29, 87, 75, 0.08)";
  if (!reduced) {
    el.style.transition = "outline-color 450ms ease-out, background-color 450ms ease-out";
  }

  let fadeTimer: number | null = null;
  let clearTimer: number | null = null;
  const cleanup = () => {
    if (fadeTimer !== null) window.clearTimeout(fadeTimer);
    if (clearTimer !== null) window.clearTimeout(clearTimer);
    fadeTimer = null;
    clearTimer = null;
    delete el.dataset.alAnchorHighlight;
    if (!hadFlash) el.classList.remove("bb-search-flash");
    el.style.outline = saved.outline;
    el.style.outlineOffset = saved.outlineOffset;
    el.style.borderRadius = saved.borderRadius;
    el.style.backgroundColor = saved.backgroundColor;
    el.style.transition = saved.transition;
    if (activeHighlights.get(el) === cleanup) activeHighlights.delete(el);
  };
  activeHighlights.set(el, cleanup);

  if (!reduced) {
    fadeTimer = window.setTimeout(() => {
      el.style.outlineColor = "transparent";
      el.style.backgroundColor = "transparent";
    }, ANCHOR_HIGHLIGHT_MS - 450);
  }
  clearTimer = window.setTimeout(cleanup, ANCHOR_HIGHLIGHT_MS);
  return cleanup;
}

export function findScrollViewport(el: HTMLElement): HTMLElement | null {
  const host = el.closest<HTMLElement>("[data-page-scroll-viewport]");
  if (host) return host;
  let node = el.parentElement;
  while (node && node !== document.documentElement) {
    const style = typeof getComputedStyle === "function" ? getComputedStyle(node) : null;
    if (style && /(auto|scroll)/.test(style.overflowY)) return node;
    node = node.parentElement;
  }
  return null;
}

function isTargetVisible(target: HTMLElement, viewport: HTMLElement | null): boolean {
  const rect = target.getBoundingClientRect();
  if (rect.height <= 0) return true;
  const bounds = viewport && viewport.getBoundingClientRect().height > 0
    ? viewport.getBoundingClientRect()
    : { top: 0, bottom: window.innerHeight, height: window.innerHeight };
  if (rect.height >= bounds.height) {
    return rect.top <= bounds.bottom - 64 && rect.bottom >= bounds.top + 64;
  }
  return rect.top >= bounds.top + 8 && rect.bottom <= bounds.bottom - 8;
}

function scrollToAnchor(target: HTMLElement, viewport: HTMLElement | null) {
  // BB 0.49.0's sticky-bottom viewport positionKeeper snaps programmatic scrolls
  // back to the bottom unless its short wheel input session (Ho = 150ms) is active.
  if (viewport) {
    const wheel = typeof WheelEvent === "function"
      ? new WheelEvent("wheel", { deltaY: -1, bubbles: false })
      : new Event("wheel", { bubbles: false });
    viewport.dispatchEvent(wheel);
  }
  target.scrollIntoView?.({ behavior: "auto", block: "center" });
}

function scheduleAnchorRecenter(target: HTMLElement) {
  cancelActiveRecenter?.();
  let stopped = false;
  const timers: number[] = [];
  const stop = () => {
    if (stopped) return;
    stopped = true;
    timers.forEach(id => window.clearTimeout(id));
    timers.length = 0;
    window.removeEventListener("wheel", onUserInput, true);
    window.removeEventListener("pointerdown", onUserInput, true);
    window.removeEventListener("touchstart", onUserInput, true);
    if (cancelActiveRecenter === stop) cancelActiveRecenter = null;
  };
  const onUserInput = (event: Event) => {
    if (event.isTrusted) stop();
  };
  cancelActiveRecenter = stop;

  scrollToAnchor(target, findScrollViewport(target));

  window.addEventListener("wheel", onUserInput, { capture: true, passive: true });
  window.addEventListener("pointerdown", onUserInput, { capture: true, passive: true });
  window.addEventListener("touchstart", onUserInput, { capture: true, passive: true });

  RECENTER_DELAYS_MS.forEach((delay, index) => {
    const isLast = index === RECENTER_DELAYS_MS.length - 1;
    const id = window.setTimeout(() => {
      if (stopped) return;
      if (!target.isConnected) { stop(); return; }
      const viewport = findScrollViewport(target);
      if (!isTargetVisible(target, viewport)) scrollToAnchor(target, viewport);
      if (isLast) stop();
    }, delay);
    timers.push(id);
  });
}

export function AnchorScroller() {
  const { threadId } = useBbContext();
  const anchor = usePendingAnchor();
  const activeThreadId = threadId ?? (typeof window !== "undefined" ? threadIdFromPath(window.location.pathname) : null);

  useEffect(() => () => { cancelActiveRecenter?.(); }, []);

  useEffect(() => {
    if (!anchor || activeThreadId !== anchor.threadId) return;
    if (Date.now() - anchor.createdAt > ANCHOR_TTL_MS) {
      clearPendingAnchor();
      return;
    }

    let done = false;
    let observer: MutationObserver | null = null;
    let timeout: number | null = null;

    const tryLocate = () => {
      if (done) return true;
      const target = findAnchorElement(anchor, document);
      if (!target) return false;
      done = true;
      observer?.disconnect();
      if (timeout !== null) window.clearTimeout(timeout);
      clearPendingAnchor();
      highlightAnchorElement(target);
      scheduleAnchorRecenter(target);
      return true;
    };

    if (tryLocate()) return;

    if (typeof MutationObserver !== "undefined" && document.body) {
      observer = new MutationObserver(() => { tryLocate(); });
      observer.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["data-timeline-row-id"] });
    }
    const remaining = Math.min(ANCHOR_OBSERVER_MS, Math.max(0, ANCHOR_TTL_MS - (Date.now() - anchor.createdAt)));
    timeout = window.setTimeout(() => {
      if (!done) {
        done = true;
        observer?.disconnect();
        clearPendingAnchor();
      }
    }, remaining);

    return () => {
      done = true;
      observer?.disconnect();
      if (timeout !== null) window.clearTimeout(timeout);
    };
  }, [anchor, activeThreadId]);

  return null;
}
