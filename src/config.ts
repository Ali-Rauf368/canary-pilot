import type { RolloutConfig } from './controller.ts';

export const defaultRollout: RolloutConfig = {
  steps: [5, 25, 50],
  bakeTicks: 3,
  maxHolds: 2,
  metrics: [
    { name: 'error_rate', kind: 'rate', direction: 'increase-is-bad', tolerance: 1, weight: 3, critical: true, minSamples: 300 },
    { name: 'latency_ms', direction: 'increase-is-bad', tolerance: 0.15, weight: 2, minSamples: 30 },
  ],
};
