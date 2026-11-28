import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { Store } from '../src/db.ts';
import { RolloutManager, type Broadcast } from '../src/manager.ts';
import { createApp } from '../src/server.ts';
import { AiError, summarizeEvents, type AiService } from '../src/ai.ts';
import { defaultRollout } from '../src/config.ts';
import { PlanSchema, RolloutConfigSchema } from '../src/schema.ts';

class FakeAi implements AiService {
  enabled = true;
  model = 'fake-model';
  calls: { rollout: number; events: number }[] = [];
  async plan(description: string) {
    if (description.includes('refuse')) throw new AiError('Claude declined to plan this rollout');
    return { config: { ...defaultRollout, steps: [1, 10, 50] }, rationale: `careful: ${description}`, risk: 'high' as const };
  }
  async analyze(rollout: any, events: any[], onText: (s: string) => void) {
    this.calls.push({ rollout: rollout.id, events: events.length });
    for (const c of ['## Outcome\n', `${rollout.service} ${rollout.phase}`]) onText(c);
    return `## Outcome\n${rollout.service} ${rollout.phase}`;
  }
}

async function drive(m: RolloutManager, id: number, store: Store) {
  for (let i = 0; i < 100 && !['promoted', 'rolledback', 'aborted'].includes(store.getRollout(id)!.phase); i++) await m.tick(id);
}
const settle = () => new Promise((r) => setImmediate(r));

test('manager persists rollout + events and auto-generates an AI report on rollback', async () => {
  const store = new Store(':memory:');
  const ai = new FakeAi();
  const m = new RolloutManager(store, ai, { tickMs: 0 });
  const seen: Broadcast[] = [];
  m.on('broadcast', (b) => seen.push(b));

  const id = await m.create('checkout', 'buggy', defaultRollout, undefined, 7);
  await drive(m, id, store);
  await settle();

  const r = store.getRollout(id)!;
  assert.equal(r.phase, 'rolledback');
  assert.ok(r.finishedAt);
  assert.ok(store.events(id).length >= 2);
  assert.equal(ai.calls.length, 1);
  const reports = store.reports(id);
  assert.equal(reports.length, 1);
  assert.match(reports[0].content, /checkout rolledback/);
  assert.ok(seen.some((b) => b.type === 'report-chunk'));
  assert.ok(seen.some((b) => b.type === 'report-done'));
});

test('manager rejects concurrent rollouts of the same service', async () => {
  const store = new Store(':memory:');
  const m = new RolloutManager(store, new FakeAi(), { tickMs: 0 });
  await m.create('api', 'healthy');
  await assert.rejects(m.create('api', 'healthy'), /already has a rollout/);
  await m.create('web', 'healthy'); // different service is fine
  m.shutdown();
});

test('in-flight rollouts are marked aborted after restart', async () => {
  const store = new Store(':memory:');
  const m = new RolloutManager(store, new FakeAi(), { tickMs: 0 });
  const id = await m.create('api', 'healthy');
  assert.equal(store.abandonInFlight(), 1);
  assert.equal(store.getRollout(id)!.phase, 'aborted');
});

test('summarizeEvents drops per-tick metric detail but keeps decisions', () => {
  const analysis = { score: 90, decision: 'hold', metrics: [{ name: 'latency_ms', verdict: 'pass', baselineMedian: 1, canaryMedian: 1, relativeChange: 0, p: 0.5, effect: 0, critical: false }] } as any;
  const out = summarizeEvents([
    { at: 0, phase: 'progressing', step: 0, weight: 5, message: 'baking (1/3)', analysis },
    { at: 1, phase: 'progressing', step: 1, weight: 25, message: 'step passed', analysis },
    { at: 2, phase: 'progressing', step: 1, weight: 25, message: 'baking (1/3)', analysis },
  ]);
  assert.equal(out[0].metrics, undefined);
  assert.ok(out[1].metrics);
  assert.ok(out[2].metrics); // last event always kept
});

test('schema rejects non-ascending steps', () => {
  assert.equal(RolloutConfigSchema.safeParse({ ...defaultRollout, steps: [50, 25] }).success, false);
  assert.equal(PlanSchema.safeParse({ config: defaultRollout, rationale: 'x', risk: 'low' }).success, true);
});

// ---------- HTTP API ----------
async function withServer(fn: (base: string, h: ReturnType<typeof createApp>) => Promise<void>, opts: Parameters<typeof createApp>[0] = {}) {
  const h = createApp({ store: new Store(':memory:'), ai: new FakeAi(), tickMs: 0, ...opts });
  await new Promise<void>((r) => h.server.listen(0, r));
  const base = `http://127.0.0.1:${(h.server.address() as AddressInfo).port}`;
  try { await fn(base, h); } finally { h.close(); }
}
const post = (url: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

test('API: create, list, detail, validation and 404', async () => {
  await withServer(async (base, h) => {
    const bad = await post(`${base}/api/rollouts`, { service: 'bad name!', profile: 'healthy' });
    assert.equal(bad.status, 400);
    const badSteps = await post(`${base}/api/rollouts`, { service: 'svc', profile: 'healthy', config: { ...defaultRollout, steps: [50, 10] } });
    assert.equal(badSteps.status, 400);

    const created = await post(`${base}/api/rollouts`, { service: 'svc', profile: 'buggy' });
    assert.equal(created.status, 201);
    const { id } = await created.json();
    await drive(h.manager, id, h.store);
    await settle();

    const list = await (await fetch(`${base}/api/rollouts`)).json();
    assert.equal(list.length, 1);
    const detail = await (await fetch(`${base}/api/rollouts/${id}`)).json();
    assert.equal(detail.phase, 'rolledback');
    assert.ok(detail.events.length > 0);
    assert.equal(detail.reports.length, 1);

    assert.equal((await fetch(`${base}/api/rollouts/999`)).status, 404);
    assert.equal((await post(`${base}/api/rollouts/${id}/pause`, {})).status, 409);
  });
});

test('API: AI planner returns plan and surfaces refusals', async () => {
  await withServer(async (base) => {
    const ok = await post(`${base}/api/ai/plan`, { description: 'migrate payments db' });
    assert.equal(ok.status, 200);
    const plan = await ok.json();
    assert.deepEqual(plan.config.steps, [1, 10, 50]);
    assert.equal(plan.risk, 'high');

    const refused = await post(`${base}/api/ai/plan`, { description: 'please refuse' });
    assert.equal(refused.status, 502);
    assert.match((await refused.json()).error, /declined/);

    assert.equal((await post(`${base}/api/ai/plan`, { description: 'x' })).status, 400);
  });
});

test('API: bearer token is enforced when configured', async () => {
  await withServer(async (base) => {
    assert.equal((await fetch(`${base}/api/health`)).status, 200); // health is public
    assert.equal((await fetch(`${base}/api/rollouts`)).status, 401);
    assert.equal((await fetch(`${base}/api/rollouts`, { headers: { authorization: 'Bearer s3cret' } })).status, 200);
  }, { token: 's3cret' });
});
