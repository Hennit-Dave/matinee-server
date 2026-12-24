import { test } from 'node:test';
import assert from 'node:assert/strict';
import { closeDbClients, createDbClients, type DbClients } from '../db/clients.js';
import { seedDatabase } from '../db/seed.js';
import { createLogger } from '../http/logger.js';
import type { MoviesPage } from '../movies/movie.js';
import { SEED_SCREENS } from './seedPlan.js';
import { createShowtimeTopUp } from './topUp.js';

const allowed = process.env.TEST_DATABASE_ALLOWED === 'true';
const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const TEST_DATABASE_READ_URL = process.env.TEST_DATABASE_READ_URL;
const skip =
  !allowed || !TEST_DATABASE_URL || !TEST_DATABASE_READ_URL
    ? 'set TEST_DATABASE_ALLOWED=true, TEST_DATABASE_URL, TEST_DATABASE_READ_URL to run'
    : false;

/** Years ahead of anything the other test files seed, so the two never see each other's rows. */
const NOW = new Date('2031-03-01T03:00:00.000Z');
const FIRST_FILL = SEED_SCREENS.length * (3 + 14 + 60);
const NOW_PLAYING = [910001, 910002, 910003];
const POPULAR = [910003, 910004];

const pageOf = (ids: readonly number[]): MoviesPage => ({
  movies: ids.map((id) => ({ id, title: `Film ${id}`, posterUrl: null, year: 2031, overview: null })),
  page: 1,
  totalPages: 1,
  totalResults: ids.length,
});

function topUpAt(db: DbClients, now: Date, nowPlaying = NOW_PLAYING, popular = POPULAR) {
  return createShowtimeTopUp({
    primary: db.primary,
    movies: { nowPlaying: async () => pageOf(nowPlaying), popular: async () => pageOf(popular) },
    logger: createLogger(() => {}),
    now: () => now,
  });
}

async function withDb(run: (db: DbClients) => Promise<void>) {
  const db = createDbClients({ primaryUrl: TEST_DATABASE_URL, readUrl: TEST_DATABASE_READ_URL });
  const mine = { startsAt: { gte: new Date('2031-01-01T00:00:00.000Z') } };
  try {
    await seedDatabase(db.primary, [900001, 900002, 900003], new Date(Date.now() + 24 * 60 * 60 * 1000)); // the screens
    await db.primary.showtime.deleteMany({ where: mine });
    await run(db);
  } finally {
    await db.primary.showtime.deleteMany({ where: mine });
    await closeDbClients(db);
  }
}

test('the top-up fills 60 days, adds nothing when repeated, and leaves changed screenings alone', { skip }, async () => {
  await withDb(async (db) => {
    assert.deepEqual(await topUpAt(db, NOW).run(), { added: FIRST_FILL });
    assert.deepEqual(await topUpAt(db, NOW).run(), { added: 0 }, 'a second run is a no-op');

    // A screening that was repriced and cancelled by an admin (ADR 0020).
    const target = await db.primary.showtime.findFirstOrThrow({ where: { startsAt: { gt: new Date('2031-03-05T00:00:00.000Z') } }, orderBy: { startsAt: 'asc' } });
    const changed = await db.primary.showtime.update({ where: { id: target.id }, data: { priceCents: 999, cancelledAt: NOW } });

    // The next day's run, with a new film on the list, books one more day and never touches that row.
    const nextDay = new Date(NOW.getTime() + 24 * 60 * 60 * 1000);
    assert.deepEqual(await topUpAt(db, nextDay, [...NOW_PLAYING, 910009]).run(), { added: SEED_SCREENS.length * 3 });
    const firstNew = await db.primary.showtime.findFirstOrThrow({ where: { movieId: 910009 }, orderBy: { startsAt: 'asc' } });
    assert.ok(firstNew.startsAt.getTime() < nextDay.getTime() + 3 * 24 * 60 * 60 * 1000, 'the new film plays within three days');
    assert.deepEqual(await db.primary.showtime.findUniqueOrThrow({ where: { id: target.id } }), changed);
  });
});

test('two workers topping up at the same moment create each showing once', { skip }, async () => {
  await withDb(async (db) => {
    const results = await Promise.all([topUpAt(db, NOW).run(), topUpAt(db, NOW).run()]);
    assert.equal(results[0]!.added + results[1]!.added, FIRST_FILL);
    assert.equal(await db.primary.showtime.count({ where: { startsAt: { gt: NOW } } }), FIRST_FILL);
  });
});

test('when the film source fails or is empty, the run fails and writes nothing', { skip }, async () => {
  await withDb(async (db) => {
    const broken = createShowtimeTopUp({
      primary: db.primary,
      movies: { nowPlaying: async () => { throw new Error('movie source failed: timeout'); }, popular: async () => pageOf(POPULAR) },
      logger: createLogger(() => {}),
      now: () => NOW,
    });
    await assert.rejects(broken.run(), /timeout/);
    await assert.rejects(topUpAt(db, NOW, [], []).run(), /no films/);
    assert.equal(await db.primary.showtime.count({ where: { startsAt: { gt: NOW } } }), 0);
  });
});
