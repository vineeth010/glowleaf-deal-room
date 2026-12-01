// Email hygiene: keep only the creator's fresh words; detect machine-generated mail.

const QUOTE_HEADER = [
  /^On .{0,200}wrote:\s*$/i,
  /^On .{0,200}$/i, // "On Tue, 1 Dec 2026 at 10:00, Glowleaf <...>" when "wrote:" wraps to the next line
  /^-{2,}\s*Original Message\s*-{2,}/i,
  /^_{5,}/,
  /^From:\s.+/i,
  /^Sent from my /i,
  /^Get Outlook for /i,
];

export function stripQuotedAndSignature(body: string): string {
  const lines = body.replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const t = line.trim();
    if (t.startsWith('>')) break;              // quoted history
    if (t === '--' || t === '-- ') break;      // signature delimiter
    if (QUOTE_HEADER[0].test(t) || QUOTE_HEADER[2].test(t) || QUOTE_HEADER[3].test(t) || QUOTE_HEADER[5].test(t) || QUOTE_HEADER[6].test(t)) break;
    if (QUOTE_HEADER[1].test(t) && /wrote:\s*$/i.test(lines[i + 1] ?? '')) break;
    if (QUOTE_HEADER[4].test(t) && /^(Sent|Date|To|Subject):/i.test((lines[i + 1] ?? '').trim())) break;
    out.push(line);
  }
  return out.join('\n').trim();
}

export function isAutomatic(headers: Record<string, string>, subject: string, from: string): string | null {
  const h = (k: string) => (headers[k] ?? headers[k.toLowerCase()] ?? '').toString().toLowerCase();
  const autoSubmitted = h('auto-submitted');
  if (autoSubmitted && autoSubmitted !== 'no') return `Auto-Submitted: ${autoSubmitted}`;
  if (h('x-autoreply') || h('x-autorespond') || h('x-auto-response-suppress').includes('all')) return 'auto-reply header';
  if (['bulk', 'junk', 'list', 'auto_reply'].includes(h('precedence'))) return `Precedence: ${h('precedence')}`;
  if (/^(mailer-daemon|postmaster|no-?reply)@/i.test(from)) return `system sender ${from}`;
  if (/^(auto(matic)?[ -]?reply|out of (the )?office|autoreply|auto:|undeliverable|delivery status notification)/i.test(subject.replace(/^(re|fw|fwd):\s*/i, '').trim())) return `auto-reply subject "${subject}"`;
  return null;
}

/** Normalized whitespace + case for evidence matching. */
export const normSpace = (s: string) => s.replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, ' ').trim().toLowerCase();

export function sentences(text: string): string[] {
  return text.replace(/\n+/g, ' \n ').split(/(?<=[.!?])\s+|\s*\n\s*/).map(s => s.trim()).filter(Boolean);
}

export function extractInviteTags(subject: string): string[] {
  return [...subject.matchAll(/\[([A-Za-z0-9][A-Za-z0-9_.\-]*)\]/g)].map(m => m[1]);
}
