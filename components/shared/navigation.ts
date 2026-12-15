import { useEffect, useLayoutEffect, useState, useSyncExternalStore } from "react";
import { experimental_usePluginId, useBbNavigate, useSdk } from "@get-bb/plugin-sdk/app";
import type { DecisionTab } from "../../lib/contract";

export function decodeSegment(value: string) {
  try { return decodeURIComponent(value); } catch { return value; }
}

export function decisionRoute(path: string) {
  const trimmed = path.replace(/^\/+|\/+$/g, "");
  const [view, ...parts] = trimmed.split("/").map(decodeSegment);
  const id = view === "inbox" || view === "decision" ? parts.join("/") : "";
  return { loop: !view || view === "loop" || view === "triage", id, fullscreen: view === "decision" && !!id };
}

// BB mounts the header, page and overlay as separate React trees in one window.
// Share navigation preferences only. All decision data stays in BB's RPC cache.
type InboxState = {
  projectId: string | null;
  tab: DecisionTab;
  search: string;
  expiredOnly: boolean;
  offset: number;
  loopFrom: string;
};
const defaults: InboxState = { projectId: null, tab: "needs_you", search: "", expiredOnly: false, offset: 0, loopFrom: "" };
let scope = defaults;
const listeners = new Set<() => void>();
function subscribe(callback: () => void) {
  listeners.add(callback);
  return () => { listeners.delete(callback); };
}
export function setScope(patch: Partial<InboxState>) {
  scope = { ...scope, ...patch };
  listeners.forEach(notify => notify());
}
export function setProject(projectId: string | null) {
  setScope({ ...defaults, projectId });
}
export function useScope() {
  return useSyncExternalStore(subscribe, () => scope, () => defaults);
}
export function useRoutes() {
  const navigate = useBbNavigate();
  const decisions = (subPath: string, replace = false) =>
    navigate.toPluginPanel("decisions", { subPath, replace });
  return {
    inbox: (id = "", replace = false) => decisions(id ? `inbox/${id}` : "inbox", replace),
    inspect: (id: string) => decisions(`decision/${id}`),
    loop: (id = "") => {
      setScope({ loopFrom: id });
      decisions("triage");
    },
    company: (projectId: string | null) => navigate.toPluginPanel("company", { subPath: projectId ?? "" }),
  };
}

let panels = 0;
const routeListeners = new Set<() => void>();
function changed() { routeListeners.forEach(notify => notify()); }
export function usePanelMounted() {
  useLayoutEffect(() => {
    panels++;
    changed();
    return () => { panels--; changed(); };
  }, []);
}
function subscribeRoute(callback: () => void) {
  routeListeners.add(callback);
  const navigation = (window as Window & { navigation?: EventTarget }).navigation;
  navigation?.addEventListener("currententrychange", callback);
  window.addEventListener("popstate", callback);
  return () => {
    routeListeners.delete(callback);
    navigation?.removeEventListener("currententrychange", callback);
    window.removeEventListener("popstate", callback);
  };
}
export function useOnPluginRoute() {
  const pluginId = experimental_usePluginId();
  return useSyncExternalStore(subscribeRoute, () => {
    const [, root, id] = window.location.pathname.split("/");
    return panels > 0 || (root === "plugins" && decodeSegment(id ?? "") === pluginId);
  }, () => false);
}

const oneClickListeners = new Set<() => void>();
const oneClickFallback = new Map<string, boolean>();
function oneClickKey(pluginId: string) { return `${pluginId}:one-click`; }
function readOneClick(pluginId: string): boolean {
  try {
    return localStorage.getItem(oneClickKey(pluginId)) !== "false";
  } catch {
    return oneClickFallback.get(pluginId) ?? true;
  }
}
export function useOneClick(): [boolean, (enabled: boolean) => void] {
  const pluginId = experimental_usePluginId();
  const enabled = useSyncExternalStore(
    callback => {
      oneClickListeners.add(callback);
      const onStorage = (event: StorageEvent) => {
        if (!event.key || event.key === oneClickKey(pluginId)) callback();
      };
      window.addEventListener("storage", onStorage);
      return () => {
        oneClickListeners.delete(callback);
        window.removeEventListener("storage", onStorage);
      };
    },
    () => readOneClick(pluginId),
    () => true,
  );
  const setEnabled = (next: boolean) => {
    oneClickFallback.set(pluginId, next);
    try { localStorage.setItem(oneClickKey(pluginId), String(next)); } catch { /* Session-only preference. */ }
    oneClickListeners.forEach(notify => notify());
  };
  return [enabled, setEnabled];
}

export function useProjects() {
  const sdk = useSdk();
  const [projects, update] = useState<{ id: string; name: string }[]>([]);
  const [failed, setFailed] = useState(false);
  const [request, retry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    async function load() {
      try {
        const rows = await sdk.projects.list({ includePersonal: true, signal });
        if (!signal.aborted) { update(rows); setFailed(false); }
      } catch {
        if (!signal.aborted) setFailed(true);
      }
    }
    void load();
    return () => controller.abort();
  }, [sdk, request]);
  return { projects, failed, reload: () => retry(n => n + 1) };
}
