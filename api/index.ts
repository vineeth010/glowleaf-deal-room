// Vercel serverless entry. Every route (the console page, the JSON API, Google sign-in, and the scheduled
// worker at /api/cron) is served by the same handler as `npm start`. The app is built once per warm instance.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createApp, type App } from '../src/app.js';
import { readConfig } from '../src/config.js';
import { handle } from '../src/server.js';

let app: Promise<App> | null = null;

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  app ??= createApp(readConfig()).catch(e => { app = null; throw e; });
  let a: App;
  try { a = await app; }
  catch (e) {
    res.writeHead(500, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ error: `Startup failed: ${(e as Error).message}. Check DATABASE_URL and the other environment variables in Vercel.` }));
  }
  return handle(a, req, res);
}
