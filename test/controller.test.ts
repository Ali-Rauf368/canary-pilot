import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RolloutController } from '../src/controller.ts';
import { SimulatedCluster, profiles } from '../src/simulator.ts';
import { defaultRollout } from '../src/config.ts';

async function run(profile: string, seed = 7) {
  const cluster = new SimulatedCluster(profiles[profile], { seed });
  const c = new RolloutController(defaultRollout, cluster, cluster);
  await c.start();
  for (let i = 0; i < 100 && !c.isTerminal(); i++) await c.tick();
  return { c, cluster };
}

for (const seed of [1, 2, 3]) {
  test(`healthy release is promoted (seed ${seed})`, async () => {
    const { c, cluster } = await run('healthy', seed);
    assert.equal(c.phase, 'promoted');
    assert.equal(cluster.weight, 100);
  });
}

test('buggy release is rolled back on critical error rate', async () => {
  const { c, cluster } = await run('buggy');
  assert.equal(c.phase, 'rolledback');
  assert.equal(cluster.weight, 0);
  assert.ok(c.history.at(-1)!.message.includes('critical'));
});

test('slow release is rolled back', async () => {
  const { c } = await run('slow');
  assert.equal(c.phase, 'rolledback');
});

test('load-dependent regression is caught at higher weight', async () => {
  const { c } = await run('fails-under-load');
  assert.equal(c.phase, 'rolledback');
  assert.ok(c.history.some((e) => e.weight === 50));
});

test('pause stops progression and abort resets traffic', async () => {
  const cluster = new SimulatedCluster(profiles.healthy);
  const c = new RolloutController(defaultRollout, cluster, cluster);
  await c.start();
  c.pause();
  for (let i = 0; i < 10; i++) await c.tick();
  assert.equal(c.weight, 5);
  await c.abort();
  assert.equal(c.phase, 'aborted');
  assert.equal(cluster.weight, 0);
});
