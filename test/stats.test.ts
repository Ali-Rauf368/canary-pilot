import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mannWhitney, normalCdf, quantile } from '../src/stats.ts';
import { rng } from '../src/simulator.ts';

test('normalCdf matches known values', () => {
  assert.ok(Math.abs(normalCdf(0) - 0.5) < 1e-6);
  assert.ok(Math.abs(normalCdf(1.96) - 0.975) < 1e-3);
  assert.ok(Math.abs(normalCdf(-1.96) - 0.025) < 1e-3);
});

test('identical distributions are not significant', () => {
  const r = rng(1);
  const a = Array.from({ length: 300 }, r);
  const b = Array.from({ length: 300 }, r);
  assert.ok(mannWhitney(a, b).p > 0.05);
});

test('shifted distribution is significant with positive effect', () => {
  const r = rng(2);
  const a = Array.from({ length: 200 }, r);
  const b = Array.from({ length: 200 }, () => r() + 0.3);
  const res = mannWhitney(a, b);
  assert.ok(res.p < 1e-6);
  assert.ok(res.effect > 0.3);
});

test('handles all-ties without NaN', () => {
  const res = mannWhitney([0, 0, 0], [0, 0, 0]);
  assert.equal(res.p, 1);
});

test('quantile interpolates', () => {
  assert.equal(quantile([1, 2, 3, 4], 0.5), 2.5);
});
