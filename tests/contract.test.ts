import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it } from "vitest";
import { rpcContract } from "../lib/contract";
import plugin from "../server";

describe("bb-agent-loop skeleton & shared contract", () => {
  it("loads server plugin and serves validated RPC counts, list, and health", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "agent-loop" });
    try {
      plugin(bb);

      const counts = await harness.callRpc("counts", {});
      expect(counts).toMatchObject({ needsYou: 0, inProgress: 0, expired: 0 });

      const list = await harness.callRpc("listDecisions", { tab: "needs_you" });
      expect(list).toEqual({ items: [], total: 0 });

      const health = await harness.callRpc("getCompanyHealth", {});
      expect(health).toEqual({ companies: [], activeProjectId: null, detail: null });

      expect(Object.keys(rpcContract)).toContain("reverse");
      expect(Object.keys(rpcContract)).toContain("updateExpired");
      expect(Object.keys(rpcContract)).toContain("sendComments");
    } finally {
      await harness.dispose();
    }
  });
});
