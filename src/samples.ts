// Generates sample workbooks locally (the reference Google Sheet is read-only and not fetched).
import ExcelJS from 'exceljs';

export type Cell = string | number | Date | null;
export interface WorkbookSpec { sheets: { name: string; rows: Cell[][] }[] }

export async function buildWorkbook(spec: WorkbookSpec): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  for (const s of spec.sheets) {
    const ws = wb.addWorksheet(s.name);
    for (const r of s.rows) {
      const row = ws.addRow(r);
      r.forEach((v, i) => { if (v instanceof Date) row.getCell(i + 1).numFmt = 'yyyy-mm-dd'; });
    }
    ws.getRow(1).font = { bold: true };
    ws.columns.forEach(c => { c.width = 22; });
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}

export const CREATOR_HEADER: Cell[] = ['creator_id', 'name', 'email', 'niche', 'standard_fee', 'max_fee'];
export const INVITE_HEADER: Cell[] = ['invite_id', 'creator_id', 'campaign', 'deliverables', 'post_deadline', 'manager_email'];
const xlDate = (iso: string) => new Date(iso + 'T00:00:00Z');

/** The official single-entry template: one row per tab, exactly as provided. Posting date as a real Excel date cell. */
export function officialSpec(): WorkbookSpec {
  return { sheets: [
    { name: 'Creators', rows: [CREATOR_HEADER, ['C001', 'Riya Kapoor', 'riya.kapoor@example.com', 'Skincare', 10000, 14000]] },
    { name: 'Invitations', rows: [INVITE_HEADER, ['INV-001', 'C001', 'Glow Serum Launch', '1 Reel and 2 Stories', xlDate('2026-12-15'), 'manager@example.com']] },
  ] };
}

/**
 * Fill-in template for real rosters. The creator and manager email cells hold placeholders that are not valid
 * addresses, so an unedited template is rejected by validation and nothing is sent.
 */
export function templateSpec(): WorkbookSpec {
  const fill = 'REPLACE with creator email';
  const managerFill = 'REPLACE with manager email';
  return { sheets: [
    { name: 'How to fill', rows: [
      ['Glowleaf roster template'],
      [''],
      ['Creators tab: one row per influencer.'],
      ['  creator_id      any short unique code, e.g. C001'],
      ['  name            the creator\'s name, used in the greeting'],
      ['  email           the creator\'s address: the offer and the whole negotiation happen here'],
      ['  niche           optional description'],
      ['  standard_fee    the opening offer in rupees, e.g. 10000'],
      ['  max_fee         the most you will pay, in rupees. Never shown to the creator except as one final counter.'],
      [''],
      ['Invitations tab: one row per creator you want to email in this campaign.'],
      ['  invite_id       unique code, e.g. INV-001'],
      ['  creator_id      must match a creator_id on the Creators tab'],
      ['  campaign        the same campaign name on every row'],
      ['  deliverables    what you want, e.g. 1 Reel and 2 Stories'],
      ['  post_deadline   the date the post must be live, as a date or YYYY-MM-DD'],
      ['  manager_email   the manager who receives the summary (deal details and costs) and any escalations; the same on every row'],
      [''],
      ['Emails to creators are sent from the Gmail account connected in the app, not from the manager\'s address.'],
      [''],
      ['Rules: one campaign and one manager per file; no duplicate IDs or creator emails; max_fee must be at least standard_fee.'],
      ['Every row is checked before anything is sent. If any row has a problem, nobody is emailed and you get the list of fixes.'],
      ['This tab is ignored by the upload.'],
    ] },
    { name: 'Creators', rows: [CREATOR_HEADER, ['C001', 'Test Creator', fill, 'Skincare', 10000, 14000]] },
    { name: 'Invitations', rows: [INVITE_HEADER, ['INV-001', 'C001', 'Glow Serum Launch', '1 Reel and 2 Stories', xlDate('2026-12-15'), managerFill]] },
  ] };
}

/** SYNTHETIC four-invite demo (not case data) for showing all four outcomes at once. One date is ISO text on purpose. */
export function syntheticFourSpec(campaign = 'Glow Serum Launch - SYNTHETIC DEMO'): WorkbookSpec {
  return { sheets: [
    { name: 'Creators', rows: [CREATOR_HEADER,
      ['C001', 'Riya Kapoor', 'riya.kapoor@example.com', 'Skincare', 10000, 14000],
      ['C002', 'Arjun Mehta', 'arjun.mehta@example.com', 'Grooming', 8000, 11000],
      ['C003', 'Meera Iyer', 'meera.iyer@example.com', 'Wellness', 9000, 12000],
      ['C004', 'Kabir Shah', 'kabir.shah@example.com', 'Beauty', 12000, 16000],
    ] },
    { name: 'Invitations', rows: [INVITE_HEADER,
      ['INV-001', 'C001', campaign, '1 Reel and 2 Stories', xlDate('2026-12-15'), 'manager@example.com'],
      ['INV-002', 'C002', campaign, '1 Reel', xlDate('2026-12-15'), 'manager@example.com'],
      ['INV-003', 'C003', campaign, '3 Stories', '2026-12-16', 'manager@example.com'],
      ['INV-004', 'C004', campaign, '1 Reel and 1 Story', xlDate('2026-12-17'), 'manager@example.com'],
    ] },
  ] };
}

/** Invalid roster: one bad row among many valid ones, an orphan creator and a missing manager email. */
export function invalidSpec(): WorkbookSpec {
  const s = syntheticFourSpec('Glow Serum Launch - INVALID SAMPLE');
  s.sheets[0].rows[2] = ['C002', 'Arjun Mehta', 'arjun.mehta@example', 'Grooming', 8000, 11000]; // bad email
  s.sheets[1].rows.push(['INV-005', 'C999', 'Glow Serum Launch - INVALID SAMPLE', '1 Reel', xlDate('2026-12-15'), 'manager@example.com']); // orphan
  s.sheets[1].rows.push(['INV-006', 'C003', 'Glow Serum Launch - INVALID SAMPLE', '1 Reel', xlDate('2026-12-15'), '']); // no manager email (and repeat outreach)
  return s;
}
