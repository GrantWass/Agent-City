import { readFile, readdir, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import { z } from 'zod';
import type { FastifyInstance } from 'fastify';

type RawGroup = {
  id?: string;
  name?: string;
  url?: string;
  access?: string;
  members?: number;
  area?: string;
  fit?: string[];
  priority?: number;
  status?: string;
  strikes?: number;
  note?: string;
};

type GroupSuggestion = {
  id: string;
  name: string;
  url: string;
  access: string;
  members: number | null;
  area: string;
  priority: number;
  status: string;
  note: string;
  reason: string;
  score: number;
};

type SocialUpload = { at: string | null; mediaId: string | null; permalink: string | null };

type Upload = {
  slug: string;
  title: string;
  dek: string;
  date: string;
  updated: string | null;
  city: string;
  topics: string[];
  tags: string[];
  url: string;
  activityAt: string;
  instagram: {
    posted: boolean;
    postedAt: string | null;
    url: string;
    direct: boolean;
    mediaId: string | null;
    imageUrl: string;
    captionUrl: string;
  };
  facebook: { posted: boolean; postedAt: string | null };
  groups: GroupSuggestion[];
};

const REGION_BY_CITY: Record<string, string> = {
  kimball: 'panhandle',
  sidney: 'panhandle',
  chappell: 'panhandle',
  ogallala: 'panhandle',
  bridgeport: 'panhandle',
  scottsbluff: 'panhandle',
  alliance: 'panhandle',
  omaha: 'omaha',
  'council-bluffs': 'omaha',
  'la-vista': 'omaha',
  bellevue: 'omaha',
  papillion: 'omaha',
  gretna: 'omaha',
  lincoln: 'lincoln',
  kearney: 'kearney',
  'north-platte': 'north-platte',
  'grand-island': 'grand-island',
  hastings: 'hastings',
};

const FIT_LABELS: Record<string, string> = {
  weather: 'weather',
  'road-conditions': 'road conditions',
  closures: 'closures',
  local: 'local',
  events: 'events',
  trucking: 'trucking',
};

async function directory(value: string) {
  try {
    return (await stat(value)).isDirectory();
  } catch {
    return false;
  }
}

/** Find the i80things checkout without requiring the user to configure it. */
export async function findI80Dir(explicit?: string, projectPaths: string[] = []) {
  const look = async (candidate: string) => {
    const absolute = candidate.startsWith('~/') ? path.join(os.homedir(), candidate.slice(2)) : path.resolve(candidate);
    return await directory(path.join(absolute, 'content', 'posts')) ? absolute : null;
  };
  // An explicit path or env var is a decision, not a hint: do not silently
  // fall back to some other checkout if it has been moved or renamed.
  const explicitCandidates = [explicit, process.env.I80THINGS_DIR].filter((item): item is string => Boolean(item));
  if (explicitCandidates.length) {
    for (const candidate of explicitCandidates) {
      const found = await look(candidate);
      if (found) return found;
    }
    return null;
  }
  const candidates = [
    ...projectPaths.filter(item => path.basename(item).toLowerCase() === 'i80things'),
    path.resolve(process.cwd(), '..', 'i80things'),
    path.join(os.homedir(), 'Documents', 'GitHub', 'i80things'),
  ];
  for (const candidate of candidates) {
    const found = await look(candidate);
    if (found) return found;
  }
  return null;
}

async function siteDetails(repo: string) {
  const siteFile = await readFile(path.join(repo, 'lib', 'site.ts'), 'utf8').catch(() => '');
  const envFile = await readFile(path.join(repo, '.env.local'), 'utf8').catch(() => '');
  const envSite = envFile.match(/^\s*NEXT_PUBLIC_SITE_URL\s*=\s*["']?([^"'\s]+)/m)?.[1];
  const configured = process.env.I80THINGS_SITE_URL || process.env.NEXT_PUBLIC_SITE_URL || envSite;
  const declared = siteFile.match(/url:\s*\(process\.env\.NEXT_PUBLIC_SITE_URL\s*\|\|\s*["']([^"']+)["']/)?.[1];
  const url = (configured || (declared && declared !== 'https://i80things.com' ? declared : '') || 'https://i80things.vercel.app').replace(/\/$/, '');
  const instagramUrl = siteFile.match(/instagramUrl:\s*["']([^"']+)["']/)?.[1]
    || `https://www.instagram.com/${siteFile.match(/instagram:\s*["']([^"']+)["']/)?.[1] || 'i80.things'}/`;
  return { url, instagramUrl };
}

function parseFrontmatter(text: string) {
  if (!text.startsWith('---')) return null;
  const end = text.indexOf('\n---', 3);
  if (end === -1) return null;
  const parsed = YAML.parse(text.slice(3, end));
  return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : null;
}

const strings = (value: unknown) => Array.isArray(value) ? value.map(item => String(item)).filter(Boolean) : [];

function instagramLink(instagramUrl: string, upload: SocialUpload | undefined) {
  // Graph API media IDs are not the numeric IDs used in post shortcodes, so a
  // media ID alone cannot be turned into a reliable permalink. Only use a URL
  // that the publisher recorded explicitly.
  const direct = upload?.permalink || null;
  return { url: direct || instagramUrl, direct: Boolean(direct) };
}

async function readSocial(repo: string) {
  const uploads = new Map<string, { instagram?: SocialUpload; facebook?: SocialUpload }>();
  const ensure = (slug: string) => {
    const existing = uploads.get(slug) || {};
    uploads.set(slug, existing);
    return existing;
  };

  const calls = await readFile(path.join(repo, '.cache', 'social-calls.jsonl'), 'utf8').catch(() => '');
  for (const line of calls.split('\n')) {
    if (!line.trim()) continue;
    let entry: Record<string, unknown>;
    try { entry = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
    if (entry.status !== 'published' || !entry.slug) continue;
    const platform = String(entry.platform || '');
    if (platform !== 'instagram' && platform !== 'facebook') continue;
    const at = typeof entry.at === 'string' ? entry.at : null;
    const mediaId = typeof entry.mediaId === 'string' ? entry.mediaId
      : typeof entry.media_id === 'string' ? entry.media_id
      : typeof entry.id === 'string' && platform === 'instagram' ? entry.id : null;
    const permalink = typeof entry.permalink === 'string' ? entry.permalink
      : typeof entry.url === 'string' ? entry.url : null;
    const value = { at, mediaId, permalink };
    const target = ensure(String(entry.slug));
    const previous = target[platform];
    if (!previous || !previous.at || !value.at || Date.parse(value.at) >= Date.parse(previous.at)) target[platform] = value;
  }

  // The social burst runner writes the published media ID to a dated log.
  const burstDir = path.join(repo, '.cache', 'social-burst');
  const files = (await readdir(burstDir).catch(() => [])).filter(name => name.endsWith('.log')).sort();
  for (const name of files) {
    const text = await readFile(path.join(burstDir, name), 'utf8').catch(() => '');
    const date = name.match(/^(\d{4}-\d{2}-\d{2})/)?.[1];
    for (const block of text.split(/^=== INSTAGRAM /m).slice(1)) {
      const slug = block.split('\n')[0]?.trim();
      const mediaId = block.match(/Published media ID:\s*(\d+)/)?.[1];
      if (!slug || !mediaId) continue;
      const target = ensure(slug);
      if (!target.instagram?.mediaId) target.instagram = {
        at: target.instagram?.at || (date ? `${date}T12:00:00.000Z` : null),
        mediaId,
        permalink: target.instagram?.permalink || null,
      };
    }
  }
  return uploads;
}

function readGroups(value: unknown): RawGroup[] {
  if (!value || typeof value !== 'object') return [];
  const groups = (value as { groups?: unknown }).groups;
  return Array.isArray(groups) ? groups.filter((group): group is RawGroup => Boolean(group) && typeof group === 'object') : [];
}

function suggestGroups(groups: RawGroup[], city: string, topics: string[]) {
  const region = REGION_BY_CITY[city];
  const fit = new Set(topics);
  if (city && city !== 'statewide') fit.add('local');
  const suggestions: GroupSuggestion[] = [];
  for (const group of groups) {
    const priority = Number(group.priority ?? 2);
    const status = String(group.status || 'unknown');
    const strikes = Number(group.strikes ?? 0);
    if (priority === 0 || status === 'skip' || strikes >= 2) continue;
    const area = String(group.area || 'statewide');
    const town = Boolean(city) && area === city;
    const nearby = Boolean(region) && area === region;
    const statewide = area === 'statewide';
    const overlap = (group.fit || []).filter(item => fit.has(item));
    if (!overlap.length && !town && !nearby) continue;

    let score = 0;
    if (town) score += 50;
    else if (nearby) score += 28;
    else if (statewide) score += 12;
    score += overlap.length * 10;
    score += priority === 1 ? 30 : priority === 2 ? 12 : -6;
    if (status === 'needs-check') score -= 8;
    if (score < 40) continue;

    const place = town ? 'This town' : nearby ? 'Regional' : 'Statewide';
    const fits = overlap.map(item => FIT_LABELS[item] || item);
    const reason = [place, fits.join(', '), `Priority ${priority}`, status === 'needs-check' ? 'needs a check' : null]
      .filter(Boolean).join(' · ');
    suggestions.push({
      id: String(group.id || group.url || group.name),
      name: String(group.name || 'Facebook group'),
      url: String(group.url || ''),
      access: String(group.access || 'unknown'),
      members: typeof group.members === 'number' ? group.members : null,
      area,
      priority,
      status,
      note: String(group.note || ''),
      reason,
      score,
    });
  }
  return suggestions.sort((a, b) => b.score - a.score || (b.members || 0) - (a.members || 0)).slice(0, 3);
}

async function loadUploads(repo: string, limit: number): Promise<{ site: string; instagramUrl: string; uploads: Upload[] }> {
  const { url: site, instagramUrl } = await siteDetails(repo);
  const [posts, social, groupsFile] = await Promise.all([
    readdir(path.join(repo, 'content', 'posts')),
    readSocial(repo),
    readFile(path.join(repo, 'data', 'groups.json'), 'utf8').catch(() => ''),
  ]);
  let groups: RawGroup[] = [];
  try { groups = readGroups(groupsFile ? JSON.parse(groupsFile) : null); } catch { /* keep empty */ }

  const uploads: Upload[] = [];
  for (const name of posts.filter(item => item.endsWith('.mdx'))) {
    const text = await readFile(path.join(repo, 'content', 'posts', name), 'utf8').catch(() => '');
    let meta: Record<string, unknown> | null = null;
    try { meta = parseFrontmatter(text); } catch { meta = null; }
    if (!meta || meta.draft === true || typeof meta.title !== 'string') continue;
    const slug = name.slice(0, -4);
    const date = typeof meta.date === 'string' ? meta.date : new Date().toISOString();
    const updated = typeof meta.updated === 'string' ? meta.updated : null;
    const city = typeof meta.city === 'string' ? meta.city : 'statewide';
    const topics = strings(meta.topics);
    const tags = strings(meta.tags);
    const socials = social.get(slug);
    const instagram = instagramLink(instagramUrl, socials?.instagram);
    const instagramAt = socials?.instagram?.at || null;
    const facebookAt = socials?.facebook?.at || null;
    const activity = Math.max(...[date, updated, instagramAt, facebookAt].filter(Boolean).map(value => Date.parse(value as string)).filter(Number.isFinite), 0);
    uploads.push({
      slug,
      title: meta.title,
      dek: typeof meta.dek === 'string' ? meta.dek : '',
      date,
      updated,
      city,
      topics,
      tags,
      url: `${site}/news/${slug}`,
      activityAt: activity ? new Date(activity).toISOString() : date,
      instagram: {
        posted: Boolean(instagramAt || socials?.instagram?.mediaId),
        postedAt: instagramAt,
        url: instagram.url,
        direct: instagram.direct,
        mediaId: socials?.instagram?.mediaId || null,
        imageUrl: `${site}/api/social/${slug}`,
        captionUrl: `${site}/api/social/${slug}/caption`,
      },
      facebook: { posted: Boolean(facebookAt), postedAt: facebookAt },
      groups: suggestGroups(groups, city, topics),
    });
  }
  uploads.sort((a, b) => Date.parse(b.activityAt) - Date.parse(a.activityAt) || Date.parse(b.date) - Date.parse(a.date));
  return { site, instagramUrl, uploads: uploads.slice(0, limit) };
}

export type SocialHealth = {
  lastRun: string; ok: boolean; failingSince: string | null; failedRuns: number;
  errors: { platform: string; message: string }[]; hint: string;
};

/**
 * Did the daily desk's automatic Instagram/Facebook step work? Reads the
 * `--- social posts ---` section of .cache/daily-desk/<date>.log (written by
 * scripts/daily-run.sh). Read-only; never reads credentials.
 */
export async function readSocialHealth(repo: string): Promise<SocialHealth | null> {
  const dir = path.join(repo, '.cache', 'daily-desk');
  const logs = (await readdir(dir).catch(() => [] as string[])).filter(name => /^\d{4}-\d{2}-\d{2}\.log$/.test(name)).sort().reverse().slice(0, 90);
  const runs: { date: string; ok: boolean; errors: { platform: string; message: string }[] }[] = [];
  for (const name of logs) {
    const text = await readFile(path.join(dir, name), 'utf8').catch(() => '');
    const start = text.lastIndexOf('--- social posts ---');
    if (start === -1) continue; // desk failed before the social step, or skipped it
    const section = text.slice(start);
    // "Nothing to post" proves nothing about the credentials; judge by runs that tried.
    if (/Nothing to post/i.test(section) && !/^=== /m.test(section)) continue;
    const errors = [...section.matchAll(/^\s+(instagram|facebook):\s*(.+)$/gm)]
      .filter(match => /fail|error|could not|blocked|skipping|invalid|expired|denied/i.test(match[2]))
      .map(match => ({ platform: match[1], message: match[2].trim().slice(0, 300) }));
    runs.push({ date: name.slice(0, 10), ok: !/SOCIAL POST FAILED/.test(section), errors });
  }
  if (!runs.length) return null;
  const latest = runs[0];
  let failedRuns = 0;
  while (failedRuns < runs.length && !runs[failedRuns].ok) failedRuns++;
  const all = latest.errors.map(error => error.message).join(' ');
  const hint = /application has been deleted/i.test(all)
    ? 'The Meta app behind IG_ACCESS_TOKEN was deleted, so every token from it is dead. Create a new Meta app with instagram_content_publish and pages_manage_posts, generate a long-lived token, and put it in i80things/.env.local as IG_ACCESS_TOKEN (and the GitHub secret if you use the Actions fallback).'
    : /api access blocked/i.test(all)
      ? 'Meta blocked API access for the app behind IG_ACCESS_TOKEN. Check the app in the Meta developer dashboard (review status, restrictions), then generate a fresh long-lived token for i80things/.env.local.'
      : /expired|session has been invalidated|oauth/i.test(all)
        ? 'The Instagram token expired or was invalidated. Generate a new long-lived token and update IG_ACCESS_TOKEN in i80things/.env.local.'
        : latest.ok ? '' : 'Open the latest .cache/daily-desk log in i80things for the full error.';
  return { lastRun: latest.date, ok: latest.ok, failingSince: failedRuns ? runs[failedRuns - 1].date : null, failedRuns, errors: latest.errors, hint };
}

export function registerI80(app: FastifyInstance, options: { i80Dir?: string; projectPaths?: () => string[] }) {
  app.get('/api/i80/uploads', async request => {
    const { limit } = z.object({ limit: z.coerce.number().int().min(1).max(50).default(12) }).parse(request.query);
    const repo = await findI80Dir(options.i80Dir, options.projectPaths?.() ?? []);
    if (!repo) return {
      configured: false,
      repo: null,
      site: 'https://i80things.vercel.app',
      instagramUrl: 'https://www.instagram.com/i80.things/',
      posts: [],
    };
    const [result, social] = await Promise.all([loadUploads(repo, limit), readSocialHealth(repo)]);
    return { configured: true, repo, site: result.site, instagramUrl: result.instagramUrl, posts: result.uploads, social };
  });
}
