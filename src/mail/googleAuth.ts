// Google OAuth 2.0 (authorization-code flow, offline access) for sending and reading mail as the connected
// Gmail account over SMTP/IMAP with XOAUTH2. The refresh token is stored server-side in the database settings
// table and is never sent to the browser.
import crypto from 'node:crypto';
import type { Db } from '../db.js';

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
const USERINFO_URL = 'https://openidconnect.googleapis.com/v1/userinfo';
/** Full mail scope is what Gmail requires for SMTP/IMAP XOAUTH2. */
export const GMAIL_SCOPES = ['https://mail.google.com/', 'openid', 'email'];

const K_REFRESH = 'gmail.refresh_token';
const K_ACCOUNT = 'gmail.account';
const K_CONNECTED_AT = 'gmail.connected_at';

export interface GoogleOAuthOptions { clientId: string; clientSecret: string; redirectUri: string; fetch?: typeof fetch }

export class GoogleOAuth {
  private access: { token: string; expiresAt: number } | null = null;
  /** Cached copy of the stored connection (refreshed by load()), so status getters stay synchronous. */
  private saved: { refresh?: string; account?: string; connectedAt?: string } = {};
  private f: typeof fetch;

  constructor(private db: Db, readonly opts: GoogleOAuthOptions) {
    this.f = opts.fetch ?? fetch;
  }

  /** Read the stored connection. Called at startup and at the start of each request / worker tick. */
  async load() {
    this.saved = { refresh: await this.db.getSetting(K_REFRESH), account: await this.db.getSetting(K_ACCOUNT), connectedAt: await this.db.getSetting(K_CONNECTED_AT) };
    return this;
  }

  get configured() { return Boolean(this.opts.clientId && this.opts.clientSecret && this.opts.redirectUri); }
  get account(): string | null { return this.saved.account ?? null; }
  get connected() { return Boolean(this.saved.refresh && this.account); }
  get connectedAt(): number | null { return this.saved.connectedAt ? Number(this.saved.connectedAt) : null; }

  /**
   * Start the consent flow. `state` is single-use and expires after 10 minutes (CSRF protection). It is kept in the
   * database, because on serverless hosting the callback may reach a different instance than the one that started it.
   */
  async authUrl(): Promise<string> {
    const state = crypto.randomBytes(24).toString('base64url');
    const now = Date.now();
    await this.db.run(`DELETE FROM settings WHERE key LIKE 'oauth_state.%' AND value::bigint < ?`, now);
    await this.db.setSetting(`oauth_state.${state}`, String(now + 10 * 60_000));
    const q = new URLSearchParams({
      client_id: this.opts.clientId, redirect_uri: this.opts.redirectUri, response_type: 'code',
      scope: GMAIL_SCOPES.join(' '), access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true', state,
    });
    return `${AUTH_URL}?${q}`;
  }

  /** Handle the redirect back from Google: verify state, exchange the code, store the refresh token. */
  async handleCallback(params: URLSearchParams): Promise<string> {
    const state = params.get('state') ?? '';
    const row = state ? await this.db.get(`DELETE FROM settings WHERE key = ? RETURNING value`, `oauth_state.${state}`) : undefined;
    const exp = row ? Number(row.value) : 0;
    if (!exp || exp < Date.now()) throw new Error('Sign-in link expired or was not started here. Try Connect Gmail again.');
    if (params.get('error')) throw new Error(`Google returned: ${params.get('error')}`);
    const code = params.get('code');
    if (!code) throw new Error('Google did not return an authorization code');

    const tok = await this.tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: this.opts.redirectUri });
    const granted = String(tok.scope ?? '').split(' ');
    if (!granted.includes('https://mail.google.com/')) throw new Error('The Gmail permission was not granted, so mail cannot be sent. Try again and allow access to Gmail.');
    if (!tok.refresh_token) throw new Error('Google did not return a refresh token. Remove the app from your Google account permissions and connect again.');
    const info = await this.f(USERINFO_URL, { headers: { authorization: `Bearer ${tok.access_token}` } });
    if (!info.ok) throw new Error(`Could not read the Google account email (${info.status})`);
    const user = await info.json() as { email?: string; email_verified?: boolean };
    if (!user.email || user.email_verified === false) throw new Error('Google account email is missing or unverified');

    await this.db.setSetting(K_REFRESH, tok.refresh_token);
    await this.db.setSetting(K_ACCOUNT, user.email.toLowerCase());
    await this.db.setSetting(K_CONNECTED_AT, String(Date.now()));
    await this.load();
    this.access = { token: tok.access_token, expiresAt: Date.now() + (Number(tok.expires_in ?? 3600) - 60) * 1000 };
    return user.email.toLowerCase();
  }

  /** A valid access token, refreshed when it is within a minute of expiry. */
  async accessToken(): Promise<string> {
    if (this.access && this.access.expiresAt > Date.now()) return this.access.token;
    const refresh = await this.db.getSetting(K_REFRESH);
    if (!refresh) throw new NotConnectedError('Gmail is not connected');
    try {
      const tok = await this.tokenRequest({ grant_type: 'refresh_token', refresh_token: refresh });
      this.access = { token: tok.access_token, expiresAt: Date.now() + (Number(tok.expires_in ?? 3600) - 60) * 1000 };
      return this.access.token;
    } catch (e) {
      // invalid_grant = the user revoked access or the token expired (7 days for apps in Google "Testing" status).
      if (/invalid_grant/.test((e as Error).message)) { await this.forget(); throw new NotConnectedError('Gmail access was revoked or expired. Connect Gmail again.'); }
      throw e;
    }
  }

  async disconnect() {
    const refresh = await this.db.getSetting(K_REFRESH);
    await this.forget();
    if (refresh) await this.f(`${REVOKE_URL}?token=${encodeURIComponent(refresh)}`, { method: 'POST' }).catch(() => {});
  }

  private async forget() {
    this.access = null;
    this.saved = {};
    await this.db.run(`DELETE FROM settings WHERE key IN (?, ?, ?)`, K_REFRESH, K_ACCOUNT, K_CONNECTED_AT);
  }

  private async tokenRequest(body: Record<string, string>): Promise<any> {
    const r = await this.f(TOKEN_URL, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: this.opts.clientId, client_secret: this.opts.clientSecret, ...body }),
    });
    const j: any = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`Google token request failed: ${j.error ?? r.status}${j.error_description ? ` (${j.error_description})` : ''}`);
    return j;
  }
}

export class NotConnectedError extends Error {}
