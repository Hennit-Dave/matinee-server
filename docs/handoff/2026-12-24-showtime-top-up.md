# Handoff: daily showtime top-up (branch `feat/showtime-top-up`)

Production ran out of showtimes on 21 December. Dave asked for a 60-day refill and a lasting daily top-up. ADR 0022 has the
reasoning.

## What changed

- `src/showtimes/topUpPlan.ts` (pure): which slots are open and which film gets each one.
- `src/showtimes/topUp.ts`: reads the films, plans, inserts. Insert-only.
- `src/jobs/topUpJob.ts`: the job, its daily schedule, its options and its timeout.
- `src/jobs/worker.ts`: handles the new job kind and schedules it on start. Payment handling is unchanged.
- `src/showtimes/seedPlan.ts`: `DAILY_SLOTS_UTC` and `priceForSlot` are exported and slots gained `opensDaysAhead`. The seed
  itself behaves as before.

## Unproven

- The job has not run against production, and not against the real TMDB from the worker.

## Next

1. Done 2026-12-24, on Dave's yes: the Railway `worker` service now has `TMDB_READ_TOKEN`, as a reference to the `api` one.
2. **Dave:** squash-merge. About a minute after the new worker starts, its log should say `showtime_top_up_completed` with
   385 added, or a few less later in the day.
3. Check production with the query in `docs/evidence/showtime-top-up/before.txt` and save the result beside it.
