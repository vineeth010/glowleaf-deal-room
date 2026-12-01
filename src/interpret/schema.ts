// The one contract between any interpreter (fixture or Gemini) and the rules engine.
// Interpreters only EXTRACT. They never choose recipients, subjects, statuses or offers.
import { z } from 'zod';

export const CONDITION_KINDS = ['EXCLUSIVITY', 'AD_REUSE', 'PAYMENT_TERMS', 'TIMELINE_CHANGE', 'DELIVERABLE_CHANGE', 'OTHER'] as const;
export const INTENTS = ['ACCEPT', 'COUNTER_OR_ASK', 'QUESTION', 'DECLINE', 'OPT_OUT', 'CONDITION', 'UNCLEAR', 'OTHER'] as const;

/**
 * What each amount in a reply means, read in context. "I usually charge 15,000 but the least I can do is 13,000"
 * is one position (USUAL_RATE 15,000, LOWEST_ACCEPTABLE 13,000), not two competing quotes.
 */
export const AMOUNT_ROLES = ['OUR_OFFER', 'USUAL_RATE', 'ASK', 'LOWEST_ACCEPTABLE', 'NOT_A_FEE'] as const;
export type AmountRole = typeof AMOUNT_ROLES[number];

const evidence = z.string().nullable();

export const ExtractionSchema = z.object({
  intents: z.array(z.enum(INTENTS)),
  assent: z.object({
    present: z.boolean(),
    unconditional: z.boolean(),
    refers_to_last_offer: z.boolean(),
    amount_text: z.string().nullable(),   // verbatim amount phrase the creator agreed to, if any
    evidence,
  }),
  requested_amount: z.object({
    present: z.boolean(),
    amount_text: z.string().nullable(),   // verbatim, e.g. "12k", "₹12,000"
    is_question: z.boolean(),
    evidence,
  }),
  // Every amount in the reply, verbatim, with what it means in context.
  amounts_mentioned: z.array(z.object({ amount_text: z.string(), role: z.enum(AMOUNT_ROLES) })).default([]),
  material_conditions: z.array(z.object({ kind: z.enum(CONDITION_KINDS), evidence: z.string() })),
  fee_ambiguous: z.boolean(),
  opt_out: z.object({ present: z.boolean(), evidence }),
  decline: z.object({ present: z.boolean(), unconditional: z.boolean(), evidence }),
  // "I'm interested but need some time to think it over / check my schedule; I'll get back to you."
  needs_time: z.object({ present: z.boolean(), evidence }).default({ present: false, evidence: null }),
  uncertain: z.boolean(),
});
export type Extraction = z.infer<typeof ExtractionSchema>;

export interface InterpretContext {
  freshText: string;
  campaign: string;
  deliverables: string;
  /** The posting deadline in our offer (YYYY-MM-DD). */
  postDeadline?: string;
  /** The single outstanding offer the creator was last sent (already disclosed to them). Never the private cap. */
  outstandingOfferInr: string | null;
  /** Every fee already put to this creator (all disclosed), in paise. Lets the reader recognise our offer quoted back. */
  offeredPaise?: number[];
}

export interface Interpreter {
  readonly name: string;
  readonly label: string;
  /** `avoid`: models whose output already failed validation for this reply (the adapter tries another). */
  interpret(ctx: InterpretContext, opts?: { avoid?: string[] }): Promise<{ raw: unknown; attempts: number; model?: string }>;
}

export const EMPTY: Extraction = {
  intents: ['UNCLEAR'],
  assent: { present: false, unconditional: false, refers_to_last_offer: false, amount_text: null, evidence: null },
  requested_amount: { present: false, amount_text: null, is_question: false, evidence: null },
  amounts_mentioned: [],
  material_conditions: [], fee_ambiguous: false,
  opt_out: { present: false, evidence: null },
  decline: { present: false, unconditional: false, evidence: null },
  needs_time: { present: false, evidence: null },
  uncertain: true,
};

/** JSON schema handed to Gemini's responseSchema (OpenAPI subset). Mirrors ExtractionSchema. */
const S = (type: string, extra: Record<string, unknown> = {}) => ({ type, ...extra });
const NS = { type: 'STRING', nullable: true };
export const GEMINI_RESPONSE_SCHEMA = S('OBJECT', {
  properties: {
    intents: S('ARRAY', { items: S('STRING', { enum: [...INTENTS] }) }),
    assent: S('OBJECT', { properties: { present: S('BOOLEAN'), unconditional: S('BOOLEAN'), refers_to_last_offer: S('BOOLEAN'), amount_text: NS, evidence: NS }, required: ['present', 'unconditional', 'refers_to_last_offer', 'amount_text', 'evidence'] }),
    requested_amount: S('OBJECT', { properties: { present: S('BOOLEAN'), amount_text: NS, is_question: S('BOOLEAN'), evidence: NS }, required: ['present', 'amount_text', 'is_question', 'evidence'] }),
    amounts_mentioned: S('ARRAY', { items: S('OBJECT', { properties: { amount_text: S('STRING'), role: S('STRING', { enum: [...AMOUNT_ROLES] }) }, required: ['amount_text', 'role'] }) }),
    material_conditions: S('ARRAY', { items: S('OBJECT', { properties: { kind: S('STRING', { enum: [...CONDITION_KINDS] }), evidence: S('STRING') }, required: ['kind', 'evidence'] }) }),
    fee_ambiguous: S('BOOLEAN'),
    opt_out: S('OBJECT', { properties: { present: S('BOOLEAN'), evidence: NS }, required: ['present', 'evidence'] }),
    decline: S('OBJECT', { properties: { present: S('BOOLEAN'), unconditional: S('BOOLEAN'), evidence: NS }, required: ['present', 'unconditional', 'evidence'] }),
    needs_time: S('OBJECT', { properties: { present: S('BOOLEAN'), evidence: NS }, required: ['present', 'evidence'] }),
    uncertain: S('BOOLEAN'),
  },
  required: ['intents', 'assent', 'requested_amount', 'amounts_mentioned', 'material_conditions', 'fee_ambiguous', 'opt_out', 'decline', 'needs_time', 'uncertain'],
});
