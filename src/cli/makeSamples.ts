import fs from 'node:fs';
import { buildWorkbook, officialSpec, syntheticFourSpec, invalidSpec, templateSpec } from '../samples.js';
fs.mkdirSync('samples', { recursive: true });
const files: [string, ReturnType<typeof officialSpec>][] = [
  ['samples/glowleaf_roster_official.xlsx', officialSpec()],
  ['samples/SYNTHETIC_four_invite_demo.xlsx', syntheticFourSpec()],
  ['samples/INVALID_roster_sample.xlsx', invalidSpec()],
  ['samples/glowleaf_roster_TEMPLATE.xlsx', templateSpec()],
];
for (const [f, spec] of files) {
  fs.writeFileSync(f, await buildWorkbook(spec));
  console.log('wrote', f);
}
