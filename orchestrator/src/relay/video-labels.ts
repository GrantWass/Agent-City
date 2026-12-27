import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';

const humanize = (value: string) => value.replace(/[_-]+/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
async function textWithin(root: string, file: string) {
  try {
    const canonical = await realpath(file);
    if (!canonical.startsWith(await realpath(root) + path.sep) || (await stat(canonical)).size > 256_000) return '';
    return await readFile(canonical, 'utf8');
  } catch { return ''; }
}
/** Names for a physics render, from its sidecar files or its filename. `output` is the repo's out folder. */
export async function videoLabels(output: string, relative: string) {
  const stem = path.basename(relative, path.extname(relative));
  let title = humanize(stem); let detail = ''; let labelSource = 'Filename';
  const caption = await textWithin(output, path.join(output, relative.replace(/\.[^.]+$/, '.txt')));
  let metadata: Record<string, unknown> = {};
  try { metadata = JSON.parse(await textWithin(output, path.join(output, relative.replace(/\.[^.]+$/, '.json')))) ?? {}; } catch { /* optional */ }
  const purpose = /^race_/.test(stem) ? 'Ball race' : /^(sweep_|soft)/.test(stem) ? 'Softness / ASMR comparison' : /^rings_/.test(stem) ? 'Music-synced ring escape' : /^power_doubles/.test(stem) ? 'Melody ball multiplication' : 'Physics simulation';
  if (/^rings_for_/.test(stem)) detail = 'Add the matching song in TikTok';
  if (typeof metadata.title === 'string' && metadata.title.trim()) { title = metadata.title.slice(0, 300); labelSource = 'Render metadata'; }
  const variant = [metadata.scene, metadata.palette, metadata.variant].filter(v => typeof v === 'string').map(v => humanize(String(v))).join(' · ');
  if (variant) detail = variant;
  return { title, purpose, detail, labelSource, caption: caption.trim() || (typeof metadata.caption === 'string' ? metadata.caption.trim().slice(0, 4000) : '') };
}
