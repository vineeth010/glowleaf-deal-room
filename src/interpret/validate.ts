// Code-side validation of whatever an interpreter returns. Nothing the model says is trusted unless
// its evidence is a verbatim span of the creator's fresh text and its amounts normalize cleanly.
import { ExtractionSchema, type Extraction, type AmountRole, CONDITION_KINDS } from './schema.js';
import { normSpace } from '../text.js';
import { parseAmount, findAmounts, feeRanges } from '../money.js';

export type ConditionKind = typeof CONDITION_KINDS[number];

export interface Interpretation {
  optOut: { evidence: string } | null;
  decline: { unconditional: boolean; evidence: string } | null;
  conditions: { kind: ConditionKind; evidence: string }[];
  assent: { unconditional: boolean; amountPaise: number | null; refersToLast: boolean; evidence: string } | null;
  requested: { paise: number; isQuestion: boolean; evidence: string } | null;
  feeAmbiguous: string | null;
  /** The creator has not decided and needs time ("let me check my schedule and get back to you"). */
  needsTime: { evidence: string } | null;
  uncertain: boolean;
  notes: string[];
}

// Deterministic backstops (conservative: they can only add opt-outs/conditions, never consent).
export const OPT_OUT_RE = /\b(unsubscribe|stop (emailing|contacting|messaging|sending)|do not (email|contact)|don'?t (email|contact|message) me|remove me|opt(-| )?out|take me off)\b|^\s*stop\s*[.!]?\s*$/im;
const CONDITION_RE: [ConditionKind, RegExp][] = [
  ['EXCLUSIVITY', /\bexclusiv\w*/i],
  ['AD_REUSE', /\b(ad rights|ads? usage|usage rights|paid (usage|media|ads?|promotion|partnership)|whitelist\w*|boost\w*|run (it |them )?as (an )?ads?|reuse|re-use|repurpos\w*)\b/i],
  ['PAYMENT_TERMS', /\b(advance|upfront|up-front|payment terms|net ?\d{1,2}|paid within)\b/i],
];

/** Our own terms, as offered to this creator, so a reply that merely repeats them is not read as a change. */
export interface OurTerms { deliverables?: string; postDeadline?: string }

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const CHANGE_DATE = /\b(extend\w*|later|earlier|push\w*|move\w*|shift\w*|delay\w*|postpone\w*|reschedul\w*|chang\w*|instead|rather|after|before|more time|another date|different date|new date|can'?t|cannot|won'?t|not able|unable|difficult|tight|until)\b/i;
const CHANGE_SCOPE = /\b(instead|only|rather|swap\w*|replac\w*|chang\w*|fewer|less|more|extra|additional|add\w*|without|skip\w*|reduc\w*|just|drop\w*|can'?t|cannot|won'?t|not able|unable)\b/i;

/** Day-month pairs mentioned in text: ISO dates, "15 December", "Dec 15th". */
function datesIn(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/\b(\d{4})-(\d{2})-(\d{2})\b/g)) out.push(`${Number(m[3])}-${Number(m[2])}`);
  for (const m of text.matchAll(/\b(\d{1,2})(?:st|nd|rd|th)?\s+(?:of\s+)?([a-z]{3})[a-z]*\b/gi)) { const mo = MONTHS.indexOf(m[2].toLowerCase()); if (mo >= 0) out.push(`${Number(m[1])}-${mo + 1}`); }
  for (const m of text.matchAll(/\b([a-z]{3})[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?\b/gi)) { const mo = MONTHS.indexOf(m[1].toLowerCase()); if (mo >= 0) out.push(`${Number(m[2])}-${mo + 1}`); }
  return out;
}

/**
 * A "condition" that only repeats our own deadline or deliverables ("happy to do the 1 Reel and 2 Stories with the
 * 2026-12-15 deadline") is not a change request. Deliberately narrow: it must contain our own term, name no other
 * date, and use no change words; anything else stays a condition and is escalated.
 */
function echoesOurTerms(kind: ConditionKind, evidence: string, ours: OurTerms): boolean {
  if (kind === 'TIMELINE_CHANGE' && ours.postDeadline) {
    const [, mm, dd] = ours.postDeadline.split('-').map(Number);
    const ourDate = `${dd}-${mm}`;
    const dates = datesIn(evidence);
    return dates.includes(ourDate) && dates.every(d => d === ourDate) && !CHANGE_DATE.test(evidence);
  }
  if (kind === 'DELIVERABLE_CHANGE' && ours.deliverables) {
    return normSpace(evidence).toLowerCase().includes(normSpace(ours.deliverables).toLowerCase()) && !CHANGE_SCOPE.test(evidence);
  }
  return false;
}

function spanOk(span: string | null | undefined, fresh: string): span is string {
  if (!span || !span.trim()) return false;
  return normSpace(fresh).includes(normSpace(span));
}

function sentenceAround(fresh: string, re: RegExp): string {
  const m = fresh.match(re);
  if (!m || m.index === undefined) return fresh.slice(0, 200);
  const start = Math.max(fresh.lastIndexOf('.', m.index) + 1, fresh.lastIndexOf('\n', m.index) + 1, 0);
  const endDot = fresh.slice(m.index).search(/[.!?\n]/);
  const end = endDot === -1 ? fresh.length : m.index + endDot + 1;
  return fresh.slice(start, end).trim();
}

/** @param offeredPaise fees Glowleaf has already put to this creator; repeating one is quoting us, not a new figure. */
export function validateExtraction(raw: unknown, fresh: string, offeredPaise: number[] = [], ours: OurTerms = {}):
  { ok: true; value: Interpretation; extraction: Extraction } | { ok: false; error: string } {
  const parsed = ExtractionSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, error: `schema: ${parsed.error.issues.slice(0, 3).map(i => `${i.path.join('.')} ${i.message}`).join('; ')}` };
  const x = parsed.data;
  const notes: string[] = [];
  const out: Interpretation = { optOut: null, decline: null, conditions: [], assent: null, requested: null, feeAmbiguous: null, needsTime: null, uncertain: x.uncertain, notes };
  if (x.needs_time.present) {
    if (spanOk(x.needs_time.evidence, fresh)) out.needsTime = { evidence: x.needs_time.evidence };
    else notes.push('needs_time claimed without verbatim evidence: ignored');
  }

  // Opt-out
  if (x.opt_out.present) {
    if (spanOk(x.opt_out.evidence, fresh)) out.optOut = { evidence: x.opt_out.evidence };
    else notes.push('opt_out claimed without verbatim evidence: ignored');
  }
  if (!out.optOut && OPT_OUT_RE.test(fresh)) { out.optOut = { evidence: sentenceAround(fresh, OPT_OUT_RE) }; notes.push('opt-out detected by deterministic backstop'); }

  // Conditions
  for (const c of x.material_conditions) {
    if (!spanOk(c.evidence, fresh)) { notes.push(`condition ${c.kind} without verbatim evidence: ignored`); continue; }
    if (echoesOurTerms(c.kind, c.evidence, ours)) { notes.push(`${c.kind} only repeats our own terms ("${c.evidence}"): not a change request`); continue; }
    out.conditions.push({ kind: c.kind, evidence: c.evidence });
  }
  for (const [kind, re] of CONDITION_RE) {
    if (re.test(fresh) && !out.conditions.some(c => c.kind === kind)) {
      out.conditions.push({ kind, evidence: sentenceAround(fresh, re) });
      notes.push(`${kind} detected by deterministic backstop`);
    }
  }

  // Decline
  if (x.decline.present) {
    if (spanOk(x.decline.evidence, fresh)) out.decline = { unconditional: x.decline.unconditional, evidence: x.decline.evidence };
    else notes.push('decline claimed without verbatim evidence: ignored');
  }

  // Fee ambiguity: the model's flag OR deterministic analysis of the whole fresh text.
  // Fees, read in context. The model labels what each amount means; code checks every label against the text
  // and works out the creator's position itself. Several numbers are fine when the labels explain them
  // ("usually 15,000, the least I can do is 13,000" is one position: 13,000).
  const fee = readFees(x, fresh, offeredPaise, notes);
  out.feeAmbiguous = fee.ambiguity ?? (x.fee_ambiguous ? 'model_flagged' : null);

  // Assent
  if (x.assent.present) {
    if (!spanOk(x.assent.evidence, fresh)) notes.push('assent claimed without verbatim evidence: ignored');
    else {
      let amountPaise: number | null = null;
      let bad = false;
      if (x.assent.amount_text) {
        if (!spanOk(x.assent.amount_text, fresh)) { notes.push('assent amount not found in reply text'); bad = true; }
        else {
          const p = parseAmount(x.assent.amount_text);
          if (p.ok) amountPaise = p.paise; else { notes.push(`assent amount "${x.assent.amount_text}" rejected (${p.reason})`); bad = true; }
        }
      }
      if (bad) out.feeAmbiguous ??= 'assent_amount_invalid';
      else out.assent = { unconditional: x.assent.unconditional, amountPaise, refersToLast: x.assent.refers_to_last_offer, evidence: x.assent.evidence };
    }
  }

  // Requested amount
  if (x.requested_amount.present && x.requested_amount.amount_text) {
    if (!spanOk(x.requested_amount.amount_text, fresh)) { notes.push('requested amount not found in reply text'); out.feeAmbiguous ??= 'requested_amount_invalid'; }
    else {
      const p = parseAmount(x.requested_amount.amount_text);
      if (p.ok) out.requested = { paise: p.paise, isQuestion: x.requested_amount.is_question, evidence: spanOk(x.requested_amount.evidence, fresh) ? x.requested_amount.evidence : x.requested_amount.amount_text };
      else { notes.push(`requested amount "${x.requested_amount.amount_text}" rejected (${p.reason})`); out.feeAmbiguous ??= p.reason; }
    }
  }
  // The position code derived from the labels is what counts; the model's summary must agree with it.
  if (fee.position) {
    if (!out.requested) out.requested = { paise: fee.position.paise, isQuestion: x.requested_amount.is_question, evidence: fee.position.text };
    else if (out.requested.paise !== fee.position.paise) { notes.push(`requested amount disagrees with the amounts' roles (${out.requested.paise} vs ${fee.position.paise})`); out.feeAmbiguous ??= 'model_inconsistent'; }
  }
  // Assent and request that disagree on amount → ambiguous.
  if (out.assent?.amountPaise != null && out.requested && out.requested.paise !== out.assent.amountPaise) out.feeAmbiguous ??= 'conflicting_amounts';

  return { ok: true, value: out, extraction: x };
}

/**
 * Checks the model's role labels and derives the creator's fee position.
 * - Each label must quote the reply verbatim and parse to one rupee amount.
 * - OUR_OFFER must be a fee we really offered; otherwise the model is hiding a new figure.
 * - Every fee-like amount code finds must be explained by a label when the reply has more than one.
 * - Position: the lowest LOWEST_ACCEPTABLE figure, else the single ASK. Two different asks stay unclear.
 */
function readFees(x: Extraction, fresh: string, offeredPaise: number[], notes: string[]):
  { ambiguity: string | null; position: { paise: number; text: string } | null } {
  const found = findAmounts(fresh);
  if (found.some(f => f.foreign)) return { ambiguity: 'foreign_currency', position: null };
  let ambiguity: string | null = null;
  const labels: { paise: number; role: AmountRole; text: string }[] = [];
  for (const a of x.amounts_mentioned) {
    if (!spanOk(a.amount_text, fresh)) { notes.push(`amount "${a.amount_text}" not found in reply text`); ambiguity ??= 'amount_label_invalid'; continue; }
    const p = parseAmount(a.amount_text);
    if (!p.ok) { if (a.role !== 'NOT_A_FEE') { notes.push(`amount "${a.amount_text}" rejected (${p.reason})`); ambiguity ??= p.reason; } continue; }
    if (a.role === 'OUR_OFFER' && !offeredPaise.includes(p.paise)) { notes.push(`"${a.amount_text}" labelled as our offer, but it was never offered`); ambiguity ??= 'amount_label_invalid'; continue; }
    labels.push({ paise: p.paise, role: a.role, text: a.amount_text });
  }
  const distinct = new Set(found.map(f => f.paise));
  const unexplained = [...distinct].filter(p => !labels.some(l => l.paise === p));
  if (distinct.size > 1 && unexplained.length) ambiguity ??= 'multiple_amounts';
  for (const [lo, hi] of feeRanges(fresh)) {
    if (!labels.some(l => l.paise === lo) || !labels.some(l => l.paise === hi)) ambiguity ??= 'range';
  }
  const lowest = labels.filter(l => l.role === 'LOWEST_ACCEPTABLE').sort((a, b) => a.paise - b.paise);
  const asks = labels.filter(l => l.role === 'ASK');
  let position: { paise: number; text: string } | null = null;
  if (lowest.length) position = lowest[0];
  else if (asks.length) {
    if (new Set(asks.map(a => a.paise)).size > 1) ambiguity ??= 'multiple_amounts';
    else position = asks[0];
  }
  if (position && labels.length > 1) notes.push(`fee read in context: ${labels.map(l => `${l.text}=${l.role}`).join(', ')}`);
  return { ambiguity, position: ambiguity ? null : position };
}
