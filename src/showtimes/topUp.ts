import type { PrismaClient } from '../generated/prisma/client.js';
import type { Logger } from '../http/logger.js';
import type { MovieSource } from '../movies/movie.js';
import { uniqueMovieIds } from './seedPlan.js';
import { TOP_UP_DAYS, planTopUp } from './topUpPlan.js';

/**
 * Keeps bookable showtimes in the database (ADR 0022). Reads the films the app is showing now, plans the missing
 * showtimes and inserts them. Insert-only and safe to repeat: a second run finds every open slot taken and adds
 * nothing, and `skipDuplicates` on `UNIQUE (screen_id, starts_at)` covers two workers overlapping during a deploy.
 */

export interface ShowtimeTopUpDeps {
  primary: PrismaClient;
  movies: Pick<MovieSource, 'nowPlaying' | 'popular'>;
  logger: Logger;
  now?: () => Date;
}

export interface ShowtimeTopUp {
  run(): Promise<{ added: number }>;
}

export function createShowtimeTopUp(deps: ShowtimeTopUpDeps): ShowtimeTopUp {
  const { primary, movies, logger, now = () => new Date() } = deps;

  return {
    async run() {
      // The same two lists, in the same order, as `npm run db:seed`.
      const [nowPlaying, popular] = await Promise.all([movies.nowPlaying(1), movies.popular(1)]);
      const movieIds = uniqueMovieIds(nowPlaying.movies.map((m) => m.id), popular.movies.map((m) => m.id));
      if (movieIds.length === 0) throw new Error('The movie source returned no films.');

      // The primary, not the replica: a stale read here would plan slots that are already taken.
      const at = now();
      const [screens, existing] = await Promise.all([
        primary.screen.findMany({ select: { id: true } }),
        primary.showtime.findMany({
          where: { startsAt: { gt: at } },
          select: { movieId: true, screenId: true, startsAt: true, cancelledAt: true },
        }),
      ]);
      if (screens.length === 0) throw new Error('No screens in the database. Run `npm run db:seed` once first.');

      const plan = planTopUp({ movieIds, existing, now: at, screenIds: screens.map((s) => s.id).sort() });
      const { count } = plan.length > 0
        ? await primary.showtime.createMany({ data: plan, skipDuplicates: true })
        : { count: 0 };

      logger.info('showtime_top_up_completed', {
        outcome: `${count} added for ${movieIds.length} films, booked ${TOP_UP_DAYS} days ahead`,
      });
      return { added: count };
    },
  };
}
