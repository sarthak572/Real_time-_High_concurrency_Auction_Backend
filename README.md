# Real-time auction backend

A learning project, built from zero in 13 phases. Each phase is built, tested, then deliberately pushed until it breaks. The failure is the reason the next phase exists.

**Status: phase 1 (basic API with Postgres).** The bid handler is intentionally unsafe under concurrency, and this README shows the proof.

## Stack

Node 22, TypeScript (ESM, strict), Fastify 5, PostgreSQL 16 (`pg` with raw SQL, no ORM), zod, pino, Docker Compose.

## Run it

Needs Node 22.18+ and Docker Desktop.

```bash
npm install
cp .env.example .env
docker compose up -d        # Postgres on 127.0.0.1:5433
npm run migrate             # create the tables
npm run dev                 # API on http://127.0.0.1:3000
```

In a second terminal:

```bash
npm run race                # concurrency break test, saves to results/phase-01/
```

## API

| Method | Path | Notes |
|---|---|---|
| POST | `/users` | `{ name }` |
| POST | `/auctions` | `{ sellerId, title, startingPrice, endsAt }`, price in paise |
| GET | `/auctions` | Newest 50 |
| GET | `/auctions/:id` | |
| POST | `/auctions/:id/bids` | `{ bidderId, amount }` |
| GET | `/health/live` | Process is running |
| GET | `/health/ready` | 503 if Postgres is unreachable |

Bid rules: the auction must be active and not past `ends_at`, the seller cannot bid, the first bid is at least `startingPrice`, and later bids are at least `currentPrice + 1`.
Errors are always `{ "error": "CODE", "message": "..." }`: `400` bad input, `403` own auction, `404` unknown auction or user, `409` too low or closed.

## Files

| File | What it does |
|---|---|
| `src/config.ts` | Reads `.env`, validated with zod. Bad config stops the app |
| `src/logger.ts` | pino JSON logs |
| `src/db.ts` | Shared Postgres connection pool |
| `src/errors.ts` | `AppError(status, code, message)` |
| `src/app.ts` | All routes, including the bid handler |
| `src/main.ts` | Starts the server, graceful shutdown |
| `src/migrate.ts` | Applies `migrations/*.sql` once each |
| `scripts/race.ts` | Fires simultaneous bids and checks the result |

## Phase 1 results: the race condition

The bid handler runs four separate queries with no transaction and no lock: `SELECT` the auction, check the rules in TypeScript, `UPDATE` the price, `INSERT` the bid.

`scripts/race.ts` creates a fresh auction (starting price 1000) for every round and sends all bids at the same moment:

- **different:** 50 bids, amounts 1000 to 1049, shuffled. Correct means final price = highest accepted bid.
- **identical:** 20 bids, all 1000. Correct means exactly 1 accepted.

### Result

Raw output: [`results/phase-01/race-1798577511317.json`](results/phase-01/race-1798577511317.json)

| Test | Wrong rounds | Accepted per round | Final price |
|---|---|---|---|
| different (50 bids) | **18 / 20** | 2 to 50 (usually all 50) | anywhere from 1000 to 1049 |
| identical (20 bids) | **20 / 20** | 20 every round | 1000 |

Examples from the run:

```
different r5:  WRONG { accepted: 50, highestAccepted: 1049, finalPrice: 1013 }
different r13: WRONG { accepted: 50, highestAccepted: 1049, finalPrice: 1000 }
identical r1:  WRONG { accepted: 20, highestAccepted: 1000, finalPrice: 1000 }
```

An earlier run with a previous version of the script got 20/20 wrong in both tests: [`results/phase-01/race-2026-12-29T19-23-45-824Z.json`](results/phase-01/race-2026-12-29T19-23-45-824Z.json).

Machine: Windows 11, Intel i5-1155G7 (8 threads), 8 GB RAM, Node 22.19, Postgres 16 in Docker Desktop. App and load generator on the same laptop.

### What the result means

- **Lost update:** the user who bid 1049 got `201` and was told they were winning, yet the auction ended at 1013. The final price is whichever `UPDATE` ran last.
- **Double acceptance:** 20 people were all told they were the highest bidder at the same price.
- **Almost every bid was accepted:** each `pool.query` borrows a connection for one statement and returns it. So all requests ran their `SELECT` first, all saw "price 1000, no bids", and all passed the check before any `UPDATE` ran.
- **The 2 "ok" rounds were luck, not correctness.** In round 1 the pool was still opening connections, so bids ran almost one at a time. In round 12 the highest bid's `UPDATE` happened to run last.

### The interleaving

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

Bid B's check relied on a price that was no longer true when its `UPDATE` ran. **Phase 2** fixes this with a transaction and `SELECT ... FOR UPDATE`, and with a single-statement version. The same script must then show every round `ok`.

## Problems hit while building

| Problem | Cause | Fix |
|---|---|---|
| Port 5432 already in use | Another project's Postgres container | Publish this project's Postgres on **5433** |
| `EADDRINUSE 127.0.0.1:3000` on `npm run dev` | An old server process from an earlier run was still running in the background | Found it with `Get-NetTCPConnection -LocalPort 3000` and stopped it |
| `relation "users" does not exist` | Server started before migrations were run | `npm run migrate` first |
| Old `schema_migrations` table had an extra column | Left over from an earlier, more complex migration runner | Dropped all tables and migrated from scratch |

## Phase 1 status

- [x] API, migrations and graceful shutdown work
- [x] Race script shows wrong results, saved in `results/phase-01/`
- [x] The interleaving that causes the bug is explained above
- [ ] Crash test: kill the app between `UPDATE` and `INSERT` (set `BID_DELAY_MS=5000`), so the price changes but no bid is saved
- [ ] Automated tests for each bid rule (skipped for now)
- [ ] Race script run 3 times (1 run so far)
