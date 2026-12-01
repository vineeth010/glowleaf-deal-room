import { describe, it, expect } from 'vitest';
import { Harness, MANAGER } from './harness.js';
import { officialSpec, syntheticFourSpec, invalidSpec, templateSpec, buildWorkbook, CREATOR_HEADER, INVITE_HEADER } from '../src/samples.js';
import { parseRoster, toIsoDate } from '../src/workbook.js';

const creatorSends = (h: Harness) => h.db.all(`SELECT * FROM local_mail WHERE direction='OUT' AND to_addr <> ?`, MANAGER);
const diagnostics = (h: Harness) => h.db.all(`SELECT * FROM local_mail WHERE direction='OUT' AND to_addr = ?`, MANAGER);

async function expectInvalid(spec: Parameters<typeof buildWorkbook>[0], match: RegExp[]) {
  const h = await Harness.create();
  const r = await h.upload(spec);
  expect(r.status).toBe('invalid');
  expect((await creatorSends(h))).toHaveLength(0);
  const d = (await diagnostics(h));
  expect(d).toHaveLength(1);
  expect(d[0].subject).toMatch(/Roster rejected - nothing was sent to creators$/);
  for (const m of match) expect(d[0].body).toMatch(m);
  expect((await h.db.all('SELECT * FROM invites'))).toHaveLength(0);
  return { h, d: d[0], r };
}

describe('6. Invalid rosters: zero creator sends, one truthful diagnostic', () => {
  it('one invalid row among many + orphan + missing manager email: all reported with sheet/row/field', async () => {
    const { d } = await expectInvalid(invalidSpec(), [
      /Sheet: Creators \| Row: 3 \| Field: email \| "arjun\.mehta@example" is not a valid email/,
      /Sheet: Invitations \| Row: 6 \| Field: creator_id \| Creator "C999" is not on the Creators sheet/,
      /Sheet: Invitations \| Row: 7 \| Field: manager_email \| Required value is empty/,
      /Repeated outreach: meera\.iyer@example\.com/,
    ]);
    expect(d.subject).toBe('[Glow Serum Launch - INVALID SAMPLE] Roster rejected - nothing was sent to creators');
  });
  it('missing tab', async () => {
    const spec = officialSpec(); spec.sheets = [spec.sheets[0]];
    await expectInvalid(spec, [/Sheet "Invitations" is missing/]);
  });
  it('missing header', async () => {
    const spec = officialSpec(); spec.sheets[0].rows = spec.sheets[0].rows.map(r => r.slice(0, 5));
    await expectInvalid(spec, [/Required column "max_fee" is missing/]);
  });
  it('orphan creator', async () => {
    const spec = officialSpec(); spec.sheets[1].rows[1][1] = 'C404';
    await expectInvalid(spec, [/Creator "C404" is not on the Creators sheet/]);
  });
  it('creator with no email', async () => {
    const spec = officialSpec(); spec.sheets[0].rows[1][2] = null;
    await expectInvalid(spec, [/Sheet: Creators \| Row: 2 \| Field: email \| Required value is empty/]);
  });
  it('absent manager email is reported to the known (authenticated) uploader', async () => {
    const spec = officialSpec(); spec.sheets[1].rows[1][5] = '';
    const { d } = await expectInvalid(spec, [/Field: manager_email \| Required value is empty/]);
    expect(d.to_addr).toBe(MANAGER);
  });
  it('fee bounds, bad date, duplicate IDs, mixed campaigns, empty list', async () => {
    const s = syntheticFourSpec();
    s.sheets[0].rows[1][5] = 9000;           // max < standard
    s.sheets[0].rows[2][4] = 'ten thousand'; // non-numeric
    s.sheets[1].rows[2][4] = '15/12/2026';   // not ISO
    s.sheets[1].rows[3][0] = 'INV-001';      // duplicate invite id
    s.sheets[1].rows[4][2] = 'Another Campaign';
    await expectInvalid(s, [/max_fee \(9000\) is below standard_fee/, /"ten thousand" is not a positive rupee amount/, /"15\/12\/2026" is not a valid date/,
      /Duplicate invite_id "INV-001"/, /One campaign per upload is required/]);
    const e = officialSpec(); e.sheets[1].rows = [INVITE_HEADER];
    await expectInvalid(e, [/The invitation list is empty/]);
  });
  it('manager_email may be any valid address (it is where the summary goes), but must be valid', async () => {
    const spec = officialSpec(); spec.sheets[1].rows[1][5] = 'someone.else@example.com';
    expect((await parseRoster(await buildWorkbook(spec))).ok).toBe(true);
    spec.sheets[1].rows[1][5] = 'not an email';
    expect((await parseRoster(await buildWorkbook(spec))).ok).toBe(false);
  });
});

describe('Workbook parsing tolerance', () => {
  it('ignores blank rows, extra columns, header case/space; accepts Excel and ISO dates; optional product', async () => {
    const buf = await buildWorkbook({ sheets: [
      { name: ' creators ', rows: [['Creator ID', 'Name', 'Email', 'Niche', 'Standard Fee', 'Max Fee', 'Notes'], [], ['c001', 'Riya Kapoor', ' Riya.Kapoor@Example.com ', 'Skincare', 10000, 14000, 'x']] },
      { name: 'INVITATIONS', rows: [[...INVITE_HEADER, 'product'], ['A-7', 'C001', 'Glow Serum Launch', '1 Reel and 2 Stories', '2026-12-15', 'Manager@Example.com', 'Vitamin C Serum'], [null, null]] },
    ] });
    const r = await parseRoster(buf);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.roster.invites).toHaveLength(1);
    expect(r.roster.invites[0]).toMatchObject({ inviteId: 'A-7', creatorEmail: 'riya.kapoor@example.com', postDeadline: '2026-12-15', standardFeePaise: 1_000_000 });
    expect(r.roster.product).toBe('Vitamin C Serum');
    expect(r.roster.managerEmail).toBe('manager@example.com');
  });
  it('official sample keeps the Excel date cell as the calendar date', async () => {
    const r = await parseRoster(await buildWorkbook(officialSpec()));
    expect(r.ok && r.roster.invites[0].postDeadline).toBe('2026-12-15');
    expect(r.ok && r.roster.invites[0].deliverables).toBe('1 Reel and 2 Stories');
    expect(r.ok && r.roster.campaign).toBe('Glow Serum Launch');
  });
  it('date conversions', () => {
    expect(toIsoDate(new Date('2026-12-15T00:00:00Z'))).toBe('2026-12-15');
    expect(toIsoDate(46371)).toBe('2026-12-15');
    expect(toIsoDate('2026-02-30')).toBeNull();
  });
  it('header list is exactly the case schema', () => {
    expect(CREATOR_HEADER).toEqual(['creator_id', 'name', 'email', 'niche', 'standard_fee', 'max_fee']);
  });
});

describe('Roster template', () => {
  it('an unedited template is rejected (placeholder emails), so nothing can be sent by accident', async () => {
    const r = await parseRoster(await buildWorkbook(templateSpec()));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors).toEqual(expect.arrayContaining([
      expect.objectContaining({ sheet: 'Creators', field: 'email' }), expect.objectContaining({ sheet: 'Invitations', field: 'manager_email' })]));
  });
  it('a filled-in template passes; the instructions tab is ignored', async () => {
    const spec = templateSpec();
    spec.sheets[1].rows[1][2] = 'creator@example.com';
    spec.sheets[2].rows[1][5] = 'boss@example.com';
    const r = await parseRoster(await buildWorkbook(spec));
    expect(r.ok).toBe(true);
  });
});