import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { projectChanges } from "../client/notifications";
import { toRun, type RawRun } from "../server/convert";
import { RunLinker } from "../server/links";
import { representatives, statusFilters } from "../server/reporters";
import { getWandbStatus } from "../server/wandb";
import { subscriptionSettings } from "../shared/subscriptions";
import { wandbStatusSchema, type WandbRun, type WandbStatus } from "../shared/wandb";

function raw(name: string, group: string | null = "job"): RawRun {
  return {
    name,
    displayName: name,
    group,
    state: "running",
    createdAt: new Date().toISOString(),
    heartbeatAt: null,
    host: null,
    jobType: null,
    summaryMetrics: null,
  };
}
const run = (name: string, changes: Partial<WandbRun> = {}) => ({ ...toRun("a", "p", raw(name), "", false), ...changes });
function status(runs: WandbRun[], subscriptions = ["a/p"]): WandbStatus {
  return { runs, subscriptions, fetchedAt: new Date().toISOString(), user: null, appUrl: "", loggers: [], error: null };
}

function changesBetween(...snapshots: WandbStatus[]) {
  const baselines = new Map<string, WandbRun[]>();
  return snapshots.flatMap((snapshot) => projectChanges(baselines, snapshot));
}

test("partial outages preserve transitions and resubscribing resets only that baseline", () => {
  const initial = status([run("train")]);
  const offline = { ...status([]), unavailable: ["a/p"] };
  const failed = status([run("train", { state: "failed" })]);
  assert.deepEqual(changesBetween(initial, offline, failed), [{ message: "W&B · a/p: train failed", variant: "warning" }]);
  assert.deepEqual(changesBetween(initial, status([], []), failed, failed), []);
});

test("host settings default to opt-in and require complete project pairs", () => {
  assert.equal(subscriptionSettings.scope, "host");
  assert.deepEqual(subscriptionSettings.schema.parse({}), { projects: [] });
  for (const key of ["", "p", "a/", "a/p/id"]) assert.equal(subscriptionSettings.schema.safeParse({ projects: [key] }).success, false);
});

test("rank filters exclude workers before pagination while preserving rank zero and ordinary names", () => {
  const { $nor } = JSON.parse(statusFilters("now"));
  const standalone = new RegExp($nor[0].display_name.$regex, "i");
  const suffix = new RegExp($nor[1].display_name.$regex, "i");
  assert.ok(standalone.test("RANK-2024"));
  assert.ok(suffix.test("job-RANK_2"));
  for (const name of ["RANK-0", "job-RANK_0", "ranked", "rank-12-eval"]) assert.ok(!standalone.test(name) && !suffix.test(name));
});

test("rank zero represents a group without collapsing regular sweep jobs", () => {
  const rows = Array.from({ length: 100 }, (_, i) => raw(`RANK-${i + 1}`));
  rows.push(raw("job-RANK_0"), raw("train"), raw("eval"), raw("RANK-2", "other"));
  assert.deepEqual(
    representatives(rows).map((row) => row.name),
    ["job-RANK_0", "train", "eval", "RANK-2"],
  );
});

test("new subscriptions are silent, existing projects retain transitions and entity boundaries", () => {
  const initial = status([run("train")]);
  const next = status([run("train", { state: "finished" }), run("eval", { entity: "b" })], ["a/p", "b/p"]);
  assert.deepEqual(changesBetween(status([], []), initial), []);
  assert.deepEqual(changesBetween(initial, next), [{ message: "W&B · a/p: train finished", variant: "success" }]);
  assert.deepEqual(changesBetween(next, status([], [])), []);
  assert.deepEqual(changesBetween({ ...initial, unavailable: ["a/p"] }, initial), []);
  assert.equal(changesBetween(status([], next.subscriptions), status([run("train"), run("train", { entity: "b" })], next.subscriptions)).length, 2);
});

test("representative changes are silent and mixed transitions produce one project warning", () => {
  const before = status([run("RANK-2024"), run("eval")]);
  const next = status([run("job-RANK_0"), run("eval")]);
  assert.deepEqual(changesBetween(before, next), []);
  const changed = status([run("job-RANK_0", { state: "crashed" }), run("eval", { state: "finished" }), run("train"), run("other")]);
  assert.deepEqual(changesBetween(next, changed), [{ message: "W&B · a/p: job crashed, eval finished, 2 started", variant: "warning" }]);
});

test("relay churn is quiet, final completion and new health warnings survive", () => {
  const current = status([run("train")]);
  const relay = status([run("train", { state: "finished", updating: true })]);
  assert.deepEqual(changesBetween(current, relay), []);
  assert.deepEqual(changesBetween(relay, current), []);
  assert.equal(changesBetween(relay, status([run("train", { state: "finished" })]))[0].variant, "success");
  const stalled = status([run("train", { nonFinite: ["loss"], stalledSeconds: 180 })]);
  assert.match(changesBetween(current, stalled)[0].message, /NaN\/Inf.*stalled/);
  assert.deepEqual(changesBetween(stalled, stalled), []);
});

test("empty status makes no requests and changing subscriptions bypasses the cached scope", async () => {
  const original = globalThis.fetch;
  const resolve = RunLinker.prototype.resolve;
  const apiKey = process.env.WANDB_API_KEY;
  const calls: { query: string; variables: Record<string, string> }[] = [];
  try {
    process.env.WANDB_API_KEY = randomUUID();
    RunLinker.prototype.resolve = async () => ({ links: new Map(), loggers: [] });
    globalThis.fetch = async (_, init) => {
      const request = JSON.parse(String(init?.body));
      calls.push(request);
      const data = request.query.includes("viewer")
        ? { viewer: { username: "a", entity: "a" } }
        : {
            a0: { runs: { edges: [raw("RANK-2024"), raw("RANK-0"), raw("eval")].map((node) => ({ node })) } },
          };
      return Response.json({ data });
    };
    const poll = (keys: string[]) => getWandbStatus({}, { paseo: {} as never }, keys);
    assert.deepEqual((await poll([])).runs, []);
    assert.equal(calls.length, 0);
    const first = wandbStatusSchema.parse(await poll(["a/p"]));
    assert.deepEqual(first.runs.map((row) => row.id).sort(), ["RANK-0", "eval"]);
    await poll(["a/p"]);
    assert.equal(calls.length, 2);
    const second = await poll(["b/q"]);
    assert.deepEqual(second.subscriptions, ["b/q"]);
    assert.equal(calls.length, 3);
    assert.equal(calls[2].variables.e0, "b");
    assert.equal(calls[2].variables.p0, "q");
    assert.ok(JSON.parse(calls[2].variables.f).$nor);
    assert.ok(calls.every(({ query }) => !query.includes("projects(")));
    assert.deepEqual((await poll([])).runs, []);
    assert.equal(calls.length, 3);
  } finally {
    if (apiKey === undefined) delete process.env.WANDB_API_KEY;
    else process.env.WANDB_API_KEY = apiKey;
    globalThis.fetch = original;
    RunLinker.prototype.resolve = resolve;
  }
});
