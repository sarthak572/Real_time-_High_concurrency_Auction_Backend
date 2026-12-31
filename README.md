# Real-time auction backend

An auction server that has to stay **correct when thousands of people bid at the same moment**, built step by step as a learning project.

Each phase is built, tested, then **pushed until it breaks on purpose**. The way it breaks decides what the next phase builds.

> **Status: phase 6 of 13 in progress.** Bids are now decided in Redis and saved to Postgres a moment later. On the same load test, the slowest 5% of bids went from **1,045 ms to 4.8 ms**.

**Contents:** [Progress](#progress) · [The story in four steps](#the-story-in-four-steps) · [How it works now](#how-it-works-now) · [The numbers](#the-numbers) · [Run it on your PC](#run-it-on-your-pc) · [Test it yourself](#test-it-yourself) · [Reference](#reference)

---

## Progress

```mermaid
flowchart LR
    P1["1 · Basic API<br/>wrong on purpose"] --> P2["2 · Correct bids<br/>one SQL statement"]
    P2 --> P3["3 · Load test<br/>find the limit"]
    P3 --> P6["6 · Redis decides<br/>Postgres saves later"]
    P6 --> P7["7 · Login, retries,<br/>rate limits"]
    P7 --> P8["8 · Closing<br/>auctions"]
    P8 --> P9["9 – 13 · Metrics, many servers,<br/>failover, shards, demo"]
    P3 -.skipped for now.-> P4["4 · Read cache"]
    P3 -.skipped for now.-> P5["5 · Live updates"]

    classDef done fill:#2e7d32,color:#fff,stroke:#1b5e20
    classDef now fill:#f9a825,color:#000,stroke:#f57f17
    classDef later fill:#eceff1,color:#455a64,stroke:#b0bec5
    classDef skip fill:#fff,color:#78909c,stroke:#b0bec5,stroke-dasharray:4
    class P1,P2,P3 done
    class P6 now
    class P7,P8,P9 later
    class P4,P5 skip
```

| | Phase | In one line | Status |
|---|---|---|---|
| 1 | Basic API | Works for one user, breaks with many | ✅ Done |
| 2 | Correct bids | Every bid is one all-or-nothing database statement | ✅ Done |
| 3 | Load test | Measured how slow it gets when everyone bids on one auction | ✅ Done |
| 4 | Read cache | | ⏭️ Skipped for now |
| 5 | Live updates | | ⏭️ Skipped for now |
| 6 | Redis decides | Bids decided in memory, saved to the database in batches | 🟡 In progress |
| 7 – 13 | Login, closing auctions, metrics, scaling, demo | | ⬜ Not started |

---

## The story in four steps

### 1. The bug: two people bid at once

The first version read the price, checked the bid in code, then wrote the new price. When two bids arrive together, **both read the old price before either writes**:

```mermaid
sequenceDiagram
    participant A as Bid A (₹10.40)
    participant DB as Database
    participant B as Bid B (₹10.20)
    A->>DB: What is the price?
    DB-->>A: ₹10.00
    B->>DB: What is the price?
    DB-->>B: ₹10.00
    Note over A,B: Both checks pass: "my bid is higher than ₹10.00"
    A->>DB: Set price = ₹10.40
    B->>DB: Set price = ₹10.20
    Note over DB: B overwrote A. A was told "you are winning" but lost.
```

The race test fired many bids at the same moment, 20 rounds each:

| Test | Rounds with a wrong result |
|---|---|
| 50 different bids on one auction | **18 of 20** |
| 20 identical bids (only 1 should win) | **20 of 20**: all 20 people were told they won |

### 2. The fix: one all-or-nothing statement

Now the check and the write are **one SQL statement**: "set the new price **only if** the bid is still high enough, and save the bid only if that worked." The database never lets two of these interleave on the same row. Each bid also gets a number per auction (1, 2, 3 ...) that can never repeat.

| Test | Rounds with a wrong result |
|---|---|
| 50 different bids | **0 of 20** |
| 20 identical bids | **0 of 20**: exactly 1 accepted every time |

**The new problem:** to stay correct, every bid on the same auction has to **wait in line** for that auction's row.

### 3. Measuring the queue

A load test (k6) sent up to **400 bids per second, all to one auction**. The line got long:

- the slowest 5% of bids took **over 1 second**
- the load tester ran out of its 300 virtual users and **dropped 2,590 requests**

### 4. Redis decides, Postgres saves later

Deciding a bid only needs a few numbers: current price, highest bidder, end time. So those now live in **Redis** (an in-memory database), and a small **Lua script** decides each bid there. Redis runs one script at a time, so two bids still can't mix, but each takes microseconds instead of waiting for a disk-backed row lock.

Accepted bids are put in a queue (a Redis stream). A separate **flusher** process saves them to Postgres in batches.

Same 400 bids/s test: slowest 5% took **4.8 ms**, **0 dropped**, only 29 virtual users needed.

---

## How it works now

```mermaid
flowchart LR
    U([Bidder]) -->|POST bid| API[API server<br/>Fastify]
    API -->|1. run bid.lua| R[(Redis<br/>live price + bid queue)]
    R -->|accepted, bid #42| API
    API -->|2. 201 right away| U
    R -.->|3. read a batch| F[Flusher<br/>separate process]
    F -->|4. save up to 500 bids<br/>in one statement| PG[(Postgres<br/>permanent record)]
    F -.->|5. remove saved bids<br/>from the queue| R
```

**What if something fails?**

| Failure | What happens | Is a bid lost? |
|---|---|---|
| Flusher crashes mid-batch | Bids stay in the queue. A flusher takes them over after 30 s | No |
| Flusher saves, then crashes before removing them | They get saved again, and the duplicate is skipped (the bid number is unique) | No, and no duplicates |
| Postgres is down | Bids keep being accepted. The flusher retries every second | No |
| Redis is down | Bids get `503 try again`. It never falls back to Postgres, because two deciders could pick two winners | No (refused, not lost) |
| A bid that can never be saved | It goes to a separate `bids:dead` list with the reason. Other bids carry on | Kept for a human to check |
| Too many unsaved bids (100,000) | New bids get `503` instead of filling memory | No |
| **Power cut on the Redis machine** | Redis writes to disk once a second | **Up to ~1 s of bids can be lost**. This is a known, accepted risk |

---

## The numbers

All numbers come from raw files in [`results/`](results/). Hot auction test, peak about 400 bids/s:

```mermaid
xychart-beta
    title "Slowest 5% of bids (p95), milliseconds"
    x-axis ["Phase 3: Postgres", "Phase 6: Redis"]
    y-axis "ms" 0 --> 1100
    bar [1045, 4.8]
```

| | Phase 3: Postgres decides | Phase 6: Redis decides |
|---|---|---|
| Typical bid (median) | 507 ms | **1.7 ms** |
| Slowest 5% (p95) | 1,045 ms | **4.8 ms** |
| Slowest bid | 2,485 ms | 155 ms |
| Requests dropped | 2,590 | **0** |
| Virtual users needed | 300 (all of them) | 29 |
| Errors | 0 | 0 |
| Raw file | `phase-03/hot-100-run1.json` | `phase-06/hot-400-redis-run1.json` |

Both runs sent the same number of requests (32,350), which matches a peak of 400/s. The phase 3 file name says 100, but its request count matches 400.

**Pushing Redis harder:**

| Raw file | Answered | Dropped | p95 | Note |
|---|---|---|---|---|
| `phase-06/hot-2000-redis-run2.json` | 158,972 (1,572/s) | 1,378 | 29 ms | Peak 2,000/s |
| `phase-06/hot-2000-redis-run1.json` | 171,330 (1,692/s) | 69,020 | 563 ms | Request count matches a peak of 3,000, and 900 virtual users is over this laptop's 600 limit. Not comparable |
| `phase-06/hot-1000-redis-run1.json` | 622 | | | Stopped early, not usable |

> **Honest caveats:** each test so far was run **once**, not the 3 times the project rules ask for. The database consistency check has not been run after these tests yet. The app and the load tester share one laptop (Windows 11, i5-1155G7, 8 GB RAM). Treat these as a first look.

---

## Run it on your PC

### What you need

| Tool | Version | Check with |
|---|---|---|
| [Node.js](https://nodejs.org) | 22.18 or newer | `node -v` |
| [Docker Desktop](https://www.docker.com/products/docker-desktop/) | any recent | `docker -v` |
| [k6](https://grafana.com/docs/k6/latest/set-up/install-k6/) (only for load tests) | any recent | `k6 version` |
| Git | any | `git -v` |

It needs about 1 GB of free RAM for the containers. Ports used: **3000** (API), **5433** (Postgres), **6380** (Redis).

### Steps

```bash
# 1. Get the code
git clone https://github.com/sarthak572/Real_time-_High_concurrency_Auction_Backend.git
cd Real_time-_High_concurrency_Auction_Backend
npm install

# 2. Settings
cp .env.example .env

# 3. Start Postgres and Redis (wait until both show "healthy")
docker compose up -d
docker compose ps

# 4. Create the tables
npm run migrate

# 5. Start the API
npm run dev
```

Check it's alive: open <http://127.0.0.1:3000/health/ready>. You should see `{"status":"ok"}`.

> Run every command from the project folder: the server reads its Lua scripts from `src/`.

### Choose who decides bids

The `.env` file has `BID_IMPL=single` (Postgres decides). To try the Redis version:

1. In `.env`, set `BID_IMPL=redis`
2. Restart `npm run dev`
3. In a **second terminal**, start the flusher: `npm run flusher`

If the flusher isn't running, bids are still accepted but only saved to Postgres once it starts.

---

## Test it yourself

### 1. Place a bid by hand

Prices are in **paise** (100000 = ₹1,000). Use an `endsAt` in the future.

**PowerShell:**
```powershell
$h = @{ "content-type" = "application/json" }
$seller = Invoke-RestMethod -Method Post http://127.0.0.1:3000/users -Headers $h -Body '{"name":"Asha"}'
$bidder = Invoke-RestMethod -Method Post http://127.0.0.1:3000/users -Headers $h -Body '{"name":"Ravi"}'
$auction = Invoke-RestMethod -Method Post http://127.0.0.1:3000/auctions -Headers $h `
  -Body "{`"sellerId`":$($seller.id),`"title`":`"Old guitar`",`"startingPrice`":100000,`"endsAt`":`"2030-01-01T00:00:00Z`"}"
Invoke-RestMethod -Method Post "http://127.0.0.1:3000/auctions/$($auction.id)/bids" -Headers $h `
  -Body "{`"bidderId`":$($bidder.id),`"amount`":120000}"
Invoke-RestMethod "http://127.0.0.1:3000/auctions/$($auction.id)"
```

**bash / macOS / Linux:**
```bash
curl -s -X POST localhost:3000/users -H 'content-type: application/json' -d '{"name":"Asha"}'   # → id 1
curl -s -X POST localhost:3000/users -H 'content-type: application/json' -d '{"name":"Ravi"}'   # → id 2
curl -s -X POST localhost:3000/auctions -H 'content-type: application/json' \
  -d '{"sellerId":1,"title":"Old guitar","startingPrice":100000,"endsAt":"2030-01-01T00:00:00Z"}'
curl -s -X POST localhost:3000/auctions/1/bids -H 'content-type: application/json' -d '{"bidderId":2,"amount":120000}'
curl -s localhost:3000/auctions/1
```

Try the rules: bid the same amount again (`409 BID_TOO_LOW`), or let the seller bid (`403 OWN_AUCTION`).

### 2. Race test: many bids at the same moment

With the API running, in another terminal:

```bash
npm run race
```

It runs 20 rounds of 50 simultaneous bids, and 20 rounds of 20 identical bids. Each round prints `ok` or `WRONG`, and the full result is saved in `results/phase-01/`. With the current code every round should be `ok`. Try it with both `BID_IMPL=single` and `BID_IMPL=redis`.

### 3. Load test: everyone bids on one auction

Load tests should run against the **compiled** app in production mode. Stop `npm run dev` first.

```bash
npm run build
```

Start it. **PowerShell:**
```powershell
$env:NODE_ENV="production"; node --env-file=.env dist/main.js
```
**bash:**
```bash
NODE_ENV=production node --env-file=.env dist/main.js
```

(With `BID_IMPL=redis`, keep `npm run flusher` running too.)

Then in another terminal:

```bash
k6 run -e SCENARIO=bids_hot -e PEAK=400 --summary-export results/my-hot-400.json loadtest/auction.js
```

| Setting | Meaning |
|---|---|
| `SCENARIO` | `bids_hot` (all bids on 1 auction), `bids_spread` (over 100 auctions), `reads` (GET only) |
| `PEAK` | Bids per second at the top. The test ramps up for 30 s, holds for 60 s, then ramps down |
| `MAX_VUS` | Max virtual users (default 300). **Keep it at 600 or less on a laptop** |

**What to look at in the k6 output:**
- `http_req_duration` `p(95)`: how slow the slowest 5% were
- `dropped_iterations`: requests k6 couldn't even send because everything was busy. Anything above 0 means you hit a limit
- `bids_accepted` / `bids_rejected`: `rejected` means "bid too low" (409), which is a normal answer. `bids_failed` should be 0

Run each test **3 times**. One run can be luck.

### 4. Look inside after a test (Redis mode)

```bash
# Bids accepted but not yet saved to Postgres (should drop to 0 while the flusher runs)
docker compose exec redis-state redis-cli XLEN bids

# Live state of auction 1 in Redis
docker compose exec redis-state redis-cli HGETALL auction:1

# The same auction in Postgres: should match once the queue is empty
docker compose exec postgres psql -U auction -c "SELECT current_price, highest_bidder, bid_count FROM auctions WHERE id = 1;"

# Bids that could never be saved (should be 0)
docker compose exec redis-state redis-cli XLEN bids:dead
```

### 5. Break it on purpose

While a load test runs in Redis mode, try these. The expected results are what phase 6 must prove. The automatic drill that checks them is still to be written.

| Do this | Expected |
|---|---|
| Stop the flusher (Ctrl+C), wait, then start it again | Bids continue, `XLEN bids` grows, then drains to 0 |
| `docker compose stop postgres` for 30 s, then `start` | Bids continue, nothing lost after it comes back |
| `docker compose stop redis-state` | Bids get `503`. No accepted bid is missing afterwards |

### Clean up

```bash
docker compose down        # stop containers, keep data
docker compose down -v     # stop and delete all data
```

---

## Reference

### API

| Method | Path | Body / notes |
|---|---|---|
| POST | `/users` | `{ name }` |
| POST | `/auctions` | `{ sellerId, title, startingPrice, endsAt }`, price in paise |
| GET | `/auctions` | Newest 50 |
| GET | `/auctions/:id` | In Redis mode, live price comes from Redis |
| POST | `/auctions/:id/bids` | `{ bidderId, amount }`, returns the bid number `seq` |
| GET | `/health/live` | Process is running |
| GET | `/health/ready` | `503` if Postgres is unreachable |

**Bid rules:** the auction is active and not ended, the seller can't bid, the first bid is at least the starting price, and later bids are at least current price + 1.

**Errors** always look like `{ "error": "CODE", "message": "..." }`:

| Status | Meaning |
|---|---|
| 400 | Bad input |
| 403 | Bidding on your own auction |
| 404 | Unknown auction or user |
| 409 | Bid too low, or auction closed |
| 503 | Database busy, Redis down, or too many unsaved bids. Try again |

### Settings (`.env`)

| Variable | Default | Meaning |
|---|---|---|
| `DATABASE_URL` | (required) | Postgres connection |
| `PG_POOL_MAX` | 10 | Postgres connections |
| `PG_LOCK_TIMEOUT_MS`, `PG_STATEMENT_TIMEOUT_MS` | 0 (wait forever) | Give up and answer 503 after this many ms |
| `BID_IMPL` | `single` | `single` = Postgres decides, `redis` = Redis decides |
| `REDIS_STATE_URL` | `redis://127.0.0.1:6380` | Redis holding live auction state |
| `FLUSH_BATCH` | 500 | Bids saved per database statement |
| `BACKLOG_MAX` | 100000 | More unsaved bids than this: new bids get 503 |

### Files

| File | What it does |
|---|---|
| `src/app.ts` | All routes, both bid versions |
| `src/bid.lua` | Decides one bid inside Redis |
| `src/load.lua` | Copies an auction from Postgres into Redis, never overwriting newer state |
| `src/flusher.ts` | Separate process: saves the Redis bid queue to Postgres in batches |
| `src/redis.ts` | Redis connection, registers the Lua scripts |
| `src/config.ts` | Reads `.env`, checked with zod. Bad settings stop the app |
| `src/db.ts`, `src/logger.ts`, `src/errors.ts` | Postgres pool, JSON logs, error type |
| `src/main.ts` | Starts the server, shuts down cleanly on Ctrl+C |
| `src/migrate.ts`, `migrations/` | Applies numbered SQL files once each |
| `scripts/race.ts` | Race test |
| `loadtest/auction.js` | k6 load test |

### Stack

Node 22.18+ (runs TypeScript directly), TypeScript, Fastify 5, PostgreSQL 16 (raw SQL, no ORM), Redis 7, zod, pino, k6, Docker Compose.

### Problems hit while building

| Problem | Cause | Fix |
|---|---|---|
| Port 5432 already in use | Another project's Postgres | This project uses **5433** |
| `EADDRINUSE :3000` | An old server was still running | `Get-NetTCPConnection -LocalPort 3000` to find it, then stop it |
| `relation "users" does not exist` | Server started before migrations | Run `npm run migrate` first |
| A bid from an unknown user blocked all saving | Redis accepted it, then Postgres rejected the whole batch forever | Check the bidder first, and move bad bids aside one by one |

### Still to do in phase 6

- [ ] Automatic failure drill (`scripts/drill.ts`): 0 missing, 0 changed, 0 duplicated, 3 times
- [ ] Every load test 3 times, plus a consistency check after each
- [ ] Find the new limit for one hot auction
