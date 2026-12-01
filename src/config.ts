import fs from 'node:fs';
import path from 'node:path';

/** Minimal .env loader (no dependency). Real secrets stay server-side; nothing here is sent to the browser except mode labels. */
export function loadDotEnv(file = path.resolve('.env')) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m || process.env[m[1]] !== undefined) continue;
    const v = /^["']/.test(m[2]) ? m[2].replace(/^["'](.*)["'].*$/, '$1') : m[2].replace(/\s+#.*$/, '').trim();
    process.env[m[1]] = v;
  }
}

export interface Config {
  port: number;
  /** Local in-process Postgres folder (used when no DATABASE_URL), or ':memory:'. */
  dbPath: string;
  /** Postgres connection string (Neon on Vercel). */
  databaseUrl?: string;
  /** Shared secret for the scheduled worker endpoint (/api/cron). Vercel Cron sends it as a Bearer token. */
  cronSecret?: string;
  /** Public address of the console (links in manager emails). */
  publicUrl: string;
  mailMode: 'local' | 'real' | 'gmail';
  google: { clientId?: string; clientSecret?: string; redirectUri: string };
  aiMode: 'fixture' | 'gemini';
  clockMode: 'simulated' | 'system';
  operatorEmail: string;
  systemFrom: string;
  mailDomain: string;
  workerIntervalMs: number;
  timing: { remindMin: number; cutoffMin: number; summaryMin: number };
  gemini: { apiKey?: string; model: string; fallbacks?: string[]; timeoutMs: number; maxAttempts: number };
  smtp: { host?: string; port: number; secure: boolean; user?: string; pass?: string };
  imap: { host?: string; port: number; secure: boolean; user?: string; pass?: string; mailbox: string; sentMailbox: string };
}

export function readConfig(env = process.env): Config {
  const list = (s?: string) => (s ?? '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
  const operator = (env.OPERATOR_EMAIL ?? 'manager@example.com').trim().toLowerCase();
  // On Vercel the public address is known; locally it is localhost.
  const publicBase = env.PUBLIC_URL?.replace(/\/$/, '')
    || (env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${env.VERCEL_PROJECT_PRODUCTION_URL}` : `http://localhost:${Number(env.PORT ?? 3000)}`);
  return {
    port: Number(env.PORT ?? 3000),
    // On Vercel the project folder is read-only; without DATABASE_URL fall back to /tmp so the app still starts.
    dbPath: env.DB_PATH ?? (env.VERCEL ? '/tmp/pglite' : 'data/pglite'),
    databaseUrl: env.DATABASE_URL || env.POSTGRES_URL || undefined,
    cronSecret: env.CRON_SECRET || undefined,
    publicUrl: publicBase,
    mailMode: env.MAIL_MODE === 'real' ? 'real' : env.MAIL_MODE === 'gmail' ? 'gmail' : 'local',
    google: {
      clientId: env.GOOGLE_CLIENT_ID || undefined,
      clientSecret: env.GOOGLE_CLIENT_SECRET || undefined,
      redirectUri: env.GOOGLE_REDIRECT_URI || `${publicBase}/auth/google/callback`,
    },
    aiMode: env.AI_MODE === 'gemini' ? 'gemini' : 'fixture',
    clockMode: env.CLOCK_MODE === 'simulated' ? 'simulated' : 'system', // live clock by default
    operatorEmail: operator,
    systemFrom: env.SYSTEM_FROM ?? 'Glowleaf Partnerships <partnerships@glowleaf.local>',
    mailDomain: env.MAIL_DOMAIN ?? 'glowleaf.local',
    workerIntervalMs: Number(env.WORKER_INTERVAL_MS ?? 2000),
    timing: {
      remindMin: Number(env.REMIND_AFTER_MIN ?? 60),
      cutoffMin: Number(env.CUTOFF_AFTER_MIN ?? 115),
      summaryMin: Number(env.SUMMARY_DUE_MIN ?? 120),
    },
    gemini: {
      apiKey: env.GEMINI_API_KEY || undefined,
      model: env.GEMINI_MODEL || 'gemini-3.8-flash',
      fallbacks: env.GEMINI_FALLBACK_MODELS ? env.GEMINI_FALLBACK_MODELS.split(',').map(s => s.trim()).filter(Boolean) : undefined,
      timeoutMs: Number(env.GEMINI_TIMEOUT_MS ?? 20000),
      maxAttempts: Number(env.GEMINI_MAX_ATTEMPTS ?? 2), // per model, before moving to the next one
    },
    smtp: {
      host: env.SMTP_HOST, port: Number(env.SMTP_PORT ?? 465), secure: (env.SMTP_SECURE ?? 'true') === 'true',
      user: env.SMTP_USER, pass: env.SMTP_PASS,
    },
    imap: {
      host: env.IMAP_HOST, port: Number(env.IMAP_PORT ?? 993), secure: (env.IMAP_SECURE ?? 'true') === 'true',
      user: env.IMAP_USER ?? env.SMTP_USER, pass: env.IMAP_PASS ?? env.SMTP_PASS,
      mailbox: env.IMAP_MAILBOX ?? 'INBOX', sentMailbox: env.IMAP_SENT_MAILBOX ?? '[Gmail]/Sent Mail',
    },
  };
}
