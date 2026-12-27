import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, stat, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
const exec = promisify(execFile);
const pending = new Map<string, Promise<string>>();
let queue = Promise.resolve();
export async function videoThumbnail(file: string, version: string) {
  const root = path.join(os.tmpdir(), 'agent-city-video-assets');
  const key = createHash('sha256').update(`${file}:${version}:thumbnail:v2`).digest('hex');
  const target = path.join(root, `${key}.jpg`);
  if (await stat(target).catch(() => null)) return target;
  if (pending.has(key)) return pending.get(key)!;
  const task = queue.then(async () => {
    await mkdir(root, { recursive: true, mode: 0o700 });
    const temporary = `${target}.${randomUUID()}.jpg`;
    try {
      const args = ['-i', file, '-frames:v', '1', '-vf', 'scale=360:360:force_original_aspect_ratio=decrease,thumbnail=60', '-q:v', '4'];
      await exec('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...args, temporary], { timeout: 30_000, maxBuffer: 1024 * 1024 });
      await rename(temporary, target);
      return target;
    } finally { await rm(temporary, { force: true }); }
  });
  // Serialize encodes to keep the laptop responsive and coalesce duplicate requests.
  queue = task.then(() => {}, () => {});
  pending.set(key, task);
  try { return await task; } finally { pending.delete(key); }
}
