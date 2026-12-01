// The negotiation policy, in code, in priority order. Pure function: no I/O, no model calls.
import type { Interpretation, ConditionKind } from './interpret/validate.js';

export interface ApprovedTerms {
  exclusivity?: string; ad_reuse?: string; payment_terms?: string; other?: string;
  /** Wording the manager approved for one creator when resolving an escalation, by condition kind. */
  byKind?: Partial<Record<ConditionKind, string>>;
}

export interface InviteSnapshot {
  standardFeePaise: number; maxFeePaise: number;
  lastOfferPaise: number | null;
  /** How the last offer was made; 'TERMS' / 'MANAGER' offers already carried the approved wording. */
  lastOfferKind?: string | null;
  capCounterUsed: boolean;
  unclearCount: number;
  /** We already acknowledged a "need some time" reply. */
  timeAcked?: boolean;
  /** We already answered a refusal with one courteous check-in. */
  declineChecked?: boolean;
}

export type Decision =
  | { kind: 'OPT_OUT'; rule: string; evidence: string }
  | { kind: 'CONFIRM'; rule: string; feePaise: number; evidence: string }
  | { kind: 'DECLINE'; rule: string; reason: string; politeRefusal: boolean; closingThanks?: boolean; evidence?: string }
  | { kind: 'DECLINE_CHECK'; rule: string; evidence: string }
  | { kind: 'TIME_ACK'; rule: string; evidence: string }
  | { kind: 'WAIT'; rule: string }
  | { kind: 'ESCALATE'; rule: string; reason: string; conditions: { kind: ConditionKind; evidence: string }[] }
  | { kind: 'OFFER'; rule: string; offerPaise: number; offerKind: 'REQUESTED' | 'CAP' | 'STANDARD_REAFFIRM' | 'TERMS'; termsWording?: { kind: ConditionKind; text: string }[] }
  | { kind: 'CLARIFY'; rule: string; about: 'fee' | 'general' };

const TERM_KEY: Partial<Record<ConditionKind, 'exclusivity' | 'ad_reuse' | 'payment_terms'>> = {
  EXCLUSIVITY: 'exclusivity', AD_REUSE: 'ad_reuse', PAYMENT_TERMS: 'payment_terms',
};

export function coveredWording(kind: ConditionKind, terms: ApprovedTerms): string | null {
  const own = terms.byKind?.[kind];
  if (own && own.trim()) return own.trim();
  const k = TERM_KEY[kind];
  const v = k ? terms[k] : undefined;
  return v && v.trim() ? v.trim() : null;
}

export function decide(inv: InviteSnapshot, x: Interpretation, terms: ApprovedTerms): Decision {
  // 1. Explicit stop/unsubscribe beats everything.
  if (x.optOut) return { kind: 'OPT_OUT', rule: 'R1 opt-out: suppress globally, close DECLINED', evidence: x.optOut.evidence };

  // 2. Explicit unconditional refusal (a refusal tied to a condition is a negotiation / rights question).
  //    A clear no is final: close DECLINED straight away with a short thank-you. (The brief only allows a
  //    follow-up question for unclear replies, so a clear refusal is not chased.)
  if (x.decline?.unconditional && x.conditions.length === 0 && !x.requested) {
    return { kind: 'DECLINE', rule: 'R2 clear refusal → DECLINED with a thank-you', reason: 'creator_declined', politeRefusal: false, closingThanks: true, evidence: x.decline.evidence };
  }

  // 3. Material conditions: escalate anything the manager hasn't pre-approved wording for — even alongside a yes or a price.
  if (x.conditions.length) {
    const uncovered = x.conditions.filter(c => !coveredWording(c.kind, terms));
    if (uncovered.length)
      return { kind: 'ESCALATE', rule: 'R3 uncovered material condition → ESCALATED (no creator-facing decision)', reason: 'material_condition', conditions: uncovered };
    // All covered: answer with the approved wording only, restate the whole deal, require fresh clear acceptance.
    const wording = dedupe(x.conditions.map(c => ({ kind: c.kind, text: coveredWording(c.kind, terms)! })));
    const rest = commercial(inv, { ...x, conditions: [] });
    // Our last offer already set out this approved wording, and this is a clear yes to a permitted fee: confirm.
    if (rest.kind === 'CONFIRM' && (inv.lastOfferKind === 'TERMS' || inv.lastOfferKind === 'MANAGER'))
      return { ...rest, rule: 'R3c clear yes after the approved wording was sent → CONFIRMED' };
    if (rest.kind === 'DECLINE' || rest.kind === 'OFFER' && rest.offerKind === 'CAP') return rest.kind === 'OFFER' ? { ...rest, termsWording: wording } : rest;
    const offerPaise = rest.kind === 'CONFIRM' ? rest.feePaise : rest.kind === 'OFFER' ? rest.offerPaise : inv.lastOfferPaise ?? inv.standardFeePaise;
    return { kind: 'OFFER', rule: 'R3b covered terms → approved wording + restate deal, await clear acceptance', offerPaise, offerKind: 'TERMS', termsWording: wording };
  }
  return commercial(inv, x);
}

function dedupe<T extends { kind: string }>(a: T[]) { return a.filter((v, i) => a.findIndex(w => w.kind === v.kind) === i); }

function commercial(inv: InviteSnapshot, x: Interpretation): Decision {
  const { standardFeePaise: std, maxFeePaise: max } = inv;

  if (!x.feeAmbiguous && x.assent?.unconditional) {
    // 4a. Bare "Yes, agreed" to the single outstanding offer binds to its stored amount.
    if (x.assent.amountPaise === null && x.assent.refersToLast && inv.lastOfferPaise !== null && !x.requested)
      return { kind: 'CONFIRM', rule: 'R4 clear yes to the outstanding offer → CONFIRMED at stored amount', feePaise: inv.lastOfferPaise, evidence: x.assent.evidence };
    if (x.assent.amountPaise !== null) {
      const a = x.assent.amountPaise;
      if (a === inv.lastOfferPaise || (a >= std && a <= max))
        return { kind: 'CONFIRM', rule: 'R4 clear unconditional commitment to a permitted fee → CONFIRMED', feePaise: a, evidence: x.assent.evidence };
      if (a < std)
        return { kind: 'OFFER', rule: 'R4c below-standard figure → reaffirm standard fee, seek assent', offerPaise: std, offerKind: 'STANDARD_REAFFIRM' };
      // above max: treat as a demand above the cap
      return aboveCap(inv);
    }
  }

  // 5. A requested amount (question, counter or insistence).
  if (!x.feeAmbiguous && x.requested) {
    const a = x.requested.paise;
    if (a < std) return { kind: 'OFFER', rule: 'R5 below-standard request → reaffirm standard fee', offerPaise: std, offerKind: 'STANDARD_REAFFIRM' };
    if (a <= max) return { kind: 'OFFER', rule: 'R5 request within [standard, max] → offer exact amount, await acceptance', offerPaise: a, offerKind: 'REQUESTED' };
    return aboveCap(inv);
  }

  // 6b. Undecided and asking for time: acknowledge once, ask when they expect to decide, keep the offer open.
  //     Not an unclear reply, so it never counts toward the one-clarification limit.
  if (x.needsTime && !x.assent && !x.decline) {
    if (!inv.timeAcked) return { kind: 'TIME_ACK', rule: 'R7b needs time → acknowledge, ask when they expect to decide; offer stays open', evidence: x.needsTime.evidence };
    return { kind: 'WAIT', rule: 'R7b needs time again → already acknowledged; waiting for their decision' };
  }

  // 6/7. Everything else is unclear: one focused clarification, then DECLINED.
  if (inv.unclearCount === 0)
    return { kind: 'CLARIFY', rule: 'R7 unclear reply → one clarification', about: x.feeAmbiguous ? 'fee' : 'general' };
  return { kind: 'DECLINE', rule: 'R7 second unclear reply → DECLINED', reason: 'unclear_after_clarification', politeRefusal: false };
}

function aboveCap(inv: InviteSnapshot): Decision {
  if (!inv.capCounterUsed)
    return { kind: 'OFFER', rule: 'R6 first demand above max → counter once at max', offerPaise: inv.maxFeePaise, offerKind: 'CAP' };
  return { kind: 'DECLINE', rule: 'R6 insists above cap after cap counter → polite refusal, DECLINED', reason: 'above_cap_after_counter', politeRefusal: true };
}
