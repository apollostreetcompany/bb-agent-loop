import { useCallback, useEffect, useLayoutEffect, useState } from "react";
import {
  definePluginApp, experimental_usePluginId, experimental_useRpcQuery, ThreadChat, useBbNavigate,
  type BbNavigate, type PluginContentScriptContext, type PluginHomepageSectionProps, type PluginNavPanelProps,
} from "@get-bb/plugin-sdk/app";
import { rpcContract } from "./lib/contract";
import { CompanyDashboard } from "./components/company/dashboard";
import { Inbox } from "./components/inbox/inbox";
import { Loop } from "./components/loop/queue";
import { DockTray } from "./components/loop/dock";
import { flushPendingPick } from "./components/loop/undo-queue";
import { PendingDecisionCard } from "./components/pending-card";
import { AnchorScroller } from "./components/shared/anchor";
import { useCounts, useDetail } from "./components/shared/decisions";
import { editable } from "./components/shared/controls";
import { decodeSegment, decisionRoute, setProject, usePanelMounted, useOnPluginRoute,
  useProjects, useRoutes, useScope } from "./components/shared/navigation";
import { botIconName, Icon } from "./components/ui/icon";
import "./app.css";

// PluginCommandContext has no navigate handle. The overlay lives for the BB
// window's lifetime, including while its tray is hidden.
let activeNavigate: BbNavigate | null = null;
let toggleDockHandler: (() => void) | null = null;
let openPopupHandler: (() => void) | null = null;
let threadStatus: PluginContentScriptContext["experimental_setThreadRowStatus"];

function useDecisionsBadge() {
  const { data } = useCounts();
  if (!data?.needsYou) return null;
  return { count: data.needsYou, tone: data.urgent > 0 ? "critical" as const : "warning" as const,
    label: `${data.needsYou} decisions waiting` };
}

function useCompany(projectId: string | null) {
  return experimental_useRpcQuery({
    contract: rpcContract, method: "getCompanyHealth", input: { projectId, includeDormant: true },
  }).data;
}

function useCompanyBadge() {
  const data = useCompany(null);
  const worst = [...(data?.companies ?? []), ...(data?.detail ? [data.detail] : [])]
    .filter(c => !c.isDormant && c.score !== null && (c.status === "blocked" || c.status === "behind"))
    .sort((a, b) => Number(b.status === "blocked") - Number(a.status === "blocked") || a.score! - b.score!)[0];
  return worst ? {
    text: `${worst.score}%`, tone: worst.status === "blocked" ? "critical" as const : "warning" as const,
    label: `${worst.name} is ${worst.status} at ${worst.score}%`,
  } : null;
}

function useDecisionsTitle({ subPath }: PluginNavPanelProps) {
  const { id, loop, fullscreen } = decisionRoute(subPath);
  const { decision } = useDetail(id);
  return {
    title: loop ? "Loop" : "Inbox",
    windowTitle: loop ? "Loop" : decision?.subject || (fullscreen ? "Inspect" : "Inbox"),
  };
}

function DecisionsHeader({ subPath }: PluginNavPanelProps) {
  const { loop, id } = decisionRoute(subPath);
  const { projectId } = useScope();
  const { projects, failed, reload } = useProjects();
  const counts = useCounts().data;
  const routes = useRoutes();
  const count = projectId ? counts?.byProject[projectId] ?? 0 : counts?.needsYou;
  return <div className="al-header" data-al-root="">
    <div className="al-switch" role="group" aria-label="View">
      <button type="button" aria-pressed={loop} onClick={() => routes.loop(id)}>Loop ({count ?? "—"})</button>
      <button type="button" aria-pressed={!loop} onClick={() => { void flushPendingPick({ advance: false }); routes.inbox(); }}>Inbox</button>
      <button type="button" onClick={() => { void flushPendingPick({ advance: false }); routes.company(projectId); }}>Company</button>
    </div>
    <label className="al-select">
      <select aria-label="Project filter" value={projectId ?? ""} onChange={event => {
        void flushPendingPick({ advance: false });
        setProject(event.target.value || null);
        if (id) routes.inbox();
      }}>
        <option value="">All projects</option>
        {projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
      </select>
      <Icon name="ChevronDown" className="al-icon" />
    </label>
    {failed && <button type="button" className="al-action" onClick={reload}>Retry projects</button>}
  </div>;
}

function DecisionsPanel({ subPath }: PluginNavPanelProps) {
  usePanelMounted();
  const { projectId } = useScope();
  const { loop, id, fullscreen } = decisionRoute(subPath);
  return <div data-al-root="" className="al-page">
    {loop ? <Loop key={projectId} /> : <Inbox id={id} full={fullscreen} />}
  </div>;
}

function CompanyHeader({ subPath }: PluginNavPanelProps) {
  const projectId = decodeSegment(subPath) || null;
  const data = useCompany(projectId);
  const [all, showAll] = useState(false);
  const routes = useRoutes();
  const active = projectId || data?.activeProjectId || data?.detail?.projectId || null;
  const companies = data?.companies ?? [];
  const main = companies.filter(c => c.hasCrew && !c.isDormant);
  const other = companies.filter(c => !c.hasCrew || c.isDormant);
  const options = all ? [...main, ...other] : [...main, ...other.filter(c => c.projectId === active)];
  const count = data?.detail?.openDecisionsCount;
  return <div data-al-root="" className="al-header">
    <label className="al-select">
      <select aria-label="Company project" value={active ?? ""} onChange={event => {
        if (event.target.value === ":all") showAll(true);
        else routes.company(event.target.value);
      }}>
        {!active && <option value="">Projects</option>}
        {options.map(c => <option key={c.projectId} value={c.projectId}>{c.name}</option>)}
        {!all && other.length > 0 && <option value=":all">Show dormant and non-crew projects</option>}
      </select>
      <Icon name="ChevronDown" className="al-icon" />
    </label>
    <button type="button" className="al-action" onClick={() => { setProject(active); routes.inbox(); }}>Inbox ({count ?? "—"})</button>
    <button type="button" className="al-outline" onClick={() => { setProject(active); routes.loop(); }}>Start Loop</button>
  </div>;
}

function CompanyPanel({ subPath }: PluginNavPanelProps) {
  usePanelMounted();
  const routes = useRoutes();
  return <div data-al-root="" className="al-page">
    <CompanyDashboard projectId={decodeSegment(subPath) || null}
      onLoop={project => { setProject(project); routes.loop(); }}
      onDecision={(id, project) => { setProject(project); routes.inbox(id); }} />
  </div>;
}

function LoopFloatingDock() {
  const navigate = useBbNavigate();
  const hidden = useOnPluginRoute();
  const key = `${experimental_usePluginId()}:dock-minimized`;
  const [preference, savePreference] = useState(() => {
    try { return localStorage.getItem(key) === "true"; } catch { return false; }
  });
  // Typing in BB should never change the user's saved dock preference.
  const [collapsed, collapse] = useState(false);
  const [popupOpen, setPopupOpen] = useState(false);
  const [popupId, setPopupId] = useState("");
  const minimized = preference || collapsed;
  const minimize = useCallback((value: boolean) => {
    collapse(false);
    savePreference(value);
  }, []);
  const openPopup = useCallback((id = "") => {
    if (id) setPopupId(id);
    setPopupOpen(true);
  }, []);
  const closePopup = useCallback(() => {
    void flushPendingPick({ owner: "popup", advance: false });
    setPopupOpen(false);
    setPopupId("");
  }, []);
  useEffect(() => {
    if (hidden) closePopup();
  }, [hidden, closePopup]);
  useLayoutEffect(() => {
    if (hidden) return;
    function check(target: EventTarget | null) {
      if (target instanceof Element && !target.closest("[data-al-root]") && editable(target)) {
        collapse(true);
        closePopup();
      }
    }
    const focus = (event: FocusEvent) => check(event.target);
    check(document.activeElement);
    document.addEventListener("focusin", focus, true);
    return () => document.removeEventListener("focusin", focus, true);
  }, [hidden, closePopup]);
  const counts = useCounts().data;
  useEffect(() => {
    const toggle = () => minimize(!minimized);
    const pop = () => openPopup();
    activeNavigate = navigate;
    toggleDockHandler = toggle;
    openPopupHandler = hidden ? null : pop;
    return () => {
      if (activeNavigate === navigate) activeNavigate = null;
      if (toggleDockHandler === toggle) toggleDockHandler = null;
      if (openPopupHandler === pop) openPopupHandler = null;
    };
  }, [navigate, minimized, minimize, hidden, openPopup]);
  useEffect(() => {
    try { localStorage.setItem(key, String(preference)); } catch { /* Session-only preference. */ }
  }, [key, preference]);
  useEffect(() => {
    const set = threadStatus;
    if (!set || !counts) return;
    const marked = Object.entries(counts.byThread).filter(([, count]) => count > 0);
    marked.forEach(([id, count]) => set(id, { icon: "agent-loop/waiting", label: `${count} waiting on you` }));
    return () => marked.forEach(([id]) => set(id, null));
  }, [counts]);
  return <>
    <AnchorScroller />
    {!hidden && <div data-al-root="" data-minimized={minimized}
      className={`al-overlay fixed bottom-4 z-30 pointer-events-none ${minimized ? "right-4" : "left-1/2 -translate-x-1/2"}`}>
      <DockTray minimized={minimized} minimize={minimize} popupOpen={popupOpen} popupId={popupId}
        openPopup={openPopup} closePopup={closePopup} setPopupId={setPopupId} />
    </div>}
  </>;
}

function DecisionsHome({ projectId }: PluginHomepageSectionProps) {
  const counts = useCounts().data;
  const routes = useRoutes();
  if (!counts?.needsYou) return null;
  const scope = projectId && counts.byProject[projectId] ? projectId : null;
  return <div data-al-root="" className="al-home">
    <button type="button" className="al-action" onClick={() => { setProject(scope); routes.inbox(); }}>
      <Icon name="Inbox" className="al-icon" /> Waiting on you ({scope ? counts.byProject[scope] : counts.needsYou})
    </button>
    <button type="button" className="al-outline" onClick={() => { setProject(scope); routes.loop(); }}>Start Loop</button>
  </div>;
}

export default definePluginApp((app) => {
  for (const [name, glyph] of Object.entries({
    "agent-loop/waiting": "Clock", "agent-loop/inbox": "Inbox", "agent-loop/company": "Activity",
    "agent-loop/thread": "MessagesSquare", [botIconName]: "Bot",
  })) {
    app.experimental_icons.register({ name, component: props => <Icon name={glyph} {...props} /> });
  }
  app.slots.navPanel({
    id: "decisions", path: "decisions", title: "Decisions", icon: "agent-loop/inbox",
    component: DecisionsPanel, headerContent: DecisionsHeader,
    experimental_useBadge: useDecisionsBadge, experimental_usePageTitle: useDecisionsTitle,
  });
  app.slots.navPanel({
    id: "company", path: "company", title: "Company", icon: "agent-loop/company",
    component: CompanyPanel, headerContent: CompanyHeader, experimental_useBadge: useCompanyBadge,
  });
  app.slots.experimental_appOverlay({ id: "loop-dock", component: LoopFloatingDock });
  app.slots.pendingInteraction({ id: "decision-card", component: PendingDecisionCard });
  app.slots.homepageSection({ id: "decisions-home", title: "Decisions", component: DecisionsHome });
  app.slots.experimental_tab({
    context: { kind: "nav-panel", panelId: "decisions" }, availability: "action", id: "agent-thread",
    title: "Agent thread", icon: "agent-loop/thread", layout: "flush",
    component: ({ params, subPath }) => {
      const { id } = decisionRoute(subPath);
      const { decision } = useDetail(id);
      const threadId = params && typeof params === "object" && !Array.isArray(params) &&
        typeof params.threadId === "string" ? params.threadId : decision?.threadId;
      return <div data-al-root="" className="al-page">
        {threadId ? <ThreadChat threadId={threadId} variant="compact" layout="contained" />
          : <div className="al-read-state">Open a decision to view its thread.</div>}
      </div>;
    },
  });
  app.contentScripts.register({
    id: "thread-row-waiting",
    mount(context) {
      threadStatus = context.experimental_setThreadRowStatus;
      context.signal.addEventListener("abort", () => { threadStatus = undefined; }, { once: true });
    },
  });
  app.commands.register({
    id: "open-loop",
    title: "Agent Loop: Open Rapid Triage",
    defaultShortcut: { mod: true, shift: true, key: "l" },
    run: () => {
      if (openPopupHandler) openPopupHandler();
      else activeNavigate?.toPluginPanel("decisions", { subPath: "triage" });
    },
  });

  app.commands.register({
    id: "open-inbox",
    title: "Agent Loop: Open Decision Inbox",
    defaultShortcut: { mod: true, shift: true, key: "i" },
    run: () => {
      activeNavigate?.toPluginPanel("decisions", { subPath: "inbox" });
    },
  });

  app.commands.register({
    id: "open-company",
    title: "Agent Loop: Open Company Health",
    defaultShortcut: { mod: true, shift: true, key: "h" },
    run: () => {
      activeNavigate?.toPluginPanel("company");
    },
  });

  app.commands.register({
    id: "toggle-dock",
    title: "Agent Loop: Toggle Floating Loop Dock",
    defaultShortcut: { mod: true, shift: true, key: "d" },
    run: () => {
      toggleDockHandler?.();
    },
  });
});
