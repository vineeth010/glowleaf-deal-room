// Every commercial sentence a creator or manager receives is written here, in code.
import { formatInr, formatPlain } from './money.js';
import type { ValidationError } from './workbook.js';

export interface InviteView {
  invite_id: string; creator_name: string; creator_email: string; deliverables: string; post_deadline: string;
  standard_fee_paise: number;
}
export interface CampaignView { name: string; product: string | null; manager_email: string }

const fmtDate = (iso: string) => {
  const d = new Date(iso + 'T00:00:00Z');
  return `${d.getUTCDate()} ${d.toLocaleString('en-GB', { month: 'long', timeZone: 'UTC' })} ${d.getUTCFullYear()} (${iso})`;
};
// Creator emails follow the brand's own voice: first name, warm, the whole offer in one sentence, a simple way to say yes.
const sign = '\n\nWarmly,\nGlowleaf Partnerships';
const first = (inv: InviteView) => inv.creator_name.trim().split(/\s+/)[0] || inv.creator_name;
/** "1 Reel and 2 Stories, with a posting deadline of 2026-12-15" */
const terms = (inv: InviteView) => `${inv.deliverables}, with a posting deadline of ${inv.post_deadline}`;

export const creatorSubject = (inv: InviteView, c: CampaignView) => `[${inv.invite_id}] Glowleaf collaboration: ${c.name}`;

export function opening(inv: InviteView, c: CampaignView) {
  return `Hi ${first(inv)},

We love your content and would be thrilled to have you join our ${c.name} campaign!

We are offering a fee of ${formatInr(inv.standard_fee_paise)} for ${terms(inv)}. We think your audience will truly adore ${c.product ? c.product : 'this product'} and can't wait to see what you create.

If you're interested, please reply to this email to accept, and we will share the next steps.${sign}`;
}

export function reminder(inv: InviteView, c: CampaignView, offerPaise: number) {
  return `Hi ${first(inv)},

Just a quick reminder about our ${c.name} campaign. We'd still love to have you on board!

The offer is a fee of ${formatInr(offerPaise)} for ${terms(inv)}.

If you're interested, simply reply to this email to accept, or let us know if it's not for you this time.${sign}`;
}

export function offer(inv: InviteView, c: CampaignView, offerPaise: number, kind: 'REQUESTED' | 'CAP' | 'STANDARD_REAFFIRM' | 'TERMS', termsWording?: { text: string }[]) {
  const answer = termsWording?.length ? `On your question: ${termsWording.map(t => t.text).join(' ')}\n\n` : '';
  const lead = {
    REQUESTED: `Thanks so much for getting back to us! We'd be happy to go with ${formatInr(offerPaise)}.`,
    CAP: `Thanks so much for getting back to us. The most we're able to offer for this collaboration is ${formatInr(offerPaise)}, and we'd really love to make it work.`,
    STANDARD_REAFFIRM: `Thanks so much for getting back to us! Our fee for this collaboration is ${formatInr(offerPaise)}.`,
    TERMS: `Thanks so much for your question!`,
  }[kind];
  return `Hi ${first(inv)},

${lead}

${answer}So the offer for our ${c.name} campaign is a fee of ${formatInr(offerPaise)} for ${terms(inv)}.

If that works for you, please reply to this email to accept, and we will share the next steps.${sign}`;
}

export function clarify(inv: InviteView, c: CampaignView, offerPaise: number, about: 'fee' | 'general') {
  const q = about === 'fee'
    ? `Thanks for your reply! We just want to make sure we've understood the fee you have in mind. Could you confirm it as a single amount in rupees?`
    : `Thanks for your reply! We just want to make sure we've understood: would you like to go ahead?`;
  return `Hi ${first(inv)},

${q}

The current offer for our ${c.name} campaign is a fee of ${formatInr(offerPaise)} for ${terms(inv)}. A simple "Yes" to accept or "No" to pass is perfect.${sign}`;
}

export function confirmation(inv: InviteView, c: CampaignView, feePaise: number) {
  return `Hi ${first(inv)},

Wonderful, you're confirmed for our ${c.name} campaign!

To recap: a fee of ${formatInr(feePaise)} for ${terms(inv)}. Our brand manager will be in touch shortly with the next steps. We can't wait to see what you create.${sign}`;
}

/** "1 December at 3:04 pm IST": when the offer window closes, in Indian time. */
export function closesAt(ms: number) {
  const d = new Date(ms);
  const day = d.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'long' });
  const time = d.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', hour: 'numeric', minute: '2-digit', hour12: true }).toLowerCase();
  return `${time} IST on ${day}`;
}

/** The creator is interested but needs time: no pressure, ask when they expect to decide, say how long the offer stays open. */
export function needsTime(inv: InviteView, c: CampaignView, offerPaise: number, closesAtMs: number) {
  return `Hi ${first(inv)},

Of course, take the time you need, and thank you for letting us know you're interested!

Could you let us know roughly when you expect to get back to us? Our offer of ${formatInr(offerPaise)} for ${terms(inv)} stays open until ${closesAt(closesAtMs)}. Whenever your thoughts are clear, just reply to this email.${sign}`;
}

/** First refusal: thank them, and gently check whether the fee or the timing is the problem. No reply needed if it's a firm no. */
export function declineCheck(inv: InviteView, c: CampaignView) {
  return `Hi ${first(inv)},

Thank you for letting us know, and for considering our ${c.name} campaign.

Before we close this one, could we ask what didn't work for you? If it's the fee or the timing, just reply and we'll see what we can do. If it's simply not the right fit this time, there's no need to reply and we'll close it on our side.${sign}`;
}

/** Refusal confirmed after the check-in. */
export function declineThanks(inv: InviteView, c: CampaignView) {
  return `Hi ${first(inv)},

Thank you for getting back to us, we completely understand. We've closed this one for our ${c.name} campaign.

We truly love your content and hope to work together on a future campaign.${sign}`;
}

export function politeRefusal(inv: InviteView, c: CampaignView, maxPaise: number) {
  return `Hi ${first(inv)},

Thank you so much for considering our ${c.name} campaign. Unfortunately we're not able to go above ${formatInr(maxPaise)} for this collaboration, so we'll have to leave this one here.

We truly love your content and hope to work together on a future campaign.${sign}`;
}

/** After the manager approves the creator's terms: their answer, the full offer, and a simple way to accept. */
export function managerOffer(inv: InviteView, c: CampaignView, offerPaise: number, wording: string | null) {
  return `Hi ${first(inv)},

Thank you so much for your patience while we checked with our team!

${wording ? `On your question: ${wording}\n\n` : ''}So the offer for our ${c.name} campaign is a fee of ${formatInr(offerPaise)} for ${terms(inv)}.

If that works for you, please reply to this email to accept, and we will share the next steps.${sign}`;
}

/** The manager could not accept the creator's terms. */
export function managerDecline(inv: InviteView, c: CampaignView) {
  return `Hi ${first(inv)},

Thank you so much for your patience while we checked with our team. Unfortunately we're not able to accommodate this for our ${c.name} campaign, so we'll have to leave this one here.

We truly love your content and hope to work together on a future campaign.${sign}`;
}

export const ESCALATION_SUBJECT =(inviteId: string) => `ESCALATION [${inviteId}]`;
export function escalation(p: {
  inviteId: string; campaign: string; creatorName: string; creatorEmail: string; creatorWords: string;
  lastOfferPaise: number | null; decision: string; detail: string[]; resolveUrl?: string | null;
}) {
  return `Invitation ${p.inviteId} needs your decision. The desk has paused this conversation (ESCALATED) and sent the creator nothing further.

How to resolve it${p.resolveUrl ? `: ${p.resolveUrl}` : ' (open this creator in the console)'}
- Approve: write the wording to send about their question (and the fee); the desk sends it in the same thread and waits for their yes.
- Agreed directly: if you settled it with the creator yourself, record the fee; it counts as confirmed.
- Decline: the desk sends the creator a polite closing note.

Campaign: ${p.campaign}
Creator: ${p.creatorName} <${p.creatorEmail}>
Last offer sent: ${p.lastOfferPaise !== null ? formatInr(p.lastOfferPaise) : 'none'}

Decision needed: ${p.decision}
${p.detail.map(d => `- ${d}`).join('\n')}

Creator's words (fresh text of their reply):
"""
${p.creatorWords}
"""

No commitment on fee or rights has been made to the creator.`;
}

export const SUMMARY_SUBJECT = 'Creator outreach summary';
/** The "INV-001 | CONFIRMED | 12000" block at the top of a summary email. */
export const summaryStatusLines = (body: string) => body.split('\n\n')[0];

export type SummaryRow = {
  invite_id: string; state: string; agreed_fee_paise: number | null;
  creator_name?: string; creator_email?: string; deliverables?: string; post_deadline?: string;
  standard_fee_paise?: number; last_offer_paise?: number | null; terminal_reason?: string | null;
};

const STATE_TEXT: Record<string, string> = {
  AWAITING_REPLY: 'Awaiting reply', NEGOTIATING: 'Negotiating', CONFIRMED: 'Confirmed', DECLINED: 'Declined', NO_RESPONSE: 'No response', ESCALATED: 'Escalated - needs your decision' };
const REASON_TEXT: Record<string, string> = {
  creator_assent: 'the creator accepted in writing',
  creator_declined: 'the creator said no',
  opt_out: 'the creator asked not to be emailed again',
  opt_out_suppressed_before_upload: 'the creator had already opted out',
  above_cap_after_counter: 'the creator wanted more than the maximum after our final counter',
  unclear_after_clarification: 'the reply was still unclear after one clarification',
  offer_expired_without_assent: 'the window closed before the creator accepted',
  no_human_reply: 'no reply within the window',
  material_condition: 'the creator raised terms the brief does not cover (see the ESCALATION email)',
  'technical:interpretation_failed': 'the reply could not be read automatically (see the ESCALATION email)',
  manager_agreed: 'agreed directly with the manager after an escalation',
  manager_declined: "the manager declined the creator's terms",
};

/**
 * The required status lines come first, exactly "INV-001 | CONFIRMED | 12000", one per invitation in roster order.
 * The deal details for the manager follow after a blank line.
 */
export function summaryBody(rows: SummaryRow[], c?: { name: string; product?: string | null }) {
  const lines = rows.map(r => `${r.invite_id} | ${r.state} | ${r.state === 'CONFIRMED' && r.agreed_fee_paise !== null ? formatPlain(r.agreed_fee_paise) : '-'}`).join('\n');
  if (!c) return lines;
  const confirmed = rows.filter(r => r.state === 'CONFIRMED' && r.agreed_fee_paise !== null);
  const total = confirmed.reduce((s, r) => s + r.agreed_fee_paise!, 0);
  const count = (st: string) => rows.filter(r => r.state === st).length;
  const head = [
    'DEAL DETAILS',
    '',
    `Campaign:            ${c.name}`,
    ...(c.product ? [`Product:             ${c.product}`] : []),
    `Creators contacted:  ${rows.length}`,
    `Confirmed:           ${confirmed.length}${count('DECLINED') ? `   Declined: ${count('DECLINED')}` : ''}${count('NO_RESPONSE') ? `   No response: ${count('NO_RESPONSE')}` : ''}${count('ESCALATED') ? `   Escalated: ${count('ESCALATED')}` : ''}`,
    `Total agreed cost:   ${formatInr(total)}`,
  ];
  const blocks = rows.map(r => {
    const agreed = r.state === 'CONFIRMED' && r.agreed_fee_paise !== null;
    return [
      `${r.invite_id} - ${r.creator_name ?? ''}${r.creator_email ? ` <${r.creator_email}>` : ''}`,
      `  Status:        ${STATE_TEXT[r.state] ?? r.state}${r.terminal_reason && REASON_TEXT[r.terminal_reason] ? ` (${REASON_TEXT[r.terminal_reason]})` : ''}`,
      ...(r.deliverables ? [`  Services:      ${r.deliverables}`] : []),
      ...(r.post_deadline ? [`  Post by:       ${fmtDate(r.post_deadline)}`] : []),
      `  Agreed cost:   ${agreed ? formatInr(r.agreed_fee_paise!) : 'none'}`,
      ...(r.standard_fee_paise !== undefined ? [`  Standard fee:  ${formatInr(r.standard_fee_paise)}${!agreed && r.last_offer_paise != null && r.last_offer_paise !== r.standard_fee_paise ? `   Last offer: ${formatInr(r.last_offer_paise)}` : ''}`] : []),
    ].join('\n');
  });
  return [lines, '', ...head, '', ...blocks.flatMap(b => [b, '']), 'Sent by Glowleaf outreach. Every confirmation above is backed by the creator\'s written acceptance in the email thread.'].join('\n');
}

export const diagnosticSubject = (campaign: string | null, filename: string | null) =>
  `[${campaign ?? filename ?? 'Roster upload'}] Roster rejected - nothing was sent to creators`;
export function diagnosticBody(errors: ValidationError[], filename: string | null) {
  return `Your roster upload${filename ? ` (${filename})` : ''} could not be accepted. No emails were sent to any creator.

Please fix the following and upload again:

${errors.map((e, i) => `${i + 1}. Sheet: ${e.sheet}${e.row !== null ? ` | Row: ${e.row}` : ''}${e.field ? ` | Field: ${e.field}` : ''} | ${e.reason}`).join('\n')}
`;
}
