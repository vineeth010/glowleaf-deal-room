// Read the roster XLSX exactly as uploaded and validate the whole thing before anything is queued.
import ExcelJS from 'exceljs';
import { rupeesToPaise } from './money.js';

export interface ValidationError { sheet: string; row: number | null; field: string | null; reason: string }

export interface RosterInvite {
  rowOrder: number; sheetRow: number;
  inviteId: string; creatorId: string; creatorName: string; creatorEmail: string; niche: string;
  standardFeePaise: number; maxFeePaise: number;
  campaign: string; deliverables: string; postDeadline: string; managerEmail: string; product: string | null;
}
export interface Roster { campaign: string; managerEmail: string; product: string | null; invites: RosterInvite[] }

export type ParseResult =
  | { ok: true; roster: Roster }
  | { ok: false; errors: ValidationError[]; campaignHint: string | null };

const CREATOR_HEADERS = ['creator_id', 'name', 'email', 'niche', 'standard_fee', 'max_fee'];
const INVITE_HEADERS = ['invite_id', 'creator_id', 'campaign', 'deliverables', 'post_deadline', 'manager_email'];
const REQUIRED_CREATOR = ['creator_id', 'name', 'email', 'standard_fee', 'max_fee']; // niche is descriptive only
const EMAIL_RE = /^[^\s@<>(),;:"\[\]]+@[^\s@<>(),;:"\[\]]+\.[A-Za-z]{2,}$/;

export const normEmail = (s: string) => s.trim().toLowerCase();
export const normKey = (s: string) => s.trim().replace(/\s+/g, ' ').toUpperCase();
const normHeader = (s: string) => s.trim().toLowerCase().replace(/[\s-]+/g, '_');
export const isEmail = (s: string) => EMAIL_RE.test(s.trim());

/** Cell -> plain value. Rich text / hyperlinks / formulas are reduced to what the cell displays. */
function cellValue(v: ExcelJS.CellValue): unknown {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v;
  if (typeof v === 'object') {
    const o = v as any;
    if ('result' in o) return cellValue(o.result);
    if ('richText' in o) return o.richText.map((r: any) => r.text).join('');
    if ('text' in o) return o.text; // hyperlink (mailto:)
    if ('error' in o) return null;
  }
  return v;
}
const asText = (v: unknown) => (v === null || v === undefined ? '' : v instanceof Date ? v.toISOString() : String(v).trim());

/** Excel date cell, Excel serial number, or ISO yyyy-mm-dd text -> 'YYYY-MM-DD'. Calendar date, no timezone shift. */
export function toIsoDate(v: unknown): string | null {
  if (v instanceof Date && !isNaN(v.getTime())) return v.toISOString().slice(0, 10); // exceljs dates are UTC midnight
  if (typeof v === 'number' && v > 20000 && v < 80000) {
    return new Date(Date.UTC(1899, 11, 30) + Math.round(v) * 86400000).toISOString().slice(0, 10);
  }
  const s = asText(v);
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:T00:00:00(?:\.000)?Z?)?$/);
  if (!m) return null;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  if (d.getUTCFullYear() !== +m[1] || d.getUTCMonth() !== +m[2] - 1 || d.getUTCDate() !== +m[3]) return null;
  return `${m[1]}-${m[2]}-${m[3]}`;
}

interface SheetRows { name: string; headers: Map<string, number>; rows: { sheetRow: number; values: Map<string, unknown> }[] }

function readSheet(ws: ExcelJS.Worksheet): SheetRows {
  const headers = new Map<string, number>();
  let headerRow = 0;
  // Header = first non-blank row.
  for (let r = 1; r <= ws.rowCount && !headerRow; r++) {
    const row = ws.getRow(r);
    const vals: string[] = [];
    row.eachCell({ includeEmpty: false }, c => { vals.push(asText(cellValue(c.value))); });
    if (vals.some(Boolean)) {
      headerRow = r;
      row.eachCell({ includeEmpty: false }, (c, col) => {
        const h = normHeader(asText(cellValue(c.value)));
        if (h && !headers.has(h)) headers.set(h, col);
      });
    }
  }
  const rows: SheetRows['rows'] = [];
  for (let r = headerRow + 1; headerRow && r <= ws.rowCount; r++) {
    const row = ws.getRow(r);
    const values = new Map<string, unknown>();
    let any = false;
    for (const [h, col] of headers) {
      const v = cellValue(row.getCell(col).value);
      if (asText(v) !== '') any = true;
      values.set(h, v);
    }
    if (any) rows.push({ sheetRow: r, values }); // blank rows ignored
  }
  return { name: ws.name, headers, rows };
}

function findSheet(wb: ExcelJS.Workbook, wanted: string) {
  return wb.worksheets.find(w => w.name.trim().toLowerCase() === wanted.toLowerCase());
}

export async function parseRoster(buf: Buffer | ArrayBuffer, opts: { product?: string | null } = {}): Promise<ParseResult> {
  const errors: ValidationError[] = [];
  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.load(buf as any);
  } catch (e) {
    return { ok: false, campaignHint: null, errors: [{ sheet: '(file)', row: null, field: null, reason: `Not a readable .xlsx workbook (${(e as Error).message})` }] };
  }
  const cWs = findSheet(wb, 'Creators');
  const iWs = findSheet(wb, 'Invitations');
  if (!cWs) errors.push({ sheet: 'Creators', row: null, field: null, reason: 'Sheet "Creators" is missing' });
  if (!iWs) errors.push({ sheet: 'Invitations', row: null, field: null, reason: 'Sheet "Invitations" is missing' });

  const creators = cWs ? readSheet(cWs) : null;
  const invites = iWs ? readSheet(iWs) : null;

  for (const [sheet, wanted] of [[creators, CREATOR_HEADERS], [invites, INVITE_HEADERS]] as const) {
    if (!sheet) continue;
    for (const h of wanted) if (!sheet.headers.has(h)) errors.push({ sheet: sheet.name, row: 1, field: h, reason: `Required column "${h}" is missing` });
  }
  // Cannot validate rows meaningfully without the headers.
  if (errors.length) return { ok: false, errors, campaignHint: invites ? campaignHint(invites) : null };

  // --- Creators ---
  const byId = new Map<string, { name: string; email: string; niche: string; std: number; max: number; sheetRow: number; valid: boolean }>();
  const creatorEmailOwner = new Map<string, string>();
  for (const r of creators!.rows) {
    const g = (f: string) => asText(r.values.get(f));
    const err = (field: string, reason: string) => errors.push({ sheet: creators!.name, row: r.sheetRow, field, reason });
    let valid = true;
    for (const f of REQUIRED_CREATOR) if (!g(f)) { err(f, 'Required value is empty'); valid = false; }
    const id = normKey(g('creator_id'));
    const email = normEmail(g('email'));
    if (email && !isEmail(email)) { err('email', `"${g('email')}" is not a valid email address`); valid = false; }
    const std = g('standard_fee') ? rupeesToPaise(g('standard_fee')) : null;
    const max = g('max_fee') ? rupeesToPaise(g('max_fee')) : null;
    if (g('standard_fee') && (std === null || std <= 0)) { err('standard_fee', `"${g('standard_fee')}" is not a positive rupee amount`); valid = false; }
    if (g('max_fee') && (max === null || max <= 0)) { err('max_fee', `"${g('max_fee')}" is not a positive rupee amount`); valid = false; }
    if (std !== null && max !== null && std > 0 && max > 0 && max < std) { err('max_fee', `max_fee (${g('max_fee')}) is below standard_fee (${g('standard_fee')})`); valid = false; }
    if (id) {
      if (byId.has(id)) { err('creator_id', `Duplicate creator_id "${g('creator_id')}" (first seen on row ${byId.get(id)!.sheetRow})`); continue; }
      byId.set(id, { name: g('name'), email, niche: g('niche'), std: std ?? 0, max: max ?? 0, sheetRow: r.sheetRow, valid });
      if (email && isEmail(email)) {
        const other = creatorEmailOwner.get(email);
        if (other && other !== id) err('email', `Email ${email} is also used by creator ${other}`);
        else creatorEmailOwner.set(email, id);
      }
    }
  }

  // --- Invitations ---
  const out: RosterInvite[] = [];
  const seenInvite = new Map<string, number>();
  const seenEmail = new Map<string, string>();
  const campaigns = new Set<string>(), managers = new Set<string>();
  let firstCampaign = '', firstManager = '', firstProduct: string | null = null;
  if (invites!.rows.length === 0) errors.push({ sheet: invites!.name, row: null, field: null, reason: 'The invitation list is empty' });
  const hasProduct = invites!.headers.has('product');
  for (const r of invites!.rows) {
    const g = (f: string) => asText(r.values.get(f));
    const err = (field: string, reason: string) => errors.push({ sheet: invites!.name, row: r.sheetRow, field, reason });
    for (const f of ['invite_id', 'creator_id', 'campaign', 'deliverables', 'manager_email']) if (!g(f)) err(f, 'Required value is empty');
    const rawDeadline = r.values.get('post_deadline');
    const deadline = toIsoDate(rawDeadline);
    if (asText(rawDeadline) === '') err('post_deadline', 'Required value is empty');
    else if (!deadline) err('post_deadline', `"${asText(rawDeadline)}" is not a valid date (use an Excel date or YYYY-MM-DD)`);
    const inviteId = g('invite_id');
    const ik = normKey(inviteId);
    if (ik) {
      if (seenInvite.has(ik)) err('invite_id', `Duplicate invite_id "${inviteId}" (first seen on row ${seenInvite.get(ik)})`);
      else seenInvite.set(ik, r.sheetRow);
    }
    const mgr = normEmail(g('manager_email'));
    if (mgr && !isEmail(mgr)) err('manager_email', `"${g('manager_email')}" is not a valid email address`);
    if (mgr) { managers.add(mgr); firstManager ||= mgr; }
    // Campaign is taken verbatim; matching is case/whitespace-insensitive.
    if (g('campaign')) { campaigns.add(normKey(g('campaign'))); firstCampaign ||= g('campaign'); }
    const product = hasProduct ? (g('product') || null) : null;
    if (product && !firstProduct) firstProduct = product;
    const cid = normKey(g('creator_id'));
    const c = cid ? byId.get(cid) : undefined;
    if (cid && !c) err('creator_id', `Creator "${g('creator_id')}" is not on the Creators sheet`);
    if (c && !c.valid) err('creator_id', `Creator "${g('creator_id')}" has errors on the Creators sheet (row ${c.sheetRow})`);
    if (c && c.email) {
      const prev = seenEmail.get(c.email);
      if (prev) err('creator_id', `Repeated outreach: ${c.email} is already invited by ${prev} in this campaign`);
      else seenEmail.set(c.email, inviteId);
    }
    if (c && c.valid && deadline && ik) {
      out.push({
        rowOrder: out.length, sheetRow: r.sheetRow, inviteId, creatorId: g('creator_id'), creatorName: c.name, creatorEmail: c.email,
        niche: c.niche, standardFeePaise: c.std, maxFeePaise: c.max, campaign: g('campaign'), deliverables: g('deliverables'),
        postDeadline: deadline, managerEmail: mgr, product,
      });
    }
  }
  if (campaigns.size > 1) errors.push({ sheet: invites!.name, row: null, field: 'campaign', reason: `One campaign per upload is required; found ${campaigns.size}: ${[...campaigns].join(', ')}` });
  if (managers.size > 1) errors.push({ sheet: invites!.name, row: null, field: 'manager_email', reason: `One manager per upload is required; found ${[...managers].join(', ')}` });

  if (errors.length) return { ok: false, errors, campaignHint: firstCampaign || null };
  return { ok: true, roster: { campaign: firstCampaign, managerEmail: firstManager, product: opts.product?.trim() || firstProduct, invites: out } };
}

function campaignHint(s: SheetRows): string | null {
  for (const r of s.rows) { const c = asText(r.values.get('campaign')); if (c) return c; }
  return null;
}
