// Synthetic traffic + router so the controller can be exercised without a cluster.

import type { MetricsSource, TrafficRouter } from './controller.ts';

export interface ReleaseProfile {
  latencyMs: number; // median latency
  errorRate: number; // 0..1
  /** Applied once canary weight reaches this %, to model load-dependent bugs. */
  degradeAtWeight?: number;
  degradedLatencyMs?: number;
  degradedErrorRate?: number;
}

export const profiles: Record<string, ReleaseProfile> = {
  healthy: { latencyMs: 120, errorRate: 0.005 },
  slow: { latencyMs: 175, errorRate: 0.005 },
  buggy: { latencyMs: 125, errorRate: 0.06 },
  'fails-under-load': { latencyMs: 120, errorRate: 0.005, degradeAtWeight: 50, degradedLatencyMs: 320, degradedErrorRate: 0.04 },
};

const baselineProfile: ReleaseProfile = { latencyMs: 120, errorRate: 0.005 };

/** Seeded PRNG (mulberry32) for reproducible runs. */
export function rng(seed: number) {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export class SimulatedCluster implements TrafficRouter, MetricsSource {
  weight = 0;
  private rand: () => number;
  private canary: ReleaseProfile;
  private rps: number;

  constructor(canary: ReleaseProfile, opts: { seed?: number; rps?: number } = {}) {
    this.canary = canary;
    this.rand = rng(opts.seed ?? 42);
    this.rps = opts.rps ?? 2000;
  }

  setWeight(w: number) { this.weight = w; }

  async collect() {
    const canaryReqs = Math.round((this.rps * this.weight) / 100);
    const baseReqs = this.rps - canaryReqs;
    // Compare against an equally sized baseline slice so sample sizes match.
    const n = Math.max(0, Math.min(baseReqs, canaryReqs));
    const p = this.effective();
    return {
      baseline: this.sample(baselineProfile, n),
      canary: this.sample(p, n),
    };
  }

  private effective(): ReleaseProfile {
    const c = this.canary;
    if (c.degradeAtWeight !== undefined && this.weight >= c.degradeAtWeight) {
      return { latencyMs: c.degradedLatencyMs ?? c.latencyMs, errorRate: c.degradedErrorRate ?? c.errorRate };
    }
    return c;
  }

  /** Latency: log-normal; errors: one 0/1 outcome per request. */
  private sample(p: ReleaseProfile, n: number) {
    const latency: number[] = [];
    const errors: number[] = [];
    for (let i = 0; i < n; i++) {
      const z = Math.sqrt(-2 * Math.log(1 - this.rand())) * Math.cos(2 * Math.PI * this.rand());
      latency.push(p.latencyMs * Math.exp(0.35 * z));
      errors.push(this.rand() < p.errorRate ? 1 : 0);
    }
    return { latency_ms: latency, error_rate: errors };
  }
}
