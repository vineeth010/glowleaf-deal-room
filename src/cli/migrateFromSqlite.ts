// One-time copy of the old SQLite database (data/glowleaf.db) into Postgres: campaigns, mail history and the
// Gmail connection. Target: DATABASE_URL (Neon) if set, else the local database folder (DB_PATH, data/pglite).
// Usage: npm run migrate:sqlite [-- path/to/glowleaf.db] [--force]
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { loadDotEnv, readConfig } from '../config.js';
import { Db, ALL_TABLES } from '../db.js';
import { dbTarget } from '../app.js';

loadDotEnv();
const args = process.argv.slice(2);
const src = args.find(a => !a.startsWith('--')) ?? 'data/glowleaf.db';
const force = args.includes('--force');
if (!fs.existsSync(src)) { console.error(`No SQLite database at ${src}; nothing to copy.`); process.exit(1); }

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
const old = new DatabaseSync(src, { readOnly: true });
const cfg = readConfig();
const db = await Db.open(dbTarget(cfg));
console.log(`Copying ${src} → ${cfg.databaseUrl ? 'DATABASE_URL' : cfg.dbPath}`);

const existing = Number((await db.get('SELECT COUNT(*) AS n FROM campaigns')).n);
if (existing && !force) { console.error(`The target already has ${existing} campaign(s). Re-run with --force to replace everything in it.`); process.exit(1); }

const oldTables = new Set((old.prepare(`SELECT name FROM sqlite_master WHERE type='table'`).all() as { name: string }[]).map(r => r.name));
const cols = async (t: string) => new Set((await db.all(`SELECT column_name FROM information_schema.columns WHERE table_name = ?`, t)).map(r => r.column_name));
let maxSeq = 0;
await db.wipe();
await db.tx(async () => {
  for (const t of [...ALL_TABLES].reverse()) { // parents (campaigns) before children (invites)
    if (!oldTables.has(t)) continue;
    const target = await cols(t);
    const rows = old.prepare(`SELECT * FROM ${t}`).all() as Record<string, unknown>[];
    for (const r of rows) {
      const keys = Object.keys(r).filter(k => target.has(k));
      await db.run(`INSERT INTO ${t}(${keys.join(',')}) VALUES(${keys.map(() => '?').join(',')})`, ...keys.map(k => r[k]));
      if (typeof r.seq === 'number') maxSeq = Math.max(maxSeq, r.seq);
    }
    // Continue numbering after the copied ids.
    const idCol = t === 'invites' ? 'pk' : 'id';
    if (target.has(idCol) && rows.length) await db.get(`SELECT setval(pg_get_serial_sequence('${t}', '${idCol}'), (SELECT MAX(${idCol}) FROM ${t}))`);
    console.log(`  ${t.padEnd(16)} ${rows.length}`);
  }
  if (maxSeq) await db.get(`SELECT setval('global_seq', ?)`, maxSeq);
});
const acct = await db.getSetting('gmail.account');
console.log(`Done.${acct ? ` Gmail connection copied (${acct}).` : ''}`);
old.close();
await db.close();
