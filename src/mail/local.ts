// Local mailbox: a no-credentials stand-in for SMTP+IMAP backed by the same database.
// The composer injects creator replies; outbound mail is stored and visible in the UI.
import crypto from 'node:crypto';
import type { Db } from '../db.js';
import type { Clock } from '../clock.js';
import { type IncomingMail, type MailTransport, type OutgoingMail, SendRejectedError, UncertainSendError } from './types.js';

export type Fault = 'reject' | 'timeout_after_accept' | 'timeout_before_accept';

export class LocalMailbox implements MailTransport {
  readonly mode = 'local' as const;
  readonly label = 'Local mailbox (no external delivery)';
  /** Test/demo fault injection: consumed one per send. */
  faults: Fault[] = [];
  /** Spy: every attempted send, including failed ones. */
  readonly attempts: OutgoingMail[] = [];
  outage = false;

  constructor(private db: Db, private clock: Clock) {}

  async send(m: OutgoingMail) {
    this.attempts.push(m);
    if (this.outage) throw new SendRejectedError('Local mailbox outage (simulated)');
    const fault = this.faults.shift();
    if (fault === 'reject') throw new SendRejectedError('550 rejected (simulated)');
    if (fault === 'timeout_before_accept') throw new UncertainSendError('timeout (simulated, not accepted)');
    await this.db.run(`INSERT INTO local_mail(direction, from_addr, to_addr, subject, body, message_id, in_reply_to, references_hdr, headers_json, date_ms)
      VALUES('OUT',?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`, m.from, m.to, m.subject, m.text, m.messageId, m.inReplyTo ?? null, m.references ?? null, '{}', this.clock.now());
    if (fault === 'timeout_after_accept') throw new UncertainSendError('timeout (simulated, accepted by provider)');
    return { status: 'accepted' as const, receipt: `local:${m.messageId}` };
  }

  async fetchInbound(): Promise<IncomingMail[]> {
    const rows = await this.db.all(`SELECT * FROM local_mail WHERE direction = 'IN' AND consumed = 0 ORDER BY date_ms, id`);
    return rows.map(r => ({
      providerId: r.message_id, from: r.from_addr, to: r.to_addr, subject: r.subject, text: r.body,
      messageId: r.message_id, inReplyTo: r.in_reply_to, references: r.references_hdr,
      headers: JSON.parse(r.headers_json || '{}'), receivedAt: r.date_ms,
    }));
  }

  async ack(ids: string[]) {
    for (const id of ids) await this.db.run(`UPDATE local_mail SET consumed = 1 WHERE direction = 'IN' AND message_id = ?`, id);
  }

  async reconcile(messageId: string) {
    return (await this.db.get(`SELECT 1 FROM local_mail WHERE direction='OUT' AND message_id = ?`, messageId)) ? 'sent' as const : 'not_found' as const;
  }

  /** Reply composer: put a message in the system's inbox as if a creator (or anyone) sent it. */
  async deliverInbound(m: { from: string; to?: string; subject: string; body: string; inReplyTo?: string | null; references?: string | null; headers?: Record<string, string>; messageId?: string; at?: number }) {
    const id = m.messageId ?? `<${crypto.randomUUID()}@creator.example>`;
    await this.db.run(`INSERT INTO local_mail(direction, from_addr, to_addr, subject, body, message_id, in_reply_to, references_hdr, headers_json, date_ms)
      VALUES('IN',?,?,?,?,?,?,?,?,?)`, m.from, m.to ?? 'partnerships@glowleaf.local', m.subject, m.body, id,
      m.inReplyTo ?? null, m.references ?? null, JSON.stringify(m.headers ?? {}), m.at ?? this.clock.now());
    return id;
  }

  /** Re-deliver an exact duplicate of an inbound message (same Message-ID). */
  async redeliver(messageId: string) {
    await this.db.run(`UPDATE local_mail SET consumed = 0 WHERE direction='IN' AND message_id = ?`, messageId);
  }

  sent(): Promise<any[]> { return this.db.all(`SELECT * FROM local_mail WHERE direction='OUT' ORDER BY id`); }
}
