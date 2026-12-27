import type { FastifyInstance } from 'fastify';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, writeFile, rm, access } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { z } from 'zod';
const exec = promisify(execFile);
const run = (command: string, args: string[]) => exec(command, args, { timeout: 120_000, maxBuffer: 2 * 1024 * 1024 });

export function registerVoice(app: FastifyInstance, dataDir: string) {
  let jobs = 0;
  async function temporary<T>(work: (dir: string) => Promise<T>) {
    if (jobs >= 2) throw Object.assign(new Error('Voice is busy. Try again in a moment.'), { statusCode: 429 });
    jobs++;
    let dir: string | undefined;
    try { dir = await mkdtemp(path.join(os.tmpdir(), 'agent-city-voice-')); return await work(dir); }
    finally { jobs--; if (dir) await rm(dir, { recursive: true, force: true }); }
  }
  app.addContentTypeParser(/^audio\/(mp4|webm|wav|ogg)(;.*)?$/, { parseAs: 'buffer', bodyLimit: 12 * 1024 * 1024 }, (_request, body, done) => done(null, body));
  app.post('/api/voice/transcribe', { bodyLimit: 12 * 1024 * 1024 }, async request => {
    if (!Buffer.isBuffer(request.body) || request.body.length < 100) throw Object.assign(new Error('Record some speech first.'), { statusCode: 400 });
    const input = request.body;
    const model = process.env.WHISPER_MODEL ?? path.join(dataDir, 'models/ggml-base.en.bin');
    try { await access(model); } catch { throw Object.assign(new Error('The laptop speech model is not installed.'), { statusCode: 503 }); }
    return temporary(async dir => {
      const format = String(request.headers['content-type']).split(';')[0].split('/')[1];
      await writeFile(path.join(dir, 'recording'), input);
      await run('ffmpeg', ['-v', 'error', '-nostdin', '-protocol_whitelist', 'file,pipe', '-f', format === 'webm' ? 'matroska' : format, '-i', path.join(dir, 'recording'), '-t', '90', '-ar', '16000', '-ac', '1', path.join(dir, 'speech.wav')]);
      await run('whisper-cli', ['-m', model, '-f', path.join(dir, 'speech.wav'), '-l', 'en', '-otxt', '-of', path.join(dir, 'transcript'), '-np', '-nt']);
      const text = (await readFile(path.join(dir, 'transcript.txt'), 'utf8')).trim();
      return { text };
    });
  });
  app.post('/api/voice/speak', async (request, reply) => {
    const { text } = z.object({ text: z.string().trim().min(1).max(12000) }).parse(request.body);
    const audio = await temporary(async dir => {
      await writeFile(path.join(dir, 'text.txt'), text);
      await run('/usr/bin/say', ['-f', path.join(dir, 'text.txt'), '-o', path.join(dir, 'speech.wav'), '--file-format=WAVE', '--data-format=LEI16@22050']);
      await run('ffmpeg', ['-v', 'error', '-nostdin', '-i', path.join(dir, 'speech.wav'), '-codec:a', 'libmp3lame', '-b:a', '96k', path.join(dir, 'speech.mp3')]);
      const bytes = await readFile(path.join(dir, 'speech.mp3'));
      if (bytes.length < 1000) throw new Error('The laptop could not generate speech audio.');
      return bytes;
    });
    return reply.type('audio/mpeg').send(audio);
  });
}
