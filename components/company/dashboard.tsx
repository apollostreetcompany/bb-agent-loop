import { useRef, useState } from "react";
import { experimental_useRpcQuery, useRealtime } from "@get-bb/plugin-sdk/app";
import { rpcContract, type CompanyHealthDetail, type FunctionHealth } from "../../lib/contract";
import { Icon } from "../ui/icon";
import { DotMatrix } from "./dot-matrix";
import { FunctionDrawer } from "./drawer";
import { ActivityTrace, Evidence, PulseDays, pace, percentage, statusLabel } from "./signals";
import "./company.css";

type DashboardProps = {
  projectId: string | null;
  onLoop: (projectId: string) => void;
  onDecision: (id: string, projectId: string) => void;
};

const icons: Record<string, string> = {
  code: "Code", sparkles: "Sparkles", "trending-up": "TrendingUp", shield: "Shield",
  video: "Video", globe: "Globe", layers: "Layers", heart: "Heart", star: "Star",
};

function GroupIcon({ hint }: { hint: string }) {
  return <Icon name={Object.hasOwn(icons, hint) ? icons[hint] : "Layers"} fallback="Activity" aria-hidden />;
}

function FunctionTile({ group, index, onOpen }: {
  group: FunctionHealth;
  index: number;
  onOpen: (trigger: HTMLElement) => void;
}) {
  const status = group.score === null ? "inactive" : group.status;
  const attention = status === "next" || status === "behind" || status === "blocked";
  const stat = status === "inactive" ? "Inactive" : group.openDecisionsCount
    ? `${group.openDecisionsCount} open`
    : `${group.activeSeatsCount} active`;
  const traces = ["ticks", "wave", "dots"] as const;

  return (
    <button type="button" className="al-company-tile" aria-haspopup="dialog" title={group.name}
      onClick={event => onOpen(event.currentTarget)}>
      <span className="al-company-tile-head">
        <GroupIcon hint={group.iconHint} />
        <span className="al-company-function-name">{group.name}</span>
        {attention && <span data-status={status}>{statusLabel[status]}</span>}
        <small>{stat}</small>
      </span>
      <DotMatrix value={percentage(group.score)} />
      <ActivityTrace values={group.dailyActivity} kind={traces[index % traces.length]}
        label={`${group.turns7d} turns in the last 7 days`} />
    </button>
  );
}

function Heroes({ company, start }: { company: CompanyHealthDetail; start: () => void }) {
  const { score, status, medianResponseMs, openDecisionsCount: count, lastActivityAt } = company;
  const quiet = company.isDormant && lastActivityAt !== null
    ? `Quiet ${Math.max(0, Math.floor((company.computedAt - lastActivityAt) / 86_400_000))}d`
    : "Dormant";
  const gradient = score === null ? "inactive"
    : score < 60 || status === "blocked" ? "blocked"
    : score < 80 || status === "behind" ? "pace" : "track";
  const turns = company.dailyPulse.map(day => day.turns);
  const maxTurns = Math.max(1, ...turns);

  return (
    <div className="al-company-heroes">
      <article className="al-company-hero" data-gradient={gradient}>
        <h3>Health</h3>
        <DotMatrix height={58} value={percentage(score)} />
        <p>{score === null ? "Inactive" : statusLabel[status]}{company.isDormant && <span> ({quiet})</span>}</p>
        <ActivityTrace values={turns.map(day => day / maxTurns)} kind="hero"
          label={`${company.turns7d} turns in the last 7 days`} />
      </article>
      <article className="al-company-hero" data-gradient={medianResponseMs === null ? "inactive" : "pace"}>
        <h3>Decision pace</h3>
        <DotMatrix height={58} value={pace(medianResponseMs)} />
        <p>{medianResponseMs === null ? "No picks yet" : "Median pick time"}</p>
        <div className="al-company-scale" aria-hidden />
      </article>
      <button type="button" className="al-company-waiting" onClick={start} disabled={!count}>
        <span>{count ? "Needs you now" : "All caught up"}</span>
        <span className="al-company-halo" aria-hidden><Icon name={count ? "Layers" : "Check"} /></span>
        <strong>{count} <small>{count === 1 ? "card" : "cards"}</small></strong>
        {count > 0 && <span>Start Loop <Icon name="ArrowRight" aria-hidden /></span>}
      </button>
    </div>
  );
}

function Company({ company, onLoop, onDecision }: Omit<DashboardProps, "projectId"> & {
  company: CompanyHealthDetail;
}) {
  const { projectId, functions, dailyPulse, openDecisionsCount: count } = company;
  const [focus, setFocus] = useState<{ key: string; trigger: HTMLElement } | null>(null);
  const [showAll, setShowAll] = useState(false);
  const pulse = useRef<HTMLDivElement>(null);
  const grid = useRef<HTMLElement>(null);
  const top = useRef<HTMLDivElement>(null);
  const selected = functions.find(group => group.key === focus?.key);
  const start = () => onLoop(projectId);
  const showFunctions = () => {
    setShowAll(true);
    grid.current?.scrollIntoView?.({ block: "start" });
  };
  // Keep every blocked function in view, including those beyond the first row.
  const visible = showAll ? functions : functions.filter((group, i) => i < 3 || group.status === "blocked");
  const middle = Math.ceil(dailyPulse.length / 2);

  useRealtime("health-changed", payload => {
    if (payload && typeof payload === "object" && "projectId" in payload &&
        payload.projectId && payload.projectId !== projectId) return;
    if (!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      pulse.current?.animate?.([{ opacity: 0.6 }, { opacity: 1 }], { duration: 220 });
    }
  });

  return (
    <div className="al-company-layout" ref={top}>
      {functions.length > 0 && (
        <nav className="al-company-rail" aria-label="Functions">
          <div>
            <button type="button" aria-pressed={!showAll}
              onClick={() => { setShowAll(false); top.current?.scrollIntoView?.({ block: "start" }); }}>
              Company
            </button>
            <button type="button" aria-pressed={showAll} onClick={showFunctions}>Functions</button>
          </div>
          <button type="button" onClick={showFunctions}>
            <Icon name="PanelTop" fallback="Layers" aria-hidden />All functions
          </button>
          {functions.map(group => (
            <button type="button" key={group.key} title={group.name} aria-haspopup="dialog"
              onClick={event => setFocus({ key: group.key, trigger: event.currentTarget })}>
              <GroupIcon hint={group.iconHint} /><span>{group.name}</span>
            </button>
          ))}
        </nav>
      )}
      <div className="al-company-main">
        <div className="al-company-kpis">
          <span><DotMatrix height={30} value={String(company.agentCount)} />{company.hasCrew ? "Agents" : "Threads"}</span>
          <button type="button" onClick={start} disabled={!count}>
            <DotMatrix height={30} value={String(count)} />{count === 1 ? "Needs you" : "Need you"}
          </button>
          <span title="Decisions answered within 24 hours over the last 30 days">
            <DotMatrix height={30} value={percentage(company.fastPickPct)} />Fast picks
          </span>
        </div>
        <div className="al-company-pulse" ref={pulse}>
          <span>{dailyPulse[0]?.dayLabel}</span>
          <PulseDays days={dailyPulse.slice(0, middle)} />
          <div className="al-company-headline" title={company.headline}>
            <strong>{company.name}</strong>
            {company.headline && <span>{company.headline}</span>}
          </div>
          <PulseDays days={dailyPulse.slice(middle)} />
          {dailyPulse.length > 0 && <span>Now</span>}
        </div>
        <Heroes company={company} start={start} />
        {functions.length > 0 && (
          <section className="al-company-functions" ref={grid}>
            <header>
              <h2>Functions</h2>
              {visible.length < functions.length && <button type="button" onClick={showFunctions}>See all</button>}
            </header>
            <div className="al-company-grid">
              {visible.map((group, index) => (
                <FunctionTile key={group.key} group={group} index={index}
                  onOpen={trigger => setFocus({ key: group.key, trigger })} />
              ))}
            </div>
          </section>
        )}
        <Evidence metrics={company.customMetrics} />
      </div>
      {focus && selected && <FunctionDrawer key={selected.key} trigger={focus.trigger} group={selected}
        projectId={projectId} onDecision={onDecision} onClose={() => setFocus(null)} />}
    </div>
  );
}

export function CompanyDashboard({ projectId, onLoop, onDecision }: DashboardProps) {
  const { data, error, refetch } = experimental_useRpcQuery({
    contract: rpcContract,
    method: "getCompanyHealth",
    input: { projectId, includeDormant: true },
  });
  const company = !projectId || data?.detail?.projectId === projectId ? data?.detail : null;
  const unavailable = projectId ? "No health data for this project" : "No project selected";
  return (
    <div data-al-root="" data-testid="company-health" className="al-company">
      {error && (
        <div role="alert">
          {company ? "Health couldn’t refresh." : "Health couldn’t load."}
          <button type="button" onClick={() => void refetch()}>Try again</button>
        </div>
      )}
      {company ? <Company key={company.projectId} company={company} onLoop={onLoop} onDecision={onDecision} />
        : !error && <div role="status">{data ? unavailable : "Loading company health…"}</div>}
    </div>
  );
}
