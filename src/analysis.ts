// Canary judge: compares each metric between baseline and canary and
// produces an aggregate weighted score (Kayenta-style).

import { mannWhitney, mean, median, twoProportion } from './stats.ts';

export type Direction = 'increase-is-bad' | 'decrease-is-bad' | 'either';
export type Verdict = 'pass' | 'marginal' | 'fail' | 'nodata';

export interface MetricSpec {
  name: string;
  /** 'continuous' → medians + Mann–Whitney; 'rate' → 0/1 samples, means + two-proportion z-test. */
  kind?: 'continuous' | 'rate';
  direction: Direction;
  /** Relative change in median tolerated before a significant result counts (0.1 = 10%). */
  tolerance: number;
  /** Weight in aggregate score. */
  weight: number;
  /** A failing critical metric fails the whole analysis regardless of score. */
  critical?: boolean;
  minSamples?: number;
}

export interface MetricResult {
  name: string;
  verdict: Verdict;
  baselineMedian: number; // mean for rate metrics
  canaryMedian: number;
  relativeChange: number;
  p: number;
  effect: number;
  critical: boolean;
}

export interface AnalysisResult {
  score: number; // 0..100
  decision: 'promote' | 'hold' | 'rollback';
  metrics: MetricResult[];
}

export interface Thresholds {
  pass: number; // score >= pass → promote
  marginal: number; // score < marginal → rollback
  alpha: number; // significance level
}

export const defaultThresholds: Thresholds = { pass: 80, marginal: 60, alpha: 0.01 };

export function judgeMetric(
  spec: MetricSpec,
  baseline: number[],
  canary: number[],
  alpha: number,
): MetricResult {
  const min = spec.minSamples ?? 20;
  const rate = spec.kind === 'rate';
  const center = rate ? mean : median;
  const bm = baseline.length ? center(baseline) : NaN;
  const cm = canary.length ? center(canary) : NaN;
  const base = { name: spec.name, baselineMedian: bm, canaryMedian: cm, critical: !!spec.critical };
  if (baseline.length < min || canary.length < min) {
    return { ...base, verdict: 'nodata', relativeChange: 0, p: 1, effect: 0 };
  }
  const { p, effect } = rate
    ? { ...twoProportion(baseline, canary), effect: cm - bm }
    : mannWhitney(baseline, canary);
  // For rates, floor the denominator so 0.0% → 0.1% isn't an "infinite" change.
  const floor = rate ? 0.001 : 1e-9;
  const rel = (cm - bm) / Math.max(Math.abs(bm), floor);

  const harmful =
    spec.direction === 'either' ? Math.abs(rel) > spec.tolerance
    : spec.direction === 'increase-is-bad' ? rel > spec.tolerance
    : rel < -spec.tolerance;

  let verdict: Verdict = 'pass';
  if (harmful && p < alpha) verdict = 'fail';
  else if (harmful) verdict = 'marginal'; // large shift, not yet significant
  return { ...base, verdict, relativeChange: rel, p, effect };
}

export function analyze(
  specs: MetricSpec[],
  baseline: Record<string, number[]>,
  canary: Record<string, number[]>,
  t: Thresholds = defaultThresholds,
): AnalysisResult {
  const metrics = specs.map((s) => judgeMetric(s, baseline[s.name] ?? [], canary[s.name] ?? [], t.alpha));
  const scored = metrics.filter((m) => m.verdict !== 'nodata');
  if (scored.length === 0) return { score: 0, decision: 'hold', metrics };

  const credit: Record<Verdict, number> = { pass: 1, marginal: 0.5, fail: 0, nodata: 0 };
  let total = 0;
  let earned = 0;
  for (const m of scored) {
    const w = specs.find((s) => s.name === m.name)!.weight;
    total += w;
    earned += w * credit[m.verdict];
  }
  const score = Math.round((earned / total) * 100);

  const criticalFail = metrics.some((m) => m.critical && m.verdict === 'fail');
  const missingData = scored.length < metrics.length;
  const decision =
    criticalFail || score < t.marginal ? 'rollback'
    : score >= t.pass && !missingData ? 'promote'
    : 'hold';
  return { score, decision, metrics };
}
