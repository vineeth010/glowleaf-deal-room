import { createApp, type App } from '../src/app.js';
import { readConfig } from '../src/config.js';
import { Db } from '../src/db.js';
import { SimClock, SIM_START } from '../src/clock.js';
import { LocalMailbox } from '../src/mail/local.js';
import { FixtureInterpreter } from '../src/interpret/fixture.js';
import type { Interpreter } from '../src/interpret/schema.js';
import { buildWorkbook, type WorkbookSpec, officialSpec } from '../src/samples.js';
import type { ApprovedTerms } from '../src/policy.js';

export const MANAGER = 'manager@example.com';

/** One in-process Postgres per test file (starting one takes ~1.5 s); each harness wipes it first. */
let shared: Promise<Db> | null = null;
export function sharedDb() { return (shared ??= Db.open(':memory:')); }
/** The shared database, emptied. */
export async function freshDb() { const db = await sharedDb(); await db.wipe(); return db; }

export class Harness {
  campaignId = 0;
  private constructor(public app: App, public mail: LocalMailbox, public clock: SimClock) {}

  /** A fresh system: empty database, local mailbox, simulated clock. Pass `db` to reuse a specific database (restart tests). */
  static async create(opts: { db?: Db; interpreter?: Interpreter; clockStart?: number } = {}) {
    const cfg = { ...readConfig({}), dbPath: ':memory:', databaseUrl: undefined, operatorEmail: MANAGER };
    let db = opts.db;
    if (!db) { db = await sharedDb(); await db.wipe(); }
    const clock = await SimClock.load(db, opts.clockStart ?? SIM_START);
    const mail = new LocalMailbox(db, clock);
    const app = await createApp(cfg, { db, clock, transport: mail, interpreter: opts.interpreter ?? new FixtureInterpreter() });
    return new Harness(app, mail, clock);
  }
  get engine() { return this.app.engine; }
  get db() { return this.app.db; }

  async upload(spec: WorkbookSpec = officialSpec(), o: { uploader?: string; terms?: ApprovedTerms; product?: string } = {}) {
    const r = await this.engine.upload({ buffer: await buildWorkbook(spec), filename: 'roster.xlsx', uploaderEmail: o.uploader ?? MANAGER, terms: o.terms, product: o.product });
    if ('campaignId' in r) this.campaignId = r.campaignId;
    await this.engine.tick();
    return r;
  }
  tick() { return this.engine.tick(); }
  async advance(min: number) { await this.clock.advanceMinutes(min); await this.engine.tick(); }

  async inv(inviteId: string, campaignId = this.campaignId) {
    return (await this.db.get('SELECT * FROM invites WHERE campaign_id = ? AND invite_id = ?', campaignId, inviteId))!;
  }
  /** All provider-accepted messages (local mailbox OUT), optionally filtered. */
  async sent(f: { to?: string; subject?: string | RegExp } = {}) {
    return (await this.mail.sent()).filter(m => (!f.to || m.to_addr === f.to) && (!f.subject || (typeof f.subject === 'string' ? m.subject === f.subject : f.subject.test(m.subject))));
  }
  sentTo(email: string) { return this.sent({ to: email }); }
  outbound(kind?: string) { return this.db.all(`SELECT * FROM outbound ${kind ? 'WHERE kind = ?' : ''} ORDER BY id`, ...(kind ? [kind] : [])); }

  /** Creator replies in-thread to the latest message they received. */
  async reply(inviteId: string, body: string, o: { from?: string; subject?: string; headers?: Record<string, string>; noThread?: boolean; messageId?: string; tick?: boolean; campaignId?: number } = {}) {
    const inv = await this.inv(inviteId, o.campaignId);
    const last = await this.db.get(`SELECT * FROM outbound WHERE invite_pk = ? AND status = 'SENT' AND audience='CREATOR' ORDER BY id DESC LIMIT 1`, inv.pk);
    const id = await this.mail.deliverInbound({
      from: o.from ?? `${inv.creator_name} <${inv.creator_email}>`,
      subject: o.subject ?? `Re: ${last?.subject ?? `[${inviteId}]`}`,
      body, inReplyTo: o.noThread ? null : last?.message_id, references: o.noThread ? null : last?.message_id,
      headers: o.headers, messageId: o.messageId,
    });
    if (o.tick !== false) await this.engine.tick();
    return id;
  }
  summary() { return this.sent({ subject: 'Creator outreach summary' }); }
}
