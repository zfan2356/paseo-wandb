import assert from "node:assert/strict";
import { test } from "node:test";
import { getRunHistory } from "../server/wandb";

test("history prioritizes loss, searches beyond the default batch, and fetches system data separately", async (t) => {
  const apiKey = process.env.WANDB_API_KEY;
  process.env.WANDB_API_KEY = "test";
  t.after(() => {
    if (apiKey === undefined) delete process.env.WANDB_API_KEY;
    else process.env.WANDB_API_KEY = apiKey;
  });
  const keyNames = [
    ...Array.from({ length: 60 }, (_, index) => `expert_load/layer_${index}`),
    "train/loss",
    "train/learning_rate",
    "z/late_metric",
  ];
  const keys = Object.fromEntries(keyNames.map((key) => [key, { typeCounts: [{ type: "number" }] }]));
  const fetch = t.mock.method(globalThis, "fetch", async (...[, init]: Parameters<typeof globalThis.fetch>) => {
    const { query, variables } = JSON.parse(String(init?.body));
    if (query.includes("historyKeys")) return Response.json({ data: { project: { run: { historyKeys: { keys } } } } });
    if (query.includes("events")) {
      assert.ok(!query.includes("sampledHistory"));
      const events = [JSON.stringify({ _runtime: 1, "system.gpu.0.gpu": 50 })];
      return Response.json({ data: { project: { run: { events } } } });
    }
    const specs = variables.s.map((spec: string) => JSON.parse(spec) as { keys: string[]; samples: number });
    assert.ok(specs.length <= 6 && specs.every(({ samples }: { samples: number }) => samples === 120));
    assert.ok(!query.includes("events"));
    const sampledHistory = specs.map(({ keys }: { keys: string[] }) => [{ _step: 1, [keys[3]]: 2 }]);
    return Response.json({ data: { project: { run: { sampledHistory } } } });
  });
  const run = { entity: "test", project: "history", id: "test-run" };
  const initial = await getRunHistory(run);
  assert.equal(initial.metrics[0].key, "train/loss");
  assert.equal(initial.metrics.length, 6);
  assert.equal(initial.omittedKeys, keyNames.length - 6);
  assert.deepEqual(initial.system, []);

  const found = await getRunHistory({ ...run, search: "LATE_METRIC" });
  assert.deepEqual(found.metrics.map(({ key }) => key), ["z/late_metric"]);
  assert.deepEqual(found.metrics[0].points, [[1, null, null, 2]]);
  assert.deepEqual(await getRunHistory({ ...run, search: "late_metric" }), found);

  const missing = await getRunHistory({ ...run, search: "missing" });
  assert.deepEqual(missing.metrics, []);
  assert.equal(missing.omittedKeys, 0);

  const system = await getRunHistory({ ...run, systemOnly: true });
  assert.deepEqual(system.metrics, []);
  assert.equal(system.system[0].key, "GPU 0 utilization (%)");
  assert.equal(fetch.mock.callCount(), 6);
});
