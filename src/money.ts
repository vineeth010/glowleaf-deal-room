// Money is held as integer paise. Parsing of creator text is deterministic code, never the model.

export function rupeesToPaise(value: number | string): number | null {
  const s = String(value).trim().replace(/,/g, '');
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return null;
  const [whole, frac = ''] = s.split('.');
  return Number(whole) * 100 + Number((frac + '00').slice(0, 2));
}

/** Summary format: whole rupees, no symbol, no separators ("12000"); paise only if non-zero ("12000.50"). */
export function formatPlain(paise: number): string {
  const r = Math.trunc(paise / 100), p = paise % 100;
  return p === 0 ? String(r) : `${r}.${String(p).padStart(2, '0')}`;
}

/** Creator-facing: ₹12,000 (Indian grouping). */
export function formatInr(paise: number): string {
  const r = Math.trunc(paise / 100), p = paise % 100;
  const s = String(r);
  const last3 = s.slice(-3), rest = s.slice(0, -3);
  const grouped = rest ? rest.replace(/\B(?=(\d{2})+(?!\d))/g, ',') + ',' + last3 : last3;
  return `₹${grouped}${p ? '.' + String(p).padStart(2, '0') : ''}`;
}

export type AmountParse =
  | { ok: true; paise: number; text: string }
  | { ok: false; reason: 'none' | 'range' | 'foreign_currency' | 'multiple' | 'unparseable'; text: string };

const CURRENCY_FOREIGN = /(\$|usd|us\$|€|eur|£|gbp|dollars?|euros?|pounds?)/i;
// One money mention: optional ₹/rs/inr, number (with , or .), optional unit (k, thousand, lakh/lac, l)
const AMOUNT_RE = /(?:₹|rs\.?|inr|\$|usd|€|£)?\s*(\d{1,3}(?:,\d{2,3})+|\d+(?:\.\d+)?)\s*(k\b|thousand\b|lakhs?\b|lacs?\b|l\b)?\s*(?:rupees|rs\.?|inr|\/-)?/gi;
const RANGE_RE_G = /(\d[\d,]*(?:\.\d+)?)\s*(k|thousand|lakhs?)?\s*(?:-|–|to|or)\s*(?:₹|rs\.?|inr)?\s*(\d[\d,]*(?:\.\d+)?)\s*(k|thousand|lakhs?)?/gi;

/** "12-14k", "₹12,000 to ₹15,000", "12k or 15k" are fee ranges; "2026-12-15" or "10 to 12 days" are not. */
function hasFeeRange(text: string): boolean {
  for (const m of text.matchAll(RANGE_RE_G)) {
    const u2 = m[4], u1 = m[2] ?? u2; // "12-14k": unit applies to both sides
    const a = mentionToPaise(m[1], u1), b = mentionToPaise(m[3], u2);
    if (a !== null && b !== null && a >= 500_00 && b >= 500_00 && a !== b) return true;
  }
  return false;
}
const RANGE_RE = { test: (t: string) => hasFeeRange(t) };

function mentionToPaise(num: string, unit: string | undefined): number | null {
  const n = Number(num.replace(/,/g, ''));
  if (!Number.isFinite(n)) return null;
  const u = (unit ?? '').toLowerCase();
  let rupees = n;
  if (u === 'k' || u === 'thousand') rupees = n * 1000;
  else if (u.startsWith('lakh') || u.startsWith('lac') || u === 'l') rupees = n * 100000;
  const paise = Math.round(rupees * 100);
  if (Math.abs(paise - rupees * 100) > 1e-6) return null;
  return paise;
}

/** All plausible fee mentions in text (ignores small numbers like "1 Reel", "2 stories", dates). */
export function findAmounts(text: string): { paise: number; text: string; foreign: boolean }[] {
  const out: { paise: number; text: string; foreign: boolean }[] = [];
  for (const m of text.matchAll(AMOUNT_RE)) {
    const raw = m[0].trim();
    const hasMarker = /₹|rs|inr|\$|usd|€|£|rupee/i.test(raw) || !!m[2];
    const paise = mentionToPaise(m[1], m[2]);
    if (paise === null) continue;
    // Bare numbers below ₹500 without a currency/unit marker are counts, not fees.
    if (!hasMarker && paise < 500_00) continue;
    // Bare 4-digit years
    if (!hasMarker && /^(19|20)\d\d$/.test(m[1])) continue;
    const after = text.slice((m.index ?? 0) + m[0].length, (m.index ?? 0) + m[0].length + 8);
    const foreign = CURRENCY_FOREIGN.test(raw) || /^\s*(usd|dollars?|euros?|eur|gbp)/i.test(after);
    out.push({ paise, text: raw, foreign });
  }
  return out;
}

/** Normalize one amount phrase ("12k", "₹12,000", "12 thousand", "1.2 lakh"). */
export function parseAmount(text: string | null | undefined): AmountParse {
  const t = (text ?? '').trim();
  if (!t) return { ok: false, reason: 'none', text: t };
  if (RANGE_RE.test(t)) return { ok: false, reason: 'range', text: t };
  const found = findAmounts(t);
  if (found.length === 0) {
    const w = t.match(/^(\w+)\s+thousand$/i);
    const words: Record<string, number> = { ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, eighteen: 18, twenty: 20 };
    if (w && words[w[1].toLowerCase()]) return { ok: true, paise: words[w[1].toLowerCase()] * 1000 * 100, text: t };
    return { ok: false, reason: 'unparseable', text: t };
  }
  if (found.some(f => f.foreign)) return { ok: false, reason: 'foreign_currency', text: t };
  const distinct = new Set(found.map(f => f.paise));
  if (distinct.size > 1) return { ok: false, reason: 'multiple', text: t };
  return { ok: true, paise: found[0].paise, text: t };
}

/** Whole-reply check: ranges, mixed currencies or several different amounts make the fee ambiguous. */
export function replyFeeAmbiguity(fresh: string): string | null {
  if (RANGE_RE.test(fresh)) return 'range';
  const found = findAmounts(fresh);
  if (found.some(f => f.foreign)) return 'foreign_currency';
  if (new Set(found.map(f => f.paise)).size > 1) return 'multiple_amounts';
  return null;
}

/** Each fee range in the text as [low, high] paise ("12-14k" → [12000, 14000] rupees). */
export function feeRanges(text: string): [number, number][] {
  const out: [number, number][] = [];
  for (const m of text.matchAll(RANGE_RE_G)) {
    const u2 = m[4], u1 = m[2] ?? u2;
    const a = mentionToPaise(m[1], u1), b = mentionToPaise(m[3], u2);
    if (a !== null && b !== null && a >= 500_00 && b >= 500_00 && a !== b) out.push([Math.min(a, b), Math.max(a, b)]);
  }
  return out;
}
