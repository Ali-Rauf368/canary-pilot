import type { ValidRolloutConfig } from './schema.ts';

export const defaultRollout: ValidRolloutConfig = {
  steps: [5, 25, 50],
  bakeTicks: 3,
  maxHolds: 2,
  metrics: [
    { name: 'error_rate', kind: 'rate', direction: 'increase-is-bad', tolerance: 1, weight: 3, critical: true, minSamples: 300 },
    { name: 'latency_ms', kind: 'continuous', direction: 'increase-is-bad', tolerance: 0.15, weight: 2, critical: false, minSamples: 30 },
  ],
};
