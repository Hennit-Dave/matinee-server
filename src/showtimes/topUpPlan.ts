import { DAILY_SLOTS_UTC, SEED_SCREENS, isLoadTestShowtime, priceForSlot, showtimeKey, type SeedShowtime } from './seedPlan.js';

/**
 * Decides which showtimes the daily top-up adds (ADR 0022). Pure: no clock, database or network, so every rule here
 * is unit-tested.
 */

/** How far ahead the schedule reaches, today included. Must equal the longest `opensDaysAhead`. */
export const TOP_UP_DAYS = 60;

export interface ExistingShowtime {
  movieId: number;
  screenId: string;
  startsAt: Date;
  cancelledAt: Date | null;
}

/** Every slot open for booking at `now` that has not started yet, earliest first. */
export function openSlots(now: Date, screenIds: readonly string[]): Omit<SeedShowtime, 'movieId'>[] {
  const slots: Omit<SeedShowtime, 'movieId'>[] = [];
  for (let day = 0; day < TOP_UP_DAYS; day++) {
    for (const time of DAILY_SLOTS_UTC) {
      if (day >= time.opensDaysAhead) continue;
      const startsAt = new Date(
        Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + day, time.hour, time.minute),
      );
      if (startsAt <= now) continue;
      for (const screenId of screenIds) {
        slots.push({ screenId, startsAt, priceCents: priceForSlot(screenId, time.isMatinee) });
      }
    }
  }
  return slots;
}

/**
 * Picks a film for every open slot that is still free. It only ever returns NEW rows: a slot that already has a
 * showing, cancelled or not, is skipped, so existing screenings, prices and bookings are never touched.
 *
 * One rule picks the film: the slot goes to the film whose nearest other showing is furthest away in time (ties go
 * to the film listed first). A film with no showing at all is infinitely far away, so a new film takes the earliest
 * free slot, and everyone else is spread evenly without two showings close together.
 *
 * The exception is the IMAX 20:30 slot, which always goes to `movieIds[0]` (the load-test target, ADR 0014). Those
 * showings do not count when spreading a film, or the top film would only ever play in that one room.
 */
export function planTopUp(input: {
  movieIds: readonly number[];
  existing: readonly ExistingShowtime[];
  now: Date;
  screenIds?: readonly string[];
}): SeedShowtime[] {
  const { movieIds, existing, now, screenIds = SEED_SCREENS.map((s) => s.id) } = input;
  const topMovieId = movieIds[0];
  if (topMovieId === undefined) throw new Error('planTopUp requires at least one movieId.');

  const taken = new Set(existing.map((st) => showtimeKey(st.screenId, st.startsAt)));
  const showings = new Map<number, number[]>(movieIds.map((id) => [id, []]));
  for (const st of existing) {
    // A cancelled showing keeps its slot, but nobody can watch it, so it does not count as a showing of the film.
    if (st.cancelledAt || isLoadTestShowtime(st)) continue;
    showings.get(st.movieId)?.push(st.startsAt.getTime());
  }

  const added: SeedShowtime[] = [];
  for (const slot of openSlots(now, screenIds)) {
    if (taken.has(showtimeKey(slot.screenId, slot.startsAt))) continue;
    if (isLoadTestShowtime(slot)) {
      added.push({ ...slot, movieId: topMovieId });
      continue;
    }
    const at = slot.startsAt.getTime();
    let movieId = topMovieId;
    let widestGap = -1;
    for (const [candidate, times] of showings) {
      const gap = times.reduce((nearest, time) => Math.min(nearest, Math.abs(time - at)), Infinity);
      if (gap > widestGap) {
        movieId = candidate;
        widestGap = gap;
      }
    }
    showings.get(movieId)!.push(at);
    added.push({ ...slot, movieId });
  }
  return added;
}
