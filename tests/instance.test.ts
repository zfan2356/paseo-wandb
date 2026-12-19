import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { getRunHistory } from "../server/wandb";
import { runHistoryRpc } from "../shared/wandb";

test("local history keeps its own credentials and cache for an identical run ID", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "paseo-wandb-instance-"));
  const env = {
    PASEO_HOME: home,
    WANDB_BASE_URL: "https://current.example",
    WANDB_API_KEY: "current-test",
  };
  const prior = Object.fromEntries(Object.keys(env).map((name) => [name, process.env[name]]));
  Object.assign(process.env, env);
  t.after(async () => {
    for (const [name, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(home, { recursive: true, force: true });
  });
  await writeFile(join(home, "wandb-local-url"), "http://127.0.0.1:8099\n");
  const run = { entity: "team", project: "training", id: "same-id" };
  assert.ok(!runHistoryRpc.input.safeParse({ ...run, source: "https://other.example" }).success);
  await assert.rejects(getRunHistory({ ...run, source: "local" }), /needs a local account API key/);
  await writeFile(join(home, "wandb-local.key"), "local-test\n", { mode: 0o600 });

  const fetch = t.mock.method(globalThis, "fetch", async (...[url, init]: Parameters<typeof globalThis.fetch>) => {
    const local = String(url) === "http://127.0.0.1:8099/graphql";
    assert.equal(String(url), local ? "http://127.0.0.1:8099/graphql" : "https://current.example/graphql");
    const key = local ? "local-test" : "current-test";
    assert.equal(new Headers(init?.headers).get("authorization"), `Basic ${Buffer.from(`api:${key}`).toString("base64")}`);
    const { query } = JSON.parse(String(init?.body));
    const data = query.includes("historyKeys")
      ? { historyKeys: { keys: { loss: { typeCounts: [{ type: "number" }] } } } }
      : { sampledHistory: [[{ _step: 1, loss: local ? 1 : 2 }]] };
    return Response.json({ data: { project: { run: data } } });
  });

  const [local, current] = await Promise.all([getRunHistory({ ...run, source: "local" }), getRunHistory(run)]);
  assert.equal(local.metrics[0].points[0][3], 1);
  assert.equal(current.metrics[0].points[0][3], 2);
  assert.deepEqual(await getRunHistory({ ...run, source: "local" }), local);
  assert.deepEqual(await getRunHistory(run), current);
  assert.equal(fetch.mock.callCount(), 4);
});
