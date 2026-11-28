// SQLite persistence (Node's built-in node:sqlite — no native deps).

import { DatabaseSync } from 'node:sqlite';
import type { RolloutConfig, RolloutEvent, Phase } from './controller.ts';

export interface RolloutRow {
  id: number;
  service: string;
  profile: string;
  config: RolloutConfig;
  phase: Phase;
  weight: number;
  createdAt: number;
  finishedAt: number | null;
  plannedBy: string | null; // natural-language prompt if the plan came from the AI planner
}

export interface ReportRow {
  id: number;
  rolloutId: number;
  kind: 'postmortem';
  content: string;
  model: string;
  createdAt: number;
}

export class Store {
  db: DatabaseSync;

  constructor(path = process.env.DB_PATH ?? 'canary-pilot.db') {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS rollouts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        service TEXT NOT NULL,
        profile TEXT NOT NULL,
        config TEXT NOT NULL,
        phase TEXT NOT NULL,
        weight INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        finished_at INTEGER,
        planned_by TEXT
      );
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        rollout_id INTEGER NOT NULL REFERENCES rollouts(id) ON DELETE CASCADE,
        at INTEGER NOT NULL,
        phase TEXT NOT NULL,
        step INTEGER NOT NULL,
        weight INTEGER NOT NULL,
        message TEXT NOT NULL,
        analysis TEXT
      );
      CREATE INDEX IF NOT EXISTS events_rollout ON events(rollout_id, id);
      CREATE TABLE IF NOT EXISTS reports (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        rollout_id INTEGER NOT NULL REFERENCES rollouts(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        content TEXT NOT NULL,
        model TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);
  }

  createRollout(service: string, profile: string, config: RolloutConfig, plannedBy?: string): number {
    const r = this.db
      .prepare('INSERT INTO rollouts (service, profile, config, phase, created_at, planned_by) VALUES (?, ?, ?, ?, ?, ?)')
      .run(service, profile, JSON.stringify(config), 'idle', Date.now(), plannedBy ?? null);
    return Number(r.lastInsertRowid);
  }

  updateRollout(id: number, phase: Phase, weight: number) {
    const terminal = ['promoted', 'rolledback', 'aborted'].includes(phase);
    this.db
      .prepare('UPDATE rollouts SET phase = ?, weight = ?, finished_at = COALESCE(finished_at, ?) WHERE id = ?')
      .run(phase, weight, terminal ? Date.now() : null, id);
  }

  addEvent(rolloutId: number, ev: RolloutEvent) {
    this.db
      .prepare('INSERT INTO events (rollout_id, at, phase, step, weight, message, analysis) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(rolloutId, ev.at, ev.phase, ev.step, ev.weight, ev.message, ev.analysis ? JSON.stringify(ev.analysis) : null);
  }

  getRollout(id: number): RolloutRow | undefined {
    const r = this.db.prepare('SELECT * FROM rollouts WHERE id = ?').get(id);
    return r ? toRollout(r) : undefined;
  }

  listRollouts(limit = 50): RolloutRow[] {
    return this.db.prepare('SELECT * FROM rollouts ORDER BY id DESC LIMIT ?').all(limit).map(toRollout);
  }

  events(rolloutId: number): RolloutEvent[] {
    return this.db
      .prepare('SELECT * FROM events WHERE rollout_id = ? ORDER BY id')
      .all(rolloutId)
      .map((e: any) => ({
        at: e.at, phase: e.phase, step: e.step, weight: e.weight, message: e.message,
        analysis: e.analysis ? JSON.parse(e.analysis) : undefined,
      }));
  }

  addReport(rolloutId: number, kind: ReportRow['kind'], content: string, model: string): number {
    const r = this.db
      .prepare('INSERT INTO reports (rollout_id, kind, content, model, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(rolloutId, kind, content, model, Date.now());
    return Number(r.lastInsertRowid);
  }

  reports(rolloutId: number): ReportRow[] {
    return this.db
      .prepare('SELECT * FROM reports WHERE rollout_id = ? ORDER BY id DESC')
      .all(rolloutId)
      .map((r: any) => ({ id: r.id, rolloutId: r.rollout_id, kind: r.kind, content: r.content, model: r.model, createdAt: r.created_at }));
  }

  stats() {
    const rows = this.db.prepare('SELECT phase, COUNT(*) AS n FROM rollouts GROUP BY phase').all() as { phase: string; n: number }[];
    return Object.fromEntries(rows.map((r) => [r.phase, r.n]));
  }

  /** Rollouts left mid-flight by a crash/restart can't resume (simulated traffic is gone): mark aborted. */
  abandonInFlight(): number {
    const r = this.db
      .prepare("UPDATE rollouts SET phase = 'aborted', weight = 0, finished_at = ? WHERE phase IN ('idle','progressing','paused')")
      .run(Date.now());
    return Number(r.changes);
  }
}

function toRollout(r: any): RolloutRow {
  return {
    id: r.id, service: r.service, profile: r.profile, config: JSON.parse(r.config), phase: r.phase,
    weight: r.weight, createdAt: r.created_at, finishedAt: r.finished_at, plannedBy: r.planned_by,
  };
}
