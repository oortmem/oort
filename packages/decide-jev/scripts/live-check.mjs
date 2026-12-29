// Asks Nace.AI's Drex each of Oort's five questions once, with made-up text, and prints how long
// each took and which model answered. Run it by hand: it needs a real key and uses its credit.
// Tests never run it.
//
//   pnpm --filter @oortmem/decide-jev build
//   NACE_API_KEY=... node packages/decide-jev/scripts/live-check.mjs [model]
//
// It exits 1 if a call fails. It checks that Drex answers in the shape Oort reads, and shows the
// answers for a person to judge. It does not measure how good they are.
import { DecideError, drexDecider } from '../dist/index.js';

if ((process.env.NACE_API_KEY ?? '') === '') {
  process.stderr.write('live-check: set NACE_API_KEY (this script calls Nace.AI).\n');
  process.exit(2);
}
const model = process.argv[2];

/** What the last response said about itself; never its text. */
let seen = {};
const decide = drexDecider({
  // Nothing is stored here, so the cut-off does not matter; another model has none of its own.
  ...(model !== undefined && { model, storeAt: 0.5 }),
  fetch: async (url, init) => {
    const res = await fetch(url, init);
    seen = { status: res.status, attempts: (seen.attempts ?? 0) + 1 };
    if (res.ok) seen.model = (await res.clone().json()).model;
    return res;
  },
});

const turn = (fact) => ({
  userText: `Remember this: ${fact}`,
  assistantText: `Noted: ${fact}`,
  toolSummaries: [],
  at: '2026-01-15T10:00:00.000Z',
});
const memory = (id, text) => ({
  id,
  text,
  stub: text,
  type: 'semantic',
  tier: 'warm',
  entities: [],
  validFrom: '2026-01-01T00:00:00.000Z',
});
const old = memory('memory-1', 'The auth service listens on port 5582.');
const moved = turn('The auth service moved from port 5582 to port 7000.');
const precedent = (subject, verdict, reason) => ({ subject, verdict, reason, by: 'reviewer' });

const pick = (decisions) => decisions.map((d) => `${d.action} ${d.probability}`);
const questions = {
  'gate (expect: high)': async () => (await decide.gate(moved)).shouldStore,
  'reconcile (expect: supersede)': async () => pick(await decide.reconcile(moved, [old])),
  'reconcileMany (expect: supersede, noop)': async () =>
    (
      await decide.reconcileMany([
        { obs: moved, candidates: [old] },
        { obs: turn('The team deploys on Tuesdays.'), candidates: [old] },
      ])
    ).map(pick),
  'judge (expect: rejected)': async () => {
    const r = await decide.judge({
      item: { summary: 'A listing for a used charger with a frayed cable' },
      verdicts: ['approved', 'rejected'],
      precedents: [
        precedent('A listing for a lamp with a bare wire', 'rejected', 'Exposed wiring is unsafe.'),
        precedent('A listing for a new desk lamp', 'approved', 'Nothing is wrong with it.'),
      ],
    });
    return `${r.verdict} ${r.probability}`;
  },
  'sufficient (expect: high)': async () =>
    (
      await decide.sufficient({
        query: 'which port does the auth service use',
        memories: [{ id: old.id, text: old.text }],
        cold: [{ id: 'memory-2', stub: 'An older note on the billing service' }],
      })
    ).probability,
};

let failed = 0;
for (const [name, ask] of Object.entries(questions)) {
  seen = {};
  const t0 = performance.now();
  let answer;
  try {
    answer = JSON.stringify(await ask());
  } catch (e) {
    failed++;
    answer = `FAILED ${e instanceof DecideError ? `${e.kind}: ${e.message}` : String(e)}`;
  }
  const ms = Math.round(performance.now() - t0);
  process.stdout.write(
    `${name}\n  ${ms} ms, HTTP ${seen.status ?? 'none'}, ${seen.attempts ?? 0} request(s), model ${seen.model ?? 'not given'}\n  ${answer}\n`,
  );
}
process.exit(failed === 0 ? 0 : 1);
