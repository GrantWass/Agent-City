import 'dotenv/config';
import { mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRelayApp } from './relay/app.js';

const dataDir = process.env.RELAY_DATA_DIR ?? path.join(os.homedir(), '.agent-city');
await mkdir(dataDir, { recursive: true, mode: 0o700 });
const app = await createRelayApp({ dataDir });
const host = process.env.HOST ?? '127.0.0.1';
const port = Number(process.env.PORT ?? 3001);
await app.listen({ host, port });
console.log(`\nAgent City · laptop relay\nOpen http://localhost:${port}\nAccess is controlled by your network. Phone setup: docs/remote-access.md\n`);
let shuttingDown = false;
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => {
  if (shuttingDown) return;
  shuttingDown = true;
  void app.close().then(() => process.exit(0), error => { console.error(error); process.exit(1); });
});
