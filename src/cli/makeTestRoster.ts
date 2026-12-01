// Writes a filled-in roster for a live end-to-end test.
// Usage: npx tsx src/cli/makeTestRoster.ts --manager <email> [--campaign "Name"] [--out file.xlsx]
//          --creator "Name,email,standardFee,maxFee" [--creator ...]
import fs from 'node:fs';
import path from 'node:path';
import { buildWorkbook, CREATOR_HEADER, INVITE_HEADER, type WorkbookSpec } from '../samples.js';

const args = process.argv.slice(2);
const opt = (k: string) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
const creators = args.flatMap((a, i) => (a === '--creator' ? [args[i + 1]] : []));
const manager = opt('--manager');
const campaign = opt('--campaign') ?? 'Glow Serum Launch';
const out = opt('--out') ?? 'demo/test-roster.xlsx';
if (!manager || !creators.length) {
  console.error('Usage: makeTestRoster --manager <email> --creator "Name,email,standard,max" [--creator ...] [--campaign "Name"] [--out file]');
  process.exit(1);
}
const rows = creators.map((c, i) => {
  const [name, email, std, max] = c.split(',').map(s => s.trim());
  return { id: `C${String(i + 1).padStart(3, '0')}`, inv: `INV-${String(i + 1).padStart(3, '0')}`, name, email, std: Number(std), max: Number(max) };
});
const spec: WorkbookSpec = { sheets: [
  { name: 'Creators', rows: [CREATOR_HEADER, ...rows.map(r => [r.id, r.name, r.email, 'Skincare', r.std, r.max])] },
  { name: 'Invitations', rows: [INVITE_HEADER, ...rows.map(r => [r.inv, r.id, campaign, '1 Reel and 2 Stories', new Date('2026-12-15T00:00:00Z'), manager])] },
] };
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, await buildWorkbook(spec));
console.log(`wrote ${out}: "${campaign}", manager ${manager}`);
for (const r of rows) console.log(`  ${r.inv}  ${r.name.padEnd(8)} ${r.email.padEnd(28)} standard ₹${r.std.toLocaleString('en-IN')}  max ₹${r.max.toLocaleString('en-IN')}`);
