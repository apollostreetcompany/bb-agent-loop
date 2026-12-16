import { useEffect, useRef, useState, type ButtonHTMLAttributes, type ReactNode } from "react";
import { experimental_ProviderIcon as ProviderIcon, experimental_useProviders } from "@get-bb/plugin-sdk/app";
import { cn } from "../../lib/utils";
import { botIconName, Icon } from "../ui/icon";

export function Tool({ name, label, className, ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { name: string; label: string }) {
  return <button type="button" title={label} aria-label={label} className={cn("al-tool", className)} {...props}>
    <Icon name={name} className="al-icon" aria-hidden />
  </button>;
}

export function Agent({ name, providerId, peek = false }: { name: string; providerId?: string | null; peek?: boolean }) {
  const { providers } = experimental_useProviders();
  const provider = providers.find(item => item.id === providerId);
  const tint = Array.from(name).reduce((sum, c) => sum + c.charCodeAt(0), 0) % 5;
  return <span className={cn("al-avatar", peek && "al-peek")} data-tint={tint} aria-hidden>
    {peek ? <span className="al-sprout"><i /><i /></span> : !providerId && name.slice(0, 1)}
    {providerId && <span className="al-provider"><ProviderIcon providerKind="agent"
      provider={provider ?? { id: providerId }} fallback={botIconName} className="al-icon" /></span>}
  </span>;
}

export function Clear({ onClick, children = "All clear" }: { onClick?: () => void; children?: ReactNode }) {
  const content = <><span aria-hidden className="al-check">✓</span> {children}</>;
  return onClick ? <button type="button" className="al-clear" aria-label="Dismiss All clear" onClick={onClick}>{content}</button>
    : <div className="al-clear" role="status">{content}</div>;
}

export function ReadState({ error, retry, missing }: { error?: unknown; retry: () => void; missing?: string }) {
  return <div className="al-read-state" role="status">
    {error ? <>Couldn’t load this view. <button type="button" className="al-outline" onClick={retry}>Retry</button></> :
      missing ?? <span className="al-loading" aria-label="Loading" />}
  </div>;
}

export function relative(at: number, now = Date.now()) {
  const mins = Math.floor((now - at) / 60_000);
  if (mins < 1) return "Just now";
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} hr ago`;
  if (hours < 168) return `${Math.floor(hours / 24)}d ago`;
  return new Date(at).toLocaleDateString(undefined, { month: "short", day: "numeric", ...(hours > 8640 && { year: "numeric" }) });
}

// Purely local text refresh. The clock never triggers a network read.
export function useClock(active = true) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active) return;
    let timer: number;
    const tick = () => {
      const at = Date.now();
      setNow(at);
      timer = window.setTimeout(tick, 60_000 - at % 60_000);
    };
    tick();
    return () => window.clearTimeout(timer);
  }, [active]);
  return now;
}

export function editable(target: EventTarget | null) {
  return target instanceof Element && !!target.closest('input, textarea, select, [contenteditable], [role="textbox"]');
}

const normalizeCopy = (text: string) => text.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
const stripEndPunct = (text: string) => text.replace(/[.?!]+$/, "").trimEnd();

export function sameCopy(a: string, b: string) {
  const left = normalizeCopy(a);
  const right = normalizeCopy(b);
  return left === right || (!!left && stripEndPunct(left) === stripEndPunct(right));
}

export function decisionCopy(subject: string, header: string): { title: string; prompt: string | null } {
  const title = subject.trim();
  const prompt = header.trim();
  const normSubject = normalizeCopy(title);
  const normHeader = normalizeCopy(prompt);
  if (!prompt || normSubject === normHeader) return { title, prompt: null };
  if (normSubject && stripEndPunct(normSubject) === stripEndPunct(normHeader)) {
    return { title: /[?!]$/.test(prompt) && !/[?!]$/.test(title) ? prompt : title, prompt: null };
  }

  const lead = /^([^\r\n]+?[.?!]+)\s+([\s\S]+)$/.exec(prompt) ?? /^([^\r\n]+)\r?\n+([\s\S]+)$/.exec(prompt);
  if (lead && sameCopy(title, lead[1])) {
    const first = lead[1].trim();
    const rest = lead[2].trim();
    if (rest) return { title: /[?!]$/.test(first) && !/[?!]$/.test(title) ? first : title, prompt: rest };
  }

  // NFKC expands Crew's … to three dots. Interaction imports cut at 120 without a marker.
  const stem = normSubject.endsWith("...") ? normSubject.slice(0, -3).trimEnd() : "";
  const rawSlice = subject.length >= 110 && normHeader.length > normSubject.length && normHeader.startsWith(normSubject);
  if ((stem && normHeader.startsWith(stem)) || rawSlice) return { title: prompt, prompt: null };
  return { title, prompt };
}

export function OneClickToggle({ enabled, onChange }: { enabled: boolean; onChange: (enabled: boolean) => void }) {
  return <button type="button" role="switch" aria-checked={enabled} className="al-toggle"
    title={enabled ? "1-click pick is on" : "1-click pick is off"} onClick={() => onChange(!enabled)}>
    <span className="al-toggle-track" aria-hidden><i /></span>
    <span>1-click</span>
  </button>;
}

// Only the active plugin surface handles plain keys. BB owns global chords,
// remappable pending-form keys and all other plugin/host dialogs.
export function useKeys(active: boolean, handler: (key: string, event: KeyboardEvent) => boolean, options?: { popup?: boolean }) {
  const latest = useRef(handler);
  latest.current = handler;
  const popup = !!options?.popup;
  useEffect(() => {
    if (!active) return;
    const overlaySelector = popup
      ? '[data-bb-portaled-overlay]:not([data-al-popup]), [aria-modal="true"]:not([data-al-popup])'
      : '[data-bb-portaled-overlay], [aria-modal="true"]';
    const handle = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.metaKey || event.ctrlKey || event.altKey ||
          document.querySelector(overlaySelector)) return;
      const target = event.target instanceof Element ? event.target : document.activeElement;
      if (editable(target)) {
        if (event.key === "Escape" && target instanceof HTMLElement && target.closest("[data-al-root]")) {
          event.preventDefault();
          target.blur();
        }
        return;
      }
      // A focused player owns Space, Enter and the arrows. They play and seek; they never pick or switch cards.
      if (target?.closest("video, audio")) return;
      if (event.repeat && !["ArrowRight", "ArrowLeft", "ArrowDown", "ArrowUp", "j", "k"].includes(event.key)) return;
      if (event.key === "Enter" && target?.closest("a,button") && target.matches(":focus-visible") &&
          !target.closest("[data-al-pick]")) return;
      if (latest.current(event.key.toLowerCase(), event)) event.preventDefault();
    };
    window.addEventListener("keydown", handle, true);
    return () => window.removeEventListener("keydown", handle, true);
  }, [active, popup]);
}
