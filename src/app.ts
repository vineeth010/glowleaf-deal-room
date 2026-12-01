import fs from 'node:fs';
import path from 'node:path';
import { Db } from './db.js';
import { SimClock, SystemClock, type Clock } from './clock.js';
import type { Config } from './config.js';
import { Engine } from './engine.js';
import { LocalMailbox } from './mail/local.js';
import { RealMailTransport } from './mail/real.js';
import { GoogleOAuth } from './mail/googleAuth.js';
import type { MailTransport } from './mail/types.js';
import { FixtureInterpreter } from './interpret/fixture.js';
import { GeminiInterpreter } from './interpret/gemini.js';
import type { Interpreter } from './interpret/schema.js';

export interface App { cfg: Config; db: Db; clock: Clock; transport: MailTransport; interpreter: Interpreter; engine: Engine; oauth?: GoogleOAuth }

/** Where the database lives: DATABASE_URL (Neon/Postgres) when set, else a local in-process Postgres folder. */
export function dbTarget(cfg: Config) {
  if (cfg.databaseUrl) return cfg.databaseUrl;
  if (cfg.dbPath !== ':memory:') fs.mkdirSync(path.resolve(cfg.dbPath), { recursive: true });
  return cfg.dbPath;
}

/** Wire adapters. Mail, AI and clock are independently selectable (e.g. real Gemini against the local mailbox). */
export async function createApp(cfg: Config, over: Partial<Pick<App, 'db' | 'clock' | 'transport' | 'interpreter' | 'oauth'>> = {}): Promise<App> {
  const db = over.db ?? await Db.open(dbTarget(cfg));
  const clock = over.clock ?? (cfg.clockMode === 'simulated' ? await SimClock.load(db) : new SystemClock());
  const oauth = over.oauth ?? (cfg.mailMode === 'gmail'
    ? await new GoogleOAuth(db, { clientId: cfg.google.clientId ?? '', clientSecret: cfg.google.clientSecret ?? '', redirectUri: cfg.google.redirectUri }).load()
    : undefined);
  const transport = over.transport ?? (cfg.mailMode === 'gmail' ? new RealMailTransport(cfg, oauth)
    : cfg.mailMode === 'real' ? new RealMailTransport(cfg) : new LocalMailbox(db, clock));
  if (!over.interpreter && cfg.aiMode === 'gemini' && !cfg.gemini.apiKey) {
    console.warn('[config] AI_MODE=gemini but GEMINI_API_KEY is empty — using fixture rules until a key is added.');
  }
  const interpreter = over.interpreter ?? (cfg.aiMode === 'gemini' && cfg.gemini.apiKey
    ? new GeminiInterpreter({ apiKey: cfg.gemini.apiKey ?? '', model: cfg.gemini.model, fallbacks: cfg.gemini.fallbacks, timeoutMs: cfg.gemini.timeoutMs, maxAttempts: cfg.gemini.maxAttempts })
    : new FixtureInterpreter());
  const engine = new Engine(db, clock, transport, interpreter, {
    systemFrom: cfg.systemFrom, mailDomain: cfg.mailDomain, timing: cfg.timing, publicUrl: cfg.publicUrl,
  });
  return { cfg, db, clock, transport, interpreter, engine, oauth };
}
