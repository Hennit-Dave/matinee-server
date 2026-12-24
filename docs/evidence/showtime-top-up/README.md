# Evidence: daily showtime top-up (ADR 0022)

| Artifact | What it shows | Reproduce |
|---|---|---|
| `before.txt` | Production on 2026-12-24: 555 showtimes, none upcoming | the query in the file, read only |
| `simulation.txt` | How long films wait for a showing under four ways of opening the schedule | `npx tsx docs/evidence/showtime-top-up/simulate.ts` |
| `src/showtimes/topUpPlan.test.ts` | Which slots open, who gets them, 90 days of daily runs | `npm test` |
| `src/jobs/topUpJob.test.ts` | A missing token or a hanging run fails the job | `npm test` |
| `src/showtimes/topUp.integration.test.ts` | Real Postgres: 60 days filled, a repeat adds nothing, changed screenings untouched, two workers at once | `npm run test:integration` |
| `src/jobs/topUpJob.integration.test.ts` | Real BullMQ: one daily schedule across restarts, payments go first and survive a failing top-up | `npm run test:integration` |

Still to capture after the merge: the same query as `before.txt`, and a film's showtimes in the app.
