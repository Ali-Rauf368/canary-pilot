// AI features powered by Claude:
//  1. Rollout planner — turns a plain-English change description into a validated RolloutConfig.
//  2. Release analyst — streams a postmortem / promotion report from the rollout's event + metric history.

import Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import { PlanSchema, type Plan } from './schema.ts';
import type { RolloutEvent } from './controller.ts';
import type { RolloutRow } from './db.ts';

export const MODEL = process.env.CLAUDE_MODEL ?? 'claude-opus-5-5';

/** Thrown for problems the API caller should see (refusal, unparseable output, disabled AI). */
export class AiError extends Error {
  status: number;
  constructor(message: string, status = 502) { super(message); this.status = status; }
}

export interface AiService {
  enabled: boolean;
  model: string;
  plan(description: string): Promise<Plan>;
  analyze(rollout: RolloutRow, events: RolloutEvent[], onText: (chunk: string) => void): Promise<string>;
}

const PLANNER_SYSTEM = `You configure progressive-delivery (canary) rollouts for Canary Pilot.
Given a description of a change, produce a rollout configuration.

How the controller works:
- Traffic moves through "steps" (canary %, strictly ascending, all < 100). After each step bakes for
  "bakeTicks" one-second analysis intervals it is judged; passing the last step promotes to 100%.
- Each metric compares canary to baseline. error_rate is kind "rate" (two-proportion z-test on 0/1 outcomes);
  latency_ms is kind "continuous" (Mann–Whitney U on medians). A metric fails only when its relative change
  exceeds "tolerance" AND is significant at "alpha". Critical metrics roll back immediately on failure.
- The weighted score (0–100) promotes at >= thresholds.pass and rolls back below thresholds.marginal.
- At ~2000 req/s, a 5% step yields ~100 samples per tick; minSamples must be reachable within bakeTicks
  at the first step or the rollout will hold and eventually roll back for lack of data.

Riskier changes (schema migrations, auth, payments, infra) deserve smaller first steps, more steps, longer bakes,
tighter tolerances and critical error_rate. Trivial changes (copy, styling) can move fast.
Always include both metrics. Sensible defaults: steps [5,25,50], bakeTicks 3, maxHolds 2,
error_rate tolerance 1.0 critical minSamples 300, latency_ms tolerance 0.15 minSamples 30,
thresholds pass 80 marginal 60 alpha 0.01.`;

const ANALYST_SYSTEM = `You are a senior SRE writing a concise release report for a canary rollout managed by Canary Pilot.
You receive the rollout config and its full event log with per-metric statistics (medians/means, relative change,
p-values, verdicts). Write GitHub-flavored markdown with these sections:

## Outcome
One or two sentences: what happened and the decision taken.
## Evidence
The metrics that drove the decision, quoting the numbers (baseline vs canary, relative change, p-value) and the
traffic weight at which the signal appeared.
## Likely cause
Hypotheses consistent with the evidence (e.g. a regression that only appears under load suggests contention,
pool exhaustion or cache effects). Label them as hypotheses; do not invent facts not in the data.
## Recommended next steps
3–5 concrete actions.

Keep it under 350 words. Base every claim on the supplied data.`;

/** Compact the event log so long rollouts stay small: keep decisions plus the final analysis. */
export function summarizeEvents(events: RolloutEvent[]) {
  return events.map((e, i) => {
    const keep = i === events.length - 1 || !e.message.startsWith('baking');
    return {
      t: new Date(e.at).toISOString(),
      phase: e.phase,
      weight: e.weight,
      message: e.message,
      metrics: keep
        ? e.analysis?.metrics.map((m) => ({
            name: m.name, verdict: m.verdict, baseline: round(m.baselineMedian), canary: round(m.canaryMedian),
            relChange: round(m.relativeChange), p: Number(m.p.toPrecision(3)),
          }))
        : undefined,
      score: e.analysis?.score,
    };
  });
}

const round = (n: number) => (Number.isFinite(n) ? Number(n.toPrecision(4)) : null);

export class ClaudeAi implements AiService {
  enabled = true;
  model = MODEL;
  private client: Anthropic;

  constructor(client = new Anthropic()) { this.client = client; }

  async plan(description: string): Promise<Plan> {
    const res = await this.client.beta.messages.parse({
      model: this.model,
      max_tokens: 16000,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      output_config: { effort: 'medium', format: betaZodOutputFormat(PlanSchema) },
      system: PLANNER_SYSTEM,
      messages: [{ role: 'user', content: `Change to roll out:\n<change>\n${description}\n</change>` }],
    });
    if (res.stop_reason === 'refusal') throw new AiError('Claude declined to plan this rollout');
    if (res.stop_reason === 'max_tokens') throw new AiError('Planner response was truncated');
    // Schema-constrained output is re-validated with zod (step ordering refine isn't expressible in JSON schema).
    const parsed = PlanSchema.safeParse(res.parsed_output);
    if (!parsed.success) throw new AiError(`Planner returned an invalid config: ${parsed.error.issues[0]?.message}`);
    return parsed.data;
  }

  async analyze(rollout: RolloutRow, events: RolloutEvent[], onText: (chunk: string) => void): Promise<string> {
    const payload = {
      service: rollout.service,
      finalPhase: rollout.phase,
      config: rollout.config,
      plannedFrom: rollout.plannedBy,
      events: summarizeEvents(events),
    };
    const stream = this.client.beta.messages.stream({
      model: this.model,
      max_tokens: 64000,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      output_config: { effort: 'medium' },
      system: ANALYST_SYSTEM,
      messages: [{ role: 'user', content: `<rollout>\n${JSON.stringify(payload, null, 1)}\n</rollout>` }],
    });
    stream.on('text', (t) => onText(t));
    const msg = await stream.finalMessage();
    if (msg.stop_reason === 'refusal') throw new AiError('Claude declined to analyse this rollout');
    return msg.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('');
  }
}

export class DisabledAi implements AiService {
  enabled = false;
  model = 'none';
  async plan(): Promise<Plan> { throw new AiError('AI is disabled: set ANTHROPIC_API_KEY', 503); }
  async analyze(): Promise<string> { throw new AiError('AI is disabled: set ANTHROPIC_API_KEY', 503); }
}

/** Translate SDK errors into HTTP-friendly ones without string matching. */
export function toAiError(e: unknown): AiError {
  if (e instanceof AiError) return e;
  if (e instanceof Anthropic.AuthenticationError) return new AiError('Anthropic credentials are invalid', 503);
  if (e instanceof Anthropic.RateLimitError) return new AiError('Claude is rate limited, retry shortly', 429);
  if (e instanceof Anthropic.BadRequestError) return new AiError(`Claude rejected the request: ${e.message}`, 502);
  if (e instanceof Anthropic.APIError) return new AiError(`Claude API error ${e.status}`, 502);
  return new AiError(e instanceof Error ? e.message : String(e), 500);
}

export function createAi(): AiService {
  return process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN || process.env.ANTHROPIC_PROFILE
    ? new ClaudeAi()
    : new DisabledAi();
}
