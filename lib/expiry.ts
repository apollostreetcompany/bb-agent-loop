import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { createDelivery } from "./delivery";
import type { DecisionStore } from "./store";

// A poke during a scan is retained. Pokes during a wait release its timer and
// abort listener immediately. There is only one waiter per service.
export function createWakeup() {
  let requested = false;
  let wake: (() => void) | undefined;
  function poke() {
    if (wake) wake();
    else requested = true;
  }
  async function wait(ms: number, signal: AbortSignal) {
    if (requested || ms <= 0 || signal.aborted) {
      requested = false;
      return;
    }
    await new Promise<void>(resolve => {
      function finish() {
        clearTimeout(timer);
        signal.removeEventListener("abort", finish);
        wake = undefined;
        resolve();
      }
      const timer = setTimeout(finish, ms);
      wake = finish;
      signal.addEventListener("abort", finish, { once: true });
    });
  }
  return { poke, wait };
}

export function createExpiryWatcher(bb: BbPluginApi, store: DecisionStore, delivery: ReturnType<typeof createDelivery>) {
  const wakeup = createWakeup();

  async function expireDue(projectId?: string | null) {
    const now = Date.now();
    const ids = store.due(now, projectId);
    const notices = [];
    for (const id of ids) {
      const d = store.require(id);
      if (d.mode === "async") notices.push(delivery.deliverExpiryNotice(id, now));
      else store.markExpired(id, now);
    }
    await Promise.all(notices);
    return ids.length;
  }

  async function start(signal: AbortSignal) {
    while (!signal.aborted) {
      const next = store.nextExpiringAt();
      const delay = next === null ? 60_000 : Math.min(60_000, next - Date.now());
      if (delay > 0) {
        await wakeup.wait(delay, signal);
      } else {
        // expireDue claims all due rows synchronously. Never let a slow RPC delay the next deadline.
        void expireDue().catch(error => {
          if (!signal.aborted) bb.log.error(`Expiry notice failed: ${String(error).slice(0, 200)}`);
        });
        await wakeup.wait(1, signal);
      }
    }
  }

  return { start, poke: wakeup.poke, expireDue };
}
