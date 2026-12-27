import type { FastifyInstance } from 'fastify';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { crosspost } from './apps.js';

// Visitors (Vercel) and Google Search numbers for every site in posting/accounts.toml.
// `crosspost sites` does the reading and holds the logins; this only runs and remembers it.
const FRESH = 60 * 60_000;

async function runCrosspost(): Promise<unknown> {
  try {
    const { stdout } = await promisify(execFile)(crosspost, ['sites', '--json'], { timeout: 150_000, maxBuffer: 8_000_000 });
    return JSON.parse(stdout);
  } catch (error) {
    const said = String((error as { stderr?: string }).stderr ?? '').trim().split('\n').pop();
    throw Object.assign(new Error(said || 'Could not read the site numbers on your laptop.'), { statusCode: 502 });
  }
}

export function registerSites(app: FastifyInstance, read = runCrosspost) {
  let last: { at: string; sites: unknown } | undefined;
  let reading: Promise<{ at: string; sites: unknown }> | undefined;
  app.get<{ Querystring: { refresh?: string } }>('/api/sites', async request => {
    if (last && request.query.refresh !== '1' && Date.now() - Date.parse(last.at) < FRESH) return last;
    reading ??= read().then(sites => last = { at: new Date().toISOString(), sites }).finally(() => { reading = undefined; });
    return reading;
  });
}
