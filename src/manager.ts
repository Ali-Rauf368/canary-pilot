// Runs many rollouts concurrently, persists every event, and triggers AI reports when a rollout finishes.

import { EventEmitter } from 'node:events';
import { RolloutController, type RolloutConfig, type RolloutEvent } from './controller.ts';
import { SimulatedCluster, profiles } from './simulator.ts';
import { defaultRollout } from './config.ts';
import { toAiError, type AiService } from './ai.ts';
import type { Store } from './db.ts';

export type Broadcast =
  | { type: 'rollout'; id: number; service: string; phase: string; weight: number }
  | { type: 'event'; id: number; event: RolloutEvent }
  | { type: 'report-start'; id: number }
  | { type: 'report-chunk'; id: number; text: string }
  | { type: 'report-done'; id: number; reportId: number }
  | { type: 'report-error'; id: number; error: string };

interface Live { controller: RolloutController; timer: NodeJS.Timeout | null; }

export class RolloutManager extends EventEmitter {
  private live = new Map<number, Live>();
  private analyzing = new Set<number>();
  private store: Store;
  private ai: AiService;
  private tickMs: number;
  autoReport: boolean;

  constructor(store: Store, ai: AiService, opts: { tickMs?: number; autoReport?: boolean } = {}) {
    super();
    this.store = store;
    this.ai = ai;
    this.tickMs = opts.tickMs ?? 1000;
    this.autoReport = opts.autoReport ?? true;
  }

  private send(msg: Broadcast) { this.emit('broadcast', msg); }

  activeServices() {
    return [...this.live.keys()].map((id) => this.store.getRollout(id)!.service);
  }

  async create(service: string, profile: string, config: RolloutConfig = defaultRollout, plannedBy?: string, seed?: number) {
    if (!profiles[profile]) throw Object.assign(new Error(`unknown profile ${profile}`), { status: 400 });
    if (this.activeServices().includes(service)) {
      throw Object.assign(new Error(`${service} already has a rollout in progress`), { status: 409 });
    }
    const id = this.store.createRollout(service, profile, config, plannedBy);
    const cluster = new SimulatedCluster(profiles[profile], { seed: seed ?? (Date.now() ^ id) & 0xffff });
    const controller = new RolloutController(config, cluster, cluster);
    const live: Live = { controller, timer: null };
    this.live.set(id, live);

    controller.on('event', (ev: RolloutEvent) => {
      this.store.addEvent(id, ev);
      this.store.updateRollout(id, controller.phase, controller.weight);
      this.send({ type: 'event', id, event: ev });
      this.send({ type: 'rollout', id, service, phase: controller.phase, weight: controller.weight });
      if (controller.isTerminal()) this.finish(id);
    });

    await controller.start();
    if (this.tickMs > 0) live.timer = setInterval(() => this.tick(id), this.tickMs);
    return id;
  }

  /** Advance one rollout by one analysis interval (exposed for tests / manual stepping). */
  async tick(id: number) {
    const l = this.live.get(id);
    if (l) await l.controller.tick();
  }

  async control(id: number, action: 'pause' | 'resume' | 'abort') {
    const l = this.live.get(id);
    if (!l) throw Object.assign(new Error('rollout is not running'), { status: 409 });
    if (action === 'abort') await l.controller.abort();
    else {
      l.controller[action]();
      this.store.updateRollout(id, l.controller.phase, l.controller.weight);
      this.send({ type: 'rollout', id, service: this.store.getRollout(id)!.service, phase: l.controller.phase, weight: l.controller.weight });
    }
  }

  private finish(id: number) {
    const l = this.live.get(id);
    if (!l) return;
    if (l.timer) clearInterval(l.timer);
    this.live.delete(id);
    const phase = l.controller.phase;
    if (this.autoReport && this.ai.enabled && (phase === 'rolledback' || phase === 'promoted')) {
      this.report(id).catch(() => {}); // errors are broadcast inside report()
    }
  }

  /** Generate an AI release report, streaming chunks to subscribers. */
  async report(id: number): Promise<number> {
    const rollout = this.store.getRollout(id);
    if (!rollout) throw Object.assign(new Error('not found'), { status: 404 });
    if (this.live.has(id)) throw Object.assign(new Error('rollout still running'), { status: 409 });
    if (this.analyzing.has(id)) throw Object.assign(new Error('report already in progress'), { status: 409 });
    this.analyzing.add(id);
    this.send({ type: 'report-start', id });
    try {
      const text = await this.ai.analyze(rollout, this.store.events(id), (chunk) => this.send({ type: 'report-chunk', id, text: chunk }));
      const reportId = this.store.addReport(id, 'postmortem', text, this.ai.model);
      this.send({ type: 'report-done', id, reportId });
      return reportId;
    } catch (e) {
      const err = toAiError(e);
      this.send({ type: 'report-error', id, error: err.message });
      throw err;
    } finally {
      this.analyzing.delete(id);
    }
  }

  shutdown() {
    for (const l of this.live.values()) if (l.timer) clearInterval(l.timer);
    this.live.clear();
  }
}
