// HTTP layer: manager/operator UI + JSON API. Used by `npm start` (with an in-process worker loop) and by the
// Vercel function in api/index.ts (where the worker runs from /api/cron and while the console is open).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp, type App } from './app.js';
import { loadDotEnv, readConfig } from './config.js';
import { SimClock, MIN } from './clock.js';
import { LocalMailbox } from './mail/local.js';
import { buildWorkbook, officialSpec, syntheticFourSpec, invalidSpec, templateSpec } from './samples.js';
import { stateView, campaignView, inviteView, mailboxView } from './views.js';
import { ALL_TABLES } from './db.js';

const here = path.dirname(fileURLToPath(import.meta.url));
// Bundled on Vercel the module moves, so look next to the working directory first.
const INDEX = [path.join(process.cwd(), 'public', 'index.html'), path.join(here, '..', 'public', 'index.html')].find(p => fs.existsSync(p))!;

async function readJson(req: http.IncomingMessage): Promise<any> {
  const pre = (req as any).body; // some hosts parse the body already
  if (pre && typeof pre === 'object' && !Buffer.isBuffer(pre)) return pre;
  const chunks: Buffer[] = []; let size = 0;
  for await (const c of req) { size += c.length; if (size > 15 * 1024 * 1024) throw new Error('payload too large'); chunks.push(c as Buffer); }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
}

async function readRaw(req: http.IncomingMessage): Promise<Buffer> {
  const pre = (req as any).body;
  if (Buffer.isBuffer(pre)) return pre;
  const chunks: Buffer[] = []; let size = 0;
  for await (const c of req) { size += c.length; if (size > 15 * 1024 * 1024) throw new Error('payload too large'); chunks.push(c as Buffer); }
  return Buffer.concat(chunks);
}

/** Multipart (first part with a filename, else the first part) or a raw body → the same shape as the JSON upload. */
async function readFileUpload(req: http.IncomingMessage, ctype: string): Promise<{ fileBase64?: string; filename?: string; product?: string }> {
  const raw = await readRaw(req);
  const m = String(req.headers['content-type'] ?? '').match(/boundary=(?:"([^"]+)"|([^;]+))/i); // boundary is case-sensitive
  if (!ctype.startsWith('multipart/') || !m) return raw.length ? { fileBase64: raw.toString('base64'), filename: 'roster.xlsx' } : {};
  const boundary = Buffer.from('--' + (m[1] ?? m[2]).trim());
  const parts: { headers: string; data: Buffer }[] = [];
  let pos = raw.indexOf(boundary);
  while (pos !== -1) {
    const start = pos + boundary.length;
    if (raw.slice(start, start + 2).toString() === '--') break;
    const headEnd = raw.indexOf('\r\n\r\n', start);
    if (headEnd === -1) break;
    const next = raw.indexOf(boundary, headEnd);
    if (next === -1) break;
    parts.push({ headers: raw.slice(start, headEnd).toString('utf8'), data: raw.slice(headEnd + 4, next - 2) }); // drop the CRLF before the boundary
    pos = next;
  }
  const out: { fileBase64?: string; filename?: string; product?: string } = {};
  const file = parts.find(x => /filename="/i.test(x.headers)) ?? parts.find(x => x.data.length > 0 && x.data[0] === 0x50 /* 'PK' zip */);
  if (file) { out.fileBase64 = file.data.toString('base64'); out.filename = file.headers.match(/filename="([^"]*)"/i)?.[1] || 'roster.xlsx'; }
  const product = parts.find(x => /name="product"/i.test(x.headers) && !/filename=/i.test(x.headers));
  if (product) out.product = product.data.toString('utf8').trim();
  return out;
}

/** One request. Safe to run on many serverless instances at once: all state is in the database. */
export async function handle(app: App, req: http.IncomingMessage, res: http.ServerResponse) {
  const send = (code: number, body: unknown, type = 'application/json') => {
    res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store' });
    res.end(type === 'application/json' ? JSON.stringify(body) : body as any);
  };
  try {
    const url = new URL(req.url ?? '/', 'http://local');
    const p = url.pathname;
    if (req.method === 'GET' && p === '/') return send(200, fs.readFileSync(INDEX), 'text/html; charset=utf-8');
    // Another instance may have connected Gmail or moved the demo clock since this one last looked.
    await app.oauth?.load();
    if (app.clock instanceof SimClock) await app.clock.refresh();

    if (req.method === 'GET' && p === '/api/state') return send(200, await stateView(app));
    if (p === '/api/cron') {
      // Scheduled worker pass (Vercel Cron or any external scheduler). Protected by CRON_SECRET when set.
      if (app.cfg.cronSecret && req.headers.authorization !== `Bearer ${app.cfg.cronSecret}` && url.searchParams.get('key') !== app.cfg.cronSecret) return send(401, { error: 'unauthorized' });
      await app.engine.tick();
      return send(200, { ok: true, at: new Date(app.clock.now()).toISOString() });
    }
    if (req.method === 'GET' && p === '/auth/google') {
      if (!app.oauth) return send(400, { error: 'Set MAIL_MODE=gmail to use Google sign-in' });
      if (!app.oauth.configured) return send(400, { error: 'Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET' });
      res.writeHead(302, { location: await app.oauth.authUrl(), 'cache-control': 'no-store' });
      return res.end();
    }
    if (req.method === 'GET' && p === '/auth/google/callback') {
      if (!app.oauth) return send(404, { error: 'not found' });
      let target = '/?gmail=connected';
      try { const acct = await app.oauth.handleCallback(url.searchParams); await app.db.event(app.clock.now(), 'gmail_connected', { account: acct }); }
      catch (e) { target = `/?gmail_error=${encodeURIComponent((e as Error).message)}`; }
      res.writeHead(302, { location: target, 'cache-control': 'no-store' });
      return res.end();
    }
    if (req.method === 'GET' && p.startsWith('/api/campaigns/')) return send(200, await campaignView(app, Number(p.split('/')[3])));
    if (req.method === 'GET' && p.startsWith('/api/invites/')) { const v = await inviteView(app, Number(p.split('/')[3])); return v ? send(200, v) : send(404, { error: 'not found' }); }
    if (req.method === 'GET' && p === '/api/mailbox') return send(200, app.transport instanceof LocalMailbox ? await mailboxView(app) : []);
    if (req.method === 'GET' && p.startsWith('/samples/')) {
      const name = p.split('/')[2];
      const spec = name === 'official.xlsx' ? officialSpec() : name === 'synthetic.xlsx' ? syntheticFourSpec() : name === 'invalid.xlsx' ? invalidSpec()
        : name === 'glowleaf_roster_template.xlsx' ? templateSpec() : null;
      if (!spec) return send(404, { error: 'unknown sample' });
      res.writeHead(200, { 'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'content-disposition': `attachment; filename="${name}"` });
      return res.end(await buildWorkbook(spec));
    }
    if (req.method !== 'POST') return send(404, { error: 'not found' });
    // /api/upload also takes the .xlsx as a normal file upload (multipart/form-data, any field name) or as the
    // raw request body, so a test script can post the workbook directly without base64-encoding it.
    const ctype = String(req.headers['content-type'] ?? '').toLowerCase();
    const b = p === '/api/upload' && ctype && !ctype.includes('json') ? await readFileUpload(req, ctype) : await readJson(req);

    if (p === '/api/gmail/disconnect') {
      if (!app.oauth) return send(400, { error: 'Not in Gmail mode' });
      const acct = app.oauth.account;
      await app.oauth.disconnect();
      await app.db.event(app.clock.now(), 'gmail_disconnected', { account: acct });
      return send(200, { ok: true });
    }
    if (p === '/api/upload' || p === '/api/upload-sample') {
      if (app.transport.ready && !app.transport.ready()) return send(409, { error: 'Connect a Gmail account before uploading a roster. Nothing was parsed or sent.' });
      if (p === '/api/upload-sample' && !(app.transport instanceof LocalMailbox)) return send(400, { error: 'Sample workbooks use example.com addresses and are only for the local mailbox. Upload your own roster.' });
      let buffer: Buffer, filename: string;
      if (p === '/api/upload-sample') {
        const spec = b.name === 'official' ? officialSpec() : b.name === 'synthetic' ? syntheticFourSpec() : b.name === 'invalid' ? invalidSpec() : null;
        if (!spec) return send(400, { error: 'unknown sample' });
        buffer = await buildWorkbook(spec); filename = `${b.name}.xlsx`;
      } else {
        if (!b.fileBase64) return send(400, { error: 'fileBase64 required' });
        buffer = Buffer.from(b.fileBase64, 'base64'); filename = String(b.filename ?? 'roster.xlsx');
      }
      // Anyone may upload; outreach always goes out from the system mailbox.
      // Rejected-roster notices go to the connected mailbox (the system owner), else OPERATOR_EMAIL.
      const r = await app.engine.upload({ buffer, filename, uploaderEmail: app.oauth?.account ?? app.cfg.operatorEmail, product: b.product, terms: b.terms });
      await app.engine.tick();
      return send(200, r);
    }
    const resolve = p.match(/^\/api\/invites\/(\d+)\/resolve$/);
    if (resolve) {
      const fee = b.fee === undefined || b.fee === null || String(b.fee).trim() === '' ? undefined : Math.round(Number(String(b.fee).replace(/[₹,\s]/g, '')) * 100);
      const r = await app.engine.resolveEscalation(Number(resolve[1]), { action: b.action, wording: b.wording, feePaise: fee, notifyCreator: b.notify !== false });
      if (r.ok) await app.engine.tick();
      return r.ok ? send(200, r) : send(400, { error: r.error });
    }
    const del = p.match(/^\/api\/campaigns\/(\d+)\/delete$/);
    if (del) {
      // An explicit confirmation word is required, so a stray request can't wipe a campaign.
      if (b.confirm !== 'DELETE') return send(400, { error: 'Deletion not confirmed' });
      const r = await app.engine.deleteCampaign(Number(del[1]));
      return r.ok ? send(200, r) : send(404, { error: r.error });
    }
    const rep = p.match(/^\/api\/campaigns\/(\d+)\/report-email$/);
    if (rep) {
      const r = await app.engine.setReportEmail(Number(rep[1]), String(b.email ?? ''));
      return r.ok ? send(200, r) : send(400, { error: r.error });
    }
    if (p === '/api/compose') {
      if (!(app.transport instanceof LocalMailbox)) return send(400, { error: 'Composer is only available with MAIL_MODE=local. Real creators reply by email.' });
      const v = await inviteView(app, Number(b.invitePk));
      if (!v) return send(404, { error: 'invite not found' });
      const last = v.lastCreatorFacing;
      let body = String(b.body ?? '');
      if (b.includeQuote && last) {
        const quoted = (await app.db.get(`SELECT body FROM outbound WHERE message_id = ?`, last.message_id))?.body ?? '';
        body += `\n\nOn ${new Date(app.clock.now()).toUTCString()}, Glowleaf Partnerships wrote:\n` + quoted.split('\n').map((l: string) => '> ' + l).join('\n');
      }
      const headers: Record<string, string> = b.autoReply ? { 'auto-submitted': 'auto-replied' } : {};
      const id = await app.transport.deliverInbound({
        from: b.from?.trim() || `${v.invite.creator} <${v.invite.email}>`,
        subject: b.subject?.trim() || `Re: ${last?.subject ?? `[${v.invite.inviteId}]`}`,
        body, inReplyTo: b.noThread ? null : last?.message_id, references: b.noThread ? null : last?.message_id, headers,
      });
      await app.engine.tick();
      return send(200, { delivered: id });
    }
    if (p === '/api/clock/advance') {
      if (!(app.clock instanceof SimClock)) return send(400, { error: 'CLOCK_MODE=system: time cannot be advanced' });
      if (b.toEnd) {
        // Run every pending timer (reminders, then cutoffs) so each open campaign closes and its summary goes out.
        for (let i = 0; i < 20; i++) { const t = await app.engine.nextDueAt(); if (!t) break; await app.clock.set(t); await app.engine.tick(); }
      }
      else if (b.toNextDue) { const t = await app.engine.nextDueAt(); if (t) await app.clock.set(t); }
      else await app.clock.advance(Math.max(0, Number(b.minutes ?? 0)) * MIN);
      await app.engine.tick();
      return send(200, { now: new Date(app.clock.now()).toISOString() });
    }
    if (p === '/api/reset') {
      if (!(app.transport instanceof LocalMailbox)) return send(400, { error: 'Reset is only available in local demo mode' });
      await app.db.wipe(ALL_TABLES.filter(t => t !== 'settings'));
      return send(200, { ok: true });
    }
    if (p === '/api/tick') { await app.engine.tick(); return send(200, { ok: true }); }
    return send(404, { error: 'not found' });
  } catch (e) {
    return send(500, { error: (e as Error).message });
  }
}

export function createServer(app: App) {
  return http.createServer((req, res) => { void handle(app, req, res); });
}

export function startWorkerLoop(app: App) {
  const t = setInterval(() => { app.engine.tick().catch(e => console.error('[worker]', e)); }, app.cfg.workerIntervalMs);
  return () => clearInterval(t);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  loadDotEnv();
  const cfg = readConfig();
  const app = await createApp(cfg);
  createServer(app).listen(cfg.port, 'localhost', () => {
    console.log(`Glowleaf outreach on http://localhost:${cfg.port}`);
    if (app.oauth) console.log(`  gmail: ${app.oauth.connected ? `connected as ${app.oauth.account}` : 'not connected — open the console and click Connect Gmail'}   redirect URI: ${cfg.google.redirectUri}`);
    console.log(`  mail:  ${app.transport.label}`);
    console.log(`  AI:    ${app.interpreter.label}`);
    console.log(`  db:    ${cfg.databaseUrl ? 'Postgres (DATABASE_URL)' : `local Postgres in ${cfg.dbPath}`}   clock: ${app.clock.mode}   uploads: open to anyone using this console`);
  });
  startWorkerLoop(app);
}
