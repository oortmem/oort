import type { ParsedResult } from 'chrono-node';
import { describe, expect, it, vi } from 'vitest';
import { chronoParse, occurrencesOf } from './event-time.js';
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
/** Midnight of a day (its UTC midnight) in an offset. */
const midnight = (day: number, offset: number): string =>
  new Date(day - offset * 60_000).toISOString();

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
        ['The desk is staffed from December 1, 9am-5pm.', ['2026-12-01', '-']],
        ['The desk is staffed from December 1, 9-5.', ['2026-12-01', '-']],
        ['The store is open from 1 December 9am until noon.', ['2026-12-01', '-']],
        ['Backups run from 1 December 22:00 to 06:00.', ['2026-12-01', '-']],
        ['The site is down from tomorrow 9am until 5pm.', ['2026-11-04', '-']],
        ['Starting today, 9am to 5pm are the support hours.', ['2026-11-03', '-']],
        ['The freeze holds since today until 5pm.', ['2026-11-03', '-']],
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
        ['We use port 8080 from today on.', ['2026-11-03', '-']],
        ['The coupon expires 30 days from now.', ['-', '2026-12-04']],
        ['The coupon expires 30 days from today.', ['-', '2026-12-04']],
        ['The coupon is valid until a week from today.', ['-', '2026-11-11']],
        ['The coupon expires two weeks after today.', ['-', '2026-11-18']],
        // Counted from another day, which chrono leaves out: not a start on that day.
        ['The coupon is valid until 2 weeks from tomorrow.', NONE],
        ['The key is valid for 90 days from 2026-11-01.', ['2026-11-01', '-']],
      ]),
    ).toEqual([]);
  });
});

describe('factInterval: hours beside dates', () => {
  it('temporal.the-hours-of-a-range-of-days-do-not-move-its-end', () => {
    expect(
      wrong([
        [
          'The site is down from 23:00 on 2026-11-07 until 01:00 on 2026-11-08.',
          ['2026-11-07', '2026-11-09'],
        ],
        [
          'The site is down from 11pm on November 7 until 1am on November 8.',
          ['2026-11-07', '2026-11-09'],
        ],
        [
          'The desk is staffed from 2026-11-09 to 2026-11-13, 9 to 5.',
          ['2026-11-09', '2026-11-14'],
        ],
        [
          'The desk is staffed from 2026-11-09 until 2026-11-13, 9am to 5pm.',
          ['2026-11-09', '2026-11-14'],
        ],
      ]),
    ).toEqual([]);
  });

  it('temporal.daily-hours-after-a-date-are-no-end', () => {
    expect(
      wrong([
        ['The shop opens on 2026-12-01, 9am until 5pm daily.', NONE],
        ['The shop opens on 2026-12-01, every day 9am until 5pm.', NONE],
        ['The shop is open 1 December 9am until 5pm on weekdays.', NONE],
      ]),
    ).toEqual([]);
  });

  it('temporal.a-stated-time-zone-is-read-in-the-turns', () => {
    expect(
      wrong([
        // 07:00 on the 2nd where it was said.
        ['The site is down until 2026-12-01T23:00:00-08:00.', ['-', '2026-12-03']],
        ['The site is down until 2026-12-01T12:00:00-08:00.', ['-', '2026-12-02']],
      ]),
    ).toEqual([]);
  });
});

describe('factInterval: more than one fact', () => {
  it('temporal.bounds-of-two-facts-are-never-joined', () => {
    expect(
      wrong([
        [
          'We have used pnpm since 2024-05-01. The registry was down from 2026-03-01 to 2026-03-07.',
          ['2024-05-01', '-'],
        ],
        [
          'As of 2026-10-01 the team uses Linear; the Jira export ran from 2026-10-05 to 2026-10-09.',
          ['2026-10-01', '-'],
        ],
        [
          'Starting 2026-11-01 deploys need approval, except from 2026-12-24 to 2026-12-26.',
          ['2026-11-01', '-'],
        ],
        [
          'The API has used v2 since March 1, and the old one stays until 1 December 2026.',
          ['2026-03-01', '-'],
        ],
        // The range first.
        [
          'The registry was down from 2026-03-01 to 2026-03-07. We have used pnpm since 2024-05-01.',
          ['2024-05-01', '-'],
        ],
        [
          'The freeze holds until 2026-12-01, and we have used pnpm since 2024-05-01.',
          ['2024-05-01', '-'],
        ],
        // One ends, the next starts: the second is not hidden until then.
        ['It costs $20 until December 1 and $25 from December 2.', NONE],
        ['Billing uses the old rate until 2026-12-01 and the new rate from 2026-12-02.', NONE],
        ['Until December 1 the desk is in hall 2, from December 2 it is in hall 3.', NONE],
        // Two ranges, two ends, two starts: which one?
        [
          'The pool is open from 2026-06-01 until 2026-08-31 and from 2026-12-01 until 2027-01-05.',
          NONE,
        ],
        ['The freeze holds until 2026-12-01, for billing until 2026-12-08.', NONE],
        ['The freeze holds until 2026-12-01, then until 2026-12-08.', NONE],
        ['We use v2 since 2026-03-01, v1 stays until 2026-12-01.', ['2026-03-01', '-']],
        ['The web app has used v2 since 2026-03-01 and the docs since 2026-05-01.', NONE],
        ['As of October 1 the rota starts November 9.', NONE],
      ]),
    ).toEqual([]);
  });

  it('temporal.a-start-and-an-end-of-one-fact-are-joined', () => {
    const both: Bounds = ['2026-10-01', '2026-12-02'];
    expect(
      wrong([
        ['Since October 1 the freeze holds until December 1.', both],
        ['Since October 1, the freeze holds until December 1.', both],
        ['The freeze holds until December 1, starting October 1.', both],
        ['The freeze starts October 1 and ends December 1.', both],
        ['The freeze starts on October 1 and it ends on December 1.', ['-', '2026-12-02']],
        ['The freeze holds since October 1, and it lasts until December 1.', both],
        ['We are on v2.1 since October 1 and stay on it until December 1.', ['2026-10-01', '-']],
      ]),
    ).toEqual([]);
  });

  it('temporal.an-end-before-its-start-sets-neither', () => {
    expect(
      wrong([
        ['Since 2026-12-01 we use bun until 2026-11-20.', NONE],
        ['The freeze holds until 2026-11-20 starting 2026-12-01.', NONE],
      ]),
    ).toEqual([]);
  });

  it('temporal.an-end-that-is-over-does-not-hide-what-else-is-said', () => {
    expect(
      wrong([
        ['The freeze ran until yesterday; deploys are open again.', NONE],
        ['The freeze ran from 2026-10-01 to 2026-10-31. Deploys are open again.', NONE],
        ['The freeze ran until yesterday, but the tag is still blocked.', NONE],
        // Nothing else is said, or it is not over.
        ['The freeze ran until yesterday.', ['-', '2026-11-03']],
        ['The freeze ran from 2026-10-01 to 2026-10-31.', ['2026-10-01', '2026-11-01']],
        [
          "I'm away from 9 to 20 November. Bo decides while I'm gone.",
          ['2026-11-09', '2026-11-21'],
        ],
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
        ['The freeze holds from November 10 to 20 December.', ['2026-11-10', '2026-12-21']],
        ['The discount runs from 2026-11-10 until 2026-11-20.', ['2026-11-10', '2026-11-21']],
        ['The discount runs from tomorrow until next Friday.', ['2026-11-04', '2026-11-14']],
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
        ['The token expires at the end of the month.', ['-', '2026-12-01']],
        // The day after something else, not after the turn.
        ['A failed check is not retried until the next day.', NONE],
        // The day after Friday the 6th is not what it says.
        ['The sprint ends Friday the 13th.', NONE],
        ['The release moved from 2026-10-01 to 2026-10-08.', NONE],
        ['The demo was moved from November 10 to November 17.', NONE],
        ['We pushed the launch from November 10 to November 17.', NONE],
        // Moved to another place, for a time.
        [
          'The desk is moved to hall 3 from 2026-11-10 until 2026-11-17.',
          ['2026-11-10', '2026-11-18'],
        ],
      ]),
    ).toEqual([]);
  });

  it('temporal.a-day-and-month-that-can-be-swapped-are-no-bound', () => {
    expect(
      wrong([
        ['The coupon is valid until 01/12/2026.', NONE],
        ['The freeze holds until 1.12.2026.', NONE],
        ['The freeze holds until 12/1.', NONE],
        ['The API has used v2 since 3/4/2026.', NONE],
        ['The freeze holds from 10/1/2026 until 12/1/2026.', NONE],
        ['The freeze holds from 2026-10-01 until 12/1/2026.', ['2026-10-01', '-']],
        // One reading only.
        ['The coupon is valid until 12/12/2026.', ['-', '2026-12-13']],
        ['The coupon is valid until 12/31/2026.', ['-', '2027-01-01']],
        ['The coupon is valid until 31/12/2026.', ['-', '2027-01-01']],
        ['The coupon is valid until 31.12.2026.', ['-', '2027-01-01']],
        // The second date shows how the first is written.
        ['The freeze holds from 10/1/2026 to 12/31/2026.', ['2026-10-01', '2027-01-01']],
      ]),
    ).toEqual([]);
  });

  it('temporal.an-end-that-is-denied-or-left-out-is-no-bound', () => {
    expect(
      wrong([
        ['The contract does not end on November 30.', NONE],
        ["The coupon doesn't expire on 2026-12-31.", NONE],
        ['The trial will not start on 2026-12-01.', NONE],
        ['The trial never ends 2026-12-01.', NONE],
        ['Standup is at 9:30, except from December 24 to January 2.', NONE],
        ['The office is open daily except from 2026-12-24 until 2026-12-26.', NONE],
        ['The desk is staffed, excluding from December 24 to January 2.', NONE],
        // What is denied holds until then.
        ['Deploys are not allowed until 2026-12-01.', ['-', '2026-12-02']],
        // Said of a person, not of the time.
        ['Except for Ana, everyone is on leave until 2026-12-01.', ['-', '2026-12-02']],
      ]),
    ).toEqual([]);
  });

  it('temporal.the-day-something-expires-on-does-not-end-what-is-said', () => {
    const end: Bounds = ['-', '2027-01-01'];
    expect(
      wrong([
        // The key rotates every 90 days after December 15 too.
        ['The API key rotates every 90 days. The current one expires on 2026-12-15.', NONE],
        ['The coupon expires on 2026-12-31.', NONE],
        ['The coupon expires on December 31.', NONE],
        ['A coupon expiring on 2026-12-31 is in the drawer.', NONE],
        ['The freeze ends on 2026-12-31.', end],
        ['The coupon expires 2026-12-31.', end],
        // It ended: an event, and what it says holds.
        ['The coupon expired on 2026-10-01.', NONE],
      ]),
    ).toEqual([]);
  });

  it('temporal.a-weekday-that-ends-a-range-is-the-coming-one', () => {
    const next = '2026-11-11';
    expect(
      wrong([
        ['The site is down until Tuesday.', ['-', next]],
        ['The site is down from today until Tuesday.', ['2026-11-03', next]],
        ['The site is down from now until Tuesday.', ['2026-11-03', next]],
        ['The site is down from 2026-10-20 until Tuesday.', ['2026-10-20', next]],
        ['The site is down from today until Friday.', ['2026-11-03', '2026-11-07']],
        ['The site is down from tomorrow until Tuesday.', ['2026-11-04', next]],
      ]),
    ).toEqual([]);
  });

  it('temporal.until-a-week-lasts-that-week', () => {
    expect(
      wrong([
        ['Through next week the office is closed.', ['-', '2026-11-16']],
        ['The office is closed until next week.', ['-', '2026-11-16']],
        ['The office is closed until the end of next week.', ['-', '2026-11-16']],
        ['The office is closed for the next week.', NONE],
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
        ['Starting Monday until next Friday Ana is on leave.', ['2026-11-09', '2026-11-14']],
        ['Ana is on leave from next Monday until Friday.', ['2026-11-09', '2026-11-14']],
      ]),
    ).toEqual([]);
  });

  it('temporal.a-weekday-is-the-coming-one-for-an-end-and-a-start-that-looks-ahead', () => {
    const [morning, evening] = ['2026-11-06T06:00:00.000Z', '2026-11-06T20:00:00.000Z'];
    expect(
      wrong([
        // Said on a Friday, at any hour.
        ['The freeze holds until Friday.', ['-', '2026-11-14'], morning],
        ['The freeze holds until Friday.', ['-', '2026-11-14'], evening],
        ['Starting Friday we use pnpm.', ['2026-11-06', '-'], morning],
        ['Starting Friday we use pnpm.', ['2026-11-06', '-'], evening],
        ['The API has used v2 since Friday.', ['2026-11-06', '-'], evening],
        ['Starting Monday we use pnpm.', ['2026-11-09', '-'], evening],
        // A weekday that says which one it is, is that one.
        ['The freeze ran until last Friday.', ['-', '2026-10-31']],
        ['The freeze holds until this Friday.', ['-', '2026-11-07']],
        // Of dates "starting" takes the closest.
        ['Starting November 1 the rota changes.', ['2026-11-01', '-']],
        ['Starting January 15 the rota changes.', ['2027-01-15', '-']],
      ]),
    ).toEqual([]);
  });
});

describe('factInterval: the turn, not the machine', () => {
  it('temporal.a-date-that-is-today-ends-after-today', () => {
    const at = new Date('2026-01-02T08:00:00.000Z');
    for (const offset of [-480, 0, 120, 780]) {
      const local = new Date(at.getTime() + offset * 60_000).toISOString().slice(0, 10);
      expect(local).toBe('2026-01-02');
      const { validTo } = factInterval('The freeze holds until January 2.', at, offset);
      expect(validTo, String(offset)).toBe(midnight(Date.UTC(2026, 0, 3), offset));
    }
  });

  it('temporal.the-time-zone-of-the-machine-never-matters', () => {
    const texts = [
      'The freeze holds until Friday.',
      'Starting Friday we use pnpm.',
      'The API has used v2 since Friday.',
      'As of Monday we use pnpm.',
      'The freeze holds until January 2.',
      'The freeze holds from October 25 until March 29.',
      'The freeze holds until tomorrow.',
      'The coupon expires in 90 days.',
      'The build ends in 5 minutes.',
      'The site is down until tonight.',
      'The site is down until 2026-12-01T23:00:00-08:00.',
      'The site is down from now until 5pm.',
      'The office is closed through next week.',
      'The rate is valid until December.',
      // chrono reckons these from another date than the turn's.
      'Support ends two weeks after 2026-11-10.',
      'Support ends 2 days before next Friday.',
      'The coupon expires two weeks after today.',
      'The freeze holds 2026-11-10 through Friday.',
      'The site is down until 23:00 PST on 2026-12-01.',
    ];
    const turns = [
      '2026-11-06T00:30:00.000Z',
      '2026-11-06T07:59:00.000Z',
      '2026-11-06T12:00:00.000Z',
      '2026-11-06T23:30:00.000Z',
      // The hours a zone skips or repeats when its clocks change.
      '2026-03-08T02:30:00.000Z',
      '2026-03-08T07:30:00.000Z',
      '2026-03-29T00:30:00.000Z',
      '2026-03-29T01:30:00.000Z',
      '2026-10-25T00:30:00.000Z',
      '2026-12-31T23:59:00.000Z',
    ];
    const zones = [
      'UTC',
      'America/Los_Angeles',
      'Europe/Stockholm',
      'Asia/Kolkata',
      'Pacific/Auckland',
      'Pacific/Honolulu',
      'Pacific/Kiritimati',
    ];
    const was = process.env.TZ;
    const seen = new Map<string, string>();
    const bad: string[] = [];
    try {
      for (const zone of zones) {
        process.env.TZ = zone;
        for (const at of turns) {
          for (const offset of [-480, 0, 120, 780]) {
            for (const text of texts) {
              const key = `${at} ${offset} ${text}`;
              const got = JSON.stringify(factInterval(text, new Date(at), offset));
              if ((seen.get(key) ?? got) !== got)
                bad.push(`${zone} ${key} ${got} ${seen.get(key)}`);
              else seen.set(key, got);
            }
          }
        }
      }
      expect(new Date(0).getTimezoneOffset(), 'the zone took effect').not.toBe(0);
    } finally {
      if (was === undefined) delete process.env.TZ;
      else process.env.TZ = was;
    }
    expect(bad.slice(0, 10), `${bad.length} of ${seen.size}`).toEqual([]);
  });

  it('temporal.the-reader-of-event-dates-keeps-its-own-reading-of-a-text', () => {
    // Both read through one cache; each has its own way to read overlapping dates.
    const text = 'The freeze lasts until 2026-12-01.';
    const events = () => occurrencesOf(text, new Date(AT)).map((o) => [o.source, o.from, o.to]);
    const alone = events();
    expect(factInterval(text, new Date(AT)).validTo).toBe('2026-12-02T00:00:00.000Z');
    expect(events()).toEqual(alone);
    const other = 'We use port 443 until 2026-12-01.';
    occurrencesOf(other, new Date(AT));
    expect(read(other)).toEqual(['-', '2026-12-02']);
    // Also when both are asked for the same time in the same zone.
    const range = 'The freeze holds from 2026-10-01 until 2026-12-01.';
    const parts = (asBounds: boolean) =>
      chronoParse(range, { instant: new Date(AT), timezone: 0 }, asBounds).map((r) => r.text);
    const [first, bounds] = [parts(false), parts(true)];
    expect(bounds).not.toEqual(first);
    expect(parts(false)).toEqual(first);
  });

  it('temporal.the-cost-of-a-text-grows-with-its-length-and-then-stops', () => {
    // Counted, for a time limit says more about the machine. chrono builds a set of tags on each
    // read: once per pair of dates, a text of 16 KB took seconds.
    const [result] = chronoParse('on 2026-10-01', { instant: new Date(AT), timezone: 0 });
    const tags = vi.spyOn(Object.getPrototypeOf(result) as ParsedResult, 'tags');
    const cost = (sentences: number) => {
      tags.mockClear();
      // A minute of its own each, or the last parse is kept and costs nothing.
      const at = new Date(Date.parse(AT) + sentences * 60_000);
      factInterval('It ran on 2026-10-01 and 5 to 9 failed. '.repeat(sentences), at);
      return tags.mock.calls.length;
    };
    try {
      const one = cost(20);
      expect(one).toBeGreaterThan(0);
      expect(cost(40)).toBeLessThanOrEqual(2 * one);
      expect(cost(80)).toBeLessThanOrEqual(4 * one);
      // 8,000 characters are 200 of them.
      expect(cost(5_000)).toBe(cost(200));
    } finally {
      tags.mockRestore();
    }
    expect(read(`${'x '.repeat(4_000)} The freeze holds until 2026-12-01.`)).toEqual(NONE);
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
