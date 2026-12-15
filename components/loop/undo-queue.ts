import { useSyncExternalStore } from "react";

export const UNDO_WINDOW_MS = 2_000;
export const ADVANCE_DELAY_MS = 650;

export type PendingOwner = "loop" | "popup";

export type PendingPickSnapshot = {
  id: string;
  owner: PendingOwner;
  agentName: string;
  optionId: string;
  optionKey: string;
  optionLabel: string;
  note: string;
  label: string;
  height: number;
  startedAt: number;
  advanced: boolean;
};

type PendingPick = PendingPickSnapshot & {
  timer: number;
  advanceTimer: number | null;
  execute: () => Promise<boolean>;
  onUndo?: () => void;
  onAdvance?: () => void;
};

type RestoredDraft = { id: string; optionId: string; note: string };

let current: PendingPick | null = null;
let snapshot: PendingPickSnapshot | null = null;
let restored: RestoredDraft | null = null;
const listeners = new Set<() => void>();
let unloadBound = false;

function notify() {
  listeners.forEach(cb => cb());
}

function toSnapshot(entry: PendingPick): PendingPickSnapshot {
  const { id, owner, agentName, optionId, optionKey, optionLabel, note, label, height, startedAt, advanced } = entry;
  return { id, owner, agentName, optionId, optionKey, optionLabel, note, label, height, startedAt, advanced };
}

function bindUnload() {
  if (unloadBound || typeof window === "undefined") return;
  unloadBound = true;
  window.addEventListener("beforeunload", () => { void flushPendingPick(); });
}

export function flushPendingPick(options: { owner?: PendingOwner; advance?: boolean } = {}): Promise<boolean> | null {
  const { owner, advance = false } = options;
  if (!current || (owner && current.owner !== owner)) return null;
  const item = current;
  current = null;
  snapshot = null;
  window.clearTimeout(item.timer);
  if (item.advanceTimer !== null) window.clearTimeout(item.advanceTimer);
  notify();
  const run = item.execute();
  if (advance && !item.advanced) item.onAdvance?.();
  return run;
}

export function schedulePendingPick(
  input: Omit<PendingPick, "timer" | "advanceTimer" | "startedAt" | "advanced">,
  options: { hasNext: boolean },
) {
  bindUnload();
  if (current) void flushPendingPick({ advance: false });
  restored = null;
  const entry: PendingPick = {
    ...input,
    startedAt: Date.now(),
    advanced: false,
    timer: 0,
    advanceTimer: null,
  };
  entry.timer = window.setTimeout(() => {
    if (current === entry) void flushPendingPick({ advance: true });
  }, UNDO_WINDOW_MS);
  if (options.hasNext) {
    entry.advanceTimer = window.setTimeout(() => {
      if (current !== entry || entry.advanced) return;
      entry.advanced = true;
      entry.advanceTimer = null;
      snapshot = toSnapshot(entry);
      notify();
      entry.onAdvance?.();
    }, ADVANCE_DELAY_MS);
  }
  current = entry;
  snapshot = toSnapshot(entry);
  notify();
}

export function updatePendingCallbacks(id: string, callbacks: { onUndo?: () => void; onAdvance?: () => void }) {
  if (!current || current.id !== id) return;
  current.onUndo = callbacks.onUndo;
  current.onAdvance = callbacks.onAdvance;
}

export function undoPendingPick(id?: string): PendingPickSnapshot | null {
  if (!current || (id && current.id !== id)) return null;
  const item = current;
  const saved = snapshot;
  current = null;
  snapshot = null;
  window.clearTimeout(item.timer);
  if (item.advanceTimer !== null) window.clearTimeout(item.advanceTimer);
  restored = { id: item.id, optionId: item.optionId, note: item.note };
  notify();
  item.onUndo?.();
  return saved;
}

export function consumeRestoredDraft(id: string): RestoredDraft | null {
  if (!restored || restored.id !== id) return null;
  const value = restored;
  restored = null;
  return value;
}

export function getPendingPick(): PendingPickSnapshot | null {
  return snapshot;
}

function subscribe(callback: () => void) {
  listeners.add(callback);
  return () => { listeners.delete(callback); };
}

export function usePendingPick(): PendingPickSnapshot | null {
  return useSyncExternalStore(subscribe, () => snapshot, () => null);
}
