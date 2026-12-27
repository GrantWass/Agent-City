import { describe, expect, it } from 'vitest';
import { cached, createModels, type CatalogModel } from '../src/relay/models.js';

const of = (...ids: string[]): CatalogModel[] => ids.map(id => ({ id, label: id }));
function setup(catalog: { codex?: CatalogModel[]; claude?: CatalogModel[]; opencode?: CatalogModel[] }) {
  return createModels({ codex: async () => catalog.codex ?? [], claude: async () => catalog.claude ?? [], opencode: async () => catalog.opencode ?? [] });
}
describe('newest-model routing', () => {
  it('compares versions numerically, whatever order the catalog uses', async () => {
    expect(await setup({ codex: of('gpt-6.9-astra', 'gpt-6.10-astra', 'gpt-6-astra', 'gpt-7-sol') }).resolve('codex', 'astra')).toBe('gpt-6.10-astra');
    expect(await setup({ codex: of('gpt-6.10-astra', 'gpt-7-astra') }).resolve('codex', 'astra')).toBe('gpt-7-astra');
  });
  it('picks up a release without restarting', async () => {
    const catalog = { codex: of('gpt-6.3-astra') };
    const models = setup(catalog);
    expect(await models.resolve('codex', 'astra')).toBe('gpt-6.3-astra');
    catalog.codex.push(...of('gpt-6.4-astra'));
    expect(await models.resolve('codex', 'astra')).toBe('gpt-6.4-astra');
  });
  it('stays in the same OpenCode tier and keeps the effort variant', async () => {
    const opencode = of('opencode-go/deepseek-v4.1-flash', 'opencode-go/deepseek-v5-flash-fast', 'opencode-go/deepseek-v5-pro', 'opencode/deepseek-v6-flash-free');
    expect(await setup({ opencode }).resolve('opencode', 'deepseek-flash')).toBe('opencode-go/deepseek-v4.1-flash#high');
    expect((await setup({ opencode }).list()).opencode.map(choice => choice.id)).toEqual(['deepseek-flash']);
  });
  it('leaves Claude aliases to Claude Code and shows what they currently mean', async () => {
    const models = setup({ claude: [{ id: 'opus', label: 'Opus 5.6' }] });
    expect(await models.resolve('claude', 'opus')).toBe('opus');
    expect((await models.list()).claude).toEqual([{ id: 'opus', label: 'Opus', effort: 'medium', current: 'Opus 5.6' }]);
  });
  it('passes exact IDs and the account default through', async () => {
    expect(await setup({}).resolve('codex', 'gpt-6-astra')).toBe('gpt-6-astra');
    expect(await setup({}).resolve('claude', '')).toBeUndefined();
  });
  it('refreshes on expiry and keeps the last good catalog on failure', async () => {
    let time = 0, result: () => CatalogModel[] = () => of('a');
    const load = cached(async () => result(), () => time);
    expect(await load()).toEqual(of('a'));
    result = () => of('b');
    expect(await load()).toEqual(of('a'));
    time += 5 * 60_000;
    expect(await load()).toEqual(of('b'));
    result = () => { throw new Error('offline'); };
    time += 5 * 60_000;
    expect(await load()).toEqual(of('b'));
  });
});
