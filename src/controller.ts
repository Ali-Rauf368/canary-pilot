// Progressive delivery state machine: shifts traffic in steps, runs a canary
// analysis after each bake period, and promotes, holds or rolls back.

import { EventEmitter } from 'node:events';
import { analyze, defaultThresholds, type AnalysisResult, type MetricSpec, type Thresholds } from './analysis.ts';

export type Phase = 'idle' | 'progressing' | 'paused' | 'promoted' | 'rolledback' | 'aborted';

export interface RolloutConfig {
  steps: number[]; // canary weights analysed before full promotion, e.g. [5, 25, 50]
  bakeTicks: number; // analysis intervals per step
  maxHolds: number; // consecutive 'hold' decisions tolerated before rollback
  metrics: MetricSpec[];
  thresholds?: Thresholds;
}

/** Abstracts the traffic router (Istio, Linkerd, ALB, ...). */
export interface TrafficRouter {
  setWeight(canaryPercent: number): void | Promise<void>;
}

/** Abstracts the metrics backend (Prometheus, Datadog, ...). */
export interface MetricsSource {
  /** Samples gathered since last call, per metric name. */
  collect(): Promise<{ baseline: Record<string, number[]>; canary: Record<string, number[]> }>;
}

export interface RolloutEvent {
  at: number;
  phase: Phase;
  step: number;
  weight: number;
  message: string;
  analysis?: AnalysisResult;
}

export class RolloutController extends EventEmitter {
  phase: Phase = 'idle';
  stepIndex = 0;
  weight = 0;
  history: RolloutEvent[] = [];
  private tickInStep = 0;
  private holds = 0;
  private window = { baseline: {} as Record<string, number[]>, canary: {} as Record<string, number[]> };
  private cfg: RolloutConfig;
  private router: TrafficRouter;
  private source: MetricsSource;

  constructor(cfg: RolloutConfig, router: TrafficRouter, source: MetricsSource) {
    super();
    if (cfg.steps.length === 0) throw new Error('steps must not be empty');
    this.cfg = cfg;
    this.router = router;
    this.source = source;
  }

  async start() {
    if (this.phase !== 'idle') throw new Error(`cannot start from ${this.phase}`);
    this.phase = 'progressing';
    await this.applyWeight(this.cfg.steps[0], 'rollout started');
  }

  pause() { if (this.phase === 'progressing') { this.phase = 'paused'; this.log('paused by operator'); } }
  resume() { if (this.phase === 'paused') { this.phase = 'progressing'; this.log('resumed by operator'); } }
  async abort() {
    if (this.isTerminal()) return;
    this.phase = 'aborted';
    await this.applyWeight(0, 'aborted by operator');
  }

  isTerminal() { return ['promoted', 'rolledback', 'aborted'].includes(this.phase); }

  /** Advance one analysis interval. Call this on a timer. */
  async tick(): Promise<void> {
    if (this.phase !== 'progressing') return;
    const { baseline, canary } = await this.source.collect();
    merge(this.window.baseline, baseline);
    merge(this.window.canary, canary);
    this.tickInStep++;

    const result = analyze(this.cfg.metrics, this.window.baseline, this.window.canary, this.cfg.thresholds ?? defaultThresholds);

    // Fail fast on critical regression mid-bake.
    if (result.decision === 'rollback' && result.metrics.some((m) => m.critical && m.verdict === 'fail')) {
      return this.rollback(result, 'critical metric regressed');
    }
    if (this.tickInStep < this.cfg.bakeTicks) {
      this.log(`baking (${this.tickInStep}/${this.cfg.bakeTicks}) score=${result.score}`, result);
      return;
    }

    if (result.decision === 'rollback') return this.rollback(result, `score ${result.score} below threshold`);
    if (result.decision === 'hold') {
      this.holds++;
      if (this.holds > this.cfg.maxHolds) return this.rollback(result, 'inconclusive for too long');
      this.log(`holding at ${this.weight}% (score ${result.score}, hold ${this.holds}/${this.cfg.maxHolds})`, result);
      return;
    }

    this.holds = 0;
    this.stepIndex++;
    this.tickInStep = 0;
    this.window = { baseline: {}, canary: {} };
    if (this.stepIndex >= this.cfg.steps.length) {
      this.phase = 'promoted';
      await this.applyWeight(100, `promoted (final score ${result.score})`, result);
    } else {
      await this.applyWeight(this.cfg.steps[this.stepIndex], `step passed (score ${result.score})`, result);
    }
  }

  private async rollback(result: AnalysisResult, reason: string) {
    this.phase = 'rolledback';
    await this.applyWeight(0, `ROLLBACK: ${reason}`, result);
  }

  private async applyWeight(w: number, message: string, analysis?: AnalysisResult) {
    this.weight = w;
    await this.router.setWeight(w);
    this.log(`${message} → canary at ${w}%`, analysis);
  }

  private log(message: string, analysis?: AnalysisResult) {
    const ev: RolloutEvent = { at: Date.now(), phase: this.phase, step: this.stepIndex, weight: this.weight, message, analysis };
    this.history.push(ev);
    this.emit('event', ev);
  }
}

function merge(into: Record<string, number[]>, from: Record<string, number[]>) {
  for (const [k, v] of Object.entries(from)) (into[k] ??= []).push(...v);
}
