// Real email: SMTP (nodemailer) for sending, IMAP (imapflow + mailparser) for receiving and reconciliation.
// Two ways to authenticate:
//   MAIL_MODE=gmail  Google OAuth (XOAUTH2) as the Gmail account connected in the console. Recommended.
//   MAIL_MODE=real   SMTP/IMAP username + app password from .env.
import nodemailer from 'nodemailer';
import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import type { Config } from '../config.js';
import { type IncomingMail, type MailTransport, type OutgoingMail, SendRejectedError, UncertainSendError } from './types.js';
import type { GoogleOAuth } from './googleAuth.js';

type Auth = { user: string; pass: string } | { user: string; accessToken: string };

export class RealMailTransport implements MailTransport {
  readonly mode = 'real' as const;
  private pendingAck = new Map<string, number>();
  private smtpCache: { key: string; t: ReturnType<typeof nodemailer.createTransport> } | null = null;
  private sentMailboxResolved: string | null = null;

  constructor(private cfg: Config, private oauth?: GoogleOAuth) {
    if (process.env.GLOWLEAF_TEST) throw new Error('Refusing to create a live mail transport under tests');
    // Gmail mode without a client ID still starts: the console explains what to add, and nothing can send.
    if (!oauth) {
      if (!cfg.smtp.host || !cfg.smtp.user || !cfg.smtp.pass) throw new Error('MAIL_MODE=real needs SMTP_HOST, SMTP_USER, SMTP_PASS');
      if (!cfg.imap.host || !cfg.imap.user || !cfg.imap.pass) throw new Error('MAIL_MODE=real needs IMAP_HOST (and IMAP_USER/IMAP_PASS or SMTP creds)');
    }
  }

  get label() {
    if (this.oauth) return this.oauth.connected ? `Gmail (OAuth) as ${this.oauth.account}` : 'Gmail (OAuth) — not connected';
    return `SMTP ${this.cfg.smtp.host} + IMAP ${this.cfg.imap.host}`;
  }

  /** In Gmail mode nothing is sent or read until an account is connected. */
  ready() { return this.oauth ? this.oauth.connected : true; }
  async refresh() { await this.oauth?.load(); }

  /** The address mail is sent from. Gmail rewrites any other From address, so we use the connected account. */
  get sender(): string | null { return this.oauth ? this.oauth.account : this.cfg.smtp.user ?? null; }

  private async auth(): Promise<Auth> {
    if (!this.oauth) return { user: this.cfg.smtp.user!, pass: this.cfg.smtp.pass! };
    const accessToken = await this.oauth.accessToken();
    return { user: this.oauth.account!, accessToken };
  }

  private async smtp() {
    const a = await this.auth();
    const key = 'accessToken' in a ? a.accessToken : `${a.user}:pass`;
    if (this.smtpCache?.key === key) return this.smtpCache.t;
    this.smtpCache?.t.close();
    const host = this.oauth ? 'smtp.gmail.com' : this.cfg.smtp.host!;
    const port = this.oauth ? 465 : this.cfg.smtp.port;
    const secure = this.oauth ? true : this.cfg.smtp.secure;
    const t = nodemailer.createTransport({
      host, port, secure,
      auth: 'accessToken' in a ? { type: 'OAuth2', user: a.user, accessToken: a.accessToken } : { user: a.user, pass: a.pass },
      connectionTimeout: 15000, greetingTimeout: 15000, socketTimeout: 30000,
    });
    this.smtpCache = { key, t };
    return t;
  }

  /** Keep the configured display name, but send from the authenticated mailbox. */
  private fromHeader(original: string) {
    const addr = this.sender;
    if (!addr) return original;
    const name = original.match(/^\s*"?([^"<]*?)"?\s*</)?.[1]?.trim();
    return name ? `"${name}" <${addr}>` : addr;
  }

  async send(m: OutgoingMail) {
    let smtp;
    try { smtp = await this.smtp(); }
    catch (e) { throw new SendRejectedError(`not sent: ${(e as Error).message}`); } // no connection was made
    try {
      const info = await smtp.sendMail({
        from: this.fromHeader(m.from), to: m.to, subject: m.subject, text: m.text,
        messageId: m.messageId, inReplyTo: m.inReplyTo ?? undefined, references: m.references ?? undefined,
      });
      if (info.rejected?.length) throw new SendRejectedError(`Rejected recipients: ${info.rejected.join(', ')}`);
      return { status: 'accepted' as const, receipt: `smtp:${info.response}` };
    } catch (e: any) {
      if (e instanceof SendRejectedError) throw e;
      if (e.code === 'EAUTH') this.smtpCache = null; // token may have expired; rebuild next time
      // A definite SMTP reply code or a failure before the connection was established means "not sent".
      if (typeof e.responseCode === 'number' || ['ECONNECTION', 'EDNS', 'EAUTH', 'ECONNREFUSED', 'ENOTFOUND', 'ETLS'].includes(e.code)) {
        throw new SendRejectedError(`${e.code ?? ''} ${e.responseCode ?? ''} ${e.message}`.trim());
      }
      throw new UncertainSendError(`${e.code ?? 'ERR'} ${e.message}`);
    }
  }

  private async connectImap() {
    const a = await this.auth();
    const c = new ImapFlow({
      host: this.oauth ? 'imap.gmail.com' : this.cfg.imap.host!,
      port: this.oauth ? 993 : this.cfg.imap.port,
      secure: this.oauth ? true : this.cfg.imap.secure,
      auth: 'accessToken' in a ? { user: a.user, accessToken: a.accessToken } : { user: this.cfg.imap.user!, pass: this.cfg.imap.pass! },
      logger: false,
      // Fail fast: a stalled connection must not hold the worker (imapflow's default idle timeout is 5 minutes).
      connectionTimeout: 15_000, greetingTimeout: 15_000, socketTimeout: 30_000,
    });
    await c.connect();
    return c;
  }

  private async withImap<T>(mailbox: string | ((c: ImapFlow) => Promise<string>), fn: (c: ImapFlow) => Promise<T>): Promise<T> {
    const c = await this.connectImap();
    try {
      const box = typeof mailbox === 'string' ? mailbox : await mailbox(c);
      const lock = await c.getMailboxLock(box);
      try { return await fn(c); } finally { lock.release(); }
    } finally { await c.logout().catch(() => {}); }
  }

  /**
   * Only unread mail that belongs to outreach is read: replies threaded to our Message-IDs (which carry
   * MAIL_DOMAIN) or with our subject line. Everything else in the inbox is left untouched and unread.
   */
  async fetchInbound(): Promise<IncomingMail[]> {
    if (!this.ready()) return [];
    const domain = this.cfg.mailDomain;
    const self = (this.sender ?? '').toLowerCase();
    return this.withImap(this.cfg.imap.mailbox, async c => {
      const out: IncomingMail[] = [];
      const uidValidity = String((c.mailbox as any)?.uidValidity ?? '0');
      // Gmail's IMAP header search is slow (10+ s). On Gmail, ask its own index for recent unread mail, then keep
      // only replies threaded to our Message-IDs or carrying our subject, judged from the envelope alone.
      let uids: number[];
      if (this.oauth) {
        const recent = (await c.search({ gmraw: 'is:unread newer_than:2d' } as any, { uid: true })) || [];
        uids = [];
        if (recent.length) for await (const m of c.fetch(recent.join(','), { envelope: true, uid: true }, { uid: true })) {
          const irt = m.envelope?.inReplyTo ?? '';
          if (irt.includes(`@${domain}>`) || /Glowleaf collaboration/i.test(m.envelope?.subject ?? '')) uids.push(m.uid);
        }
      } else {
        uids = (await c.search({ seen: false, or: [{ header: { 'in-reply-to': domain } }, { header: { references: domain } }, { subject: 'Glowleaf collaboration' }] } as any, { uid: true })) || [];
      }
      if (!uids.length) return out;
      for await (const msg of c.fetch(uids.join(','), { source: true, uid: true, internalDate: true }, { uid: true })) {
        if (!msg.source) continue;
        const p = await simpleParser(msg.source);
        const from = (p.from?.value?.[0]?.address ?? '').toLowerCase();
        if (self && from === self) continue; // our own copies (e.g. the manager is the same mailbox)
        const headers: Record<string, string> = {};
        for (const [k, v] of p.headers) headers[k.toLowerCase()] = typeof v === 'string' ? v : JSON.stringify(v);
        const providerId = p.messageId || `imap:${uidValidity}:${msg.uid}`;
        this.pendingAck.set(providerId, msg.uid);
        const refs = Array.isArray(p.references) ? p.references.join(' ') : p.references ?? null;
        out.push({
          providerId, from, to: (Array.isArray(p.to) ? p.to[0] : p.to)?.text ?? '',
          subject: p.subject ?? '', text: p.text ?? '', messageId: p.messageId ?? null, inReplyTo: p.inReplyTo ?? null,
          references: refs, headers, receivedAt: (msg.internalDate instanceof Date ? msg.internalDate : new Date()).getTime(),
        });
      }
      return out;
    });
  }

  /** Mark as \Seen only after the message is durably stored in our DB. */
  async ack(ids: string[]) {
    const uids = ids.map(i => this.pendingAck.get(i)).filter((u): u is number => typeof u === 'number');
    if (!uids.length) return;
    await this.withImap(this.cfg.imap.mailbox, c => c.messageFlagsAdd(uids.join(','), ['\\Seen'], { uid: true }).then(() => undefined));
    ids.forEach(i => this.pendingAck.delete(i));
  }

  /** The Sent folder: the configured name, else the mailbox flagged \Sent (Gmail's name differs by language). */
  private async sentMailbox(c: ImapFlow) {
    if (this.sentMailboxResolved) return this.sentMailboxResolved;
    const boxes = await c.list();
    const byName = boxes.find(b => b.path === this.cfg.imap.sentMailbox);
    const bySpecial = boxes.find(b => b.specialUse === '\\Sent');
    this.sentMailboxResolved = (byName ?? bySpecial)?.path ?? this.cfg.imap.sentMailbox;
    return this.sentMailboxResolved;
  }

  /** Look for our stable Message-ID in the Sent folder (Gmail saves SMTP submissions there). */
  async reconcile(messageId: string) {
    if (!this.ready()) return 'unknown' as const;
    try {
      return await this.withImap(c => this.sentMailbox(c), async c => {
        const r = await c.search({ header: { 'message-id': messageId } });
        return Array.isArray(r) && r.length ? 'sent' as const : 'unknown' as const;
      });
    } catch { return 'unknown' as const; }
  }
}
