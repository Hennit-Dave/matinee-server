# 0022 — Daily showtime top-up

Date: 2026-12-24 · Status: accepted when Dave merges · Asked for by: Dave (a 60-day refill and a daily top-up)

## Problem

On 21 December every film in the app lost its showtimes. `npm run db:seed` is run by hand and books 30 days; nobody ran
it again, so the schedule ran dry (`docs/evidence/showtime-top-up/before.txt`). It must stay booked without anyone
remembering to do it, and existing screenings, prices, cancellations and bookings must never change.

Booking all 60 days solid creates a second problem. Once every slot is taken, the only free ones are on the newest day, so
a film that joins the list tomorrow could first be seen **60 days** later. The films on the app's home screen are the
newest ones, so before long most of them would look empty again.

## Decision

### 1. Each time of day opens at a different distance, like a real cinema

| Showing | Booked ahead |
|---|---|
| 20:30 | 60 days |
| 17:45 | 14 days |
| 14:30 | 3 days |

Every daily run opens one more day of each: five screens in about 3 days, five in 2 weeks and five in 60 days. A new film
therefore always finds free slots nearby, and no existing screening has to move. A simulation of 150 daily runs with the
real planner (`simulation.txt`, two films replaced a day): a new film waits 2.5 days instead of 59.5, and the typical
listed film is 2.5 days from its next showing instead of 47.5.

### 2. One rule picks the film

A free slot goes to the film whose nearest other showing is furthest away in time; ties go to the film listed first. A
film with no showing is infinitely far away, so new films go first and the rest spread out evenly. The IMAX 20:30 slot
stays reserved for the top film (the load-test target, ADR 0014). `src/showtimes/topUpPlan.ts` is pure and unit-tested.

### 3. Insert-only, and safe to repeat

A slot that has a row, cancelled or not, is never written. A second run adds nothing. `UNIQUE (screen_id, starts_at)` with
`skipDuplicates` covers two workers overlapping during a deploy. A film that leaves the list keeps its screenings.

### 4. It runs on the existing queue and worker (ADR 0008, 0019)

- A minute after each worker start, and daily at 03:00 UTC through a BullMQ job scheduler. The first start after the merge
  is what refills the empty schedule. The minute lets the outgoing worker stop first: the old version would take the job
  and discard it as an unknown kind.
- 5 attempts, 1 to 8 minutes apart, then the failed list and Sentry, like every other job.

### 5. It cannot stop payments

- Jobs without a priority run first in BullMQ. Payments have none and the top-up has one, so a waiting payment goes ahead.
- The worker does one job at a time, so a top-up gives up after 30 seconds. That is the longest it can delay a payment.
- `TMDB_READ_TOKEN` is optional for the worker. Without it payments run as before and every top-up job fails with that
  reason in the log and in Sentry. It is not skipped quietly, because a quiet gap is how the schedule ran dry.

## Rejected

- **Book all 60 days solid.** 900 showings instead of 385, but new films wait about 60 days.
- **Replace some existing screenings with new films.** They may be held or booked.
- **Keep a few empty slots aside for new films.** They fill up as the list changes, and stay empty when it does not.
- **A second queue and worker, or a Railway cron service.** More isolation, but against ADR 0008/0019 or another service to
  run, for one short job a day.

## Consequences

- **Easier:** nobody has to run the seed again. After an outage the next run catches up on every missed day.
- **Harder:** weeks 3 to 9 show one evening showing per screen, not three. To book more, raise `opensDaysAhead` in
  `src/showtimes/seedPlan.ts`; the cost is a longer wait for new films.
- `npm run db:seed` is for setting up an empty database. Run on a live one, it fills the slots kept for later films.
- The worker service needs `TMDB_READ_TOKEN`.
- **Revisit when:** the film list grows well past 40, or cinemas manage their own schedules.
