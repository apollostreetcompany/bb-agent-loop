import type { BbPluginApi, PluginRpcHandlers } from "@get-bb/plugin-sdk";
import { registerAgentTools } from "./lib/agent-tools";
import { createArtifacts } from "./lib/artifacts";
import { createCrewBridge } from "./lib/bridge-crew";
import { createInteractionBridge } from "./lib/bridge-interactions";
import { registerCli } from "./lib/cli";
import { REALTIME_DECISIONS_CHANNEL, REALTIME_HEALTH_CHANNEL, TAGS, rpcContract,
  type DecisionDetail, type RpcContract } from "./lib/contract";
import { createDelivery } from "./lib/delivery";
import { createExpiryWatcher, createWakeup } from "./lib/expiry";
import { createHealthEngine } from "./lib/health/index";
import { createPreviewThemeLoader } from "./lib/preview-theme";
import { DecisionStore, MIGRATIONS, refuse } from "./lib/store";

export { rpcContract } from "./lib/contract";

export default function plugin(bb: BbPluginApi) {
  const db = bb.storage.database();
  bb.storage.migrate(db, [...MIGRATIONS]);
  const lifetime = new AbortController();
  const store = new DecisionStore(db, changed, bb.pluginId);
  const artifacts = createArtifacts(bb, db);
  const health = createHealthEngine({ bb, db, decisions: store });
  const previewTheme = createPreviewThemeLoader(bb);
  const crew = createCrewBridge(bb, store);
  const interactions = createInteractionBridge(bb, store, crew);
  const delivery = createDelivery(bb, store, artifacts);
  const expiry = createExpiryWatcher(bb, store, delivery);
  const bridge = createWakeup();
  const agents = registerAgentTools(bb, store, crew, artifacts);

  // Listeners run after commit. A disconnected client must not prevent the
  // answering agent from receiving a reply or make a write appear to fail.
  function notify(send: () => void) {
    try { send(); }
    catch { bb.log.warn("Decision saved. A refresh notification could not be sent."); }
  }

  function invalidate(projectId?: string | null, d?: DecisionDetail) {
    if (lifetime.signal.aborted) return;
    notify(() => health.invalidate(projectId));
    const tags = [TAGS.decisions, TAGS.counts, TAGS.list, TAGS.healthAll,
      ...(projectId ? [TAGS.project(projectId), TAGS.healthProject(projectId)] : []),
      ...(d ? [d.id, String(d.shortNum), `#${d.shortNum}`].map(TAGS.decision) : [])];
    notify(() => bb.rpc.experimental_invalidate(tags));
    const at = Date.now();
    notify(() => bb.realtime.publish(REALTIME_DECISIONS_CHANNEL, { at, decisionId: d?.id ?? null }));
    if (!d) notify(() => bb.realtime.publish(REALTIME_HEALTH_CHANNEL, { at, projectId: projectId ?? null }));
  }

  function changed(d: DecisionDetail) {
    if (lifetime.signal.aborted) return;
    agents.changed(d);
    if (d.status === "open" && d.expiresAt != null) expiry.poke();
    if (d.version === 1 && d.urgency === "urgent") void delivery.push(d);
    invalidate(d.projectId, d);
  }

  const rpc: PluginRpcHandlers<RpcContract> = {
    counts: () => store.counts(),
    listDecisions: input => store.listDecisions(input),
    getDecision: ({ id }) => ({ decision: store.getDecision(id) }),
    getDecisionsByIds: ({ keys }) => store.getDecisionsByIds(keys),
    decide: delivery.decide,
    ask: delivery.ask,
    reject: delivery.reject,
    sendComments: delivery.sendComments,
    addCommentPin: input => store.addCommentPin(input),
    updateCommentPin: input => ({ decision: store.updateCommentPin(input) }),
    reverse: delivery.reverse,
    messageExpired: delivery.messageExpired,
    async updateExpired(input) {
      const artifact = input.artifact ? await artifacts.ingest(input.artifact) : undefined;
      return { decision: store.recordAgentExpiredUpdate({ ...input, artifact }) };
    },
    markRead: ({ id }) => store.markRead(id),
    getCompanyHealth: input => health.getCompanyHealth(input),
    setProjectMetric(input) {
      if (input.href && (!/^https?:\/\//i.test(input.href) || !URL.canParse(input.href)))
        refuse("Use an HTTP or HTTPS link for a metric.");
      health.setProjectMetric(input);
      invalidate(input.projectId);
      return { ok: true };
    },
    deleteProjectMetric(input) {
      health.deleteProjectMetric(input);
      invalidate(input.projectId);
      return { ok: true };
    },
    getProjectPreviewTheme: ({ projectId }) => previewTheme.getProjectPreviewTheme(projectId),
    async syncNow({ projectId }) {
      const [syncedCrew, syncedInteractions] = await Promise.all([
        crew.sync(projectId, lifetime.signal), interactions.sync(projectId, lifetime.signal),
      ]);
      // Include already-due interactions discovered by this scan.
      const expiredCount = await expiry.expireDue(projectId);
      previewTheme.invalidate(projectId);
      notify(() => bb.rpc.experimental_invalidate(
        projectId ? [TAGS.previewThemeAll, TAGS.previewTheme(projectId)] : [TAGS.previewThemeAll],
      ));
      invalidate(projectId);
      return { syncedCrew, syncedInteractions, expiredCount };
    },
  };
  artifacts.registerRoutes();
  artifacts.gcUnusedAssets().catch(() => bb.log.warn("Failed to gc unused assets"));
  bb.rpc.register(rpcContract, rpc, { experimental_discoverable: true });
  registerCli(bb, { request: agents.request, withdraw: agents.withdraw, gcUnusedAssets: artifacts.gcUnusedAssets, rpc });

  async function reconcile(thread: Parameters<typeof interactions.reconcile>[0]) {
    try { await interactions.reconcile(thread, lifetime.signal); }
    catch {
      if (!lifetime.signal.aborted) bb.log.debug("Thread interactions unavailable. Keeping the last known state.");
    }
  }

  bb.events.on("interaction.pending", async ({ thread, interaction }) => {
    await interactions.ingest(thread, interaction, lifetime.signal);
  });
  for (const name of ["thread.active", "thread.idle", "thread.failed"] as const) {
    bb.events.on(name, ({ thread }) => {
      bridge.poke();
      return reconcile(thread);
    });
  }
  let unsubscribe: (() => void) | undefined;
  try {
    unsubscribe = bb.sdk.subscribe({
      event: "thread:changed",
      callback(event) {
        if (event.changes.includes("interactions-changed")) {
          if (event.id) void reconcile(event.id);
          bridge.poke();
        }
      },
    });
  } catch {
    bb.log.debug("Realtime subscription unavailable. Using thread events and periodic sync.");
  }

  bb.background.service("bridge-sync", {
    async start(signal) {
      let discover = true;
      while (!signal.aborted) {
        await Promise.all([crew.sync(null, signal), interactions.sync(null, signal, discover)]);
        discover = false;
        await bridge.wait(5000, signal);
      }
    },
  });
  bb.background.service("expiry-watcher", { start: expiry.start });
  bb.onDispose(() => {
    lifetime.abort();
    agents.dispose();
    unsubscribe?.();
  });
}
