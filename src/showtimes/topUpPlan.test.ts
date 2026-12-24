import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DAILY_SLOTS_UTC,
  LOAD_TEST_SCREEN_ID,
  PRICE_IMAX_CENTS,
  PRICE_MATINEE_CENTS,
  PRICE_STANDARD_CENTS,
  SEED_SCREENS,
  isLoadTestShowtime,
  showtimeKey,
  type SeedShowtime,
} from './seedPlan.js';
import { TOP_UP_DAYS, planTopUp, type ExistingShowtime } from './topUpPlan.js';

const DAY_MS = 24 * 60 * 60 * 1000;
/** The daily run's own time of day, before the first showing. */
const NOW = new Date('2026-12-25T03:00:00.000Z');
/** About as many films as now-playing and popular give together. */
const FILMS = Array.from({ length: 38 }, (_, i) => 1000 + i);

const after = (days: number) => new Date(NOW.getTime() + days * DAY_MS);
const live = (rows: readonly SeedShowtime[]): ExistingShowtime[] => rows.map((r) => ({ ...r, cancelledAt: null }));
const keyOf = (r: Pick<SeedShowtime, 'screenId' | 'startsAt'>) => showtimeKey(r.screenId, r.startsAt);
const firstShowing = (movieId: number, rows: readonly Pick<SeedShowtime, 'movieId' | 'startsAt'>[]) =>
  rows.filter((r) => r.movieId === movieId).sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime())[0];

test('an empty schedule is booked for 60 days: evenings all the way, earlier showings only close to the day', () => {
  const plan = planTopUp({ movieIds: FILMS, existing: [], now: NOW });

  assert.equal(TOP_UP_DAYS, Math.max(...DAILY_SLOTS_UTC.map((s) => s.opensDaysAhead)));
  const daysAt = (hour: number) =>
    new Set(plan.filter((r) => r.startsAt.getUTCHours() === hour).map((r) => r.startsAt.toISOString().slice(0, 10))).size;
  assert.deepEqual([daysAt(14), daysAt(17), daysAt(20)], [3, 14, 60]);
  assert.equal(plan.length, SEED_SCREENS.length * (3 + 14 + 60));
  assert.equal(new Set(plan.map(keyOf)).size, plan.length, 'no (screen, time) twice');
  assert.equal(plan.at(-1)!.startsAt.toISOString(), '2027-02-22T20:30:00.000Z');
});

test('every film gets a showing in the first three days of a refill', () => {
  const plan = planTopUp({ movieIds: FILMS, existing: [], now: NOW });
  for (const id of FILMS) {
    const first = firstShowing(id, plan);
    assert.ok(first && first.startsAt < after(3), `film ${id} plays within three days`);
  }
});

test('prices follow the slot and the room, in whole pence', () => {
  const plan = planTopUp({ movieIds: FILMS, existing: [], now: NOW });
  for (const r of plan) {
    const expected =
      r.screenId === LOAD_TEST_SCREEN_ID ? PRICE_IMAX_CENTS : r.startsAt.getUTCHours() === 14 ? PRICE_MATINEE_CENTS : PRICE_STANDARD_CENTS;
    assert.equal(r.priceCents, expected);
  }
});

test('running again at once adds nothing, and the next day adds one day of slots', () => {
  const existing = live(planTopUp({ movieIds: FILMS, existing: [], now: NOW }));
  assert.deepEqual(planTopUp({ movieIds: FILMS, existing, now: NOW }), []);
  assert.equal(planTopUp({ movieIds: FILMS, existing, now: after(1) }).length, SEED_SCREENS.length * DAILY_SLOTS_UTC.length);
});

test('missed days are caught up in one run', () => {
  const existing = live(planTopUp({ movieIds: FILMS, existing: [], now: NOW }));
  const added = planTopUp({ movieIds: FILMS, existing, now: after(5) });
  const all = [...existing, ...added].filter((r) => r.startsAt > after(5));
  assert.equal(all.length, SEED_SCREENS.length * (3 + 14 + 60));
});

test('a slot that is already taken is never planned again, not even when its showing was cancelled', () => {
  const [first, ...rest] = live(planTopUp({ movieIds: FILMS, existing: [], now: NOW }));
  const existing = [{ ...first!, cancelledAt: NOW }, ...rest];
  assert.deepEqual(planTopUp({ movieIds: FILMS, existing, now: NOW }), []);
});

test('a film that joins the list tomorrow plays within three days, although the schedule was full', () => {
  const existing = live(planTopUp({ movieIds: FILMS, existing: [], now: NOW }));
  const newFilm = 5000;
  const added = planTopUp({ movieIds: [...FILMS, newFilm], existing, now: after(1) });
  const first = firstShowing(newFilm, added);
  assert.ok(first && first.startsAt < after(1 + 3), 'the new film gets one of the slots that just opened');
});

test('films that leave the list keep their showtimes and get no new ones', () => {
  const existing = live(planTopUp({ movieIds: FILMS, existing: [], now: NOW }));
  const gone = FILMS.at(-1)!;
  const added = planTopUp({ movieIds: FILMS.slice(0, -1), existing, now: after(1) });
  assert.ok(added.every((r) => r.movieId !== gone));
});

test('a film whose only showing was cancelled counts as having none', () => {
  const [lone, other] = [2001, 2002];
  const at = (iso: string, movieId: number, cancelledAt: Date | null): ExistingShowtime => ({
    movieId,
    screenId: 'curzon-soho-1',
    startsAt: new Date(iso),
    cancelledAt,
  });
  // Both films play on the 26th; the lone film's showing is cancelled, so it is the one that needs a slot.
  const existing = [at('2026-12-26T14:30:00.000Z', other, null), at('2026-12-26T17:45:00.000Z', lone, NOW)];
  const [first] = planTopUp({ movieIds: [other, lone], existing, now: NOW });
  assert.equal(first?.movieId, lone);
});

test('nothing is planned in the past: an afternoon run skips the showings that have started', () => {
  const afternoon = new Date('2026-12-25T18:00:00.000Z');
  const plan = planTopUp({ movieIds: FILMS, existing: [], now: afternoon });
  assert.ok(plan.every((r) => r.startsAt > afternoon));
  assert.equal(plan[0]?.startsAt.toISOString(), '2026-12-25T20:30:00.000Z');
});

test('the IMAX 20:30 slot is always the top film, which still plays in other rooms too', () => {
  const plan = planTopUp({ movieIds: FILMS, existing: [], now: NOW });
  const reserved = plan.filter(isLoadTestShowtime);
  assert.equal(reserved.length, TOP_UP_DAYS);
  assert.ok(reserved.every((r) => r.movieId === FILMS[0]));
  assert.ok(plan.some((r) => r.movieId === FILMS[0] && r.screenId !== LOAD_TEST_SCREEN_ID));
});

test('over three months of daily runs, with a film replaced every day, every listed film has a showing within 14 days', () => {
  let films = [...FILMS];
  let schedule: ExistingShowtime[] = [];
  for (let day = 0; day < 90; day++) {
    const now = after(day);
    // The film at a moving position leaves and a new one takes its place.
    if (day > 0) films = films.map((id, i) => (i === (day * 7) % films.length ? 9000 + day : id));
    schedule = schedule.filter((r) => r.startsAt > now);
    schedule.push(...live(planTopUp({ movieIds: films, existing: schedule, now })));
    for (const id of films) {
      const first = firstShowing(id, schedule);
      assert.ok(first && first.startsAt < after(day + 14), `film ${id} has no showing in the 14 days after day ${day}`);
    }
  }
});

test('an empty film list is refused', () => {
  assert.throws(() => planTopUp({ movieIds: [], existing: [], now: NOW }), /at least one movieId/);
});
