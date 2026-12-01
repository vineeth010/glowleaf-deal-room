import type { Db } from './db.js';

export interface Clock {
  readonly mode: 'simulated' | 'system';
  now(): number; // ms since epoch, UTC
}

export class SystemClock implements Clock {
  readonly mode = 'system' as const;
  now() { return Date.now(); }
}

export const SIM_START = Date.parse('2026-12-01T04:30:00Z');

/** Simulated clock. Time only moves when advanced. Persisted so a restart resumes at the same instant. */
export class SimClock implements Clock {
  readonly mode = 'simulated' as const;
  constructor(private db?: Db, private t = SIM_START) {}
  /** Resume from the saved instant (if any), else start at `start`. */
  static async load(db?: Db, start = SIM_START) {
    const saved = await db?.getSetting('sim_now');
    const c = new SimClock(db, saved ? Number(saved) : start);
    await c.persist();
    return c;
  }
  /** Re-read the saved instant (another serverless instance may have advanced it). */
  async refresh() { const s = await this.db?.getSetting('sim_now'); if (s && Number(s) > this.t) this.t = Number(s); }
  now() { return this.t; }
  async set(t: number) { if (t > this.t) { this.t = t; await this.persist(); } }
  advance(ms: number) { return this.set(this.t + ms); }
  advanceMinutes(m: number) { return this.advance(m * 60_000); }
  private async persist() { await this.db?.setSetting('sim_now', String(this.t)); }
}

export const MIN = 60_000;
