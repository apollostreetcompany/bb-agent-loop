import type { CustomMetricChip, SeatHealthSummary } from "../contract";
import type { HealthDecisionSnapshot } from "./index";

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;

/** Only evidence needed by the scorer crosses this boundary. No prompts or answers. */
export interface Interaction {
  id: string;
  kind: "approval" | "question";
  createdAt: number;
  timedOutAt?: number;
}

export interface ThreadSignal {
  id: string;
  title: string | null;
  status: string;
  updatedAt: number;
  turns: number[];
  providerErrors: number[];
  interactions: Interaction[];
  pendingUnknown?: boolean;
  deliveryFailures: number;
}

export interface SeatSignal extends Omit<SeatHealthSummary, "lastActivityAt"> {
  groupId: string;
  lead: boolean;
  context: number | null;
  held: number;
  escalated: number;
  question?: { id: string; createdAt: number; urgent: boolean };
  merges: { id: string; createdAt: number; conflict: boolean }[];
  work: { state: string; at: number }[];
}

export interface AutomationSignal {
  id: string;
  targetThreadId: string | null;
  lastRunStatus: string | null;
  lastSuccessAt: number | null;
  consecutiveFailures: number;
}

export interface Metric {
  functionKey?: string | null;
  chip: CustomMetricChip;
}

export interface HealthManifest {
  displayName?: string;
  hidden?: boolean;
  functionAliases?: Record<string, string>;
  functionOrder?: string[];
  metrics?: Metric[];
}

export interface ProjectSignals {
  projectId: string;
  name: string;
  seats: SeatSignal[];
  threads: ThreadSignal[];
  automations: AutomationSignal[];
  decisions: HealthDecisionSnapshot[];
  metrics: Metric[];
  manifest?: HealthManifest;
}

export interface FunctionGroup {
  key: string;
  name: string;
  iconHint: string;
  seats: SeatSignal[];
  threads: ThreadSignal[];
  decisions: HealthDecisionSnapshot[];
  automations: AutomationSignal[];
  customMetrics: CustomMetricChip[];
}

export function latest(times: (number | null | undefined)[]): number | null {
  let result: number | null = null;
  for (const time of times) {
    if (time != null && (result === null || time > result)) result = time;
  }
  return result;
}
