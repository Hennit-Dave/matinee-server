// Compares ways of opening the schedule over 150 days of daily top-ups, using the real planner (ADR 0022).
// Pure: no database, no network. Run: npx tsx docs/evidence/showtime-top-up/simulate.ts
import { DAILY_SLOTS_UTC } from '../../../src/showtimes/seedPlan.js';
import { planTopUp, type ExistingShowtime } from '../../../src/showtimes/topUpPlan.js';

const DAY_MS = 86_400_000;
const START = Date.UTC(2026, 11, 25, 3);

function simulate(opensDaysAhead: readonly [number, number, number], replacedPerDay: number): string {
  DAILY_SLOTS_UTC.forEach((slot, i) => Object.assign(slot, { opensDaysAhead: opensDaysAhead[i] }));
  let seed = 7;
  const random = () => (seed = (seed * 16_807) % 2_147_483_647) / 2_147_483_647;

  const films = Array.from({ length: 38 }, (_, i) => i + 1);
  let nextId = 39;
  let schedule: ExistingShowtime[] = [];
  let firstFill = 0;
  const newFilmWaits: number[] = [];
  const anyFilmWaits: number[] = [];

  for (let day = 0; day < 150; day++) {
    const now = new Date(START + day * DAY_MS);
    const joined: number[] = [];
    for (let i = 0; day > 0 && i < replacedPerDay; i++) {
      films.splice(Math.floor(random() * films.length), 1);
      films.splice(Math.floor(random() * (films.length + 1)), 0, nextId);
      joined.push(nextId++);
    }
    schedule = schedule.filter((s) => s.startsAt > now);
    const added = planTopUp({ movieIds: films, existing: schedule, now });
    if (day === 0) firstFill = added.length;
    schedule.push(...added.map((s) => ({ ...s, cancelledAt: null })));

    const wait = (id: number) =>
      Math.min(...schedule.filter((s) => s.movieId === id).map((s) => (s.startsAt.getTime() - now.getTime()) / DAY_MS));
    newFilmWaits.push(...joined.filter((id) => films.includes(id)).map(wait));
    if (day >= 75) anyFilmWaits.push(...films.map(wait)); // after the first fill has played out
  }

  const at = (values: number[], q: number) => {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))]!.toFixed(1).padStart(5);
  };
  return [
    opensDaysAhead.join('/').padEnd(9),
    String(replacedPerDay).padStart(8),
    String(firstFill).padStart(10),
    `${at(newFilmWaits, 0.5)} / ${at(newFilmWaits, 1)}`.padStart(18),
    `${at(anyFilmWaits, 0.5)} / ${at(anyFilmWaits, 0.95)}`.padStart(18),
  ].join('  ');
}

process.stdout.write('Days until a film can next be seen. "opens" is days booked ahead for 14:30/17:45/20:30.\n\n');
process.stdout.write('opens      replaced  first fill   new film: med/max   any film: med/p95\n');
process.stdout.write('           per day   showtimes\n');
for (const replaced of [1, 2, 4]) {
  for (const opens of [[60, 60, 60], [14, 60, 60], [7, 21, 60], [3, 14, 60]] as const) {
    process.stdout.write(`${simulate(opens, replaced)}\n`);
  }
}
