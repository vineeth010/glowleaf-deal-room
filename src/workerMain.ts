// Standalone worker (optional): same engine, no HTTP. Use when the web server runs elsewhere against the same DB.
import { createApp } from './app.js';
import { loadDotEnv, readConfig } from './config.js';

loadDotEnv();
const cfg = readConfig();
const app = await createApp(cfg);
console.log(`[worker] mail=${app.transport.label} ai=${app.interpreter.label} clock=${app.clock.mode} db=${cfg.databaseUrl ? 'DATABASE_URL' : cfg.dbPath}`);
const loop = async () => {
  try { await app.engine.tick(); } catch (e) { console.error('[worker]', e); }
  setTimeout(loop, cfg.workerIntervalMs);
};
loop();
