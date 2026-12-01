import { summaryStatusLines } from '../src/templates.js';
import { describe, it, expect } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { Harness, MANAGER } from './harness.js';
import { officialSpec, syntheticFourSpec } from '../src/samples.js';
import { Db } from '../src/db.js';

const RIYA = 'riya.kapoor@example.com';
const ESC = (id: string) => `ESCALATION [${id}]`;

describe('1. Official single-row roster: 12k ask then yes', () => {
  it('offers 12000, confirms on "Yes, agreed", sends one exact summary early', async () => {
    const h = await Harness.create();
    const T = h.clock.now();
    const r = await h.upload(officialSpec());
    expect(r.status).toBe('created');
    const opening = (await h.sentTo(RIYA));
    expect(opening).toHaveLength(1);
    expect(opening[0].subject).toBe('[INV-001] Glowleaf collaboration: Glow Serum Launch');
    expect(opening[0].body).toContain('₹10,000');
    expect(opening[0].body).toContain('1 Reel and 2 Stories');
    expect(opening[0].body).toContain('posting deadline of 2026-12-15');
    expect(opening[0].body).not.toContain('14,000');

    await h.advance(5);
    await h.reply('INV-001', 'Could you do 12k?');
    let inv = (await h.inv('INV-001'));
    expect(inv.state).toBe('NEGOTIATING');
    expect(inv.last_offer_paise).toBe(1_200_000);
    const offer = (await h.sentTo(RIYA)).at(-1)!;
    expect(offer.subject).toBe('[INV-001] Glowleaf collaboration: Glow Serum Launch');
    expect(offer.body).toContain('₹12,000');
    expect((await h.summary())).toHaveLength(0);

    await h.advance(5);
    await h.reply('INV-001', 'Yes, agreed');
    inv = (await h.inv('INV-001'));
    expect(inv.state).toBe('CONFIRMED');
    expect(inv.agreed_fee_paise).toBe(1_200_000);
    expect(inv.consent_evidence).toBe('Yes, agreed');
    expect((await h.sentTo(RIYA)).at(-1)!.body).toMatch(/confirmed.*₹12,000/s);

    const s = (await h.summary());
    expect(s).toHaveLength(1);
    expect(s[0].to_addr).toBe(MANAGER);
    expect(summaryStatusLines(s[0].body)).toBe('INV-001 | CONFIRMED | 12000');
    expect(s[0].date_ms - T).toBeLessThan(15 * 60_000); // finished early
    await h.advance(200);
    expect((await h.summary())).toHaveLength(1);
    expect((await h.sentTo(RIYA))).toHaveLength(3); // opening, offer, confirmation — no reminder
  });
});

describe('2. Fee rules', () => {
  it('ask for exactly max (14000) then accept', async () => {
    const h = await Harness.create(); await h.upload();
    await h.reply('INV-001', 'My rate for this is 14000.');
    expect((await h.inv('INV-001')).last_offer_paise).toBe(1_400_000);
    await h.reply('INV-001', 'Yes, agreed');
    expect((await h.inv('INV-001'))).toMatchObject({ state: 'CONFIRMED', agreed_fee_paise: 1_400_000 });
  });
  it('ask 18000 → one cap counter at 14000 → accept', async () => {
    const h = await Harness.create(); await h.upload();
    await h.reply('INV-001', 'I would need ₹18,000 for this, my audience is huge.');
    expect((await h.outbound('CAP_COUNTER'))).toHaveLength(1);
    expect((await h.sentTo(RIYA)).at(-1)!.body).toContain('₹14,000');
    await h.reply('INV-001', 'Okay, yes, agreed.');
    expect((await h.inv('INV-001'))).toMatchObject({ state: 'CONFIRMED', agreed_fee_paise: 1_400_000 });
  });
  it('ask 18000 twice → exactly one cap counter, then polite refusal and DECLINED', async () => {
    const h = await Harness.create(); await h.upload();
    await h.reply('INV-001', 'I need 18000.');
    await h.reply('INV-001', 'No, I still need 18000. Other brands pay that.');
    const inv = (await h.inv('INV-001'));
    expect(inv).toMatchObject({ state: 'DECLINED', terminal_reason: 'above_cap_after_counter', agreed_fee_paise: null });
    expect((await h.outbound('CAP_COUNTER'))).toHaveLength(1);
    expect((await h.outbound('POLITE_REFUSAL'))).toHaveLength(1);
    const bodies = (await h.sentTo(RIYA)).map(m => m.body).join('\n');
    expect(bodies).not.toMatch(/₹1[5-9],000/);
    expect(summaryStatusLines((await h.summary())[0].body)).toBe('INV-001 | DECLINED | -');
  });
});

describe('3. Escalations and covered terms', () => {
  it('"₹12k works if you also want ad rights" → one escalation, no fee or rights commitment', async () => {
    const h = await Harness.create(); await h.upload();
    await h.reply('INV-001', '₹12k works if you also want ad rights');
    expect((await h.inv('INV-001'))).toMatchObject({ state: 'ESCALATED', agreed_fee_paise: null });
    const esc = (await h.sent({ subject: ESC('INV-001') }));
    expect(esc).toHaveLength(1);
    expect(esc[0].to_addr).toBe(MANAGER);
    expect(esc[0].body).toContain('₹12k works if you also want ad rights');
    expect(esc[0].body).toContain('Glow Serum Launch');
    expect(esc[0].body).toContain('Last offer sent: ₹10,000');
    expect((await h.sentTo(RIYA))).toHaveLength(1); // only the opening
    expect((await h.summary())).toHaveLength(0);    // held while the manager can still decide
    await h.advance(116);
    expect(summaryStatusLines((await h.summary())[0].body)).toBe('INV-001 | ESCALATED | -');
  });
  it('"Do you require exclusivity?" on INV-004 → ESCALATION [INV-004] with the dynamic ID', async () => {
    const h = await Harness.create(); await h.upload(syntheticFourSpec());
    await h.reply('INV-004', 'Do you require exclusivity?');
    expect((await h.inv('INV-004')).state).toBe('ESCALATED');
    expect((await h.sent({ subject: ESC('INV-004') }))).toHaveLength(1);
    expect((await h.sent({ subject: /^ESCALATION/ }))).toHaveLength(1);
  });
  it('covered terms: approved wording only, then whole-deal acceptance confirms', async () => {
    const h = await Harness.create();
    const wording = 'Glowleaf does not require exclusivity for this campaign.';
    await h.upload(officialSpec(), { terms: { exclusivity: wording } });
    await h.reply('INV-001', 'Yes, agreed. Do you require exclusivity though?');
    let inv = (await h.inv('INV-001'));
    expect(inv.state).toBe('NEGOTIATING'); // the yes is not binding until terms are clarified
    const msg = (await h.sentTo(RIYA)).at(-1)!;
    expect(msg.body).toContain(wording);
    expect(msg.body).toContain('₹10,000');
    expect((await h.sent({ subject: /^ESCALATION/ }))).toHaveLength(0);
    await h.reply('INV-001', 'Great, yes, agreed.');
    inv = (await h.inv('INV-001'));
    expect(inv).toMatchObject({ state: 'CONFIRMED', agreed_fee_paise: 1_000_000 });
  });
});

describe('4. Clarification, silence and expiry', () => {
  it('two unclear replies → one clarification then DECLINED', async () => {
    const h = await Harness.create(); await h.upload();
    await h.reply('INV-001', 'Hmm, interesting.');
    expect((await h.outbound('CLARIFY'))).toHaveLength(1);
    await h.reply('INV-001', 'Maybe. Not sure honestly.');
    expect((await h.inv('INV-001'))).toMatchObject({ state: 'DECLINED', terminal_reason: 'unclear_after_clarification' });
    expect((await h.outbound('CLARIFY'))).toHaveLength(1);
  });
  it('a clear reply after a clarification still follows the rules', async () => {
    const h = await Harness.create(); await h.upload();
    await h.reply('INV-001', 'Hmm.');
    await h.reply('INV-001', 'Yes, agreed.');
    expect((await h.inv('INV-001'))).toMatchObject({ state: 'CONFIRMED', agreed_fee_paise: 1_000_000 });
  });
  it('silence → exactly one reminder at T+60, NO_RESPONSE at T+115, never contacted again', async () => {
    const h = await Harness.create(); await h.upload();
    await h.advance(59);
    expect((await h.sentTo(RIYA))).toHaveLength(1);
    await h.advance(1);
    expect((await h.sentTo(RIYA))).toHaveLength(2);
    expect((await h.sentTo(RIYA))[1].subject).toBe('[INV-001] Glowleaf collaboration: Glow Serum Launch');
    await h.advance(30);
    expect((await h.sentTo(RIYA))).toHaveLength(2);
    await h.advance(24); // T+114
    expect((await h.inv('INV-001')).state).toBe('AWAITING_REPLY');
    await h.advance(1); // T+115
    expect((await h.inv('INV-001'))).toMatchObject({ state: 'NO_RESPONSE', terminal_reason: 'no_human_reply' });
    expect(summaryStatusLines((await h.summary())[0].body)).toBe('INV-001 | NO_RESPONSE | -');
    await h.advance(600);
    expect((await h.sentTo(RIYA))).toHaveLength(2);
  });
  it('replied-to counter that expires → DECLINED offer_expired_without_assent, and no silence reminder', async () => {
    const h = await Harness.create(); await h.upload();
    await h.reply('INV-001', 'Could you do 12k?');
    await h.advance(115);
    expect((await h.inv('INV-001'))).toMatchObject({ state: 'DECLINED', terminal_reason: 'offer_expired_without_assent' });
    expect((await h.outbound('REMINDER'))).toHaveLength(0);
  });
  it('a late reply cannot reopen a closed invite', async () => {
    const h = await Harness.create(); await h.upload();
    await h.advance(115);
    expect((await h.inv('INV-001')).state).toBe('NO_RESPONSE');
    const before = (await h.sentTo(RIYA)).length;
    await h.reply('INV-001', 'Yes, agreed!');
    expect((await h.inv('INV-001')).state).toBe('NO_RESPONSE');
    expect((await h.sentTo(RIYA))).toHaveLength(before);
    expect((await h.db.get(`SELECT * FROM inbound ORDER BY id DESC LIMIT 1`))!.note).toMatch(/late reply/);
  });
});

describe('5. Opt-out and suppression', () => {
  it('opt-out before a queued reminder dispatches cancels it; nothing further, even on re-upload or another campaign', async () => {
    const h = await Harness.create(); await h.upload();
    h.mail.outage = true;
    await h.advance(60); // reminder queued, but provider is down
    const rem = (await h.outbound('REMINDER'));
    expect(rem).toHaveLength(1);
    expect(rem[0].status).toBe('QUEUED');
    await h.reply('INV-001', 'Please stop emailing me. Unsubscribe.');
    h.mail.outage = false;
    await h.advance(10);
    expect((await h.outbound('REMINDER'))[0].status).toBe('CANCELLED');
    expect((await h.inv('INV-001'))).toMatchObject({ state: 'DECLINED', terminal_reason: 'opt_out' });
    expect((await h.sentTo(RIYA))).toHaveLength(1); // opening only; no acknowledgement
    expect(summaryStatusLines((await h.summary())[0].body)).toBe('INV-001 | DECLINED | -');

    const again = await h.upload(officialSpec());
    expect(again.status).toBe('duplicate');
    const spec = officialSpec(); spec.sheets[1].rows[1][2] = 'Winter Glow Launch';
    const other = await h.upload(spec);
    expect(other.status).toBe('created');
    expect((await h.inv('INV-001')).state).toBe('DECLINED');
    expect((await h.inv('INV-001')).terminal_reason).toBe('opt_out_suppressed_before_upload');
    await h.advance(200);
    expect((await h.sentTo(RIYA))).toHaveLength(1);
  });
  it('opt-out cancels pending work in another active campaign too', async () => {
    const h = await Harness.create();
    await h.upload();
    const firstId = h.campaignId;
    const spec = officialSpec(); spec.sheets[1].rows[1][2] = 'Winter Glow Launch';
    await h.upload(spec);
    await h.reply('INV-001', 'Remove me from your list please.', { campaignId: firstId });
    expect((await h.inv('INV-001', firstId)).state).toBe('DECLINED');
    expect((await h.inv('INV-001')).state).toBe('DECLINED');
    await h.advance(120);
    expect((await h.sentTo(RIYA))).toHaveLength(2); // two openings, nothing else
  });
  it('late opt-out after closure is honored and preserves the closed result', async () => {
    const h = await Harness.create(); await h.upload();
    await h.reply('INV-001', 'Yes, agreed');
    expect((await h.inv('INV-001')).state).toBe('CONFIRMED');
    await h.reply('INV-001', 'Actually please stop emailing me.');
    expect((await h.engine.isSuppressed(RIYA))).toBe(true);
    expect((await h.inv('INV-001'))).toMatchObject({ state: 'CONFIRMED', agreed_fee_paise: 1_000_000 });
  });
});

describe('7. Idempotency, matching and recovery', () => {
  it('duplicate upload returns the existing run without resending', async () => {
    const h = await Harness.create();
    const a = await h.upload(); const b = await h.upload();
    expect(b.status).toBe('duplicate');
    expect('campaignId' in b && b.campaignId).toBe('campaignId' in a && a.campaignId);
    expect((await h.sentTo(RIYA))).toHaveLength(1);
  });
  it('a changed roster after the campaign finished starts run 2 with its own window and summary', async () => {
    const h = await Harness.create(); await h.upload();
    await h.reply('INV-001', 'Thanks, but I am not interested.');
    await h.reply('INV-001', 'No, it is not for me, thanks.'); // firm no after the check-in → closed
    expect((await h.summary())).toHaveLength(1);
    const more = syntheticFourSpec('Glow Serum Launch'); // same campaign name and manager, more creators
    const r = await h.upload(more);
    expect(r).toMatchObject({ status: 'created', run: 2, contacted: 4, skipped: [] }); // Riya declined, so she may be asked again
    await h.reply('INV-002', 'Yes, agreed');
    await h.advance(120);
    const sums = await h.summary();
    expect(sums).toHaveLength(2);
    expect(sums[1].body).toContain('Campaign:            Glow Serum Launch (run 2)');
  });
  it('a changed roster while a run is active skips creators still in negotiation; confirmed creators are never re-offered', async () => {
    const h = await Harness.create(); await h.upload(syntheticFourSpec('Glow Serum Launch'));
    await h.reply('INV-001', 'Yes, agreed');                 // Riya confirmed in run 1
    const spec = syntheticFourSpec('Glow Serum Launch');
    spec.sheets[0].rows.push(['C005', 'Nisha Rao', 'nisha.rao@example.com', 'Skincare', 9000, 12000]);
    spec.sheets[1].rows.push(['INV-005', 'C005', 'Glow Serum Launch', '2 Stories', '2026-12-18', 'manager@example.com']);
    const r = await h.upload(spec);
    expect(r).toMatchObject({ status: 'created', run: 2, contacted: 1 });
    expect('skipped' in r && r.skipped!.map(s => `${s.inviteId}: ${s.reason}`)).toEqual([
      'INV-001: already confirmed in run 1', 'INV-002: still in negotiation in run 1', 'INV-003: still in negotiation in run 1', 'INV-004: still in negotiation in run 1']);
    expect((await h.sentTo('nisha.rao@example.com'))).toHaveLength(1);
    expect((await h.sentTo(RIYA))).toHaveLength(2); // opening + confirmation from run 1 only
  });
  it('a roster where everyone is already handled sends nothing and says why', async () => {
    const h = await Harness.create(); await h.upload();
    const spec = officialSpec(); spec.sheets[1].rows[1][3] = '1 Reel'; // a different file, same single creator
    const r = await h.upload(spec);
    expect(r).toMatchObject({ status: 'duplicate', skipped: [{ inviteId: 'INV-001', reason: 'still in negotiation in run 1' }] });
    expect((await h.sentTo(RIYA))).toHaveLength(1);
  });
  it('deleting a campaign removes its uploads, threads and email records; later replies are ignored; opt-outs stay', async () => {
    const h = await Harness.create(); await h.upload(syntheticFourSpec());
    await h.reply('INV-001', 'Could you do 12k?');
    await h.reply('INV-003', 'Please stop emailing me.');
    const keep = await h.upload(); // a second campaign that must survive
    const id = (await h.db.get(`SELECT id FROM campaigns WHERE name LIKE '%SYNTHETIC%'`)).id;
    const r = await h.engine.deleteCampaign(id);
    expect(r).toMatchObject({ ok: true, deleted: { invites: 4, uploads: 1 } });
    for (const t of ['invites', 'outbound', 'uploads', 'events']) expect((await h.db.all(`SELECT 1 FROM ${t} WHERE campaign_id = ?`, id))).toHaveLength(0);
    expect((await h.db.all(`SELECT 1 FROM campaigns WHERE id = ?`, id))).toHaveLength(0);
    expect('campaignId' in keep && (await h.db.get(`SELECT id FROM campaigns WHERE id = ?`, keep.campaignId))).toBeTruthy();
    expect((await h.engine.isSuppressed('meera.iyer@example.com'))).toBe(true);
    // A creator replying to a deleted thread is not matched to anything and gets no email.
    const before = (await h.sentTo('arjun.mehta@example.com')).length;
    await h.mail.deliverInbound({ from: 'arjun.mehta@example.com', subject: 'Re: [INV-002] Glowleaf collaboration: Glow Serum Launch - SYNTHETIC DEMO', body: 'Yes, agreed' });
    await h.tick();
    expect((await h.sentTo('arjun.mehta@example.com'))).toHaveLength(before);
    expect((await h.engine.deleteCampaign(id))).toMatchObject({ ok: false });
  });
  it('duplicate inbound event is processed once', async () => {
    const h = await Harness.create(); await h.upload();
    const id = await h.reply('INV-001', 'Could you do 12k?');
    (await h.mail.redeliver(id));
    await h.tick();
    expect((await h.db.all('SELECT * FROM interpretations'))).toHaveLength(1);
    expect((await h.outbound('OFFER'))).toHaveLength(1);
  });
  it('reply racing a due reminder: reminder never goes out', async () => {
    const h = await Harness.create(); await h.upload();
    h.mail.outage = true;
    await h.advance(60);
    expect((await h.outbound('REMINDER'))[0].status).toBe('QUEUED');
    h.mail.outage = false;
    await h.reply('INV-001', 'Could you do 12k?'); // same tick: inbound processed before dispatch
    expect((await h.outbound('REMINDER'))[0].status).toBe('CANCELLED');
    expect((await h.sentTo(RIYA)).map(m => m.body).join()).not.toMatch(/quick reminder/);
  });
  it('worker restart resumes from the database without duplicate sends', async () => {
    const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'gl-')), 'pg'); // an on-disk database, reopened below
    const h1 = await Harness.create({ db: await Db.open(dir) });
    await h1.upload();
    await h1.reply('INV-001', 'Could you do 12k?', { tick: false });
    (await h1.db.close());
    const h2 = await Harness.create({ db: await Db.open(dir) });
    h2.campaignId = 1;
    await h2.tick(); await h2.tick();
    expect((await h2.outbound('OPENING'))).toHaveLength(1);
    expect((await h2.outbound('OFFER'))).toHaveLength(1);
    expect((await h2.sentTo(RIYA))).toHaveLength(2);
    await h2.reply('INV-001', 'Yes, agreed');
    expect((await h2.inv('INV-001')).state).toBe('CONFIRMED');
    (await h2.db.close());
  });
  it('uncertain send (timeout after provider accepted) is reconciled, not resent', async () => {
    const h = await Harness.create();
    h.mail.faults = ['timeout_after_accept'];
    await h.upload();
    expect((await h.outbound('OPENING'))[0].status).toBe('UNCERTAIN');
    await h.tick();
    expect((await h.outbound('OPENING'))[0].status).toBe('SENT');
    expect((await h.sentTo(RIYA))).toHaveLength(1);
    expect(h.mail.attempts).toHaveLength(1);
  });
  it('uncertain send that never reached the provider is retried exactly once', async () => {
    const h = await Harness.create();
    h.mail.faults = ['timeout_before_accept'];
    await h.upload();
    await h.tick(); await h.tick();
    expect((await h.sentTo(RIYA))).toHaveLength(1);
    expect(h.mail.attempts).toHaveLength(2);
  });
  it('crash mid-send (row left SENDING) is reconciled on restart', async () => {
    const h = await Harness.create(); await h.upload();
    (await h.db.run(`UPDATE outbound SET status='SENDING'`));
    await h.tick();
    expect((await h.outbound('OPENING'))[0].status).toBe('SENT');
    expect((await h.sentTo(RIYA))).toHaveLength(1);
  });
  it('provider outage: retries bounded by the deadline, failure visible', async () => {
    const h = await Harness.create();
    h.mail.outage = true;
    await h.upload();
    for (let i = 0; i < 12; i++) await h.advance(10);
    const o = (await h.outbound('OPENING'))[0];
    expect(o.status).toBe('FAILED');
    expect(o.status_detail).toMatch(/outage/);
    expect(h.engine.health.lastSendError).toMatch(/outage/);
  });
  it('wrong sender in the thread never confirms', async () => {
    const h = await Harness.create(); await h.upload();
    await h.reply('INV-001', 'Yes, agreed', { from: 'impostor@example.com' });
    expect((await h.inv('INV-001')).state).toBe('AWAITING_REPLY');
    expect((await h.db.all(`SELECT * FROM events WHERE type='inbound_match_failed'`))).toHaveLength(1);
  });
  it('ambiguous tagged ID across campaigns is not matched', async () => {
    const h = await Harness.create();
    await h.upload(); const first = h.campaignId;
    const spec = officialSpec(); spec.sheets[1].rows[1][2] = 'Winter Glow Launch';
    await h.upload(spec);
    await h.reply('INV-001', 'Yes, agreed', { noThread: true, subject: 'Re: [INV-001]', campaignId: first });
    expect((await h.inv('INV-001', first)).state).toBe('AWAITING_REPLY');
    expect((await h.inv('INV-001')).state).toBe('AWAITING_REPLY');
    expect((await h.db.get(`SELECT note FROM inbound`))!.note).toMatch(/ambiguous/);
  });
  it('unique tag + sender without thread headers is matched', async () => {
    const h = await Harness.create(); await h.upload();
    await h.reply('INV-001', 'Yes, agreed', { noThread: true, subject: 'about [INV-001]' });
    expect((await h.inv('INV-001')).state).toBe('CONFIRMED');
  });
  it('quoted acceptance never confirms', async () => {
    const h = await Harness.create(); await h.upload();
    await h.reply('INV-001', 'Could you do 12k?\n\nOn Tue, 1 Dec 2026, Glowleaf wrote:\n> Yes, agreed\n> I agree to ₹10,000');
    expect((await h.inv('INV-001')).state).toBe('NEGOTIATING');
    await h.reply('INV-001', '\n> Yes, agreed');
    expect((await h.inv('INV-001')).state).not.toBe('CONFIRMED');
  });
  it('auto-reply is ignored and does not count as a human reply', async () => {
    const h = await Harness.create(); await h.upload();
    await h.reply('INV-001', 'Yes, I agree. I am out of office until Monday.', { headers: { 'auto-submitted': 'auto-replied' } });
    await h.reply('INV-001', 'I am away', { subject: 'Automatic reply: [INV-001] Glowleaf collaboration' });
    expect((await h.inv('INV-001'))).toMatchObject({ state: 'AWAITING_REPLY', human_replied: 0 });
    await h.advance(60);
    expect((await h.outbound('REMINDER'))[0].status).toBe('SENT');
  });
});

describe('8. Four synthetic invitations, simultaneous outcomes', () => {
  it('produces the four outcomes and one timely summary in workbook order without waiting on the manager', async () => {
    const h = await Harness.create();
    const T = h.clock.now();
    await h.upload(syntheticFourSpec());
    await h.advance(3);
    await h.reply('INV-001', 'Could you do 12k?');
    await h.reply('INV-002', 'Thanks, but I am not interested.');
    await h.reply('INV-004', '₹15k works if you also want ad rights');
    await h.advance(5);
    await h.reply('INV-001', 'Yes, agreed');
    await h.advance(51); // T+59
    expect((await h.outbound('REMINDER'))).toHaveLength(0);
    await h.advance(1); // T+60
    const rem = (await h.outbound('REMINDER'));
    expect(rem).toHaveLength(1);
    expect(rem[0].to_addr).toBe('meera.iyer@example.com');
    await h.advance(54); // T+114
    expect((await h.summary())).toHaveLength(0);
    await h.advance(1); // T+115
    const s = (await h.summary());
    expect(s).toHaveLength(1);
    expect(s[0].subject).toBe('Creator outreach summary');
    expect(summaryStatusLines(s[0].body)).toBe(['INV-001 | CONFIRMED | 12000', 'INV-002 | DECLINED | -', 'INV-003 | NO_RESPONSE | -', 'INV-004 | ESCALATED | -'].join('\n'));
    expect(s[0].date_ms - T).toBeLessThanOrEqual(120 * 60_000);
    expect((await h.sent({ subject: ESC('INV-004') }))).toHaveLength(1);
    expect((await h.sent({ to: MANAGER }))).toHaveLength(2); // one escalation + one summary
    await h.advance(300);
    expect((await h.summary())).toHaveLength(1);
  });
});
