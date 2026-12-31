# Real-time auction backend

A learning project, built from zero in 13 phases. Each phase is built, tested, then deliberately pushed until it breaks. The failure is the reason the next phase exists.

**Status: phase 6 in progress (Redis decides bids, Postgres saves them later).** The Redis bid path and the flusher work and have been load tested. The failure drill (`scripts/drill.ts`) is not written yet. Phases 4 (read cache) and 5 (live updates) were skipped for now.

## Where we are

| Phase | What was built | What broke / what we learned | Evidence |
|---|---|---|---|
| 1 | API with Postgres, no transaction | Simultaneous bids: wrong winner, everyone told they won | `results/phase-01/race-1798577511317.json` |
| 2 | Bid in one atomic SQL statement, numbered bids (`seq`) | Race test correct every round, but every bid on one auction waits for the same row | `results/phase-01/race-1798586768316.json` |
| 3 | k6 load test with fixed arrival rate | Hot auction: p95 latency over 1 s, requests dropped | `results/phase-03/hot-100-run1.json` |
| 6 | Lua script in Redis decides, flusher writes to Postgres in batches | Same hot test: p95 about 5 ms. New limit not yet found | `results/phase-06/` |

## Stack

Node 22.18+ (runs `.ts` files directly), TypeScript (ESM, strict), Fastify 5, PostgreSQL 16 (`pg` with raw SQL, no ORM), Redis 7 (`ioredis`), zod, pino, k6, Docker Compose.

## Run it

Needs Node 22.18+, Docker Desktop and (for load tests) k6.

```bash
npm install
cp .env.example .env
docker compose up -d        # Postgres on 127.0.0.1:5433, redis-state on 127.0.0.1:6380
npm run migrate             # create the tables
npm run dev                 # API on http://127.0.0.1:3000
```

To let Redis decide bids, set `BID_IMPL=redis` in `.env` and also run, in a second terminal:

```bash
npm run flusher             # saves accepted bids from Redis to Postgres
```

Run commands from the project folder: the Lua scripts are read from `src/` by relative path.

Tests:

```bash
npm run race                                             # concurrency test
npm run build && NODE_ENV=production npm start           # compiled app, for load tests
k6 run -e SCENARIO=bids_hot -e PEAK=400 loadtest/auction.js   # SCENARIO: reads | bids_spread | bids_hot
```

## API

| Method | Path | Notes |
|---|---|---|
| POST | `/users` | `{ name }` |
| POST | `/auctions` | `{ sellerId, title, startingPrice, endsAt }`, price in paise |
| GET | `/auctions` | Newest 50 |
| GET | `/auctions/:id` | With `BID_IMPL=redis`, price, bidder and bid count come from Redis |
| POST | `/auctions/:id/bids` | `{ bidderId, amount }`, returns `seq` |
| GET | `/health/live` | Process is running |
| GET | `/health/ready` | 503 if Postgres is unreachable |

Bid rules: the auction must be active and not past `ends_at`, the seller cannot bid, the first bid is at least `startingPrice`, and later bids are at least `currentPrice + 1`.
Errors are always `{ "error": "CODE", "message": "..." }`: `400` bad input, `403` own auction, `404` unknown auction or user, `409` too low or closed, `503` database busy, Redis down or backlog full.

## Settings

| Variable | Default | Meaning |
|---|---|---|
| `DATABASE_URL` | (required) | Postgres connection |
| `PG_POOL_MAX` | 10 | Postgres connections |
| `PG_LOCK_TIMEOUT_MS`, `PG_STATEMENT_TIMEOUT_MS` | 0 (wait forever) | Give up and answer 503 after this long |
| `BID_IMPL` | `single` | `single` = Postgres decides, `redis` = Lua script decides |
| `REDIS_STATE_URL` | `redis://127.0.0.1:6380` | Redis that holds live auction state |
| `FLUSH_BATCH` | 500 | Bids the flusher saves per SQL statement |
| `BACKLOG_MAX` | 100000 | More unsaved bids than this: new bids get 503 |

## Files

| File | What it does |
|---|---|
| `src/config.ts` | Reads `.env`, validated with zod. Bad config stops the app |
| `src/logger.ts` | pino JSON logs |
| `src/db.ts` | Shared Postgres connection pool |
| `src/errors.ts` | `AppError(status, code, message)` |
| `src/app.ts` | All routes, both bid versions |
| `src/redis.ts` | Connection to redis-state, registers the Lua scripts |
| `src/bid.lua` | Decides one bid inside Redis |
| `src/load.lua` | Copies an auction from Postgres into Redis, only if it is not there |
| `src/flusher.ts` | Separate process: Redis stream to Postgres in batches |
| `src/main.ts` | Starts the server, graceful shutdown |
| `src/migrate.ts` | Applies `migrations/*.sql` once each |
| `scripts/race.ts` | Fires simultaneous bids and checks the result |
| `loadtest/auction.js` | k6 load test, fixed arrival rate |

---

## Phase 1: the race condition

The first bid handler ran four separate queries with no transaction and no lock: `SELECT` the auction, check the rules in TypeScript, `UPDATE` the price, `INSERT` the bid.

`scripts/race.ts` creates a fresh auction (starting price 1000) for every round and sends all bids at the same moment:

- **different:** 50 bids, amounts 1000 to 1049, shuffled. Correct means final price = highest accepted bid.
- **identical:** 20 bids, all 1000. Correct means exactly 1 accepted.

Raw output: [`results/phase-01/race-1798577511317.json`](results/phase-01/race-1798577511317.json)

| Test | Wrong rounds | Accepted per round | Final price |
|---|---|---|---|
| different (50 bids) | **18 / 20** | 2 to 50 (usually all 50) | anywhere from 1000 to 1049 |
| identical (20 bids) | **20 / 20** | 20 every round | 1000 |

- **Lost update:** the user who bid 1049 got `201` and was told they were winning, yet the auction ended at 1013. The final price is whichever `UPDATE` ran last.
- **Double acceptance:** 20 people were all told they were the highest bidder at the same price.
- **Almost every bid was accepted:** each `pool.query` borrows a connection for one statement. All requests ran their `SELECT` first, all saw "price 1000, no bids", and all passed the check before any `UPDATE` ran.

```
Bid A (1040)                       Bid B (1020)
SELECT → price 1000
                                   SELECT → price 1000
check 1040 ≥ 1000 ✓
                                   check 1020 ≥ 1000 ✓
UPDATE price = 1040
                                   UPDATE price = 1020   ← overwrites A
INSERT bid 1040 → 201
                                   INSERT bid 1020 → 201
```

## Phase 2: one atomic statement

The bid is now one SQL statement: the `UPDATE` changes the auction only if every rule holds in its `WHERE` clause, and the `INSERT` saves the bid only if the `UPDATE` matched a row. One statement is atomic, so both happen or neither does. If nothing matched, a second query finds which rule failed, to return the right error.

Migration `002_bid_seq.sql` numbers every bid per auction (`seq` = 1, 2, 3 ...) with a unique index on `(auction_id, seq)`, so two bids can never get the same number.

Raw output: [`results/phase-01/race-1798586768316.json`](results/phase-01/race-1798586768316.json) (saved in the phase-01 folder)

| Test | Wrong rounds | Accepted per round |
|---|---|---|
| different (50 bids) | **0 / 20** | 3 to 9 (only bids higher than the current price) |
| identical (20 bids) | **0 / 20** | exactly 1 |

The cost: every bid on one auction has to wait for the same row lock.

## Phase 3 and phase 6: the hot auction

`bids_hot`: every bid goes to one auction. The rate ramps up for 30 s, holds the peak for 60 s, then ramps down. `409` (too low) counts as a normal answer.

Both runs below sent the same number of requests (32,350 including setup), which matches a peak of 400 bids/s.

| | Phase 3: Postgres decides | Phase 6: Redis decides |
|---|---|---|
| Raw file | `phase-03/hot-100-run1.json` | `phase-06/hot-400-redis-run1.json` |
| Requests answered | 29,760 | 32,350 |
| Dropped by k6 (no free virtual user) | 2,590 | 0 |
| Virtual users needed | 300 (the maximum) | 29 |
| Latency median | 507 ms | 1.7 ms |
| Latency p95 | 1,045 ms | 4.8 ms |
| Latency max | 2,485 ms | 155 ms |
| Failed requests | 0 | 0 |

In phase 3 each bid waited in line for the row lock, so requests took longer, k6 ran out of virtual users and dropped requests. In phase 6 the Lua script decides a bid in Redis memory and the API answers without touching Postgres.

Higher rates with Redis:

| Raw file | Requests answered | Dropped | Max virtual users | p95 | Notes |
|---|---|---|---|---|---|
| `phase-06/hot-2000-redis-run2.json` | 158,972 (1,572/s) | 1,378 | 263 | 29 ms | |
| `phase-06/hot-2000-redis-run1.json` | 171,330 (1,692/s) | 69,020 | 900 | 563 ms | Request count matches a peak of 3,000, not 2,000. 900 virtual users is above the 600 limit for this laptop |
| `phase-06/hot-1000-redis-run1.json` | 622 | | 50 | | Stopped early, not a usable run |

So far each load test was run once, not 3 times, and the consistency check against Postgres has not been run after them. These numbers are a first look, not the final result.

## How a bid flows with `BID_IMPL=redis`

```
POST /bids ─► check bidder exists (cached) ─► bid.lua in Redis ─► 201 { seq }
                                                 │  checks rules, seq + 1,
                                                 │  updates auction:{id},
                                                 │  XADD to stream "bids"
                                                 ▼
                         flusher ─► one INSERT ... ON CONFLICT DO NOTHING ─► XACK + XDEL
```

- **Lua is atomic:** Redis runs a whole script before any other command, so no lock is needed. It uses the Redis clock, so every server agrees on "now".
- **Not in Redis yet:** the script returns `NOT_LOADED`, the app copies the auction from Postgres with `load.lua` (which never overwrites newer state), and calls the script again.
- **Nothing lost, nothing doubled:** a bid leaves the stream only after Postgres has it. If the flusher dies, the bid stays pending and another flusher claims it after 30 s. Saving twice does nothing, because of the unique `(auction_id, seq)`. An older batch never moves an auction's price backwards.
- **Bad data:** if a batch fails because of its data, the bids are retried one by one and the bad ones go to `bids:dead` with the reason, logged as an error. If Postgres is down, the flusher keeps the batch and retries.
- **Redis down:** bids get `503`. They never fall back to Postgres, because two places deciding bids could pick two winners.
- **Durability risk:** redis-state uses AOF with `everysec`, so a power cut can lose about 1 s of accepted bids.

## Problems hit while building

| Problem | Cause | Fix |
|---|---|---|
| Port 5432 already in use | Another project's Postgres container | Publish this project's Postgres on **5433** |
| `EADDRINUSE 127.0.0.1:3000` on `npm run dev` | An old server process was still running | Found it with `Get-NetTCPConnection -LocalPort 3000` and stopped it |
| `relation "users" does not exist` | Server started before migrations | `npm run migrate` first |
| Old `schema_migrations` table had an extra column | Left over from an earlier migration runner | Dropped all tables and migrated from scratch |
| A bid from an unknown user would block the flusher | Redis accepts it, then the foreign key rejects the whole batch forever | Check the bidder before the script, and dead-letter bad bids one by one |

## Still open

- [ ] Phase 6 drill (`scripts/drill.ts`): kill the flusher, Redis and Postgres under load; 0 missing, 0 different, 0 duplicated, 3 times
- [ ] Run each load test 3 times, and run the consistency check after each
- [ ] Find the new limit for the hot auction with Redis
- [ ] Phase 4 (read cache) and phase 5 (live updates)
- [ ] Automated tests for the bid rules

Machine for the phase 1 runs: Windows 11, Intel i5-1155G7 (8 threads), 8 GB RAM, Node 22.19, Postgres 16 in Docker Desktop, app and load generator on the same laptop. The machine was not recorded for the later runs.
