// Non-parametric statistics used to compare canary vs. baseline samples.

export interface MannWhitneyResult {
  u: number;
  z: number;
  /** Two-sided p-value. */
  p: number;
  /** Rank-biserial effect size in [-1, 1]; > 0 means canary tends to be larger. */
  effect: number;
}

/** Standard normal CDF (Abramowitz–Stegun 7.1.26 via erf). */
export function normalCdf(x: number): number {
  const t = 1 / (1 + 0.3275911 * Math.abs(x) / Math.SQRT2);
  const y =
    1 -
    (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) *
      t *
      Math.exp(-(x * x) / 2));
  return x >= 0 ? (1 + y) / 2 : (1 - y) / 2;
}

/**
 * Mann–Whitney U test with tie correction and continuity correction
 * (normal approximation — fine for the sample sizes a canary produces).
 */
export function mannWhitney(baseline: number[], canary: number[]): MannWhitneyResult {
  const n1 = baseline.length;
  const n2 = canary.length;
  if (n1 === 0 || n2 === 0) return { u: 0, z: 0, p: 1, effect: 0 };

  const all = [
    ...baseline.map((v) => ({ v, g: 0 })),
    ...canary.map((v) => ({ v, g: 1 })),
  ].sort((a, b) => a.v - b.v);

  const ranks = new Array<number>(all.length);
  let tieTerm = 0;
  for (let i = 0; i < all.length; ) {
    let j = i;
    while (j + 1 < all.length && all[j + 1].v === all[i].v) j++;
    const avg = (i + j + 2) / 2;
    for (let k = i; k <= j; k++) ranks[k] = avg;
    const t = j - i + 1;
    tieTerm += t ** 3 - t;
    i = j + 1;
  }

  let r2 = 0;
  for (let i = 0; i < all.length; i++) if (all[i].g === 1) r2 += ranks[i];
  const u2 = r2 - (n2 * (n2 + 1)) / 2; // U for canary
  const mean = (n1 * n2) / 2;
  const n = n1 + n2;
  const variance = ((n1 * n2) / 12) * (n + 1 - tieTerm / (n * (n - 1)));
  if (variance <= 0) return { u: u2, z: 0, p: 1, effect: 0 };

  const diff = u2 - mean;
  const z = (Math.abs(diff) - 0.5) / Math.sqrt(variance) * Math.sign(diff);
  const p = Math.min(1, 2 * (1 - normalCdf(Math.abs(z))));
  return { u: u2, z, p, effect: (2 * u2) / (n1 * n2) - 1 };
}

/** Two-proportion z-test on 0/1 outcomes. Two-sided p-value. */
export function twoProportion(baseline: number[], canary: number[]): { p: number; z: number } {
  const n1 = baseline.length, n2 = canary.length;
  if (n1 === 0 || n2 === 0) return { p: 1, z: 0 };
  const p1 = mean(baseline), p2 = mean(canary);
  const pooled = (p1 * n1 + p2 * n2) / (n1 + n2);
  const se = Math.sqrt(pooled * (1 - pooled) * (1 / n1 + 1 / n2));
  if (se === 0) return { p: 1, z: 0 };
  const z = (p2 - p1) / se;
  return { z, p: Math.min(1, 2 * (1 - normalCdf(Math.abs(z)))) };
}

export const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

export function quantile(xs: number[], q: number): number {
  if (xs.length === 0) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const pos = (s.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return s[lo] + (s[hi] - s[lo]) * (pos - lo);
}

export const median = (xs: number[]) => quantile(xs, 0.5);
