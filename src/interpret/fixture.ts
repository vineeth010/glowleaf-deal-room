// Deterministic, rule-based interpreter for the no-credentials demo and tests.
// It produces the same Extraction shape the LLM must produce, and goes through the same validation.
import { type Extraction, type InterpretContext, type Interpreter, type AmountRole, EMPTY } from './schema.js';
import { sentences } from '../text.js';
import { findAmounts } from '../money.js';

const ASSENT = /\b(yes|yep|yeah|agreed|agree|deal|sounds good|happy to (go ahead|proceed|do it)|works for me|i accept|accepted|confirm(ed)?|let'?s (do it|go ahead)|i'?m in|go ahead|count me in|(that|this|it|which) works|works for me|is fine)\b/i;
const COMMIT_WITH_AMOUNT = /\b(i'?ll do|i will do|i can do|happy to do|i'?ll take|i accept)\b/i;
const CONDITIONAL = /\b(if|provided|as long as|only if|subject to|unless|but)\b/i;
const ASK = /\b(could you|can you|would you|how about|what about|is it possible|my (rate|fee|charge) is|i charge|i need|i'?d need|i want|i would want|i usually|my usual|i'?d want|i require|at least|minimum)\b/i;
const DECLINE = /\b(not interested|no thanks|no,? thank you|i'?ll pass|i will pass|have to pass|going to pass|decline|can'?t (do|take) (this|it|on)|won'?t be able|not able to|not available|not for me|count me out)\b/i;
const OPT_OUT = /\b(unsubscribe|stop (emailing|contacting|messaging|sending)|do not (email|contact)|don'?t (email|contact|message) me|remove me|opt(-| )?out|take me off)\b|^\s*stop\s*[.!]?\s*$/im;
const EXCL = /\bexclusiv\w*/i;
const ADS = /\b(ad rights|ads? usage|usage rights|paid (usage|media|ads?|promotion|partnership)|whitelist\w*|run (it |them )?as (an )?ads?|reuse|re-use|repurpos\w*)\b/i;
const PAY = /\b(advance|upfront|up-front|payment terms|net ?\d{1,2}|paid within)\b/i;
const NEEDS_TIME = /\b(need (a bit of |some |a little |more )?time|give me (a few days|some time|a day|time)|think (it )?(over|about it)|let me (think|check|get back)|review my schedule|check my (schedule|calendar|availability)|get back to you|will let you know|i'?ll let you know|need to discuss|talk to my (team|manager|agent))\b/i;
const LOWEST =/\b(the least|at least|lowest|minimum|bare minimum|go (down|up)? ?to|come down to|bring it down|can do|could do|ready to (do|go)|willing to (do|go)|would accept|i'?d accept|settle (for|at))\b/i;
const USUAL = /\b(usually|normally|typically|generally|my (usual|normal|standard|regular) (rate|fee|charge|price)|i charge)\b/i;

export class FixtureInterpreter implements Interpreter {
  readonly name = 'fixture';
  readonly label = 'Deterministic fixture interpreter (no AI)';

  async interpret(ctx: InterpretContext) {
    return { raw: this.extract(ctx), attempts: 1 };
  }

  extract(ctx: InterpretContext): Extraction {
    const fresh = ctx.freshText;
    const x: Extraction = structuredClone(EMPTY);
    x.uncertain = false;
    x.intents = [];
    if (!fresh.trim()) { x.intents = ['UNCLEAR']; x.uncertain = true; return x; }
    const sents = sentences(fresh);

    for (const s of sents) {
      if (OPT_OUT.test(s)) { x.opt_out = { present: true, evidence: s }; x.intents.push('OPT_OUT'); }
      if (EXCL.test(s)) x.material_conditions.push({ kind: 'EXCLUSIVITY', evidence: s });
      if (ADS.test(s)) x.material_conditions.push({ kind: 'AD_REUSE', evidence: s });
      if (PAY.test(s)) x.material_conditions.push({ kind: 'PAYMENT_TERMS', evidence: s });
    }
    if (x.material_conditions.length) x.intents.push('CONDITION');

    const declineS = sents.find(s => DECLINE.test(s));
    if (declineS) {
      x.decline = { present: true, unconditional: !/\b(if|unless|provided|only if|as long as|subject to)\b/i.test(declineS), evidence: declineS };
      x.intents.push('DECLINE');
    }

    const amountSents = sents.map(s => ({ s, amts: findAmounts(s) })).filter(a => a.amts.length);

    // Label each amount by its role in context (same contract the LLM fills in).
    const offered = ctx.offeredPaise ?? [];
    for (const { s, amts } of amountSents) {
      for (const a of amts) {
        let role: AmountRole = 'ASK';
        if (offered.includes(a.paise) && !LOWEST.test(s)) role = 'OUR_OFFER';
        else if (LOWEST.test(s)) role = 'LOWEST_ACCEPTABLE';
        else if (USUAL.test(s)) role = 'USUAL_RATE';
        x.amounts_mentioned.push({ amount_text: a.text, role });
      }
    }
    // "My usual rate is 15k" on its own is the ask; it is only background when another figure is the real ask.
    if (!x.amounts_mentioned.some(m => m.role === 'ASK' || m.role === 'LOWEST_ACCEPTABLE'))
      for (const m of x.amounts_mentioned) if (m.role === 'USUAL_RATE') m.role = 'ASK';
    const lowest = x.amounts_mentioned.filter(m => m.role === 'LOWEST_ACCEPTABLE');
    const asks = x.amounts_mentioned.filter(m => m.role === 'ASK');
    const position = lowest.length ? lowest.reduce((a, b) => (findAmounts(a.amount_text)[0].paise <= findAmounts(b.amount_text)[0].paise ? a : b))
      : new Set(asks.map(m => findAmounts(m.amount_text)[0].paise)).size === 1 ? asks[0] : null;

    // Clear assent: an assent sentence that is not a question and not conditional. A sentence stating a usual rate
    // or a minimum ("I usually charge 15k, the least I can do is 13k") is a negotiating position, not agreement.
    const assentS = sents.find(s => (ASSENT.test(s) || (COMMIT_WITH_AMOUNT.test(s) && findAmounts(s).length > 0)) && !s.trim().endsWith('?')
      && !/^\s*(no|nope)\b/i.test(s) && !USUAL.test(s) && !/\b(the least|lowest|minimum|at least)\b/i.test(s));
    if (assentS && !declineS) {
      const amt = findAmounts(assentS)[0];
      const conditional = CONDITIONAL.test(assentS) || x.material_conditions.length > 0;
      x.assent = { present: true, unconditional: !conditional, refers_to_last_offer: !amt, amount_text: amt?.text ?? null, evidence: assentS };
      x.intents.push('ACCEPT');
    }

    // A request/ask for an amount (question, counter or insistence), when not a straight commitment.
    // Repeating only our own offer ("Yes, agreed. 13,000 works for me.") is not a new ask.
    const onlyOurOffer = x.amounts_mentioned.length > 0 && x.amounts_mentioned.every(m => m.role === 'OUR_OFFER');
    if ((!x.assent.present || x.assent.amount_text === null) && !onlyOurOffer) {
      const askS = position ? amountSents.find(a => a.amts.some(m => m.text === position.amount_text))
        : amountSents.find(a => ASK.test(a.s) || a.s.trim().endsWith('?') || /\b(need|want|charge|rate|fee|for)\b/i.test(a.s));
      if (askS && (position || ASK.test(askS.s) || askS.s.trim().endsWith('?') || /\b(need|want|charge|rate|fee|for)\b/i.test(askS.s))) {
        x.requested_amount = { present: true, amount_text: position?.amount_text ?? askS.amts[0].text, is_question: askS.s.trim().endsWith('?'), evidence: askS.s };
        x.intents.push('COUNTER_OR_ASK');
        if (x.assent.present && x.assent.amount_text === null) {
          // "Yes, but I need 15k" — assent is not to the outstanding offer.
          x.assent.unconditional = false;
        }
      }
    }

    // Undecided and asking for time, with no yes, no, figure or condition: "let me think it over".
    const timeS = sents.find(s => NEEDS_TIME.test(s));
    if (timeS && !x.assent.present && !x.decline.present && !x.requested_amount.present && !x.material_conditions.length && !x.opt_out.present) {
      x.needs_time = { present: true, evidence: timeS };
      x.intents.push('OTHER');
    }

    if (!x.intents.length) { x.intents = ['UNCLEAR']; x.uncertain = true; }
    return x;
  }
}
