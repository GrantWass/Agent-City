import { expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createRelayApp } from '../src/relay/app.js';

it('reads the sites once an hour, again on request, and reports a failure', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'sites-test-'));
  let reads = 0;
  let broken = false;
  const app = await createRelayApp({ dataDir: dir, soccaSpawn: false, logger: false, readSites: async () => {
    reads++;
    if (broken) throw Object.assign(new Error('gcloud: sign in again'), { statusCode: 502 });
    return [{ name: 'demo' }];
  } });
  try {
    const [first, same] = await Promise.all([app.inject('/api/sites'), app.inject('/api/sites')]);
    expect(first.json().sites).toEqual([{ name: 'demo' }]);
    expect(same.json()).toEqual(first.json());
    await app.inject('/api/sites');
    expect(reads).toBe(1);
    await app.inject('/api/sites?refresh=1');
    expect(reads).toBe(2);
    broken = true;
    const failed = await app.inject('/api/sites?refresh=1');
    expect([failed.statusCode, failed.json().error]).toEqual([502, 'gcloud: sign in again']);
    expect((await app.inject('/api/sites')).json().sites).toEqual([{ name: 'demo' }]);
  } finally { await app.close(); await rm(dir, { recursive: true, force: true }); }
});
