/**
 * Nace.AI answers with another Drex model than the one Oort asks for and measured its cut-off on
 * (CON-216), as it does once a model is retired. Turns are still saved, and the person is told.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { enqueueObservations } from '@oortmem/claude-code';
import { localScope } from '@oortmem/core';
import { KEY, answering, embedder, machine, writer } from '../test/fake-nace.js';
import { data, tmpdir } from '../test/helpers.js';
import { createOortWith } from './sdk/create.js';

const ASKED = 'drex-max-v2.5';
const OTHER = 'drex-max-v3';
const FACT = 'The auth service listens on port 5582.';
const from = (model: string | null) =>
  answering((_id, labels) => labels.find((l) => /^add/i.test(l)) ?? labels[0]!, 0.95, model);

afterEach(() => {
  vi.unstubAllGlobals();
});

type Machine = ReturnType<typeof machine>;
const noteFile = (home: string): string => path.join(home, 'decide-model.json');
const row = async (m: Machine): Promise<Record<string, unknown> | undefined> =>
  (data((await m.run(['doctor', '--json'])).stdout)['checks'] as Record<string, unknown>[]).find(
    (c) => c['name'] === 'decide model',
  );
const remember = async (m: Machine, fact = FACT) =>
  data((await m.run(['remember', fact, '--json'])).stdout)['results'];

describe('doctor.says-when-another-drex-model-answers', () => {
  it.each(['remember', 'hook drain'])('after %s, which still saves', async (how) => {
    const m = machine();
    m.answer(from(OTHER));
    const before = new Date().toISOString().slice(0, 16);
    if (how === 'remember') expect(await remember(m)).toMatchObject([{ outcome: 'added' }]);
    else {
      const turn = { userText: FACT, assistantText: `Noted: ${FACT}`, toolSummaries: [] };
      const at = '2026-11-03T10:00:00.000Z';
      enqueueObservations(m.oortHome, 'session-1', localScope(), [{ ...turn, at }]);
      await m.run(['hook', 'drain']);
    }
    const kept = JSON.stringify(data((await m.run(['recall', 'port', '--json'])).stdout));
    expect(kept).toContain(FACT);

    const found = await row(m);
    expect(found).toMatchObject({ group: 'keys', status: 'warn' });
    const detail = String(found?.['detail']);
    expect(detail).toContain(ASKED);
    expect(detail).toContain(OTHER);
    expect(detail).toMatch(/still saved/);
    const since = /since (\d{4}-\d\d-\d\d) (\d\d:\d\d) UTC/.exec(detail);
    expect(`${since?.[1]}T${since?.[2]}` >= before).toBe(true);
    expect(found?.['fix']).toContain('oort update');

    const people = await m.run(['doctor']);
    expect(people.stdout).toContain(OTHER);
    expect(people.stdout + people.stderr).not.toMatch(/typesafe|\bjev\b/i);
  });

  it('since the first such reply, keeping only the names and that time', async () => {
    const m = machine();
    m.answer(from(OTHER));
    await remember(m);
    const first = fs.readFileSync(noteFile(m.oortHome), 'utf8');
    expect(Object.keys(JSON.parse(first) as object).sort()).toEqual(['answered', 'asked', 'since']);
    if (process.platform !== 'win32')
      expect(fs.statSync(noteFile(m.oortHome)).mode & 0o777).toBe(0o600);
    await remember(m, 'The team deploys on Tuesdays.');
    expect(fs.readFileSync(noteFile(m.oortHome), 'utf8')).toBe(first);

    m.answer(from('drex-max-v4'));
    await remember(m, 'The office is in Lund.');
    expect((await row(m))?.['detail']).toContain('drex-max-v4');
  });

  it('until the model Oort asks for answers again', async () => {
    const m = machine();
    m.answer(from(OTHER));
    await remember(m);
    // A reply that names no model says nothing either way.
    m.answer(from(null));
    await remember(m, 'The team deploys on Tuesdays.');
    expect(await row(m)).toBeDefined();
    m.answer(from(ASKED));
    await remember(m, 'The office is in Lund.');
    expect(await row(m)).toBeUndefined();
    expect(fs.existsSync(noteFile(m.oortHome))).toBe(false);
  });

  it('and not when the reply names the model asked for, or none', async () => {
    for (const model of [ASKED, null]) {
      const m = machine();
      m.answer(from(model));
      await remember(m);
      expect(await row(m)).toBeUndefined();
      expect(fs.existsSync(noteFile(m.oortHome))).toBe(false);
    }
  });

  it.each<[string, file: string, content: unknown]>([
    ['Jev decides now', 'config.json', { decide: { provider: 'jev' } }],
    ['Oort Cloud decides now', 'cloud.json', { store: 'cloud' }],
    [
      'this Oort asks for another model than the one that noted it',
      'decide-model.json',
      { asked: 'drex-max-v2', answered: ASKED, since: '2026-11-03T10:00:00.000Z' },
    ],
    [
      'the note is damaged',
      'decide-model.json',
      { asked: ASKED, answered: '\u001b[2J', since: 'soon' },
    ],
  ])('nor when %s', async (_name, file, content) => {
    const m = machine();
    m.answer(from(OTHER));
    await remember(m);
    expect(await row(m)).toBeDefined();
    fs.writeFileSync(path.join(m.oortHome, file), JSON.stringify(content));
    expect(await row(m)).toBeUndefined();
  });
});

it('sdk.a-save-warns-while-another-drex-model-answers', async () => {
  const home = path.join(tmpdir('oort-decide-model-'), 'oort-home');
  let reply = from(OTHER);
  vi.stubGlobal('fetch', async (_url: unknown, init?: RequestInit) => {
    const body = String(init?.body);
    const { questions } = JSON.parse(body) as { questions: Parameters<typeof reply>[0] };
    return reply(questions, { body, signal: init!.signal! });
  });
  const oort = await createOortWith(
    {
      mode: 'local',
      home,
      cwd: path.dirname(home),
      env: { HOME: path.dirname(home) },
      keys: { nace: KEY },
      keySources: ['explicit'],
    },
    { adapters: { embed: embedder, write: writer } },
  );
  const turn = (fact: string) => ({ user: `Remember this: ${fact}`, assistant: `Noted: ${fact}` });
  const warning = {
    code: 'decide-model-changed',
    message: expect.stringMatching(/drex-max-v3.*drex-max-v2\.5/) as string,
  };
  try {
    const observed = await oort.observe(turn(FACT));
    expect(observed).toMatchObject({ outcome: 'added', warnings: [warning] });
    const remembered = await oort.remember('The team deploys on Tuesdays.');
    expect(remembered).toMatchObject({ results: [{ outcome: 'added' }], warnings: [warning] });
    // `oort doctor` on the same home says it too.
    expect(fs.existsSync(noteFile(home))).toBe(true);

    reply = from(ASKED);
    expect((await oort.observe(turn('The office is in Lund.'))).warnings).toEqual([]);
  } finally {
    await oort.close();
  }
});
