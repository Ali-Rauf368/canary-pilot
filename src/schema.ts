// Shared zod schemas: validate API input and constrain the AI planner's output.

import { z } from 'zod';

export const MetricSpecSchema = z.object({
  name: z.enum(['error_rate', 'latency_ms']).describe('Metric to judge. error_rate is a 0/1 rate metric; latency_ms is continuous.'),
  kind: z.enum(['continuous', 'rate']),
  direction: z.enum(['increase-is-bad', 'decrease-is-bad', 'either']),
  tolerance: z.number().min(0).max(10).describe('Relative change tolerated before a significant shift counts, e.g. 0.1 = 10%'),
  weight: z.number().min(0.1).max(10),
  critical: z.boolean().describe('If true, a failing verdict rolls back immediately'),
  minSamples: z.number().int().min(10).max(100000),
});

export const RolloutConfigSchema = z.object({
  steps: z
    .array(z.number().int().min(1).max(99))
    .min(1)
    .max(10)
    .describe('Ascending canary traffic percentages analysed before full promotion to 100%')
    .refine((s) => s.every((v, i) => i === 0 || v > s[i - 1]), 'steps must be strictly ascending'),
  bakeTicks: z.number().int().min(1).max(60).describe('Analysis intervals to bake at each step'),
  maxHolds: z.number().int().min(0).max(20).describe('Inconclusive analyses tolerated before rollback'),
  metrics: z.array(MetricSpecSchema).min(1).max(2),
  thresholds: z
    .object({
      pass: z.number().min(0).max(100),
      marginal: z.number().min(0).max(100),
      alpha: z.number().min(0.0001).max(0.2),
    })
    .optional(),
});

export const PlanSchema = z.object({
  config: RolloutConfigSchema,
  rationale: z.string().describe('2-4 sentences explaining the chosen steps, tolerances and thresholds'),
  risk: z.enum(['low', 'medium', 'high']).describe('Assessed risk of the change being rolled out'),
});

export const CreateRolloutSchema = z.object({
  service: z.string().trim().min(1).max(64).regex(/^[a-z0-9][a-z0-9-]*$/i, 'letters, digits and dashes only'),
  profile: z.string(),
  config: RolloutConfigSchema.optional(),
  plannedBy: z.string().max(2000).optional(),
});

export type Plan = z.infer<typeof PlanSchema>;
export type ValidRolloutConfig = z.infer<typeof RolloutConfigSchema>;
