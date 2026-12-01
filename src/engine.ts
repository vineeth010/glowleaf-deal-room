// Durable campaign processing. All state lives in Postgres; a tick can be interrupted at any point and resumed.
import crypto from 'node:crypto';
import type { Db, Row } from './db.js';
import type { Clock } from './clock.js';
import { MIN } from './clock.js';
import type { MailTransport } from './mail/types.js';
import { SendRejectedError, UncertainSendError } from './mail/types.js';
import type { Interpreter } from './interpret/schema.js';
import { validateExtraction, OPT_OUT_RE, type Interpretation } from './interpret/validate.js';
import { decide, type ApprovedTerms, type Decision } from './policy.js';
import { parseRoster, normEmail, normKey, isEmail, type ValidationError } from './workbook.js';
import { stripQuotedAndSignature, isAutomatic, extractInviteTags } from './text.js';
import { formatInr } from './money.js';
import * as T from './templates.js';
import { FixtureInterpreter } from './interpret/fixture.js';

const RULES = new FixtureInterpreter();

export const OPEN_STATES = ['AWAITING_REPLY', 'NEGOTIATING'];
export const TERMINAL = ['CONFIRMED', 'DECLINED', 'NO_RESPONSE', 'ESCALATED'];
const CREATOR_GUARDED = ['OPENING', 'OFFER', 'CLARIFY', 'REMINDER', 'TIME_ACK', 'DECLINE_CHECK', 'MANAGER_OFFER'];

export interface EngineOptions {
  systemFrom: string;
  mailDomain: string;
  /** Public address of the console, for links in manager emails (e.g. https://….vercel.app). */
  publicUrl?: string | null;
  timing: { remindMin: number; cutoffMin: number; summaryMin: number };
  maxInterpretAttempts?: number;
  maxSendAttempts?: number;
}

export type UploadResult =
  | { status: 'invalid'; uploadId: number; errors: ValidationError[] }
  | { status: 'created' | 'duplicate'; uploadId: number; campaignId: number; run?: number; contacted?: number; skipped?: SkippedInvite[] };

/** A roster row that was not contacted in this run, and why. */
export interface SkippedInvite { inviteId: string; creator: string; email: string; reason: string }

const addrOf = (s: string) => normEmail((s.match(/<([^>]+)>/)?.[1] ?? s));
const msgIds = (...hdrs: (string | null | undefined)[]) => hdrs.flatMap(h => (h ?? '').match(/<[^>]+>/g) ?? []);

export class Engine {
  health: { lastIngestError: string | null; lastSendError: string | null; lastTickAt: number | null; lastTickMs?: Record<string, number> } = { lastIngestError: null, lastSendError: null, lastTickAt: null };
  private running: Promise<void> | null = null;
  private readonly instanceId = crypto.randomUUID();

  constructor(readonly db: Db, readonly clock: Clock, readonly transport: MailTransport, readonly interpreter: Interpreter, readonly opts: EngineOptions) {}

  // ---------------------------------------------------------------- upload
  /**
   * Anyone using the console may upload. Every email goes out from the system mailbox; creators are emailed at the
   * Creators tab addresses; the manager_email in the Invitations tab gets the summary and escalations.
   * @param uploaderEmail the system mailbox owner: told about rejected rosters (the console shows the errors too).
   */
  async upload(p: { buffer: Buffer; filename?: string | null; uploaderEmail: string; product?: string | null; terms?: ApprovedTerms }): Promise<UploadResult> {
    const now = this.clock.now();
    const uploader = normEmail(p.uploaderEmail ?? '');
    const sha = crypto.createHash('sha256').update(p.buffer).digest('hex');
    const parsed = await parseRoster(p.buffer, { product: p.product });
    const errors: ValidationError[] = parsed.ok ? [] : parsed.errors;
    if (errors.length || !parsed.ok) {
      const campaignHint = parsed.ok ? parsed.roster.campaign : parsed.campaignHint;
      return this.db.tx(async () => {
        const up = await this.db.run(`INSERT INTO uploads(received_at, uploader_email, filename, sha256, result, errors_json) VALUES(?,?,?,?, 'INVALID', ?)`,
          now, uploader, p.filename ?? null, sha, JSON.stringify(errors));
        await this.queue({ actionKey: `DIAGNOSTIC:${up.lastInsertRowid}`, kind: 'DIAGNOSTIC', audience: 'MANAGER', to: uploader,
          subject: T.diagnosticSubject(campaignHint, p.filename ?? null), body: T.diagnosticBody(errors, p.filename ?? null), deadline: now + 24 * 60 * MIN, rule: 'invalid roster → one diagnostic, zero creator emails' });
        await this.db.event(now, 'upload_invalid', { uploadId: up.lastInsertRowid, errorCount: errors.length });
        return { status: 'invalid' as const, uploadId: up.lastInsertRowid, errors };
      });
    }
    const r = parsed.roster;
    const base = `${normKey(r.campaign)}|${r.managerEmail}`;
    return this.db.tx(async () => {
      // Earlier runs of the same campaign (same name and manager).
      const runs = await this.db.all(`SELECT * FROM campaigns WHERE COALESCE(base_key, campaign_key) = ? ORDER BY id`, base);
      const duplicate = async (campaignId: number, skipped: SkippedInvite[] = []) => {
        const up = await this.db.run(`INSERT INTO uploads(received_at, uploader_email, filename, sha256, result, campaign_id) VALUES(?,?,?,?, 'DUPLICATE', ?)`, now, uploader, p.filename ?? null, sha, campaignId);
        await this.db.event(now, 'upload_duplicate_returned_existing', { campaignId, skipped: skipped.length }, campaignId);
        return { status: 'duplicate' as const, uploadId: up.lastInsertRowid, campaignId, skipped };
      };
      // The very same file again: an accidental re-upload. Nothing is sent twice.
      if (runs.length) {
        const same = await this.db.get(`SELECT campaign_id FROM uploads WHERE sha256 = ? AND result = 'VALID' AND campaign_id IN (${runs.map(() => '?').join(',')}) ORDER BY id DESC LIMIT 1`, sha, ...runs.map(c => c.id));
        if (same) return duplicate(same.campaign_id);
      }
      // A changed roster starts a new run. Skip creators still being negotiated with in a running run, and
      // creators who already confirmed in an earlier run, so nobody gets two parallel offers or a second booking.
      const prior = runs.length ? await this.db.all(`SELECT i.creator_email, i.state, c.run FROM invites i JOIN campaigns c ON c.id = i.campaign_id
        WHERE c.id IN (${runs.map(() => '?').join(',')})`, ...runs.map(c => c.id)) : [];
      const skipped: SkippedInvite[] = [];
      const toContact = r.invites.filter(inv => {
        const busy = prior.find(x => x.creator_email === inv.creatorEmail && OPEN_STATES.includes(x.state));
        const booked = prior.find(x => x.creator_email === inv.creatorEmail && x.state === 'CONFIRMED');
        const reason = booked ? `already confirmed in run ${booked.run}` : busy ? `still in negotiation in run ${busy.run}` : null;
        if (reason) skipped.push({ inviteId: inv.inviteId, creator: inv.creatorName, email: inv.creatorEmail, reason });
        return !reason;
      });
      if (!toContact.length) return duplicate(runs.at(-1)!.id, skipped);

      const run = runs.length + 1;
      const key = run === 1 ? base : `${base}#${run}`;
      const t = this.opts.timing;
      const c = await this.db.run(`INSERT INTO campaigns(campaign_key, base_key, run, name, manager_email, report_email, product, terms_json, upload_at, remind_at, cutoff_at, summary_due_at, status)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?, 'ACTIVE')`, key, base, run, r.campaign, r.managerEmail, r.managerEmail, r.product, JSON.stringify(cleanTerms(p.terms)),
        now, now + t.remindMin * MIN, now + t.cutoffMin * MIN, now + t.summaryMin * MIN);
      const campaignId = c.lastInsertRowid;
      const up = await this.db.run(`INSERT INTO uploads(received_at, uploader_email, filename, sha256, result, campaign_id) VALUES(?,?,?,?, 'VALID', ?)`, now, uploader, p.filename ?? null, sha, campaignId);
      const camp = await this.campaign(campaignId);
      for (const inv of toContact) {
        const ins = await this.db.run(`INSERT INTO invites(campaign_id, invite_id, row_order, creator_id, creator_name, creator_email, niche, standard_fee_paise, max_fee_paise,
          deliverables, post_deadline, state, last_offer_paise, last_offer_kind) VALUES(?,?,?,?,?,?,?,?,?,?,?, 'AWAITING_REPLY', ?, 'STANDARD')`,
          campaignId, inv.inviteId, inv.rowOrder, inv.creatorId, inv.creatorName, inv.creatorEmail, inv.niche, inv.standardFeePaise, inv.maxFeePaise,
          inv.deliverables, inv.postDeadline, inv.standardFeePaise);
        const row = await this.invite(ins.lastInsertRowid);
        if (await this.isSuppressed(inv.creatorEmail)) {
          await this.transition(row, { state: 'DECLINED', terminal_reason: 'opt_out_suppressed_before_upload' });
          await this.db.event(now, 'invite_closed_suppressed', { email: inv.creatorEmail }, campaignId, row.pk);
          continue;
        }
        await this.queue({ actionKey: `OPENING:${row.pk}`, campaignId, invitePk: row.pk, kind: 'OPENING', audience: 'CREATOR', to: row.creator_email,
          subject: T.creatorSubject(row, camp), body: T.opening(row, camp), expectedVersion: row.version, deadline: camp.cutoff_at,
          offerPaise: row.standard_fee_paise, rule: 'opening offer at standard fee' });
      }
      await this.db.event(now, 'campaign_created', { uploadId: up.lastInsertRowid, run, invites: toContact.length, skipped }, campaignId);
      return { status: 'created' as const, uploadId: up.lastInsertRowid, campaignId, run, contacted: toContact.length, skipped };
    });
  }

  // ---------------------------------------------------------------- worker tick
  /**
   * One pass: ingest → interpret/apply (eligible replies first) → timers → summaries → dispatch.
   * Serialized within this process, and across processes by a short database lease (serverless instances).
   */
  async tick(): Promise<void> {
    if (this.running) return this.running;
    this.running = (async () => {
      const holder = this.instanceId;
      // Another instance is mid-pass. 75 s outlives a Vercel function (60 s), so a killed pass frees the lease quickly.
      if (!(await this.db.acquireLease('tick', holder, Date.now(), 75_000))) return;
      const ms: Record<string, number> = {};
      const debug = !!process.env.GLOWLEAF_DEBUG;
      const step = async (name: string, fn: () => Promise<unknown>) => {
        const t = Date.now(); if (debug) console.log(`[tick] ${name}…`);
        await fn(); ms[name] = Date.now() - t; if (debug) console.log(`[tick] ${name} ${ms[name]} ms`);
      };
      try {
        await step('refresh', async () => { await this.transport.refresh?.(); await (this.clock as { refresh?: () => Promise<void> }).refresh?.(); });
        const mailUp = this.transport.ready?.() ?? true;
        if (mailUp) await step('ingest', () => this.ingest());
        await step('replies', () => this.processInbound());
        await step('timers', () => this.timers());
        await step('summaries', () => this.summaries());
        if (mailUp) await step('dispatch', () => this.dispatch()); // queued mail waits (with its deadlines) until the mailbox is connected
        this.health.lastTickAt = this.clock.now();
        this.health.lastTickMs = ms;
      } finally {
        await this.db.releaseLease('tick', holder).catch(() => {});
        this.running = null;
      }
    })();
    return this.running;
  }

  async ingest() {
    let mails;
    try { mails = await this.transport.fetchInbound(); this.health.lastIngestError = null; }
    catch (e) { this.health.lastIngestError = `${new Date(this.clock.now()).toISOString()} ${(e as Error).message}`; await this.db.event(this.clock.now(), 'ingest_failed', { error: (e as Error).message }); return; }
    const now = this.clock.now();
    const stored: string[] = [];
    for (const m of mails) {
      const r = await this.db.run(`INSERT INTO inbound(provider_id, from_addr, to_addr, subject, in_reply_to, references_hdr, headers_json, body, received_at, ingested_at, status, seq)
        VALUES(?,?,?,?,?,?,?,?,?,?, 'PENDING', ?) ON CONFLICT DO NOTHING`, m.providerId, m.from, m.to, m.subject, m.inReplyTo ?? null, m.references ?? null, JSON.stringify(m.headers ?? {}), m.text, m.receivedAt, now, await this.db.seq());
      if (r.changes === 0) await this.db.event(now, 'inbound_duplicate_ignored', { providerId: m.providerId });
      stored.push(m.providerId);
    }
    if (stored.length && this.transport.ack) await this.transport.ack(stored).catch(e => this.db.event(now, 'ack_failed', { error: String(e) }));
  }

  async processInbound() {
    const rows = await this.db.all(`SELECT * FROM inbound WHERE status = 'PENDING' ORDER BY received_at, id`);
    for (const r of rows) await this.handleInbound(r);
  }

  private async ignore(inb: Row, note: string, invitePk: number | null = null, campaignId: number | null = null, method: string | null = null) {
    await this.db.run(`UPDATE inbound SET status='IGNORED', note=?, invite_pk=?, match_method=? WHERE id=?`, note, invitePk, method, inb.id);
    await this.db.event(this.clock.now(), 'inbound_ignored', { inboundId: inb.id, from: inb.from_addr, subject: inb.subject, note }, campaignId, invitePk);
  }

  private async matchInvite(inb: Row): Promise<{ invite: Row | null; method: string; note: string; knownSender: boolean }> {
    const from = addrOf(inb.from_addr);
    const refs = msgIds(inb.in_reply_to, inb.references_hdr);
    const knownSender = !!(await this.db.get('SELECT 1 FROM invites WHERE creator_email = ? LIMIT 1', from));
    if (refs.length) {
      const ph = refs.map(() => '?').join(',');
      const pks = (await this.db.all(`SELECT DISTINCT invite_pk FROM outbound WHERE audience='CREATOR' AND invite_pk IS NOT NULL AND message_id IN (${ph})`, ...refs)).map(r => r.invite_pk);
      if (pks.length === 1) {
        const inv = await this.invite(pks[0]);
        if (inv.creator_email === from) return { invite: inv, method: 'thread+sender', note: '', knownSender };
        return { invite: null, method: '', note: `sender mismatch: thread belongs to ${inv.invite_id} (${inv.creator_email}) but mail is from ${from}`, knownSender };
      }
      if (pks.length > 1) return { invite: null, method: '', note: 'thread references more than one invitation (ambiguous)', knownSender };
    }
    const tags = extractInviteTags(inb.subject ?? '').map(normKey);
    if (tags.length) {
      const ph = tags.map(() => '?').join(',');
      const cands = await Promise.all((await this.db.all(`SELECT pk FROM invites WHERE upper(invite_id) IN (${ph})`, ...tags)).map(r => this.invite(r.pk)));
      const bySender = cands.filter(c => c.creator_email === from);
      if (bySender.length === 1) return { invite: bySender[0], method: 'tag+sender', note: '', knownSender };
      if (bySender.length > 1) return { invite: null, method: '', note: `ambiguous: tag [${tags.join(',')}] from ${from} matches ${bySender.length} invitations in different campaigns`, knownSender };
      if (cands.length) return { invite: null, method: '', note: `sender mismatch: tag [${tags.join(',')}] does not belong to ${from}`, knownSender };
    }
    return { invite: null, method: '', note: knownSender ? 'known creator but no unambiguous thread or tag' : 'unrelated sender', knownSender };
  }

  private async handleInbound(inb: Row) {
    const now = this.clock.now();
    const auto = isAutomatic(JSON.parse(inb.headers_json || '{}'), inb.subject ?? '', addrOf(inb.from_addr));
    const fresh = stripQuotedAndSignature(inb.body ?? '');
    await this.db.run('UPDATE inbound SET fresh_text = ? WHERE id = ?', fresh, inb.id);
    if (auto) return this.ignore(inb, `automatic message (${auto})`);

    const m = await this.matchInvite(inb);
    if (!m.invite) {
      // A genuine opt-out from an identifiable creator is honored even without an invite match.
      if (m.knownSender && OPT_OUT_RE.test(fresh)) {
        await this.db.tx(async () => {
          await this.suppress(addrOf(inb.from_addr), inb.id, fresh.slice(0, 300));
          await this.db.run(`UPDATE inbound SET status='PROCESSED', note=? WHERE id=?`, `opt-out honored (${m.note})`, inb.id);
        });
        return;
      }
      await this.db.event(now, 'inbound_match_failed', { inboundId: inb.id, note: m.note });
      return this.ignore(inb, m.note);
    }
    const inv = m.invite;
    const camp = await this.campaign(inv.campaign_id);
    const late = !OPEN_STATES.includes(inv.state) || inb.received_at > camp.cutoff_at;
    if (late) {
      if (OPT_OUT_RE.test(fresh)) {
        await this.db.tx(async () => {
          await this.suppress(inv.creator_email, inb.id, fresh.slice(0, 300));
          await this.db.run(`UPDATE inbound SET status='PROCESSED', invite_pk=?, match_method=?, note='late opt-out honored; closed result preserved' WHERE id=?`, inv.pk, m.method, inb.id);
        });
        return;
      }
      return this.ignore(inb, `late reply: invitation already ${inv.state}${inb.received_at > camp.cutoff_at ? ' / after cutoff' : ''}; not reopened`, inv.pk, inv.campaign_id, m.method);
    }

    // Mark the human reply immediately (suppresses any pending silence reminder).
    await this.db.tx(async () => {
      await this.db.run('UPDATE invites SET human_replied = 1 WHERE pk = ?', inv.pk);
      await this.db.run(`UPDATE outbound SET status='CANCELLED', status_detail='obsolete: creator replied' WHERE invite_pk = ? AND kind = 'REMINDER' AND status = 'QUEUED'`, inv.pk);
    });
    const versionAtRead = inv.version;

    // Interpret (bounded retries on transport + validation). A failure is never consent or refusal.
    const max = this.opts.maxInterpretAttempts ?? 3;
    let interp: Interpretation | null = null, raw: unknown = null, err: string | null = null, attempts = 0;
    let adapter = this.interpreter.name;
    const avoid: string[] = []; // models whose output failed the schema check: the retry goes to the next-best model
    // Fees already put to this creator in emails; a reply that repeats one is quoting us.
    const offered = [...new Set([inv.standard_fee_paise, inv.last_offer_paise, ...(await this.db.all(`SELECT offer_paise FROM outbound WHERE invite_pk = ? AND audience = 'CREATOR' AND offer_paise IS NOT NULL`, inv.pk)).map(r => r.offer_paise)]
      .filter((p): p is number => typeof p === 'number'))];
    for (let i = 0; i < max && !interp; i++) {
      try {
        const res = await this.interpreter.interpret({ freshText: fresh, campaign: camp.name, deliverables: inv.deliverables, postDeadline: inv.post_deadline,
          outstandingOfferInr: inv.last_offer_paise !== null ? formatInr(inv.last_offer_paise) : null, offeredPaise: offered }, { avoid });
        attempts += res.attempts; raw = res.raw;
        if (res.model) adapter = `${this.interpreter.name}:${res.model}`;
        const v = validateExtraction(res.raw, fresh, offered, { deliverables: inv.deliverables, postDeadline: inv.post_deadline });
        if (v.ok) interp = v.value; else { err = v.error; if (res.model) avoid.push(res.model); }
      } catch (e) { attempts++; err = (e as Error).message; break; } // adapter already went through every model
    }
    // Gemini down, out of quota or returning unusable output: read the reply with the deterministic rules
    // instead of escalating every creator as a technical failure. The policy guardrails are identical either way.
    if (!interp && this.interpreter.name !== 'fixture') {
      try {
        const res = await RULES.interpret({ freshText: fresh, campaign: camp.name, deliverables: inv.deliverables, postDeadline: inv.post_deadline,
          outstandingOfferInr: inv.last_offer_paise !== null ? formatInr(inv.last_offer_paise) : null, offeredPaise: offered });
        const v = validateExtraction(res.raw, fresh, offered, { deliverables: inv.deliverables, postDeadline: inv.post_deadline });
        if (v.ok) { interp = v.value; raw = res.raw; adapter = `rules (AI unavailable: ${String(err ?? '').slice(0, 60)})`; err = null; }
      } catch { /* keep the original error; the reply escalates */ }
    }

    await this.db.tx(async () => {
      const cur = await this.invite(inv.pk);
      if (!OPEN_STATES.includes(cur.state) || cur.version !== versionAtRead) {
        await this.ignore(inb, `invite changed while interpreting (now ${cur.state} v${cur.version}); not applied`, inv.pk, inv.campaign_id, m.method);
        return;
      }
      let decision: Decision;
      if (!interp) {
        decision = { kind: 'ESCALATE', rule: 'technical: interpretation failed → ESCALATED to manager', reason: 'technical:interpretation_failed', conditions: [] };
      } else {
        decision = decide({ standardFeePaise: cur.standard_fee_paise, maxFeePaise: cur.max_fee_paise, lastOfferPaise: cur.last_offer_paise, lastOfferKind: cur.last_offer_kind,
          capCounterUsed: !!cur.cap_counter_used, unclearCount: cur.unclear_count, timeAcked: !!cur.time_ack_sent, declineChecked: !!cur.decline_check_sent },
          interp, { ...JSON.parse(camp.terms_json), byKind: JSON.parse(cur.approved_terms_json || '{}') });
      }
      await this.db.run(`INSERT INTO interpretations(inbound_id, invite_pk, adapter, attempts, raw_json, validated_json, error, rule, decision_json, created_at) VALUES(?,?,?,?,?,?,?,?,?,?)`,
        inb.id, cur.pk, adapter, attempts, raw === null ? null : JSON.stringify(raw), interp ? JSON.stringify(interp) : null, interp ? null : err, decision.rule, JSON.stringify(decision), now);
      await this.db.run(`UPDATE inbound SET status='PROCESSED', invite_pk=?, match_method=? WHERE id=?`, cur.pk, m.method, inb.id);
      await this.apply(cur, camp, inb, fresh, decision, err);
    });
  }

  /** Thread headers for a creator email: reply to their message (latest, or the given one), referencing our opening. */
  private async threadHdrs(invitePk: number, inboundId?: number) {
    const opening = (await this.db.get(`SELECT message_id FROM outbound WHERE action_key = ?`, `OPENING:${invitePk}`))?.message_id ?? null;
    const inMsg = inboundId !== undefined
      ? (await this.db.get(`SELECT provider_id FROM inbound WHERE id = ?`, inboundId))?.provider_id
      : (await this.db.get(`SELECT provider_id FROM inbound WHERE invite_pk = ? ORDER BY id DESC LIMIT 1`, invitePk))?.provider_id;
    const inId = inMsg && inMsg.startsWith('<') ? inMsg : null;
    return { inReplyTo: inId ?? opening, references: [opening, inId].filter(Boolean).join(' ') || null };
  }

  private async creatorMailFor(inv: Row, camp: Row, kind: string, body: string, version: number, offerPaise: number | null, rule: string, inboundId?: number, deadline?: number) {
    return this.queue({ actionKey: `${kind}:${inv.pk}:v${version}`, campaignId: camp.id, invitePk: inv.pk, kind, audience: 'CREATOR', to: inv.creator_email,
      subject: T.creatorSubject(inv, camp), body, expectedVersion: version, deadline: deadline ?? camp.cutoff_at, offerPaise, rule,
      ...(await this.threadHdrs(inv.pk, inboundId)) });
  }

  /**
   * The manager resolves an escalated invitation from the console:
   * - approve: send the creator the approved wording (and a fee) in the same thread and reopen the negotiation;
   *   the creator's clear yes is still required. Only while the campaign's window is open.
   * - agreed:  the manager settled a fee directly with the creator → CONFIRMED at that fee (optional confirmation email).
   * - decline: close it DECLINED (optional polite closing email).
   * The fee is the manager's call (they own the budget), so it is not capped by the roster's max_fee.
   */
  async resolveEscalation(invitePk: number, r: { action: 'approve' | 'agreed' | 'decline'; wording?: string; feePaise?: number; notifyCreator?: boolean }):
    Promise<{ ok: true; state: string } | { ok: false; error: string }> {
    const now = this.clock.now();
    const inv = await this.db.get('SELECT * FROM invites WHERE pk = ?', invitePk);
    if (!inv) return { ok: false, error: 'invitation not found' };
    if (inv.state !== 'ESCALATED') return { ok: false, error: `This invitation is ${inv.state.toLowerCase().replace('_', ' ')}, not escalated` };
    const camp = await this.campaign(inv.campaign_id);
    const esc = JSON.parse(inv.escalation_json || '{}') as { conditions?: { kind: string; evidence: string }[] };
    const wording = (r.wording ?? '').trim();
    const fee = r.feePaise === undefined || r.feePaise === null ? null : Math.round(Number(r.feePaise));
    if (fee !== null && !(Number.isFinite(fee) && fee > 0)) return { ok: false, error: 'Enter a fee greater than zero' };
    const resolution = (extra: object) => JSON.stringify({ action: r.action, at: now, ...extra });
    const later = now + 24 * 60 * MIN; // resolution emails may go out after the window
    const notify = r.notifyCreator !== false;

    if (r.action === 'approve') {
      if (camp.status !== 'ACTIVE' || now >= camp.cutoff_at) return { ok: false, error: 'The two-hour window has closed. Record a fee you agreed directly, or decline.' };
      if ((esc.conditions ?? []).length && !wording) return { ok: false, error: 'Write the wording to send the creator about their question' };
      const offer = fee ?? inv.last_offer_paise ?? inv.standard_fee_paise;
      const approved = { ...JSON.parse(inv.approved_terms_json || '{}'), ...(wording ? Object.fromEntries((esc.conditions ?? []).map(c => [c.kind, wording])) : {}) };
      await this.db.tx(async () => {
        const v = await this.transition(inv, { state: 'NEGOTIATING', terminal_reason: null, closed_at: null, last_offer_paise: offer, last_offer_kind: 'MANAGER',
          approved_terms_json: JSON.stringify(approved), resolution_json: resolution({ wording, feePaise: offer }) });
        await this.creatorMailFor(inv, camp, 'MANAGER_OFFER', T.managerOffer(inv, camp, offer, wording || null), v, offer, 'manager approved → offer sent; creator\'s clear yes still required');
        await this.db.event(now, 'escalation_resolved', { action: 'approve', feePaise: offer, wording }, camp.id, inv.pk);
      });
      return { ok: true, state: 'NEGOTIATING' };
    }
    if (r.action === 'agreed') {
      if (fee === null) return { ok: false, error: 'Enter the fee you agreed with the creator' };
      await this.db.tx(async () => {
        const v = await this.transition(inv, { state: 'CONFIRMED', agreed_fee_paise: fee, terminal_reason: 'manager_agreed',
          consent_evidence: 'Agreed directly with the manager', resolution_json: resolution({ feePaise: fee, notified: notify }) });
        if (notify) await this.creatorMailFor(inv, camp, 'CONFIRMATION', T.confirmation(inv, camp, fee), v, fee, 'manager agreed the fee directly → CONFIRMED', undefined, later);
        await this.db.event(now, 'escalation_resolved', { action: 'agreed', feePaise: fee }, camp.id, inv.pk);
      });
      return { ok: true, state: 'CONFIRMED' };
    }
    if (r.action === 'decline') {
      await this.db.tx(async () => {
        const v = await this.transition(inv, { state: 'DECLINED', terminal_reason: 'manager_declined', resolution_json: resolution({ notified: notify }) });
        if (notify) await this.creatorMailFor(inv, camp, 'MANAGER_DECLINE', T.managerDecline(inv, camp), v, null, 'manager declined the creator\'s terms → DECLINED', undefined, later);
        await this.db.event(now, 'escalation_resolved', { action: 'decline' }, camp.id, inv.pk);
      });
      return { ok: true, state: 'DECLINED' };
    }
    return { ok: false, error: 'unknown action' };
  }

  private async apply(inv: Row, camp: Row, inb: Row, fresh: string, d: Decision, techError: string | null) {
    const now = this.clock.now();
    const creatorMail = (kind: string, body: string, version: number, offerPaise: number | null, rule: string) =>
      this.creatorMailFor(inv, camp, kind, body, version, offerPaise, rule, inb.id);

    await this.db.event(now, 'decision', { rule: d.rule, kind: d.kind, inboundId: inb.id }, camp.id, inv.pk);
    switch (d.kind) {
      case 'OPT_OUT':
        await this.suppress(inv.creator_email, inb.id, d.evidence);
        return;
      case 'CONFIRM': {
        const v = await this.transition(inv, { state: 'CONFIRMED', agreed_fee_paise: d.feePaise, consent_evidence: d.evidence, consent_message_id: inb.provider_id, terminal_reason: 'creator_assent' });
        await creatorMail('CONFIRMATION', T.confirmation(inv, camp, d.feePaise), v, d.feePaise, d.rule);
        return;
      }
      case 'DECLINE': {
        const v = await this.transition(inv, { state: 'DECLINED', terminal_reason: d.reason, unclear_count: d.reason === 'unclear_after_clarification' ? inv.unclear_count + 1 : inv.unclear_count });
        if (d.politeRefusal) await creatorMail('POLITE_REFUSAL', T.politeRefusal(inv, camp, inv.max_fee_paise), v, null, d.rule);
        if (d.closingThanks) await creatorMail('DECLINE_THANKS', T.declineThanks(inv, camp), v, null, d.rule);
        return;
      }
      case 'DECLINE_CHECK': {
        const v = await this.transition(inv, { decline_check_sent: 1 });
        await creatorMail('DECLINE_CHECK', T.declineCheck(inv, camp), v, null, d.rule);
        return;
      }
      case 'TIME_ACK': {
        const v = await this.transition(inv, { time_ack_sent: 1 });
        await creatorMail('TIME_ACK', T.needsTime(inv, camp, inv.last_offer_paise ?? inv.standard_fee_paise, camp.cutoff_at), v, inv.last_offer_paise, d.rule);
        return;
      }
      case 'WAIT':
        return; // already acknowledged; the decision is recorded and we wait for their answer
      case 'ESCALATE': {
        const ev = await this.transition(inv, { state: 'ESCALATED', terminal_reason: d.reason, escalation_json: JSON.stringify({ reason: d.reason, conditions: d.conditions, at: now }) });
        const tech = d.reason.startsWith('technical');
        const decision = tech
          ? 'The system could not interpret this reply (technical failure). Please read it and respond to the creator yourself. This is NOT a creator refusal or acceptance.'
          : `The creator raised terms the brief does not cover: ${d.conditions.map(c => c.kind).join(', ')}. Decide whether Glowleaf accepts, and on what terms.`;
        const detail = tech ? [`Technical error: ${techError ?? 'unknown'}`] : d.conditions.map(c => `${c.kind}: "${c.evidence}"`);
        await this.queue({ actionKey: `ESCALATION:${inv.pk}:v${ev}`, campaignId: camp.id, invitePk: inv.pk, kind: 'ESCALATION', audience: 'MANAGER', to: camp.report_email ?? camp.manager_email,
          subject: T.ESCALATION_SUBJECT(inv.invite_id), body: T.escalation({ inviteId: inv.invite_id, campaign: camp.name, creatorName: inv.creator_name, creatorEmail: inv.creator_email,
            creatorWords: fresh, lastOfferPaise: inv.last_offer_paise, decision, detail,
            resolveUrl: this.opts.publicUrl ? `${this.opts.publicUrl}/#/invite/${inv.pk}` : null }), deadline: camp.summary_due_at + 6 * 60 * MIN, rule: d.rule });
        return;
      }
      case 'OFFER': {
        const v = await this.transition(inv, { state: 'NEGOTIATING', last_offer_paise: d.offerPaise, last_offer_kind: d.offerKind, cap_counter_used: inv.cap_counter_used || d.offerKind === 'CAP' ? 1 : 0 });
        await creatorMail(d.offerKind === 'CAP' ? 'CAP_COUNTER' : 'OFFER', T.offer(inv, camp, d.offerPaise, d.offerKind, d.termsWording), v, d.offerPaise, d.rule);
        return;
      }
      case 'CLARIFY': {
        const v = await this.transition(inv, { unclear_count: inv.unclear_count + 1, clarification_sent: 1 });
        await creatorMail('CLARIFY', T.clarify(inv, camp, inv.last_offer_paise ?? inv.standard_fee_paise, d.about), v, inv.last_offer_paise, d.rule);
        return;
      }
    }
  }

  /** Versioned state transition. Returns the new version. */
  private async transition(inv: Row, patch: Record<string, any>): Promise<number> {
    const now = this.clock.now();
    const terminal = patch.state && TERMINAL.includes(patch.state);
    const sets = Object.keys(patch).map(k => `${k} = ?`);
    const r = await this.db.run(`UPDATE invites SET ${[...sets, 'version = version + 1', ...(terminal ? ['closed_at = ?'] : [])].join(', ')} WHERE pk = ? AND version = ?`,
      ...Object.values(patch), ...(terminal ? [now] : []), inv.pk, inv.version);
    if (r.changes !== 1) throw new Error(`Concurrent modification of invite ${inv.pk}`);
    if (patch.state && patch.state !== inv.state) await this.db.event(now, 'state', { from: inv.state, to: patch.state, reason: patch.terminal_reason ?? null }, inv.campaign_id, inv.pk);
    inv.version += 1; Object.assign(inv, patch);
    return inv.version;
  }

  /** Global suppression by normalized address: cancel queued contact everywhere, close active invites. Prior results preserved. */
  async suppress(email: string, inboundId: number | null, evidence: string) {
    const now = this.clock.now();
    email = normEmail(email);
    await this.db.run(`INSERT INTO suppressions(email, created_at, source_inbound_id, evidence) VALUES(?,?,?,?) ON CONFLICT DO NOTHING`, email, now, inboundId, evidence);
    const c = await this.db.run(`UPDATE outbound SET status='CANCELLED', status_detail='recipient opted out' WHERE audience='CREATOR' AND to_addr = ? AND status = 'QUEUED'`, email);
    for (const inv of await this.db.all(`SELECT * FROM invites WHERE creator_email = ? AND state IN ('AWAITING_REPLY','NEGOTIATING')`, email)) {
      await this.transition(inv, { state: 'DECLINED', terminal_reason: 'opt_out' });
    }
    await this.db.event(now, 'suppressed', { email, cancelledQueued: c.changes, evidence });
  }

  /** Change where a campaign's report goes. Only before the summary is queued; already-queued escalations follow too. */
  async setReportEmail(campaignId: number, email: string): Promise<{ ok: true } | { ok: false; error: string }> {
    const addr = normEmail(email ?? '');
    if (!isEmail(addr)) return { ok: false, error: `"${email}" is not a valid email address` };
    const camp = await this.db.get('SELECT * FROM campaigns WHERE id = ?', campaignId);
    if (!camp) return { ok: false, error: 'campaign not found' };
    if (camp.status !== 'ACTIVE') return { ok: false, error: 'The summary has already been sent for this campaign' };
    await this.db.tx(async () => {
      await this.db.run('UPDATE campaigns SET report_email = ? WHERE id = ?', addr, campaignId);
      await this.db.run(`UPDATE outbound SET to_addr = ? WHERE campaign_id = ? AND audience = 'MANAGER' AND kind = 'ESCALATION' AND status = 'QUEUED'`, addr, campaignId);
      await this.db.event(this.clock.now(), 'report_email_changed', { from: camp.report_email ?? camp.manager_email, to: addr }, campaignId);
    });
    return { ok: true };
  }

  /**
   * Permanently delete a campaign: its roster uploads, invitations, queued and sent email records, the replies
   * matched to it and their readings, and its events. Emails already delivered stay in the recipients' inboxes;
   * later replies to those threads match nothing and are ignored. Opt-outs are kept (they protect the creator).
   */
  async deleteCampaign(campaignId: number): Promise<{ ok: true; deleted: Record<string, number> } | { ok: false; error: string }> {
    const camp = await this.db.get('SELECT id, name FROM campaigns WHERE id = ?', campaignId);
    if (!camp) return { ok: false, error: 'campaign not found' };
    const deleted: Record<string, number> = {};
    await this.db.tx(async () => {
      const pks = `SELECT pk FROM invites WHERE campaign_id = ?`;
      deleted.interpretations = (await this.db.run(`DELETE FROM interpretations WHERE invite_pk IN (${pks})`, campaignId)).changes;
      deleted.replies = (await this.db.run(`DELETE FROM inbound WHERE invite_pk IN (${pks})`, campaignId)).changes;
      deleted.emails = (await this.db.run(`DELETE FROM outbound WHERE campaign_id = ?`, campaignId)).changes;
      deleted.events = (await this.db.run(`DELETE FROM events WHERE campaign_id = ?`, campaignId)).changes;
      deleted.invites = (await this.db.run(`DELETE FROM invites WHERE campaign_id = ?`, campaignId)).changes;
      deleted.uploads = (await this.db.run(`DELETE FROM uploads WHERE campaign_id = ?`, campaignId)).changes;
      await this.db.run(`DELETE FROM campaigns WHERE id = ?`, campaignId);
      await this.db.event(this.clock.now(), 'campaign_deleted', { campaignId, name: camp.name, ...deleted });
    });
    return { ok: true, deleted };
  }

  async isSuppressed(email: string) { return !!(await this.db.get('SELECT 1 FROM suppressions WHERE email = ?', normEmail(email))); }

  // ---------------------------------------------------------------- timers
  async timers() {
    const now = this.clock.now();
    for (const camp of await this.db.all(`SELECT * FROM campaigns WHERE status = 'ACTIVE'`)) {
      await this.db.tx(async () => {
        if (now >= camp.remind_at && now < camp.cutoff_at) {
          for (const inv of await this.db.all(`SELECT * FROM invites WHERE campaign_id = ? AND state = 'AWAITING_REPLY' AND human_replied = 0 AND reminder_queued = 0`, camp.id)) {
            if (await this.isSuppressed(inv.creator_email)) continue;
            await this.db.run('UPDATE invites SET reminder_queued = 1 WHERE pk = ?', inv.pk);
            const opening = (await this.db.get(`SELECT message_id FROM outbound WHERE action_key = ?`, `OPENING:${inv.pk}`))?.message_id ?? null;
            await this.queue({ actionKey: `REMINDER:${inv.pk}`, campaignId: camp.id, invitePk: inv.pk, kind: 'REMINDER', audience: 'CREATOR', to: inv.creator_email,
              subject: T.creatorSubject(inv, camp), body: T.reminder(inv, camp, inv.last_offer_paise ?? inv.standard_fee_paise), expectedVersion: inv.version,
              deadline: camp.cutoff_at, inReplyTo: opening, references: opening, offerPaise: inv.last_offer_paise, rule: 'silence at T+60 → one reminder' });
          }
        }
        if (now >= camp.cutoff_at) {
          for (const inv of await this.db.all(`SELECT * FROM invites WHERE campaign_id = ? AND state IN ('AWAITING_REPLY','NEGOTIATING')`, camp.id)) {
            if (inv.decline_check_sent) await this.transition(inv, { state: 'DECLINED', terminal_reason: 'creator_declined' }); // said no, didn't reopen
            else if (inv.human_replied) await this.transition(inv, { state: 'DECLINED', terminal_reason: 'offer_expired_without_assent' });
            else await this.transition(inv, { state: 'NO_RESPONSE', terminal_reason: 'no_human_reply' });
          }
        }
      });
    }
  }

  async summaries() {
    const now = this.clock.now();
    for (const camp of await this.db.all(`SELECT * FROM campaigns WHERE status = 'ACTIVE'`)) {
      await this.db.tx(async () => {
        // Unresolved escalations hold the summary until the cutoff, so it can carry the manager's decision.
        const open = (await this.db.get(`SELECT COUNT(*) AS n FROM invites WHERE campaign_id = ? AND (state IN ('AWAITING_REPLY','NEGOTIATING') OR (state = 'ESCALATED' AND ? < ?))`,
          camp.id, now, camp.cutoff_at))!.n;
        if (open > 0) return;
        const rows = await this.db.all(`SELECT invite_id, state, agreed_fee_paise, creator_name, creator_email, deliverables, post_deadline, standard_fee_paise, last_offer_paise, terminal_reason
          FROM invites WHERE campaign_id = ? ORDER BY row_order`, camp.id) as any[];
        await this.queue({ actionKey: `SUMMARY:${camp.id}`, campaignId: camp.id, kind: 'SUMMARY', audience: 'MANAGER', to: camp.report_email ?? camp.manager_email,
          subject: T.SUMMARY_SUBJECT, body: T.summaryBody(rows, { name: camp.run > 1 ? `${camp.name} (run ${camp.run})` : camp.name, product: camp.product }), deadline: camp.summary_due_at + 6 * 60 * MIN, rule: 'all invitations terminal → one summary' });
        await this.db.run(`UPDATE campaigns SET status='COMPLETE', summary_queued_at=?, completed_at=? WHERE id=?`, now, now, camp.id);
        await this.db.event(now, 'campaign_complete', { lines: rows.length }, camp.id);
      });
    }
  }

  // ---------------------------------------------------------------- outbound
  async queue(o: { actionKey: string; campaignId?: number | null; invitePk?: number | null; kind: string; audience: 'CREATOR' | 'MANAGER'; to: string; subject: string; body: string;
    inReplyTo?: string | null; references?: string | null; expectedVersion?: number | null; deadline?: number | null; offerPaise?: number | null; rule?: string }) {
    const now = this.clock.now();
    const mid = `<gl-${crypto.createHash('sha1').update(o.actionKey).digest('hex').slice(0, 24)}@${this.opts.mailDomain}>`;
    const r = await this.db.run(`INSERT INTO outbound(action_key, campaign_id, invite_pk, kind, audience, to_addr, subject, body, message_id, in_reply_to, references_hdr,
      expected_version, status, next_attempt_at, deadline_at, offer_paise, rule, created_at, seq) VALUES(?,?,?,?,?,?,?,?,?,?,?,?, 'QUEUED', ?,?,?,?,?,?) ON CONFLICT DO NOTHING`,
      o.actionKey, o.campaignId ?? null, o.invitePk ?? null, o.kind, o.audience, normEmail(o.to), o.subject, o.body, mid, o.inReplyTo ?? null, o.references ?? null,
      o.expectedVersion ?? null, now, o.deadline ?? null, o.offerPaise ?? null, o.rule ?? null, now, await this.db.seq());
    if (r.changes === 0) await this.db.event(now, 'duplicate_action_suppressed', { actionKey: o.actionKey }, o.campaignId, o.invitePk);
    return r.changes === 1;
  }

  /** Re-check everything right before handing a message to the provider. */
  private async guard(o: Row): Promise<string | null> {
    if (o.audience === 'CREATOR' && await this.isSuppressed(o.to_addr)) return 'recipient opted out';
    if (!o.invite_pk) return null;
    const inv = await this.invite(o.invite_pk);
    if (CREATOR_GUARDED.includes(o.kind) || o.kind === 'CAP_COUNTER') {
      if (!OPEN_STATES.includes(inv.state)) return `obsolete: invite is ${inv.state}`;
      if (inv.version !== o.expected_version) return `obsolete: invite moved to v${inv.version}`;
      if (o.kind === 'REMINDER' && inv.human_replied) return 'obsolete: creator already replied';
    }
    if (o.kind === 'CONFIRMATION' && inv.state !== 'CONFIRMED') return `invite is ${inv.state}, not CONFIRMED`;
    if (o.kind === 'POLITE_REFUSAL' && !(inv.state === 'DECLINED' && inv.terminal_reason === 'above_cap_after_counter')) return 'refusal no longer matches invite state';
    if (o.kind === 'DECLINE_THANKS' && !(inv.state === 'DECLINED' && inv.terminal_reason === 'creator_declined')) return 'thank-you no longer matches invite state';
    if (o.kind === 'MANAGER_DECLINE' && !(inv.state === 'DECLINED' && inv.terminal_reason === 'manager_declined')) return 'decline no longer matches invite state';
    if (o.kind === 'ESCALATION' && inv.state !== 'ESCALATED') return 'invite not escalated';
    return null;
  }

  async dispatch() {
    const now = this.clock.now();
    // Crash recovery: anything left SENDING was interrupted mid-send → its outcome is uncertain.
    await this.db.run(`UPDATE outbound SET status='UNCERTAIN', status_detail='worker restarted during send' WHERE status='SENDING'`);
    for (const o of await this.db.all(`SELECT * FROM outbound WHERE status='UNCERTAIN' ORDER BY id`)) {
      const r = await this.transport.reconcile(o.message_id).catch(() => 'unknown' as const);
      if (r === 'sent') await this.db.run(`UPDATE outbound SET status='SENT', sent_at=?, provider_receipt=COALESCE(provider_receipt,'reconciled: found at provider'), status_detail='reconciled' WHERE id=?`, now, o.id);
      else if (r === 'not_found') await this.db.run(`UPDATE outbound SET status='QUEUED', status_detail='reconciled: provider has no copy; safe to retry' WHERE id=?`, o.id);
      else if (o.deadline_at && now > o.deadline_at) await this.db.run(`UPDATE outbound SET status='FAILED', status_detail='delivery uncertain; not retried to avoid duplicates' WHERE id=?`, o.id);
    }
    const queued = await this.db.all(`SELECT * FROM outbound WHERE status='QUEUED' AND next_attempt_at <= ? ORDER BY id`, now);
    for (const q of queued) {
      const go = await this.db.tx(async () => {
        const o = (await this.db.get('SELECT * FROM outbound WHERE id = ?', q.id))!;
        if (o.status !== 'QUEUED') return null;
        const why = await this.guard(o);
        if (why) { await this.db.run(`UPDATE outbound SET status='CANCELLED', status_detail=? WHERE id=?`, why, o.id); await this.db.event(now, 'send_cancelled', { kind: o.kind, why }, o.campaign_id, o.invite_pk); return null; }
        await this.db.run(`UPDATE outbound SET status='SENDING', attempts=attempts+1 WHERE id=?`, o.id);
        return o;
      });
      if (!go) continue;
      try {
        const res = await this.transport.send({ from: this.opts.systemFrom, to: go.to_addr, subject: go.subject, text: go.body, messageId: go.message_id, inReplyTo: go.in_reply_to, references: go.references_hdr });
        await this.db.run(`UPDATE outbound SET status='SENT', sent_at=?, provider_receipt=?, status_detail=NULL WHERE id=?`, this.clock.now(), res.receipt, go.id);
        this.health.lastSendError = null;
      } catch (e) {
        const msg = (e as Error).message;
        this.health.lastSendError = `${new Date(now).toISOString()} ${msg}`;
        if (e instanceof UncertainSendError) {
          await this.db.run(`UPDATE outbound SET status='UNCERTAIN', status_detail=? WHERE id=?`, `uncertain: ${msg}`, go.id);
        } else {
          const attempts = go.attempts + 1;
          const next = now + Math.min(2 ** attempts, 16) * MIN;
          const giveUp = attempts >= (this.opts.maxSendAttempts ?? 5) || (go.deadline_at && next > go.deadline_at);
          await this.db.run(`UPDATE outbound SET status=?, status_detail=?, next_attempt_at=? WHERE id=?`, giveUp ? 'FAILED' : 'QUEUED',
            `${e instanceof SendRejectedError ? 'rejected' : 'error'}: ${msg}`, next, go.id);
        }
        await this.db.event(now, 'send_error', { kind: go.kind, to: go.to_addr, error: msg }, go.campaign_id, go.invite_pk);
      }
    }
  }

  // ---------------------------------------------------------------- reads
  async campaign(id: number) { return (await this.db.get('SELECT * FROM campaigns WHERE id = ?', id))!; }
  async invite(pk: number) { return (await this.db.get('SELECT * FROM invites WHERE pk = ?', pk))!; }

  async nextDueAt(): Promise<number | null> {
    const now = this.clock.now();
    const c = (await this.db.all(`SELECT remind_at, cutoff_at FROM campaigns WHERE status='ACTIVE'`)).flatMap(r => [r.remind_at, r.cutoff_at]);
    const o = (await this.db.all(`SELECT next_attempt_at FROM outbound WHERE status='QUEUED'`)).map(r => r.next_attempt_at);
    const fut = [...c, ...o].filter(t => t > now);
    return fut.length ? Math.min(...fut) : null;
  }
}

function cleanTerms(t?: ApprovedTerms): ApprovedTerms {
  const out: ApprovedTerms = {};
  for (const k of ['exclusivity', 'ad_reuse', 'payment_terms'] as const) if (t?.[k]?.trim()) out[k] = t[k]!.trim();
  return out;
}
