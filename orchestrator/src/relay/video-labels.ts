import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';

const humanize = (value: string) => value.replace(/[_-]+/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
async function textWithin(root: string, file: string, maxBytes = 256_000) {
  try {
    const canonical = await realpath(file);
    if (!canonical.startsWith(await realpath(root) + path.sep) || (await stat(canonical)).size > maxBytes) return '';
    return await readFile(canonical, 'utf8');
  } catch { return ''; }
}
export async function videoLabels(project: { id: string; path: string }, relative: string) {
  const stem = path.basename(relative, path.extname(relative));
  const output = path.join(project.path, 'out');
  let title = humanize(stem); let purpose = 'Video export'; let detail = ''; let labelSource = 'Filename';
  const caption = await textWithin(output, path.join(output, relative.replace(/\.[^.]+$/, '.txt')));
  let metadata: Record<string, unknown> = {};
  try { metadata = JSON.parse(await textWithin(output, path.join(output, relative.replace(/\.[^.]+$/, '.json')))) ?? {}; } catch { /* optional */ }
  if (project.id === 'socca') {
    const goal = /^goal_(\d+)$/.exec(stem);
    purpose = goal ? 'Football goal comparison' : stem.startsWith('match_') ? 'Football match highlights' : 'Football video';
    if (goal) {
      title = `Goal #${Number(goal[1])} comparison`;
      try {
        const data = JSON.parse(await textWithin(project.path, path.join(project.path, 'data/goals.json'), 8_000_000));
        const players = data.selection.map((id: string) => data.players[id]?.display || id);
        if (players.length) { title = `${players.join(' vs ')} · Goal #${Number(goal[1])}`; labelSource = 'Current Socca selection'; }
      } catch { /* Keep the filename label. */ }
    }
    // a goal's caption opens with the same question every time, so it can't name the video
    if (caption.trim() && !goal) { title = caption.split('\n')[0].trim(); detail = caption.split('\n').slice(1).filter(line => line && !line.startsWith('#')).join(' · '); labelSource = 'Saved caption'; }
  } else if (project.id === 'tiktok') {
    purpose = /^race_/.test(stem) ? 'Ball race' : /^(sweep_|soft)/.test(stem) ? 'Softness / ASMR comparison' : /^rings_/.test(stem) ? 'Music-synced ring escape' : /^power_doubles/.test(stem) ? 'Melody ball multiplication' : 'Physics simulation';
    if (/^rings_for_/.test(stem)) detail = 'Add the matching song in TikTok';
  }
  if (typeof metadata.title === 'string' && metadata.title.trim()) { title = metadata.title.slice(0, 300); labelSource = 'Render metadata'; }
  const variant = [metadata.scene, metadata.palette, metadata.variant].filter(v => typeof v === 'string').map(v => humanize(String(v))).join(' · ');
  if (variant) detail = variant;
  return { title, purpose, detail, labelSource, caption: caption.trim() || (typeof metadata.caption === 'string' ? metadata.caption.trim().slice(0, 4000) : '') };
}
