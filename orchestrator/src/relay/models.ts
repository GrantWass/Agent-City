import { execFile } from 'node:child_process';
import os from 'node:os';
import { promisify } from 'node:util';
import { z } from 'zod';
import { JsonProcess } from './process.js';
import type { ModelOption, Provider } from './types.js';

const exec = promisify(execFile);
/** A concrete model the installed CLI says this account can use. */
export interface CatalogModel { id: string; label: string }
export type Catalogs = Record<Provider, () => Promise<CatalogModel[]>>;

// Choices name a family, never a version. `match` captures the version, and the highest one wins.
// Claude needs no pattern: Claude Code resolves these aliases to its latest model itself.
interface Family { provider: Provider; id: string; label: string; effort?: string; match?: RegExp; variant?: string }
export const families: Family[] = [
  { provider: 'codex', id: 'astra', label: 'Astra', effort: 'medium', match: /^gpt-(\d+(?:\.\d+)*)-astra$/ },
  { provider: 'codex', id: 'sol', label: 'Sol', effort: 'medium', match: /^gpt-(\d+(?:\.\d+)*)-sol$/ },
  { provider: 'claude', id: 'opus', label: 'Opus', effort: 'medium' },
  { provider: 'claude', id: 'sonnet', label: 'Sonnet', effort: 'medium' },
  { provider: 'claude', id: 'fable', label: 'Fable', effort: 'medium' },
  { provider: 'opencode', id: 'deepseek-flash', label: 'DeepSeek Flash', effort: 'high', variant: 'high', match: /^opencode-go\/deepseek-v(\d+(?:\.\d+)*)-flash$/ },
  { provider: 'opencode', id: 'muse-spark', label: 'Meta Muse Spark Contributor', effort: 'medium', variant: 'medium', match: /^opencode-go\/muse-spark-(\d+(?:\.\d+)*)-contributor$/ },
];

function compareVersions(a: string, b: string) {
  const left = a.split('.').map(Number), right = b.split('.').map(Number);
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const difference = (left[i] ?? 0) - (right[i] ?? 0);
    if (difference) return difference;
  }
  return 0;
}
function newest(family: Family, catalog: CatalogModel[]) {
  if (!family.match) return catalog.find(model => model.id === family.id);
  let best: { model: CatalogModel; version: string } | undefined;
  for (const model of catalog) {
    const version = family.match.exec(model.id)?.[1];
    if (version && (!best || compareVersions(version, best.version) > 0)) best = { model, version };
  }
  return best?.model;
}

export function createModels(catalogs: Catalogs) {
  return {
    /** Picker choices. A family with no usable model is left out, unless its catalog could not be read. */
    async list(): Promise<Record<Provider, ModelOption[]>> {
      const choices = async (provider: Provider) => {
        const catalog = await catalogs[provider]();
        return families.filter(family => family.provider === provider).flatMap(family => {
          const model = newest(family, catalog);
          if (!model && catalog.length) return [];
          return [{ id: family.id, label: family.label, ...(family.effort ? { effort: family.effort } : {}),
            ...(model ? { current: model.label, ...(family.match ? { resolved: model.id + (family.variant ? `#${family.variant}` : '') } : {}) } : {}) }];
        });
      };
      const [codex, claude, opencode] = await Promise.all([choices('codex'), choices('claude'), choices('opencode')]);
      return { codex, claude, opencode };
    },
    /** Turn a family into the newest concrete model. Exact model IDs pass through untouched. */
    async resolve(provider: Provider, id?: string): Promise<string | undefined> {
      const family = families.find(item => item.provider === provider && item.id === id);
      if (!family?.match) return id || undefined;
      const model = newest(family, await catalogs[provider]());
      if (!model) throw Object.assign(new Error(`Could not find a current ${family.label} model in the ${provider} catalog on your laptop.`), { statusCode: 503 });
      return model.id + (family.variant ? `#${family.variant}` : '');
    },
  };
}

// Short cache so new releases appear without a restart; keep the last good list if a CLI hiccups.
export function cached(load: () => Promise<CatalogModel[]>, now = Date.now): () => Promise<CatalogModel[]> {
  let models: CatalogModel[] = [];
  let expires = 0;
  let loading: Promise<CatalogModel[]> | undefined;
  return () => {
    if (now() < expires) return Promise.resolve(models);
    return loading ??= load().catch(() => []).then(found => {
      if (found.length) models = found;
      expires = now() + (found.length ? 5 * 60_000 : 15_000);
      return models;
    }).finally(() => { loading = undefined; });
  };
}

// The accounts, not this app, decide which models are usable. None of these run a model turn.
export function installedCatalogs(): Catalogs {
  const options = { timeout: 20_000, maxBuffer: 4 * 1024 * 1024 };
  return {
    codex: cached(async () => {
      const { stdout } = await exec('codex', ['debug', 'models'], options);
      return z.object({ models: z.array(z.object({ slug: z.string(), display_name: z.string().optional(), visibility: z.string().optional() })) }).parse(JSON.parse(stdout))
        .models.filter(model => model.visibility !== 'hide').map(model => ({ id: model.slug, label: model.display_name || model.slug }));
    }),
    claude: cached(async () => {
      const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--permission-prompt-tool', 'stdio'];
      const claude = new JsonProcess('claude', args, os.tmpdir(), () => {}, () => {});
      const timer = setTimeout(() => { void claude.close(); }, options.timeout);
      try {
        const result = await claude.request('initialize', { hooks: null }, true);
        return z.array(z.object({ value: z.string(), displayName: z.string() })).parse(result.models).map(model => ({ id: model.value, label: model.displayName }));
      } finally { clearTimeout(timer); await claude.close(); }
    }),
    opencode: cached(async () => {
      const { stdout } = await exec('opencode', ['models'], options);
      return stdout.split('\n').map(line => line.trim()).filter(line => /^[^\s/]+\/\S+$/.test(line)).map(id => ({ id, label: id.slice(id.indexOf('/') + 1) }));
    }),
  };
}
