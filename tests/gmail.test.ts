// Google OAuth + Gmail gating. All Google endpoints are mocked; nothing here talks to Google or sends mail.
import { describe, it, expect } from 'vitest';
import type { AddressInfo } from 'node:net';
import { GoogleOAuth, NotConnectedError } from '../src/mail/googleAuth.js';
import { LocalMailbox } from '../src/mail/local.js';
import { RealMailTransport } from '../src/mail/real.js';
import { readConfig } from '../src/config.js';
import { createServer } from '../src/server.js';
import { stateView } from '../src/views.js';
import { buildWorkbook, officialSpec } from '../src/samples.js';
import { Harness, MANAGER, freshDb } from './harness.js';

const OPTS = { clientId: 'cid.apps.googleusercontent.com', clientSecret: 'shh-secret', redirectUri: 'http://localhost:3000/auth/google/callback' };

function mockGoogle(o: { scope?: string; refresh?: string | null; email?: string; refreshFails?: string } = {}) {
  const calls: { url: string; body?: string }[] = [];
  let n = 0;
  const f = (async (url: any, init?: any) => {
    const u = String(url); const body = init?.body ? String(init.body) : undefined;
    calls.push({ url: u, body });
    const json = (status: number, j: unknown) => new Response(JSON.stringify(j), { status, headers: { 'content-type': 'application/json' } });
    if (u.startsWith('https://oauth2.googleapis.com/token')) {
      const p = new URLSearchParams(body);
      if (p.get('grant_type') === 'refresh_token' && o.refreshFails) return json(400, { error: o.refreshFails });
      return json(200, {
        access_token: `at-${++n}`, expires_in: 3599, scope: o.scope ?? 'https://mail.google.com/ openid https://www.googleapis.com/auth/userinfo.email',
        ...(p.get('grant_type') === 'authorization_code' && o.refresh !== null ? { refresh_token: o.refresh ?? 'rt-1' } : {}),
      });
    }
    if (u.startsWith('https://openidconnect.googleapis.com/v1/userinfo')) return json(200, { email: o.email ?? 'Outreach@Gmail.com', email_verified: true });
    if (u.startsWith('https://oauth2.googleapis.com/revoke')) return json(200, {});
    return json(404, {});
  }) as typeof fetch;
  return { f, calls };
}

const stateOf = (url: string) => new URL(url).searchParams.get('state')!;

describe('Google OAuth (mocked Google)', () => {
  it('builds a consent URL for offline Gmail access with a single-use state', async () => {
    const oa = new GoogleOAuth(await freshDb(), { ...OPTS, fetch: mockGoogle().f });
    const u = new URL((await oa.authUrl()));
    expect(u.origin + u.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(u.searchParams.get('scope')).toBe('https://mail.google.com/ openid email');
    expect(u.searchParams.get('access_type')).toBe('offline');
    expect(u.searchParams.get('prompt')).toBe('consent');
    expect(u.searchParams.get('redirect_uri')).toBe(OPTS.redirectUri);
    expect(u.searchParams.get('client_secret')).toBeNull();
  });

  it('connects: exchanges the code, stores the refresh token server-side, reuses and refreshes access tokens', async () => {
    const db = await freshDb();
    const g = mockGoogle();
    const oa = new GoogleOAuth(db, { ...OPTS, fetch: g.f });
    const state = stateOf((await oa.authUrl()));
    const acct = await oa.handleCallback(new URLSearchParams({ code: 'c1', state }));
    expect(acct).toBe('outreach@gmail.com');
    expect(oa.connected).toBe(true);
    expect(await db.getSetting('gmail.refresh_token')).toBe('rt-1');
    expect(await oa.accessToken()).toBe('at-1'); // cached from the exchange
    (oa as any).access.expiresAt = 0;          // force expiry
    expect(await oa.accessToken()).toBe('at-2');
    const refreshCall = g.calls.filter(c => c.url.includes('/token')).at(-1)!;
    expect(new URLSearchParams(refreshCall.body).get('refresh_token')).toBe('rt-1');
    // state is single-use
    await expect(oa.handleCallback(new URLSearchParams({ code: 'c2', state }))).rejects.toThrow(/expired|not started/);
  });

  it('rejects an unknown state, a missing Gmail scope and a missing refresh token without storing anything', async () => {
    const db = await freshDb();
    const oa1 = new GoogleOAuth(db, { ...OPTS, fetch: mockGoogle().f });
    await expect(oa1.handleCallback(new URLSearchParams({ code: 'c', state: 'forged' }))).rejects.toThrow();
    const oa2 = new GoogleOAuth(db, { ...OPTS, fetch: mockGoogle({ scope: 'openid email' }).f });
    await expect(oa2.handleCallback(new URLSearchParams({ code: 'c', state: stateOf((await oa2.authUrl())) }))).rejects.toThrow(/Gmail permission/);
    const oa3 = new GoogleOAuth(db, { ...OPTS, fetch: mockGoogle({ refresh: null }).f });
    await expect(oa3.handleCallback(new URLSearchParams({ code: 'c', state: stateOf((await oa3.authUrl())) }))).rejects.toThrow(/refresh token/);
    const oa4 = new GoogleOAuth(db, { ...OPTS, fetch: mockGoogle().f });
    await expect(oa4.handleCallback(new URLSearchParams({ error: 'access_denied', state: stateOf((await oa4.authUrl())) }))).rejects.toThrow(/access_denied/);
    expect(await db.getSetting('gmail.refresh_token')).toBeUndefined();
  });

  it('a revoked or expired grant disconnects cleanly; disconnect revokes the token at Google', async () => {
    const db = await freshDb();
    const g = mockGoogle({ refreshFails: 'invalid_grant' });
    const oa = new GoogleOAuth(db, { ...OPTS, fetch: g.f });
    await oa.handleCallback(new URLSearchParams({ code: 'c', state: stateOf((await oa.authUrl())) }));
    (oa as any).access = null;
    await expect(oa.accessToken()).rejects.toBeInstanceOf(NotConnectedError);
    expect(oa.connected).toBe(false);

    const g2 = mockGoogle();
    const ob = new GoogleOAuth(db, { ...OPTS, fetch: g2.f });
    await ob.handleCallback(new URLSearchParams({ code: 'c', state: stateOf((await ob.authUrl())) }));
    await ob.disconnect();
    expect(ob.connected).toBe(false);
    expect(g2.calls.some(c => c.url.startsWith('https://oauth2.googleapis.com/revoke?token=rt-1'))).toBe(true);
  });

  it('the live Gmail transport cannot be constructed under tests', async () => {
    const db = await freshDb();
    const cfg = { ...readConfig({ MAIL_MODE: 'gmail', GOOGLE_CLIENT_ID: 'x', GOOGLE_CLIENT_SECRET: 'y' }), dbPath: ':memory:' };
    expect(() => new RealMailTransport(cfg, new GoogleOAuth(db, OPTS))).toThrow(/Refusing/);
  });
});

/** Local mailbox that behaves like Gmail before an account is connected. */
class GatedMailbox extends LocalMailbox { up = false; ready() { return this.up; } }

describe('Nothing is sent or read until Gmail is connected', () => {
  it('engine: queued opening emails wait while the mailbox is not ready, then go out once it is', async () => {
    const h = await Harness.create();
    const gated = new GatedMailbox(h.db, h.clock);
    (h.engine as any).transport = gated;
    h.mail = gated;
    await h.upload();
    expect((await h.sent())).toHaveLength(0);
    expect((await h.outbound('OPENING'))[0].status).toBe('QUEUED');
    expect((await h.outbound('OPENING'))[0].attempts ?? 0).toBe(0); // not burned as failed attempts
    gated.up = true;
    await h.tick();
    expect((await h.outbound('OPENING'))[0].status).toBe('SENT');
    expect((await h.sent())).toHaveLength(1);
  });

  it('HTTP: uploads are refused until connected, sign-in redirects to Google, and no token reaches the browser', async () => {
    const h = await Harness.create();
    const gated = new GatedMailbox(h.db, h.clock);
    (h.engine as any).transport = gated;
    h.app.transport = gated;
    const g = mockGoogle();
    h.app.oauth = new GoogleOAuth(h.db, { ...OPTS, fetch: g.f });
    const srv = createServer(h.app).listen(0, '127.0.0.1');
    await new Promise(r => srv.once('listening', r));
    const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    try {
      const up = await fetch(base + '/api/upload', { method: 'POST', body: JSON.stringify({ fileBase64: (await buildWorkbook(officialSpec())).toString('base64'), uploaderEmail: MANAGER }) });
      expect(up.status).toBe(409);
      expect((await h.db.all('SELECT * FROM uploads'))).toHaveLength(0);

      const start = await fetch(base + '/auth/google', { redirect: 'manual' });
      expect(start.status).toBe(302);
      const loc = start.headers.get('location')!;
      expect(loc).toMatch(/^https:\/\/accounts\.google\.com\//);

      const bad = await fetch(base + '/auth/google/callback?code=x&state=forged', { redirect: 'manual' });
      expect(bad.headers.get('location')).toMatch(/^\/\?gmail_error=/);

      const ok = await fetch(`${base}/auth/google/callback?code=c&state=${stateOf(loc)}`, { redirect: 'manual' });
      expect(ok.headers.get('location')).toBe('/?gmail=connected');
      gated.up = h.app.oauth.connected;

      const s = await fetch(base + '/api/state').then(r => r.text());
      expect(JSON.parse(s).gmail).toMatchObject({ connected: true, account: 'outreach@gmail.com' });
      expect(s).not.toContain('rt-1');
      expect(s).not.toContain('at-1');
      expect(s).not.toContain('shh-secret');
      expect(JSON.stringify(stateView(h.app))).not.toContain('rt-1');

      const sample = await fetch(base + '/api/upload-sample', { method: 'POST', body: JSON.stringify({ name: 'official', uploaderEmail: MANAGER }) });
      expect(sample.status).toBe(200); // GatedMailbox is a LocalMailbox; real Gmail mode refuses samples (see server.ts)

      const off = await fetch(base + '/api/gmail/disconnect', { method: 'POST', body: '{}' }).then(r => r.json() as any);
      expect(off.ok).toBe(true);
      expect(h.app.oauth.connected).toBe(false);
    } finally { srv.close(); }
  });
});
