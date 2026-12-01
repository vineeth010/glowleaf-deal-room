import { summaryStatusLines } from '../src/templates.js';
import { describe, it, expect } from 'vitest';
import type { AddressInfo } from 'node:net';
import { createServer } from '../src/server.js';
import { Harness, MANAGER } from './harness.js';
import { buildWorkbook, officialSpec } from '../src/samples.js';

describe('HTTP API: upload → worker → composer → summary', () => {
  it('drives the official sample through the real server routes', async () => {
    const h = await Harness.create();
    const srv = createServer(h.app).listen(0, '127.0.0.1');
    await new Promise(r => srv.once('listening', r));
    const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    const post = (p: string, b: unknown) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) }).then(r => r.json() as any);
    try {
      const html = await fetch(base + '/').then(r => r.text());
      expect(html).toContain('Glowleaf Deal Room');

      // Anyone may upload: no uploader identity is needed, and a claimed one is ignored.
      const up = await post('/api/upload', { fileBase64: (await buildWorkbook(officialSpec())).toString('base64'), filename: 'official.xlsx', uploaderEmail: 'anyone@else.com' });
      expect(up.status).toBe('created');
      const camp = await fetch(`${base}/api/campaigns/${up.campaignId}`).then(r => r.json() as any);
      const pk = camp.invites[0].pk;
      expect(camp.outbound[0]).toMatchObject({ kind: 'OPENING', status: 'SENT' });

      await post('/api/compose', { invitePk: pk, body: 'Could you do 12k?' });
      await post('/api/compose', { invitePk: pk, body: 'Yes, agreed' });
      const inv = await fetch(`${base}/api/invites/${pk}`).then(r => r.json() as any);
      expect(inv.invite.state).toBe('CONFIRMED');
      const kinds = inv.timeline.map((t: any) => t.type === 'outbound' ? t.kind : t.type);
      expect(kinds).toEqual(['OPENING', 'inbound', 'state', 'OFFER', 'inbound', 'state', 'CONFIRMATION']);
      const evidence = inv.timeline.find((t: any) => t.type === 'inbound').interpretation;
      expect(evidence.validated.requested.paise).toBe(1_200_000);
      expect(evidence.rule).toMatch(/R5/);

      const state = await fetch(base + '/api/state').then(r => r.json() as any);
      expect(state.modes).toMatchObject({ mail: 'local', ai: 'fixture', clock: 'simulated' });
      const mail = await fetch(base + '/api/mailbox').then(r => r.json() as Promise<any[]>);
      expect(summaryStatusLines(mail.find(m => m.subject === 'Creator outreach summary').body)).toBe('INV-001 | CONFIRMED | 12000');

      const adv = await post('/api/clock/advance', { minutes: 30 });
      expect(Date.parse(adv.now) - Date.parse(state.now)).toBe(30 * 60_000);
    } finally { srv.close(); }
  });
});
