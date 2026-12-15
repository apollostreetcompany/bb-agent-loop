import { UrlLink } from "@get-bb/plugin-sdk/app";
import type { CustomMetricChip, DailyPulsePoint, HealthStatus } from "../../lib/contract";

export const statusLabel: Record<HealthStatus, string> = {
  on_track: "On track",
  next: "Next",
  behind: "Behind",
  blocked: "Blocked",
  inactive: "Inactive",
};

export function percentage(value: number | null) {
  return value === null ? "—" : `${Math.round(value * 10) / 10}%`;
}

export function pace(ms: number | null) {
  if (ms === null) return "—";
  const format = (unit: string, divisor: number) => `${Math.round((ms / divisor) * 10) / 10}${unit}`;
  if (ms >= 86_400_000) return format("d", 86_400_000);
  if (ms >= 3_600_000) return format("h", 3_600_000);
  if (ms >= 60_000) return format("m", 60_000);
  if (ms >= 1_000 || ms === 0) return format("s", 1_000);
  return format("ms", 1);
}

export function PulseDays({ days }: { days: DailyPulsePoint[] }) {
  return (
    <div className="al-company-days">
      {days.map(day => {
        const title = `${day.dateIso}, ${day.turns} turns, ${day.decisionsResolved} decisions cleared${day.hadBlocker ? ", blocked" : ""}`;
        return (
          <span key={day.dateIso} role="img" aria-label={title} title={title}>
            <i data-signal="turns" style={{ "--count": Math.min(10, day.turns) } as React.CSSProperties} />
            <i data-signal="decisions" style={{ "--count": Math.min(10, day.decisionsResolved) } as React.CSSProperties} />
            {day.hadBlocker && <i data-signal="blocked" />}
          </span>
        );
      })}
    </div>
  );
}

// The three small readouts all use the same normalized daily observations.
// Rounded caps keep the dotted traces crisp without one DOM node per dot.
export function ActivityTrace({ values, kind, label }: {
  values: number[];
  kind: "ticks" | "wave" | "dots" | "hero";
  label: string;
}) {
  if (!values.length) return null;
  const step = 224 / values.length;
  const points = values.map((v, i) => ({ x: i * step + step / 2, y: 20 - 17 * v }));
  const high = values.indexOf(Math.max(...values));
  const peak = points[high];
  let line = "";
  if (kind === "wave") {
    line = `M0 ${points[0].y}`;
    points.forEach(({ x, y }, i) => {
      const mid = x - step / 2;
      line += ` C${mid} ${points[i - 1]?.y ?? y} ${mid} ${y} ${x} ${y}`;
    });
    line += " H224";
  } else {
    const columns = kind === "hero" ? 6 : 4;
    values.forEach((v, i) => {
      for (let j = 0; j < columns; j++) {
        const x = step * (i + (j + 0.5) / columns);
        line += `M${x} 20v-${1 + v * 17}`;
      }
    });
  }
  const dotted = kind === "dots" || kind === "hero";
  return (
    <svg className="al-company-trace" data-kind={kind} role="img" aria-label={label}
      viewBox="0 0 224 22" preserveAspectRatio="none">
      <title>{label}</title>
      <path d={line} fill="none" stroke="currentColor" strokeWidth={kind === "wave" ? 1.25 : 1.8}
        strokeLinecap="round" strokeDasharray={dotted ? "0 4" : undefined} />
      {values[high] > 0 && kind === "ticks" &&
        <path d={`M${peak.x} 20V${peak.y}`} stroke="currentColor" strokeWidth="2.5" />}
      {values[high] > 0 && kind === "wave" &&
        <path d={`M${peak.x - 4} 0h8l-4 4Z`} fill="currentColor" />}
    </svg>
  );
}

export function Evidence({ metrics }: { metrics: CustomMetricChip[] }) {
  if (!metrics.length) return null;
  return (
    <ul className="al-company-evidence">
      {metrics.map(metric => {
        const stale = metric.stale || (metric.expiresAt != null && metric.expiresAt <= Date.now());
        const source = `${metric.provenance} at ${new Date(metric.observedAt).toLocaleString()}`;
        const content = (
          <>
            {metric.label} <strong>{metric.value}</strong> {metric.delta}
            {stale && <span> Stale</span>}
          </>
        );
        const href = metric.href;
        return (
          <li key={metric.key} title={source} data-stale={stale}>
            {href && /^https?:\/\//i.test(href) && URL.canParse(href)
              ? <UrlLink href={href}>{content}</UrlLink> : content}
            <small>{source}</small>
          </li>
        );
      })}
    </ul>
  );
}
