// Read models for the manager/operator UI.
import type { App } from './app.js';
import { formatInr } from './money.js';

const inr = (p: number | null) => (p === null || p === undefined ? null : formatInr(p));
const iso = (t: number | null) => (t ? new Date(t).toISOString() : null);

export async function stateView(app: App) {
  const { db, clock, engine, cfg } = app;
  const now = clock.now();
  const campaigns = await db.all(`SELECT c.*, (SELECT COUNT(*) FROM invites i WHERE i.campaign_id = c.id) AS invites,
      (SELECT COUNT(*) FROM invites i WHERE i.campaign_id = c.id AND i.state IN ('AWAITING_REPLY','NEGOTIATING')) AS open,
      (SELECT COUNT(*) FROM invites i WHERE i.campaign_id = c.id AND i.state = 'CONFIRMED') AS confirmed,
      (SELECT COALESCE(SUM(agreed_fee_paise), 0) FROM invites i WHERE i.campaign_id = c.id AND i.state = 'CONFIRMED') AS spend
      FROM campaigns c ORDER BY c.id DESC`);
  const uploads = await db.all(`SELECT id, received_at, uploader_email, filename, result, campaign_id, errors_json FROM uploads ORDER BY id DESC LIMIT 20`);
  const suppressions = await db.all(`SELECT email, created_at, evidence FROM suppressions ORDER BY created_at DESC`);
  return {
    modes: {
      mail: app.transport.mode, mailLabel: app.transport.label,
      ai: app.interpreter.name, aiLabel: app.interpreter.label,
      clock: clock.mode,
      worker: process.env.VERCEL ? 'on-request' : 'loop',
    },
    // Connection status only. Tokens never leave the server.
    gmail: app.oauth ? {
      configured: app.oauth.configured, connected: app.oauth.connected, account: app.oauth.account,
      connectedAt: iso(app.oauth.connectedAt), redirectUri: cfg.google.redirectUri,
    } : null,
    mailReady: app.transport.ready?.() ?? true,
    now: iso(now),
    nextDueAt: iso(await engine.nextDueAt()),
    health: engine.health,
    operatorEmail: cfg.operatorEmail,
    timing: cfg.timing,
    campaigns: campaigns.map(c => ({
      id: c.id, name: c.run > 1 ? `${c.name} (run ${c.run})` : c.name, run: c.run, manager: c.manager_email, reportEmail: c.report_email ?? c.manager_email, product: c.product, status: c.status, invites: c.invites, open: c.open,
      confirmed: c.confirmed, spend: inr(c.spend),
      uploadAt: iso(c.upload_at), remindAt: iso(c.remind_at), cutoffAt: iso(c.cutoff_at), summaryDueAt: iso(c.summary_due_at),
      elapsedMin: Math.round((now - c.upload_at) / 60000), completedAt: iso(c.completed_at), terms: JSON.parse(c.terms_json),
    })),
    uploads: uploads.map(u => ({ ...u, received_at: iso(u.received_at), errors: u.errors_json ? JSON.parse(u.errors_json) : null })),
    suppressions: suppressions.map(s => ({ ...s, created_at: iso(s.created_at) })),
    dashboard: await dashboardView(app),
  };
}

/** Totals across every campaign for the Overview dashboard. Only counts and sums of real records. */
export async function dashboardView(app: App) {
  const { db } = app;
  const inv = (await db.get(`SELECT COUNT(*) AS total,
      COUNT(*) FILTER (WHERE state = 'CONFIRMED') AS confirmed,
      COUNT(*) FILTER (WHERE state IN ('AWAITING_REPLY','NEGOTIATING')) AS open,
      COUNT(*) FILTER (WHERE state = 'AWAITING_REPLY') AS awaiting,
      COUNT(*) FILTER (WHERE state = 'NEGOTIATING') AS negotiating,
      COUNT(*) FILTER (WHERE state = 'DECLINED') AS declined,
      COUNT(*) FILTER (WHERE state = 'NO_RESPONSE') AS no_response,
      COUNT(*) FILTER (WHERE state = 'ESCALATED') AS escalated,
      COUNT(*) FILTER (WHERE human_replied = 1) AS replied,
      COALESCE(SUM(agreed_fee_paise) FILTER (WHERE state = 'CONFIRMED'), 0) AS spend,
      COALESCE(SUM(standard_fee_paise) FILTER (WHERE state = 'CONFIRMED'), 0) AS standard
    FROM invites`))!;
  const out = await db.all(`SELECT status, COUNT(*) AS n FROM outbound GROUP BY status`);
  const n = (s: string) => Number(out.find(o => o.status === s)?.n ?? 0);
  const replies = Number((await db.get(`SELECT COUNT(*) AS n FROM inbound WHERE status = 'PROCESSED'`))!.n);
  return {
    campaigns: Number((await db.get(`SELECT COUNT(*) AS n FROM campaigns`))!.n),
    creators: inv.total, confirmed: inv.confirmed, open: inv.open, replied: inv.replied,
    outcomes: { confirmed: inv.confirmed, negotiating: inv.negotiating, awaiting: inv.awaiting, declined: inv.declined, noResponse: inv.no_response, escalated: inv.escalated },
    spend: inr(inv.spend), spendPaise: inv.spend,
    avgDeal: inv.confirmed ? inr(Math.round(inv.spend / inv.confirmed)) : null,
    standardOfConfirmed: inr(inv.standard), aboveStandard: inr(inv.spend - inv.standard), aboveStandardPaise: inv.spend - inv.standard,
    emails: { sent: n('SENT'), waiting: n('QUEUED') + n('SENDING') + n('UNCERTAIN'), failed: n('FAILED'), cancelled: n('CANCELLED'), repliesRead: replies },
  };
}

export async function campaignView(app: App, id: number) {
  const { db } = app;
  const invites = await db.all(`SELECT * FROM invites WHERE campaign_id = ? ORDER BY row_order`, id);
  return {
    invites: await Promise.all(invites.map(async i => ({
      pk: i.pk, inviteId: i.invite_id, creator: i.creator_name, email: i.creator_email, state: i.state, version: i.version,
      standard: inr(i.standard_fee_paise), lastOffer: inr(i.last_offer_paise), lastOfferKind: i.last_offer_kind, agreed: inr(i.agreed_fee_paise),
      reason: i.terminal_reason, capCounterUsed: !!i.cap_counter_used, clarificationSent: !!i.clarification_sent, humanReplied: !!i.human_replied,
      lastStep: (await db.get(`SELECT kind, status FROM outbound WHERE invite_pk = ? AND audience = 'CREATOR' ORDER BY id DESC LIMIT 1`, i.pk)) ?? null,
    }))),
    outbound: (await db.all(`SELECT * FROM outbound WHERE campaign_id = ? ORDER BY id`, id)).map(outView),
    events: (await db.all(`SELECT * FROM events WHERE campaign_id = ? OR campaign_id IS NULL ORDER BY id DESC LIMIT 80`, id)).map(e => ({ ...e, at: iso(e.at), detail: JSON.parse(e.detail_json || '{}') })),
  };
}

function outView(o: any) {
  return { id: o.id, kind: o.kind, audience: o.audience, to: o.to_addr, subject: o.subject, body: o.body, status: o.status, detail: o.status_detail,
    attempts: o.attempts, messageId: o.message_id, receipt: o.provider_receipt, rule: o.rule, offer: inr(o.offer_paise), createdAt: iso(o.created_at), sentAt: iso(o.sent_at) };
}

/** Everything for one invitation, in time order: offers, replies, extracted evidence, applied rule, sends, final status. */
export async function inviteView(app: App, pk: number) {
  const { db } = app;
  const inv = await db.get('SELECT * FROM invites WHERE pk = ?', pk);
  if (!inv) return null;
  const timeline: any[] = [];
  for (const o of await db.all(`SELECT * FROM outbound WHERE invite_pk = ? ORDER BY id`, pk)) timeline.push({ t: o.created_at, seq: o.seq, type: 'outbound', ...outView(o) });
  for (const m of await db.all(`SELECT * FROM inbound WHERE invite_pk = ? ORDER BY id`, pk)) {
    const interp = await db.get(`SELECT * FROM interpretations WHERE inbound_id = ?`, m.id);
    timeline.push({
      t: m.received_at, seq: m.seq, type: 'inbound', from: m.from_addr, subject: m.subject, body: m.body, fresh: m.fresh_text, status: m.status, note: m.note, match: m.match_method,
      interpretation: interp ? { adapter: interp.adapter, attempts: interp.attempts, validated: interp.validated_json ? JSON.parse(interp.validated_json) : null,
        raw: interp.raw_json ? JSON.parse(interp.raw_json) : null, error: interp.error, rule: interp.rule, decision: JSON.parse(interp.decision_json) } : null,
    });
  }
  for (const e of await db.all(`SELECT * FROM events WHERE invite_pk = ? AND type = 'state' ORDER BY id`, pk)) timeline.push({ t: e.at, seq: e.seq, type: 'state', ...JSON.parse(e.detail_json) });
  timeline.sort((a, b) => a.t - b.t || (a.seq ?? 0) - (b.seq ?? 0));
  return {
    invite: { pk: inv.pk, inviteId: inv.invite_id, creator: inv.creator_name, email: inv.creator_email, state: inv.state, reason: inv.terminal_reason,
      standard: inr(inv.standard_fee_paise), lastOffer: inr(inv.last_offer_paise), agreed: inr(inv.agreed_fee_paise), consent: inv.consent_evidence,
      deliverables: inv.deliverables, postDeadline: inv.post_deadline, campaignId: inv.campaign_id,
      max: inr(inv.max_fee_paise), lastOfferRupees: inv.last_offer_paise !== null ? inv.last_offer_paise / 100 : null,
      escalation: inv.escalation_json ? JSON.parse(inv.escalation_json) : null,
      resolution: inv.resolution_json ? JSON.parse(inv.resolution_json) : null,
      windowOpen: await (async () => { const c = await db.get('SELECT status, cutoff_at FROM campaigns WHERE id = ?', inv.campaign_id); return !!c && c.status === 'ACTIVE' && app.clock.now() < c.cutoff_at; })() },
    timeline: timeline.map(x => ({ ...x, t: iso(x.t) })),
    lastCreatorFacing: (await db.get(`SELECT subject, message_id FROM outbound WHERE invite_pk = ? AND audience='CREATOR' AND status='SENT' ORDER BY id DESC LIMIT 1`, pk)) ?? null,
  };
}

export async function mailboxView(app: App) {
  return (await app.db.all(`SELECT * FROM local_mail ORDER BY id DESC LIMIT 200`)).map(m => ({ ...m, date: iso(m.date_ms) }));
}
