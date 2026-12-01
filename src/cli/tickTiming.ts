// Diagnostic: worker passes against the configured database and mailbox while the console polls state,
// timing each pass. Usage: npx tsx src/cli/tickTiming.ts
import { loadDotEnv, readConfig } from '../config.js';
import { createApp } from '../app.js';
import { stateView } from '../views.js';

loadDotEnv();
const app = await createApp(readConfig());
const row = await app.db.get(`SELECT value FROM settings WHERE key = 'lease.tick'`);
console.log('lease row', row?.value ?? 'none');
let polls = 0, stop = false;
const poller = (async () => { while (!stop) { await stateView(app); polls++; await new Promise(r => setTimeout(r, 50)); } })();
for (let i = 1; i <= 3; i++) {
  const t = Date.now();
  const done = await Promise.race([app.engine.tick().then(() => 'done'), new Promise(r => setTimeout(() => r('TIMEOUT'), 30_000))]);
  console.log(`pass ${i}: ${done} in ${Date.now() - t} ms`, app.engine.health.lastTickMs ?? '', `polls so far ${polls}`);
  if (done === 'TIMEOUT') break;
}
stop = true;
await Promise.race([poller, new Promise(r => setTimeout(r, 5000))]);
process.exit(0);
