import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveConfig, resolveHome } from './config.js';

function tmp(): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'oort-cfg-')));
}

describe('config', () => {
  it('defaults', () => {
    const cwd = tmp();
    const home = tmp();
    const c = resolveConfig(cwd, { OORT_HOME: home });
    expect(c.home).toBe(home);
    expect(c.embed).toEqual({
      provider: 'voyage',
      model: 'voyage-3.5-lite',
      dimension: 512,
      dtype: 'int8',
    });
    expect(c.rerank).toEqual({ provider: 'voyage', model: 'rerank-3-lite', topK: 10 });
    expect(c.decide).toEqual({ provider: 'auto' });
    expect(c.writer).toEqual({
      provider: 'anthropic',
      model: 'claude-haiku-5-5',
      maxMemoriesPerObservation: 5,
    });
    expect(c.activation).toEqual({ d: 0.5, ws: 1.0, hotTopN: 50, coldBelow: -2.0 });
    expect(c.recall).toEqual({
      lexicalK: 50,
      denseK: 50,
      rerankK: 30,
      returnK: 10,
      budgetChars: 6000,
      minRerankScore: 0.35,
      minCoverage: 0.5,
      minDenseScore: 0.6,
      skipRerankWhenConfident: true,
      specificityPrior: 0,
      lexicalFirst: true,
      rerankBudgetMs: 2000,
      promptRerankBudgetMs: 400,
      queryCacheTtlSec: 600,
      staleAfterDays: 30,
      promptMode: 'fast',
      adaptiveStop: 'rule',
      sufficientAt: 0.7,
      links: {
        enabled: false,
        seeds: 3,
        pool: 5,
        admit: 2,
        budgetMs: 8,
        fMax: 50,
        factors: { explicit: 1, episode: 0.5, about: 0.6 },
      },
      userLinks: true,
      timeChannel: true,
      enumerationPerSource: 2,
    });
    expect(c.project).toEqual({ private: false });
    expect(c.sources['embed']).toBe('default');
  });

  it('home default falls back to HOME/.oort', () => {
    const h = tmp();
    expect(resolveConfig(tmp(), { HOME: h }).home).toBe(path.join(h, '.oort'));
  });

  it('config.oort-home-resolved-absolute', () => {
    const base = tmp();
    const cwd = path.join(base, 'a', 'b');
    fs.mkdirSync(cwd, { recursive: true });
    const before = process.cwd();
    process.chdir(base);
    try {
      // Hooks run from many working directories; a relative OORT_HOME must not split the store.
      const c = resolveConfig(cwd, { OORT_HOME: 'rel-home' });
      expect(path.isAbsolute(c.home)).toBe(true);
      expect(c.home).toBe(path.join(base, 'rel-home'));
      expect(resolveHome({ OORT_HOME: './x/../rel-home' })).toBe(path.join(base, 'rel-home'));
    } finally {
      process.chdir(before);
    }
  });

  it('config.oort-home-empty-is-unset', () => {
    const h = tmp();
    expect(resolveConfig(tmp(), { OORT_HOME: '', HOME: h }).home).toBe(path.join(h, '.oort'));
    expect(resolveHome({ OORT_HOME: '', HOME: h })).toBe(path.join(h, '.oort'));
  });

  it('config.project-config-false-ignores-project-file', () => {
    // A dotfiles-style HOME: a git repository with an oort.config.json at its root,
    // and OORT_HOME inside it. The drain must see only the home config.
    const h = tmp();
    fs.mkdirSync(path.join(h, '.git'));
    fs.writeFileSync(
      path.join(h, 'oort.config.json'),
      JSON.stringify({ writer: { provider: 'anthropic', model: 'project-model' } }),
    );
    const home = path.join(h, '.oort');
    fs.mkdirSync(home);
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ recall: { returnK: 3 } }));
    const env = { HOME: h, OORT_HOME: home };
    expect(resolveConfig(home, env).writer.model).toBe('project-model');
    const c = resolveConfig(home, env, { projectConfig: false });
    expect(c.writer.model).toBe('claude-haiku-5-5');
    expect(c.recall.returnK).toBe(3);
    expect(c.sources).toMatchObject({ writer: 'default', recall: 'home' });
    // Not even read: an invalid project file does not throw.
    fs.writeFileSync(path.join(h, 'oort.config.json'), '{not json');
    expect(() => resolveConfig(home, env, { projectConfig: false })).not.toThrow();
  });

  it('config.precedence', () => {
    const home = tmp();
    const root = tmp();
    const cwd = path.join(root, 'x', 'y');
    fs.mkdirSync(cwd, { recursive: true });
    fs.writeFileSync(
      path.join(home, 'config.json'),
      JSON.stringify({
        recall: { lexicalK: 5, denseK: 6, rerankK: 7, returnK: 3, budgetChars: 100 },
        writer: { provider: 'anthropic', model: 'home-model' },
      }),
    );
    fs.writeFileSync(
      path.join(root, 'oort.config.json'),
      JSON.stringify({
        writer: { provider: 'anthropic', model: 'project-model' },
        project: { private: true },
      }),
    );
    const c = resolveConfig(cwd, { OORT_HOME: home });
    expect(c.writer.model).toBe('project-model');
    expect(c.recall.lexicalK).toBe(5);
    expect(c.project.private).toBe(true);
    expect(c.embed.model).toBe('voyage-3.5-lite');
    expect(c.sources).toMatchObject({
      writer: 'project',
      project: 'project',
      recall: 'home',
      embed: 'default',
    });
  });

  it('config.rejects-unknown-keys', () => {
    const home = tmp();
    const cwd = tmp();
    fs.writeFileSync(path.join(cwd, 'oort.config.json'), JSON.stringify({ bogusKey: 1 }));
    expect(() => resolveConfig(cwd, { OORT_HOME: home })).toThrow(/bogusKey/);
    fs.rmSync(path.join(cwd, 'oort.config.json'));
    fs.writeFileSync(
      path.join(home, 'config.json'),
      JSON.stringify({ embed: { provider: 'voyage', nested: 2 } }),
    );
    expect(() => resolveConfig(cwd, { OORT_HOME: home })).toThrow(/nested/);
  });

  it('config.serve-is-read-from-the-home-config-only', () => {
    const home = tmp();
    const cwd = tmp();
    fs.writeFileSync(path.join(home, 'config.json'), '{"serve":{"idleMinutes":5}}');
    fs.writeFileSync(
      path.join(cwd, 'oort.config.json'),
      '{"serve":{"autostart":false,"idleMinutes":1},"recall":{"budgetChars":100}}',
    );
    const c = resolveConfig(cwd, { OORT_HOME: home });
    expect(c.serve).toEqual({ autostart: true, idleMinutes: 5 });
    expect(c.sources['serve']).toBe('home');
    expect(c.ignoredProjectKeys).toEqual(['serve']);
    expect(c.recall.budgetChars).toBe(100); // other project keys still apply
    expect(resolveConfig(home, { OORT_HOME: home }).ignoredProjectKeys).toBeUndefined();
  });

  it('config.serve-autostart-is-on-by-default-and-a-home-config-turns-it-off', () => {
    const home = tmp();
    // No config at all, and a config that never mentions serve (an upgrade): on, 30 minutes.
    expect(resolveConfig(home, { OORT_HOME: home }).serve).toEqual({
      autostart: true,
      idleMinutes: 30,
    });
    fs.writeFileSync(path.join(home, 'config.json'), '{"recall":{"budgetChars":100}}');
    expect(resolveConfig(home, { OORT_HOME: home }).serve.autostart).toBe(true);
    fs.writeFileSync(path.join(home, 'config.json'), '{"serve":{"idleMinutes":10}}');
    expect(resolveConfig(home, { OORT_HOME: home }).serve).toEqual({
      autostart: true,
      idleMinutes: 10,
    });
    fs.writeFileSync(path.join(home, 'config.json'), '{"serve":{"autostart":false}}');
    expect(resolveConfig(home, { OORT_HOME: home }).serve.autostart).toBe(false);
  });

  it('config.store-vector-index-defaults-to-auto-and-is-read-from-the-home-config-only (CON-17)', () => {
    const home = tmp();
    const cwd = tmp();
    expect(resolveConfig(cwd, { OORT_HOME: home }).store).toEqual({
      vectorIndex: 'auto',
      binaryAutoThreshold: 100_000,
    });
    // One store per home: a repository cannot change how it is indexed.
    fs.writeFileSync(path.join(cwd, 'oort.config.json'), '{"store":{"vectorIndex":"int8"}}');
    const fromRepo = resolveConfig(cwd, { OORT_HOME: home });
    expect(fromRepo.store.vectorIndex).toBe('auto');
    expect(fromRepo.ignoredProjectKeys).toEqual(['store']);
    fs.writeFileSync(path.join(home, 'config.json'), '{"store":{"vectorIndex":"binary"}}');
    expect(resolveConfig(cwd, { OORT_HOME: home }).store.vectorIndex).toBe('binary');
    // The RaBitQ index (CON-25), likewise home-only.
    fs.writeFileSync(path.join(cwd, 'oort.config.json'), '{"store":{"vectorIndex":"rabitq"}}');
    expect(resolveConfig(cwd, { OORT_HOME: home }).store.vectorIndex).toBe('binary');
    fs.writeFileSync(path.join(home, 'config.json'), '{"store":{"vectorIndex":"rabitq"}}');
    expect(resolveConfig(cwd, { OORT_HOME: home }).store.vectorIndex).toBe('rabitq');
    fs.writeFileSync(path.join(home, 'config.json'), '{"store":{"vectorIndex":"float"}}');
    expect(() => resolveConfig(home, { OORT_HOME: home })).toThrow(/vectorIndex/);
  });

  it('config.adaptive-stop-is-read-from-the-home-config-only (CON-17)', () => {
    const home = tmp();
    const cwd = tmp();
    // A repository must not turn on a model call that sends recalled text, nor hide cold matches.
    fs.writeFileSync(
      path.join(cwd, 'oort.config.json'),
      '{"recall":{"adaptiveStop":"decide","sufficientAt":0,"budgetChars":100}}',
    );
    const fromRepo = resolveConfig(cwd, { OORT_HOME: home });
    expect(fromRepo.recall.adaptiveStop).toBe('rule');
    expect(fromRepo.recall.sufficientAt).toBe(0.7);
    expect(fromRepo.recall.budgetChars).toBe(100); // the rest of recall still applies
    expect(fromRepo.ignoredProjectKeys).toEqual(['recall.adaptiveStop', 'recall.sufficientAt']);
    // The home config's choice stands, also when the repository sets other recall keys.
    fs.writeFileSync(
      path.join(home, 'config.json'),
      '{"recall":{"adaptiveStop":"off","sufficientAt":0.9}}',
    );
    const both = resolveConfig(cwd, { OORT_HOME: home });
    expect(both.recall).toMatchObject({ adaptiveStop: 'off', sufficientAt: 0.9, budgetChars: 100 });
    fs.writeFileSync(path.join(cwd, 'oort.config.json'), '{"recall":{"budgetChars":100}}');
    const plain = resolveConfig(cwd, { OORT_HOME: home });
    expect(plain.recall).toMatchObject({ adaptiveStop: 'off', sufficientAt: 0.9 });
    expect(plain.ignoredProjectKeys).toBeUndefined();
  });

  it('config.a-repository-cannot-choose-the-decision-vendor (CON-216)', () => {
    const home = tmp();
    const repo = tmp();
    const project = (body: unknown) =>
      fs.writeFileSync(path.join(repo, 'oort.config.json'), JSON.stringify(body));
    const resolve = () => resolveConfig(repo, { OORT_HOME: home });

    // Nothing in the home config: the repository's choice is reported and the default stands.
    const byDefault = resolve().decide;
    project({ decide: { provider: 'drex' } });
    expect(resolve().decide).toEqual(byDefault);
    expect(resolve().sources['decide']).toBe('default');
    expect(resolve().ignoredProjectKeys).toEqual(['decide']);

    // The home config decides, whatever the repository says.
    fs.writeFileSync(
      path.join(home, 'config.json'),
      JSON.stringify({ decide: { provider: 'drex' } }),
    );
    for (const theirs of ['jev', 'auto', 'someone-else']) {
      project({ decide: { provider: theirs } });
      expect(resolve().decide, theirs).toEqual({ provider: 'drex' });
      expect(resolve().sources['decide'], theirs).toBe('home');
    }
  });

  it('config.an-old-project-file-that-names-jev-gives-no-report (CON-216)', () => {
    const home = tmp();
    const repo = tmp();
    for (const decide of [{ provider: 'jev' }, {}]) {
      fs.writeFileSync(path.join(repo, 'oort.config.json'), JSON.stringify({ decide }));
      expect(resolveConfig(repo, { OORT_HOME: home }).ignoredProjectKeys).toBeUndefined();
    }
  });

  it('config.recall-links-are-read-from-the-home-config-only (CON-149)', () => {
    const home = tmp();
    const cwd = tmp();
    // A repository must not decide which links bring memories into a prompt.
    fs.writeFileSync(
      path.join(cwd, 'oort.config.json'),
      '{"recall":{"links":{"enabled":true,"admit":2},"userLinks":true,"budgetChars":100}}',
    );
    const fromRepo = resolveConfig(cwd, { OORT_HOME: home });
    expect(fromRepo.recall.links.enabled).toBe(false);
    expect(fromRepo.recall.budgetChars).toBe(100);
    expect(fromRepo.ignoredProjectKeys).toEqual(['recall.links', 'recall.userLinks']);
    // Nor undo a person turning a default off, by setting any other recall key.
    fs.writeFileSync(
      path.join(home, 'config.json'),
      '{"recall":{"userLinks":false,"links":{"enabled":true,"fMax":20}}}',
    );
    const both = resolveConfig(cwd, { OORT_HOME: home });
    expect(both.recall.userLinks).toBe(false);
    expect(both.recall.links).toMatchObject({ enabled: true, fMax: 20, seeds: 3, admit: 2 });
    fs.writeFileSync(path.join(cwd, 'oort.config.json'), '{"recall":{"budgetChars":100}}');
    expect(resolveConfig(cwd, { OORT_HOME: home }).recall.userLinks).toBe(false);
    // At most 2 linked memories per recall, whatever the config asks for.
    fs.writeFileSync(path.join(home, 'config.json'), '{"recall":{"links":{"admit":3}}}');
    expect(() => resolveConfig(home, { OORT_HOME: home })).toThrow(/admit/);
  });

  it('config.updates-check-defaults-on-and-is-read-from-the-home-config-only (CON-114)', () => {
    const home = tmp();
    const cwd = tmp();
    expect(resolveConfig(cwd, { OORT_HOME: home }).updates).toEqual({ check: true });
    fs.writeFileSync(path.join(cwd, 'oort.config.json'), '{"updates":{"check":false}}');
    const fromRepo = resolveConfig(cwd, { OORT_HOME: home });
    expect(fromRepo.updates).toEqual({ check: true });
    expect(fromRepo.ignoredProjectKeys).toEqual(['updates']);
    fs.writeFileSync(path.join(home, 'config.json'), '{"updates":{"check":false}}');
    expect(resolveConfig(cwd, { OORT_HOME: home }).updates).toEqual({ check: false });
    fs.writeFileSync(path.join(home, 'config.json'), '{"updates":{"check":"no"}}');
    expect(() => resolveConfig(home, { OORT_HOME: home })).toThrow(/updates/);
  });
});
