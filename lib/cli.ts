import { stripVTControlCharacters } from "node:util";
import {
  cliCommand,
  defineCli,
  experimental_PluginRpcRefusal,
  PluginCliError,
  PLUGIN_CLI_OUTPUT_MAX_BYTES,
  type BbPluginApi,
  type PluginCliContext,
  type PluginCliResult,
  type PluginRpcHandlers,
} from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { RequestOptions, WithdrawCaller } from "./agent-tools";
import { redactLocalPaths, sanitizePublicError } from "./artifacts";
import {
  decisionModeSchema,
  decisionTabSchema,
  decisionUrgencySchema,
  metricProvenanceSchema,
  rpcContract,
  type RpcContract,
} from "./contract";
import { cleanAnchor } from "./store";

type CliRpc = Pick<PluginRpcHandlers<RpcContract>,
  | "listDecisions" | "getDecision" | "decide" | "updateExpired" | "reverse"
  | "getCompanyHealth" | "setProjectMetric" | "deleteProjectMetric" | "syncNow"
>;
interface CliDependencies {
  request(input: unknown, ctx: PluginCliContext & { projectId: string }, opts?: RequestOptions): Promise<unknown>;
  withdraw(id: string, reason: string, by: WithdrawCaller): Promise<{ short_num: number }>;
  gcUnusedAssets(dryRun?: boolean): Promise<{ deletedCount: number }>;
  rpc: CliRpc;
}

const json = { type: "boolean", description: "Print JSON" } as const;
const project = { type: "string", description: "BB project ID" } as const;
const option = { type: "string", description: "Option ID from bb loop show" } as const;
const positionals = [{ name: "id", description: "Decision ID or number, e.g. 14", required: true }] as const;
const metricTarget = {
  project: { ...project, required: true },
  key: { type: "string", required: true, description: "Metric key, up to 80 characters" },
  function: { type: "string", description: "Function key, e.g. engineering" },
} as const;
const findDecision = "Run `bb loop list --tab all` to find the decision number.";

// Agent text may contain terminal control sequences or several paragraphs.
function line(value: string, max = 300) {
  const text = stripVTControlCharacters(value)
    .replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, " ").replace(/\s+/g, " ").trim();
  return text.length > max ? text.slice(0, max - 1) + "…" : text;
}

function normalized(value: string) {
  return line(value, Infinity).normalize("NFKC").toLowerCase();
}

function stripEndPunct(value: string) {
  return value.replace(/[.?!]+$/, "").trimEnd();
}

function sameOrAbbreviation(subject: string, header: string) {
  const a = normalized(subject);
  const b = normalized(header);
  if (!a || !b) return false;
  if (a === b || stripEndPunct(a) === stripEndPunct(b)) return true;
  const truncated = a.endsWith("...");
  const stem = truncated ? a.slice(0, -3).trimEnd() : a;
  return stem.length >= 20 && (truncated || a.length >= 100) && b.startsWith(stem);
}

function output(asJson: boolean, value: unknown, text: string): PluginCliResult {
  const stdout = (asJson ? JSON.stringify(value) : text) + "\n";
  if (Buffer.byteLength(stdout) > PLUGIN_CLI_OUTPUT_MAX_BYTES) {
    throw new PluginCliError("Result exceeds the 32 MiB command limit.", {
      code: "result_too_large",
      hint: "Narrow the list with --limit or open the full record in Agent Loop.",
    });
  }
  return { exitCode: 0, stdout };
}

// defineCli handles option errors. Convert schema and domain errors to the
// same JSON error envelope for callers that automate these commands.
async function run(name: string, work: () => Promise<PluginCliResult>) {
  try {
    return await work();
  } catch (error) {
    if (error instanceof PluginCliError) throw error;
    const hint = `Run \`bb loop ${name} --help\` for accepted values.`;
    if (error instanceof z.ZodError) {
      const issue = error.issues[0];
      throw new PluginCliError(line(redactLocalPaths(`${issue.path.join(".") || "Input"} — ${issue.message}`)), {
        code: "invalid_input", hint,
      });
    }
    if (error instanceof experimental_PluginRpcRefusal) {
      throw new PluginCliError(line(sanitizePublicError(error, "Command failed.")), {
        code: error.code,
        hint: error.code === "not_found" ? findDecision
          : ["answer", "reverse", "update-expired", "withdraw"].includes(name)
            ? "Run `bb loop show <id>` to check the current choice and option IDs."
            : hint,
      });
    }
    throw new PluginCliError(line(sanitizePublicError(error, "Command failed.")), { hint });
  }
}

function parseJson(flag: string, text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new PluginCliError(`Invalid JSON for --${flag}.`, {
      code: "invalid_json",
      hint: "Run `bb loop ask --help` for an example with quoted JSON.",
    });
  }
}

function expiresMinutes(value: string | undefined) {
  if (value === undefined) return undefined;
  const token = value.trim().toLowerCase();
  if (token === "none" || token === "null") return null;
  const match = /^(\d+(?:\.\d+)?)(m|h|d)?$/.exec(token);
  if (match) {
    const minutes = Number(match[1]) * (match[2] === "d" ? 1440 : match[2] === "h" ? 60 : 1);
    if (minutes > 0 && minutes <= 10080) return minutes;
  }
  throw new PluginCliError("Invalid expiry.", {
    code: "invalid_value", hint: "Pass positive minutes up to 10080, a duration like --expires 2h, or --expires none.",
  });
}

type Delivery = Awaited<ReturnType<CliRpc["decide"]>>;
function responseLines(d: Delivery["decision"]) {
  return [
    d.selectedOptionId && `Selected ${line(d.selectedOptionId)} — ${line(d.selectedOptionLabel ?? "")}`,
    d.humanNote && line(d.humanNote),
    d.agentUpdateNote && `Agent chose ${line(d.agentChosenOptionId ?? d.agentCustomChoiceLabel ?? "")} — ${line(d.agentUpdateNote)}`,
    d.reversedToOptionId && `Reversed to ${line(d.reversedToOptionId)}`,
    d.reversalMessage && line(d.reversalMessage),
    d.deliveryError && `Delivery failed — ${line(d.deliveryError)}`,
  ];
}

function deliveryOutput(asJson: boolean, result: Delivery) {
  const { decision, delivery, toastMessage } = result;
  if (delivery.status === "failed") {
    throw new PluginCliError(`Saved #${decision.shortNum}. Delivery failed.`, {
      code: "delivery_failed",
      hint: `Run \`bb loop show ${decision.shortNum}\` to check delivery before retrying.`,
    });
  }
  const prefix = delivery.status === "delivered" ? `#${decision.shortNum}  ` : "";
  return output(asJson, result, prefix + line(toastMessage));
}

export function registerCli(bb: BbPluginApi, { request, withdraw, gcUnusedAssets, rpc }: CliDependencies) {
  bb.cli.register(defineCli({
    name: "loop",
    summary: "Request, answer and reverse visual decisions. Check project health.",
    commands: {
      ask: cliCommand({
        summary: "Send a visual decision to the Inbox",
        description: `bb loop ask --project proj_1 --subject "Launch date" --header "When should we ship?" --options-json '[{"id":"fri","label":"Friday","summary":"Ship this week"},{"id":"mon","label":"Monday","summary":"Allow one more review"}]' --artifact-json '{"kind":"cards","items":[{"label":"Tests","value":"40 passed"}]}'`,
        options: {
          subject: { type: "string", required: true, description: "Short title" },
          header: { type: "string", required: true, description: "Question for the reviewer" },
          "options-json": { type: "string", required: true, description: "JSON array of options with id, label and summary" },
          "artifact-json": { type: "string", required: true, description: "JSON visual artifact, e.g. cards or diff" },
          mode: { type: "enum", values: decisionModeSchema.options, default: "async", description: "Blocking waits for a reply in this thread" },
          expires: { type: "string", description: "Minutes up to 7d, or none. Defaults to 60 async or 30 blocking" },
          urgency: { type: "enum", values: decisionUrgencySchema.options, default: "normal", description: "Urgent requests a push notification" },
          "turn-id": { type: "string", description: "BB turn ID to anchor this decision to" },
          "message-id": { type: "string", description: "Message or timeline row ID to anchor this decision to" },
          excerpt: { type: "string", description: "Short plain-text excerpt from the conversation" },
          project, json,
        },
        run: ({ options: o }, ctx) => run("ask", async () => {
          const callerProject = ctx.projectId ?? (ctx.threadId
            ? (await bb.sdk.threads.get({ threadId: ctx.threadId, signal: ctx.signal })).projectId
            : undefined);
          const projectId = (o.project ?? callerProject)?.trim();
          if (!projectId) {
            throw new PluginCliError("A project is required outside a BB thread.", {
              code: "missing_project", hint: "Add --project <projectId>.",
            });
          }
          const threadId = projectId === callerProject ? ctx.threadId : undefined;
          if (!threadId && o.mode === "blocking") {
            throw new PluginCliError("Blocking decisions require a thread in the target project.", {
              code: "missing_thread", hint: "Run in that project’s BB thread or use --mode async.",
            });
          }
          const anchor = cleanAnchor({
            ...(o["turn-id"] !== undefined ? { turnId: o["turn-id"] } : {}),
            ...(o["message-id"] !== undefined ? { messageId: o["message-id"] } : {}),
            ...(o.excerpt !== undefined ? { excerpt: o.excerpt } : {}),
          });
          const result = await request({
            subject: o.subject,
            header: o.header,
            options: parseJson("options-json", o["options-json"]),
            visual_artifact: parseJson("artifact-json", o["artifact-json"]),
            mode: o.mode,
            urgency: o.urgency,
            expires_in_minutes: expiresMinutes(o.expires),
          }, { projectId, threadId, cwd: threadId ? ctx.cwd : undefined, signal: ctx.signal },
          { anchor, fromCli: true });
          const receipt = z.object({
            short_num: z.number(), status: z.string(), panel_path: z.string().optional(),
            selected_option_id: z.string().nullish(), selected_option_label: z.string().nullish(),
            note: z.string().nullish(), instructions: z.string().optional(), cancelled: z.boolean().optional(),
          }).parse(result);
          const lines = [`#${receipt.short_num}  ${receipt.status}  ${line(o.subject)}`];
          if (receipt.selected_option_id)
            lines.push(`Selected ${line(receipt.selected_option_id)} — ${line(receipt.selected_option_label ?? "")}`);
          if (receipt.note) lines.push(line(receipt.note));
          if (receipt.instructions) lines.push(line(receipt.instructions, 1200));
          if (receipt.cancelled) lines.push("No option selected.");
          if (receipt.panel_path) lines.push(receipt.panel_path);
          return output(o.json, result, lines.join("\n"));
        }),
      }),
      list: cliCommand({
        summary: "List decisions across projects or in one project",
        options: {
          tab: { type: "enum", values: decisionTabSchema.options, description: "Inbox tab. Defaults to needs_you" },
          project,
          "expired-only": { type: "boolean", description: "Show only expired decisions" },
          limit: { type: "integer", min: 1, max: 200, default: 25, description: "Maximum rows" },
          json,
        },
        run: ({ options: o }) => run("list", async () => {
          if (o["expired-only"] && (o.tab === "needs_you" || o.tab === "in_progress")) {
            throw new PluginCliError("This tab excludes expired decisions.", {
              code: "invalid_tab", hint: "Use `bb loop list --expired-only`.",
            });
          }
          const result = await rpc.listDecisions(rpcContract.listDecisions.input.parse({
            tab: o["expired-only"] ? "expired_decided" : o.tab,
            projectId: o.project, expiredOnly: o["expired-only"], limit: o.limit,
          }));
          const rows = result.items.map(d =>
            `#${d.shortNum}  ${d.urgency === "urgent" ? "urgent " : ""}${d.status.replaceAll("_", " ")}  ${line(d.projectName, 60)}  ${line(d.subject)}`);
          if (result.total > rows.length) rows.push(`Showing ${rows.length} of ${result.total} decisions.`);
          return output(o.json, result, rows.join("\n") || "No matching decisions.");
        }),
      }),
      show: cliCommand({
        summary: "Read a decision, its option IDs and the latest response",
        positionals,
        options: { json },
        run: ({ positionals: { id }, options: o }) => run("show", async () => {
          const result = await rpc.getDecision(rpcContract.getDecision.input.parse({ id }));
          const d = result.decision;
          if (!d) throw new PluginCliError("Decision not found.", { code: "not_found", hint: findDecision });
          const duplicateHeader = sameOrAbbreviation(d.subject, d.header);
          const title = duplicateHeader && normalized(d.header).length > normalized(d.subject).length ? d.header : d.subject;
          const lines = [
            `#${d.shortNum}  ${d.status}  ${line(title)}`,
            `${line(d.projectName)} / ${line(d.agentName)}`,
            !duplicateHeader && line(d.header),
            d.status === "open" && d.expiresAt != null && `Expires ${new Date(d.expiresAt).toISOString()}`,
            ...d.options.map(opt => {
              const summary = normalized(opt.summary) === normalized(opt.label) ? "" : ` — ${line(opt.summary)}`;
              return `${line(opt.key)}  ${line(opt.id)}  ${line(opt.label)}${opt.recommended ? " (Recommended)" : ""}${summary}`;
            }),
            d.fallbackOptionId && `Fallback ${line(d.fallbackOptionId)}`,
            ...responseLines(d),
          ];
          return output(o.json, result, lines.filter(Boolean).join("\n"));
        }),
      }),
      answer: cliCommand({
        summary: "Choose an option and send the answer",
        positionals,
        options: {
          option: { ...option, required: true },
          note: { type: "string", description: "Note to the agent" },
          json,
        },
        run: ({ positionals: { id }, options: o }) => run("answer", async () =>
          deliveryOutput(o.json, await rpc.decide(rpcContract.decide.input.parse({
            id, optionId: o.option, note: o.note,
          })))),
      }),
      "update-expired": cliCommand({
        summary: "Record the choice the agent made after expiry",
        positionals,
        options: {
          option,
          custom: { type: "string", description: "Choice outside the original options" },
          summary: { type: "string", required: true, description: "What changed and why" },
          json,
        },
        constraints: [{ kind: "exactly-one", options: ["option", "custom"] }],
        run: ({ positionals: { id }, options: o }) => run("update-expired", async () => {
          const result = await rpc.updateExpired(rpcContract.updateExpired.input.parse({
            id, chosenOptionId: o.option, customChoiceLabel: o.custom?.trim(), summary: o.summary.trim(),
          }));
          return output(o.json, result, `#${result.decision.shortNum}  Recorded ${line(o.option ?? o.custom ?? "")}`);
        }),
      }),
      reverse: cliCommand({
        summary: "Switch a decided or expired request to a different option",
        positionals,
        options: {
          option: { ...option, required: true },
          message: { type: "string", description: "Instructions for the agent" },
          json,
        },
        run: ({ positionals: { id }, options: o }) => run("reverse", async () =>
          deliveryOutput(o.json, await rpc.reverse(rpcContract.reverse.input.parse({
            id, reversedToOptionId: o.option, message: o.message,
          })))),
      }),
      withdraw: cliCommand({
        summary: "Withdraw an open decision this thread or seat asked",
        description: `bb loop withdraw 14 --reason "Sent a newer cut"`,
        positionals,
        options: {
          reason: { type: "string", required: true, description: "Why the decision no longer applies" },
          json,
        },
        // Only the asker may withdraw, so the caller is the thread running this command, never a flag.
        run: ({ positionals: { id }, options: o }, ctx) => run("withdraw", async () => {
          if (o.reason.length > 1000) throw new Error("Reason must be 1000 characters or fewer.");
          const result = await withdraw(id, o.reason, { projectId: ctx.projectId, threadId: ctx.threadId });
          return output(o.json, result, `#${result.short_num}  Withdrawn  ${line(o.reason)}`);
        }),
      }),
      gc: cliCommand({
        summary: "Garbage collect unused video/image assets",
        options: {
          "dry-run": { type: "boolean", description: "Report without deleting" },
          json,
        },
        run: ({ options: o }) => run("gc", async () => {
          const result = await gcUnusedAssets(o["dry-run"]);
          return output(o.json, result, `Deleted ${result.deletedCount} unused assets.`);
        }),
      }),
      health: cliCommand({
        summary: "Check project and function health",
        options: { project, "include-dormant": { type: "boolean", description: "Include inactive projects" }, json },
        run: ({ options: o }) => run("health", async () => {
          const result = await rpc.getCompanyHealth(rpcContract.getCompanyHealth.input.parse({
            projectId: o.project, includeDormant: o["include-dormant"],
          }));
          const companies = result.companies.filter(c => !o.project || c.projectId === o.project);
          const rows = companies.slice(0, 50).map(c =>
            `${line(c.name)}  ${c.status.replaceAll("_", " ")}  ${c.score ?? "—"}  ${c.openDecisionsCount} open`);
          if (companies.length > 50) rows.push("Showing the first 50 projects. Use --json for all projects.");
          const detail = result.detail;
          if (detail && (!o.project || detail.projectId === o.project)) {
            rows.push(line(detail.headline));
            for (const metric of detail.customMetrics?.slice(0, 10) ?? []) {
              rows.push(`  ${line(metric.label)}  ${line(metric.value)}${metric.stale ? " (stale)" : ""}`);
            }
            for (const fn of detail.functions.slice(0, 50)) {
              const why = fn.reasons[0] ? `  ${line(fn.reasons[0].summary)}` : "";
              rows.push(`  ${line(fn.name)}  ${fn.status.replaceAll("_", " ")}  ${fn.score ?? "—"}${why}`);
            }
          }
          return output(o.json, result, rows.join("\n") || "No matching projects.");
        }),
      }),
      "metric set": cliCommand({
        summary: "Set a project or function metric",
        options: {
          ...metricTarget,
          label: { type: "string", required: true, description: "Metric label, up to 120 characters" },
          value: { type: "string", required: true, description: "Metric value, up to 80 characters" },
          delta: { type: "string", description: "Change since the previous reading" },
          provenance: { type: "enum", values: metricProvenanceSchema.options, description: "Source of this reading" },
          href: { type: "string", description: "Link to the source" },
          "ttl-hours": { type: "integer", min: 1, max: 2160, description: "Hours until stale. Defaults to 48" },
          json,
        },
        run: ({ options: o }) => run("metric set", async () => {
          const result = await rpc.setProjectMetric(rpcContract.setProjectMetric.input.parse({
            projectId: o.project.trim(), key: o.key.trim(), functionKey: o.function?.trim(),
            label: o.label.trim(), value: o.value.trim(), delta: o.delta, provenance: o.provenance,
            href: o.href, ttlHours: o["ttl-hours"],
          }));
          return output(o.json, result, `Set ${line(o.key)} for ${line(o.project)}.`);
        }),
      }),
      "metric delete": cliCommand({
        summary: "Delete a project or function metric",
        options: { ...metricTarget, json },
        run: ({ options: o }) => run("metric delete", async () => {
          const result = await rpc.deleteProjectMetric(rpcContract.deleteProjectMetric.input.parse({
            projectId: o.project.trim(), key: o.key.trim(), functionKey: o.function?.trim(),
          }));
          return output(o.json, result, `Deleted ${line(o.key)} for ${line(o.project)}.`);
        }),
      }),
      sync: cliCommand({
        summary: "Refresh Crew questions, merges, interactions and expiries",
        options: { project, json },
        run: ({ options: o }) => run("sync", async () => {
          const result = await rpc.syncNow(rpcContract.syncNow.input.parse({ projectId: o.project }));
          return output(o.json, result,
            `Crew ${result.syncedCrew}  Interactions ${result.syncedInteractions}  Expired ${result.expiredCount}`);
        }),
      }),
    },
  }));
}
