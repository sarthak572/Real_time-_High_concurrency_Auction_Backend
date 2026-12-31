// Phase 6: the flusher. Runs as its own process: npm run flusher
//
// It moves accepted bids from the Redis stream "bids" into Postgres, in batches:
//   read up to FLUSH_BATCH bids -> save them with one SQL statement -> XACK + XDEL them.
//
// A bid is removed from the stream only AFTER Postgres has it. If the flusher dies in
// between, the bid stays "pending" in Redis and is saved again later. Saving twice is
// harmless: ON CONFLICT (auction_id, seq) DO NOTHING skips a bid that is already there.

import { config } from './config.ts';
import { pool } from './db.ts';
import { logger } from './logger.ts';
import { redis } from './redis.ts';

const STREAM = 'bids';
const DEAD = 'bids:dead';
const GROUP = 'flushers';
const CONSUMER = `flusher-${process.pid}`; // each flusher process has its own name
const CLAIM_AFTER_MS = 30_000; // take over entries another flusher left for this long

let running = true;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Bid = { id: string; auction: string; bidder: string; amount: string; seq: string; ts: string };

// A stream entry is [id, ['auction', '42', 'bidder', '7', ...]]. Turn it into an object.
function parse([id, fields]: [string, string[]]): Bid {
  const bid: any = { id };
  for (let i = 0; i < fields.length; i += 2) bid[fields[i]!] = fields[i + 1];
  return bid;
}

// Postgres error classes 22 (bad data) and 23 (constraint broken) mean the bid itself is
// wrong: retrying will never help. Anything else (connection refused, timeout, restart)
// means Postgres is unavailable: wait and retry the same bids.
const isBadData = (err: any) => typeof err.code === 'string' && /^2[23]/.test(err.code);

// ---------- Save a batch: one SQL statement ----------
// unnest() turns the arrays back into rows, so 500 bids are still one statement with 5 parameters.
// The statement is atomic: the bids and the auction update are saved together or not at all.

async function writeBids(bids: Bid[]) {
  await pool.query(
    `WITH t AS (
       SELECT * FROM unnest($1::bigint[], $2::bigint[], $3::bigint[], $4::int[], $5::bigint[])
         AS t(auction_id, bidder_id, amount, seq, ts)
     ),
     saved AS (
       INSERT INTO bids (auction_id, bidder_id, amount, seq, created_at)
       SELECT auction_id, bidder_id, amount, seq, to_timestamp(ts / 1000.0) FROM t
       ON CONFLICT (auction_id, seq) DO NOTHING  -- already saved: skip, no duplicate
     )
     -- Each auction once: take its bid with the highest seq in this batch.
     UPDATE auctions a
     SET current_price = last.amount, highest_bidder = last.bidder_id, bid_count = last.seq
     FROM (SELECT DISTINCT ON (auction_id) auction_id, bidder_id, amount, seq
           FROM t ORDER BY auction_id, seq DESC) last
     WHERE a.id = last.auction_id
       AND last.seq > a.bid_count  -- an old batch never moves an auction backwards`,
    [
      bids.map((b) => b.auction),
      bids.map((b) => b.bidder),
      bids.map((b) => b.amount),
      bids.map((b) => b.seq),
      bids.map((b) => b.ts),
    ],
  );
}

// Keep trying while Postgres is unavailable. Bad data is thrown straight away.
async function writeRetrying(bids: Bid[]) {
  for (;;) {
    try {
      return await writeBids(bids);
    } catch (err: any) {
      if (isBadData(err) || !running) throw err;
      logger.warn({ event: 'flusher.db_retry', count: bids.length, code: err.code, err: err.message });
      await sleep(1000);
    }
  }
}

// An accepted bid that can never be saved. Keep it with the reason, so nothing is lost
// silently. This is an incident: the user was told their bid was accepted.
async function deadLetter(bid: Bid, err: any) {
  logger.error({ event: 'flusher.dead_letter', bid, code: err.code, err: err.message });
  await redis.xadd(DEAD, '*',
    'auction', bid.auction, 'bidder', bid.bidder, 'amount', bid.amount, 'seq', bid.seq, 'ts', bid.ts,
    'streamId', bid.id, 'reason', `${err.code ?? ''} ${err.message}`);
}

async function saveBatch(bids: Bid[]) {
  try {
    await writeRetrying(bids);
  } catch (err: any) {
    if (!isBadData(err)) throw err;
    // One bad bid fails the whole statement. Save them one by one so the good ones get in.
    logger.warn({ event: 'flusher.batch_bad_data', count: bids.length, err: err.message });
    for (const bid of bids) {
      try {
        await writeRetrying([bid]);
      } catch (err: any) {
        if (!isBadData(err)) throw err;
        await deadLetter(bid, err);
      }
    }
  }

  // Only now, with everything in Postgres (or in bids:dead), remove the bids from the stream.
  const ids = bids.map((b) => b.id);
  await redis.multi().xack(STREAM, GROUP, ...ids).xdel(STREAM, ...ids).exec();
  logger.info({ event: 'flusher.saved', count: bids.length });
}

// ---------- Main loop ----------

async function nextBatch(): Promise<Bid[]> {
  // 1. Entries another flusher read but never finished (it crashed). Take them over.
  const claimed: any = await redis.xautoclaim(STREAM, GROUP, CONSUMER, CLAIM_AFTER_MS, '0-0',
    'COUNT', config.FLUSH_BATCH);
  if (claimed[1].length > 0) {
    logger.warn({ event: 'flusher.claimed', count: claimed[1].length });
    return claimed[1].map(parse);
  }

  // 2. New entries. BLOCK waits up to 1 s for bids to arrive instead of asking in a busy loop.
  // When it is busy, up to FLUSH_BATCH bids are already waiting: that is how batches form.
  const res: any = await redis.xreadgroup('GROUP', GROUP, CONSUMER, 'COUNT', config.FLUSH_BATCH,
    'BLOCK', 1000, 'STREAMS', STREAM, '>');
  return res ? res[0][1].map(parse) : [];
}

async function main() {
  if (redis.status !== 'ready') await new Promise((resolve) => redis.once('ready', resolve));

  // Create the consumer group once. '0' = start from the beginning of the stream, so bids
  // added before the first flusher ever ran are saved too. MKSTREAM creates the stream if needed.
  try {
    await redis.xgroup('CREATE', STREAM, GROUP, '0', 'MKSTREAM');
  } catch (err: any) {
    if (!String(err.message).includes('BUSYGROUP')) throw err; // BUSYGROUP = already exists
  }
  logger.info({ event: 'flusher.started', consumer: CONSUMER, batch: config.FLUSH_BATCH });

  while (running) {
    try {
      const bids = await nextBatch();
      if (bids.length > 0) await saveBatch(bids);
    } catch (err: any) {
      // Redis down, or stopping. The bids are still pending in Redis, so nothing is lost.
      logger.error({ event: 'flusher.error', err: err.message });
      await sleep(1000);
    }
  }

  await pool.end();
  await redis.quit().catch(() => redis.disconnect());
  logger.info({ event: 'flusher.stopped' });
}

// Ctrl+C: finish the current batch, then stop.
process.once('SIGINT', () => (running = false));
process.once('SIGTERM', () => (running = false));

await main();
