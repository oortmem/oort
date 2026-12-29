import { describe, expect, it } from 'vitest';
import { factInterval } from './temporal.js';

/** A Tuesday. */
const AT = '2026-11-03T12:00:00.000Z';
const DAY_MS = 86_400_000;

/** `[start, end]` as days; `-` for a bound the text does not set. The end is the day after. */
type Bounds = [string, string];
const read = (text: string, at = AT, offset = 0): Bounds => {
  const r = factInterval(text, new Date(at), offset);
  return [r.validFrom?.slice(0, 10) ?? '-', r.validTo?.slice(0, 10) ?? '-'];
};
const NONE: Bounds = ['-', '-'];

/** Every sentence of `cases` that reads as something else, so one run shows them all. */
const wrong = (cases: readonly (readonly [string, Bounds, string?])[]) =>
  cases
    .map(([text, want, at]) => ({ text, want, got: read(text, at) }))
    .filter((x) => x.got.join() !== x.want.join());

describe('factInterval: a time of day', () => {
  it('temporal.a-time-of-day-alone-sets-no-bound', () => {
    expect(
      wrong([
        ['Support hours are from 9:00 to 17:00.', NONE],
        ['The store is open from 9am until 5pm.', NONE],
        ['The shop is open until 6pm.', NONE],
        ['Bo works from 9 to 5.', NONE],
        ['The gym is open until 22:00 on weekdays.', NONE],
        ['The shop is open until 6pm on Fridays.', NONE],
        ['Backups run from 02:00 until 04:00 every night.', NONE],
        ['Deploys are blocked after 4pm until 8am.', NONE],
        ['The kitchen is open until midnight.', NONE],
        ['The meeting runs from 10am to 11am every Tuesday.', NONE],
        ['The daily meeting starts at 9.', NONE],
        ['The night shift ends at 6am.', NONE],
        ['The line is staffed from 6 through 22.', NONE],
      ]),
    ).toEqual([]);
  });

  it('temporal.two-numbers-are-no-time-and-no-bound', () => {
    expect(
      wrong([
        ['The timeout went from 10 to 20 seconds.', NONE],
        ['The retry limit rose from 3 to 5.', NONE],
        ['The port changed from 3000 to 8080.', NONE],
      ]),
    ).toEqual([]);
  });

  it('temporal.a-time-of-day-with-a-day-counts-as-that-day', () => {
    expect(
      wrong([
        ['Ana is out until 3pm today.', ['-', '2026-11-04']],
        ['Ana is out until tonight.', ['-', '2026-11-04']],
        ['Ana is out until this evening.', ['-', '2026-11-04']],
        ['Ana is out until noon tomorrow.', ['-', '2026-11-05']],
        ['Ana is out until 5pm on Friday.', ['-', '2026-11-07']],
        ['The site is down from 9am on 12 November.', ['2026-11-12', '-']],
        ['The site is down from 9am until 5pm on 12 November.', ['2026-11-12', '2026-11-13']],
        ['The site is down from 9am on 12 November until 5pm.', ['2026-11-12', '2026-11-13']],
        ['The site is down from now until 5pm.', ['2026-11-03', '2026-11-04']],
        // The time of day says nothing about the day it starts on.
        ['The site is down from 9am until 12 November.', ['-', '2026-11-13']],
        ['The site is down from 9am until Friday.', ['-', '2026-11-07']],
      ]),
    ).toEqual([]);
  });

  it('temporal.hours-after-a-start-do-not-end-it', () => {
    expect(
      wrong([
        // The hours of every day from then on, or of that day alone: the text does not say.
        ['The desk is staffed since 1 October 2026 9am to 5pm.', ['2026-10-01', '-']],
        ['The desk is staffed since 1 October 2026 to 5pm.', ['2026-10-01', '-']],
        ['Since 2026-10-01, 9:00 to 17:00 are the support hours.', ['2026-10-01', '-']],
        ['As of October 1, 9 to 5 is the schedule.', ['2026-10-01', '-']],
        ['The desk is staffed from December 1, 9:00 to 17:00.', ['2026-12-01', '-']],
        ['The desk is staffed from 2026-12-01 9:00-17:00 UTC.', ['2026-12-01', '-']],
        ['The store is open from 1 December 9am until noon.', ['2026-12-01', '-']],
        ['Backups run from 1 December 22:00 to 06:00.', ['2026-12-01', '-']],
        ['The site is down from tomorrow 9am until 5pm.', ['2026-11-04', '-']],
        ['Starting today, 9am to 5pm are the support hours.', ['2026-11-03', '-']],
        ['The site is down from today 9am until 5pm.', ['2026-11-03', '2026-11-04']],
        ['The site is down today from 9am until 5pm.', ['-', '2026-11-04']],
        // No start word: the date is the day itself.
        ['The site is down tomorrow until 5pm.', ['-', '2026-11-05']],
        ['The site is down on 1 December 2026 until 5pm.', ['-', '2026-12-02']],
        ['The site is down from 9am until 5pm on 2026-11-12.', ['2026-11-12', '2026-11-13']],
        [
          'The site is down from 2026-12-01 09:00 until 2026-12-01 17:00.',
          ['2026-12-01', '2026-12-02'],
        ],
      ]),
    ).toEqual([]);
  });

  it('temporal.a-stretch-from-now-counts', () => {
    expect(
      wrong([
        ['The build ends in 5 minutes.', ['-', '2026-11-04']],
        ['The trial ends in two weeks.', ['-', '2026-11-18']],
        ['The link expires within 24 hours.', ['-', '2026-11-05']],
        ['The freeze ends 2 weeks from now.', ['-', '2026-11-18']],
        ['We have used pnpm since 3 weeks ago.', ['2026-10-13', '-']],
        ['We use port 8080 from now on.', ['2026-11-03', '-']],
      ]),
    ).toEqual([]);
  });
});

describe('factInterval: a length of time', () => {
  it('temporal.a-length-of-time-that-does-not-count-from-now-sets-no-bound', () => {
    expect(
      wrong([
        ['Sessions expire after 30 minutes.', NONE],
        ['The invite expires 7 days after it is sent.', NONE],
        ['The reminder ends 2 days before renewal.', NONE],
        ['Backups are kept until 30 days after deletion.', NONE],
        ['The timeout went from 5 minutes to 10 minutes.', NONE],
        ['The trial was extended from 14 days to 30 days.', NONE],
        ['The cache lasts from 5 to 10 minutes.', NONE],
        ['The cache lasts 5 minutes.', NONE],
        // Beside a date it counts from there.
        ['Support ends two weeks after 2026-11-10.', ['-', '2026-11-25']],
        ['Support ends 2 days before next Friday.', ['-', '2026-11-12']],
      ]),
    ).toEqual([]);
  });
});

describe('factInterval: two dates', () => {
  it('temporal.from-a-date-until-a-date-sets-both-bounds', () => {
    const both: Bounds = ['2026-10-01', '2026-12-02'];
    expect(
      wrong([
        ['The freeze holds from 2026-10-01 until 2026-12-01.', both],
        ['The freeze holds from 2026-10-01 till 2026-12-01.', both],
        ['The freeze holds from 2026-10-01 through 2026-12-01.', both],
        ['The freeze holds from 2026-10-01 to 2026-12-01.', both],
        ['The freeze holds since 2026-10-01 until 2026-12-01.', both],
        ['Starting 2026-10-01 until 2026-12-01 the freeze holds.', both],
        ['The freeze holds from October 1 until December 1.', both],
        ['The freeze holds from October 1 to December 1.', both],
        ['The freeze holds from 1 October until 1 December 2026.', both],
        ['The freeze holds from October 1 until 2026-12-01.', both],
        ['The freeze holds from October 1, 2026, to December 1, 2026.', both],
        ['The freeze holds from the 1st of October until the 1st of December.', both],
        ['The freeze lasts from October 1 until December 1.', both],
        ['The freeze holds from 2026-10-01 09:00 until 2026-12-01 17:00.', both],
        ['The freeze holds from 2026-10-01 at 09:00 to 2026-12-01 at 17:00.', both],
        ['It works from 2026-10-01T09:00:00+02:00 until 2026-12-01T17:00:00+02:00.', both],
        ['The freeze holds from October 1 to 1 December 2026.', both],
        ['The freeze holds from October 1 to 12/1/2026.', both],
        ['The freeze holds from November 10 to 20 December.', ['2026-11-10', '2026-12-21']],
        ['The discount runs from 2026-11-10 until 2026-11-20.', ['2026-11-10', '2026-11-21']],
        ['The discount runs from tomorrow until next Friday.', ['2026-11-04', '2026-11-14']],
        // It moved: read as a period, as before.
        ['The release moved from 2026-10-01 to 2026-10-08.', ['2026-10-01', '2026-10-09']],
      ]),
    ).toEqual([]);
  });

  it('temporal.a-number-before-until-is-not-the-start-of-a-time', () => {
    const end: Bounds = ['-', '2026-12-02'];
    expect(
      wrong([
        ['We use port 443 until 2026-12-01.', end],
        ['The limit is 20 until 2026-12-01.', end],
        ['The price is 20 until 1 December.', end],
        ['The price is 20 from 9 until 1 December.', end],
      ]),
    ).toEqual([]);
  });

  it('temporal.a-range-goes-over-the-end-of-a-year', () => {
    expect(
      wrong([
        ['The office is closed from 24 December until 2 January.', ['2026-12-24', '2027-01-03']],
        ['The office is closed from December 24 to January 2.', ['2026-12-24', '2027-01-03']],
        // Said inside it, on either side of the new year.
        [
          'The office is closed from 24 December until 2 January.',
          ['2026-12-24', '2027-01-03'],
          '2026-12-29T09:00:00.000Z',
        ],
        [
          'The office is closed from 24 December until 2 January.',
          ['2026-12-24', '2027-01-03'],
          '2027-01-01T09:00:00.000Z',
        ],
        ['The rate holds from November 1 until March 31, 2027.', ['2026-11-01', '2027-04-01']],
        // The start is nearer to the next one, but the range that holds now is this year's.
        ['The rate holds from March 1 until December 1.', ['2026-03-01', '2026-12-02']],
      ]),
    ).toEqual([]);
  });

  it('temporal.a-range-without-a-year-that-is-over-ends-nothing', () => {
    // Every year, or this one? A memory that stays can be corrected.
    expect(
      wrong([
        ['The pool is open from June 1 until August 31.', ['2026-06-01', '-']],
        ['The pool is open from June 1 to August 31.', ['2026-06-01', '-']],
        // With the year there is no doubt.
        ['The pool was open from June 1 until August 31, 2026.', ['2026-06-01', '2026-09-01']],
      ]),
    ).toEqual([]);
  });

  it('temporal.a-range-without-from-sets-the-end-only', () => {
    expect(
      wrong([
        ['Ana is on leave November 10 through November 20.', ['-', '2026-11-21']],
        ['The freeze is October 1 until December 1.', ['-', '2026-12-02']],
      ]),
    ).toEqual([]);
  });

  it('temporal.a-bound-that-is-a-month-is-the-whole-month', () => {
    expect(
      wrong([
        ['The rate is valid from October until January 2.', ['2026-10-01', '2027-01-03']],
        ['Starting next month we use pnpm.', ['2026-12-01', '-']],
        ['The rate is valid until December 2027.', ['-', '2028-01-01']],
        ['The rate is valid from October through December.', ['2026-10-01', '2027-01-01']],
        [
          'The server is rented from January 2026 until January 2027.',
          ['2026-01-01', '2027-02-01'],
        ],
        ['The freeze holds until the end of the month.', ['-', '2026-12-01']],
      ]),
    ).toEqual([]);
  });

  it('temporal.a-date-that-is-no-end-ends-nothing', () => {
    expect(
      wrong([
        ['The team meets at the end of the month.', NONE],
        ['The report is due at the end of the month.', NONE],
        // The day after something else, not after the turn.
        ['A failed check is not retried until the next day.', NONE],
        // Day first or month first: in doubt no end.
        ['The freeze holds until 1.12.2026.', NONE],
      ]),
    ).toEqual([]);
  });

  it('temporal.since-never-starts-after-the-turn', () => {
    expect(
      wrong([
        ['The API has used v2 since March.', ['2026-03-01', '-']],
        ['The API has used v2 since December 20.', ['2025-12-20', '-']],
        ['The API has used v2 since Friday.', ['2026-10-30', '-']],
        [
          'The contract has been valid since March 1 until March 31, 2027.',
          ['2026-03-01', '2027-04-01'],
        ],
        ['The rate holds since March 1 until December 1.', ['2026-03-01', '2026-12-02']],
      ]),
    ).toEqual([]);
  });
});

describe('factInterval: weekdays', () => {
  it('temporal.a-range-of-weekdays-is-a-schedule', () => {
    const cues = ['', 'from ', 'since ', 'starting '];
    const joiners = ['to', 'until', 'till', 'through', '-'];
    const cases = cues.flatMap((c) =>
      joiners.map((j) => [`The office is open ${c}Monday ${j} Friday.`, NONE] as const),
    );
    expect(
      wrong([
        ...cases,
        ['The office is open from Monday 9am until Friday 5pm.', NONE],
        ['Support is there from 9am to 5pm from Monday to Friday.', NONE],
      ]),
    ).toEqual([]);
  });

  it('temporal.weekdays-that-name-one-week-are-dates', () => {
    expect(
      wrong([
        ['Ana is on leave from next Monday until next Friday.', ['2026-11-09', '2026-11-14']],
        ['Ana is on leave from Monday until December 1.', ['2026-11-02', '2026-12-02']],
        // "Next" is said of the Friday only.
        ['Ana is on leave from Monday until next Friday.', ['2026-11-02', '2026-11-14']],
      ]),
    ).toEqual([]);
  });
});

/** The same day as `d` written in the ways a fact has it. */
const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];
const ordinal = (n: number): string =>
  `${n}${n % 100 > 10 && n % 100 < 14 ? 'th' : (['th', 'st', 'nd', 'rd'][n % 10] ?? 'th')}`;
const WRITTEN: Record<string, (d: Date) => string> = {
  iso: (d) => d.toISOString().slice(0, 10),
  'month day, year': (d) => `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}`,
  'day month year': (d) => `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`,
  'short month': (d) =>
    `${MONTHS[d.getUTCMonth()]!.slice(0, 3)} ${ordinal(d.getUTCDate())} ${d.getUTCFullYear()}`,
};
const NO_YEAR: ((d: Date) => string)[] = [
  (d) => `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`,
  (d) => `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`,
];
/** Turn times: midday, over the new year, and close to midnight in an offset on each side. */
const TURNS: [string, number][] = [
  [AT, 0],
  ['2026-12-29T09:00:00.000Z', 0],
  ['2026-11-05T04:30:00.000Z', -300],
  ['2026-11-05T21:30:00.000Z', 330],
];
const JOINERS = ['until', 'till', 'through', 'to'];
const CUES = ['from', 'since', 'starting'];
const midnight = (day: number, offset: number): string =>
  new Date(day - offset * 60_000).toISOString();

describe('factInterval: every way to write two dates', () => {
  it('temporal.both-bounds-however-the-dates-are-written', () => {
    const bad: string[] = [];
    let n = 0;
    for (const [at, offset] of TURNS) {
      const local = Date.parse(at) + offset * 60_000;
      const today = local - (((local % DAY_MS) + DAY_MS) % DAY_MS);
      const spans = [
        [-33, 28],
        [7, 17],
        [-400, -20],
        [20, 90],
      ] as const;
      for (const [a, b] of spans) {
        const [from, last] = [new Date(today + a * DAY_MS), new Date(today + b * DAY_MS)];
        const want = `${midnight(from.getTime(), offset)} ${midnight(last.getTime() + DAY_MS, offset)}`;
        for (const cue of CUES) {
          for (const joiner of JOINERS) {
            for (const [f, first] of Object.entries(WRITTEN)) {
              for (const [l, second] of Object.entries(WRITTEN)) {
                const text = `The freeze holds ${cue} ${first(from)} ${joiner} ${second(last)}.`;
                const r = factInterval(text, new Date(at), offset);
                n++;
                const got = `${r.validFrom} ${r.validTo}`;
                if (got !== want) bad.push(`${at} ${offset} ${f}/${l}: ${text} ${got}`);
              }
            }
          }
        }
      }
    }
    expect(bad.slice(0, 10), `${bad.length} of ${n}`).toEqual([]);
  });

  it('temporal.a-range-without-years-that-holds-now-is-read-as-the-one-that-does', () => {
    const bad: string[] = [];
    let n = 0;
    for (const [at, offset] of TURNS) {
      const local = Date.parse(at) + offset * 60_000;
      const today = local - (((local % DAY_MS) + DAY_MS) % DAY_MS);
      for (const [a, b] of [
        [-33, 28],
        [-2, 3],
        [-240, 30],
        [0, 45],
        [-100, 0],
      ] as const) {
        const [from, last] = [new Date(today + a * DAY_MS), new Date(today + b * DAY_MS)];
        const want = `${midnight(from.getTime(), offset)} ${midnight(last.getTime() + DAY_MS, offset)}`;
        for (const cue of CUES) {
          for (const joiner of JOINERS) {
            for (const write of NO_YEAR) {
              const text = `The freeze holds ${cue} ${write(from)} ${joiner} ${write(last)}.`;
              const r = factInterval(text, new Date(at), offset);
              n++;
              const got = `${r.validFrom} ${r.validTo}`;
              if (got !== want) bad.push(`${at} ${offset}: ${text} ${got}`);
            }
          }
        }
      }
    }
    expect(bad.slice(0, 10), `${bad.length} of ${n}`).toEqual([]);
  });

  it('temporal.no-time-of-day-gives-a-bound-however-it-is-written', () => {
    const times = [
      '9',
      '9am',
      '9:00',
      '09:00',
      '17:30',
      '5pm',
      '5 p.m.',
      '12am',
      'noon',
      'midnight',
    ];
    const bad: string[] = [];
    let n = 0;
    for (const [at, offset] of TURNS) {
      for (const cue of ['from', 'since', 'starting', 'until', 'as of', 'Hours:']) {
        for (const a of times) {
          for (const tail of ['', ...JOINERS.flatMap((j) => times.map((b) => ` ${j} ${b}`))]) {
            const text = `The desk is staffed ${cue} ${a}${tail}.`;
            const r = factInterval(text, new Date(at), offset);
            n++;
            if (r.validFrom !== undefined || r.validTo !== undefined) {
              bad.push(`${text} ${r.validFrom} ${r.validTo}`);
            }
          }
        }
      }
    }
    expect(bad.slice(0, 10), `${bad.length} of ${n}`).toEqual([]);
  });
});
