import Fastify, { type FastifyError } from 'fastify';
import { z, ZodError } from 'zod';
import { config } from './config.ts';
import { pool } from './db.ts';
import { AppError } from './errors.ts';
import { logger } from './logger.ts';
import { redis } from './redis.ts';

export const app = Fastify({ loggerInstance: logger });

// ---------- Errors: every error response is { error, message } ----------

app.setErrorHandler((err: FastifyError, req, reply) => {
  if (err instanceof AppError) {
    return reply.status(err.statusCode).send({ error: err.code, message: err.message });
  }
  if (err instanceof ZodError) {
    return reply.status(400).send({ error: 'BAD_REQUEST', message: z.prettifyError(err) });
  }
  if (err.statusCode && err.statusCode < 500) {
    // Fastify's own errors, e.g. malformed JSON.
    return reply.status(err.statusCode).send({ error: 'BAD_REQUEST', message: err.message });
  }
  // Waited too long: for a row lock (55P03), for a statement (57014), or for a free
  // pool connection. Answer quickly with 503 instead of hanging.
  if (err.code === '55P03' || err.code === '57014' || err.message.includes('timeout exceeded when trying to connect')) {
    req.log.warn({ event: 'db.timeout', code: err.code });
    return reply.status(503).send({ error: 'DB_BUSY', message: 'Database is busy, try again' });
  }
  req.log.error({ event: 'request.failed', err });
  return reply.status(500).send({ error: 'INTERNAL', message: 'Internal server error' });
});

app.setNotFoundHandler((req, reply) => {
  reply.status(404).send({ error: 'NOT_FOUND', message: `No route ${req.method} ${req.url}` });
});

// ---------- Input shapes ----------

const id = z.number().int().positive();
const paise = z.number().int().positive(); // money is whole paise, never a float
const idParam = z.object({ id: z.coerce.number().int().positive() });

// pg gives BIGINT as a string, so convert on purpose here.
function toAuction(row: any) {
  return {
    id: Number(row.id),
    sellerId: Number(row.seller_id),
    title: row.title,
    startingPrice: Number(row.starting_price),
    currentPrice: Number(row.current_price),
    highestBidder: row.highest_bidder === null ? null : Number(row.highest_bidder),
    status: row.status,
    bidCount: row.bid_count, // INT, so pg already gives a number
    endsAt: row.ends_at,
    createdAt: row.created_at,
  };
}

// ---------- Health ----------

// Live: the process is running.
app.get('/health/live', async () => ({ status: 'ok' }));

// Ready: we can serve traffic, which needs the database.
app.get('/health/ready', async (_req, reply) => {
  try {
    await pool.query('SELECT 1');
    return { status: 'ok' };
  } catch {
    return reply.status(503).send({ error: 'DB_UNAVAILABLE', message: 'Database is not reachable' });
  }
});

// ---------- Users ----------

app.post('/users', async (req, reply) => {
  const body = z.object({ name: z.string().trim().min(1).max(100) }).parse(req.body);
  const { rows } = await pool.query('INSERT INTO users (name) VALUES ($1) RETURNING *', [body.name]);
  return reply.status(201).send({ id: Number(rows[0].id), name: rows[0].name });
});

// ---------- Auctions ----------

app.post('/auctions', async (req, reply) => {
  const body = z
    .object({ sellerId: id, title: z.string().trim().min(1).max(200), startingPrice: paise, endsAt: z.iso.datetime() })
    .parse(req.body);

  if (new Date(body.endsAt) <= new Date()) {
    throw new AppError(400, 'BAD_REQUEST', 'endsAt must be in the future');
  }
  const seller = await pool.query('SELECT 1 FROM users WHERE id = $1', [body.sellerId]);
  if (seller.rowCount === 0) {
    throw new AppError(404, 'SELLER_NOT_FOUND', `User ${body.sellerId} does not exist`);
  }

  const { rows } = await pool.query(
    `INSERT INTO auctions (seller_id, title, starting_price, current_price, ends_at)
     VALUES ($1, $2, $3, $3, $4) RETURNING *`,
    [body.sellerId, body.title, body.startingPrice, body.endsAt],
  );
  return reply.status(201).send(toAuction(rows[0]));
});

app.get('/auctions', async () => {
  const { rows } = await pool.query('SELECT * FROM auctions ORDER BY id DESC LIMIT 50');
  return rows.map(toAuction);
});

app.get('/auctions/:id', async (req) => {
  const { id } = idParam.parse(req.params);
  const { rows } = await pool.query('SELECT * FROM auctions WHERE id = $1', [id]);
  if (rows.length === 0) {
    throw new AppError(404, 'AUCTION_NOT_FOUND', `Auction ${id} does not exist`);
  }
  const auction = toAuction(rows[0]);

  // Phase 6: Postgres gets bids a moment after Redis accepts them, so take the live
  // price from Redis. If Redis is down, show the Postgres copy: a slightly old price
  // is fine for a read (fail open). Bids never do this.
  if (config.BID_IMPL === 'redis') {
    try {
      const [price, bidder, seq] = await redis.hmget(`auction:${id}`, 'price', 'bidder', 'seq');
      if (price !== null) {
        auction.currentPrice = Number(price);
        auction.highestBidder = bidder ? Number(bidder) : null;
        auction.bidCount = Number(seq);
      }
    } catch (err: any) {
      req.log.warn({ event: 'redis.read_failed', err: err.message });
    }
  }
  return auction;
});

// ---------- Bids ----------
// PHASE 2, version B: one SQL statement. The UPDATE changes the auction only if
// every rule holds, and the INSERT saves the bid only if the UPDATE matched a row.
// One statement is atomic on its own: both happen, or neither does.

app.post('/auctions/:id/bids', async (req, reply) => {
  const { id: auctionId } = idParam.parse(req.params);
  const { bidderId, amount } = z.object({ bidderId: id, amount: paise }).parse(req.body);

  if (config.BID_IMPL === 'redis') {
    const seq = await redisBid(auctionId, bidderId, amount);
    req.log.info({ event: 'bid.accepted', auctionId, bidderId, amount, seq });
    // No bid id yet: Postgres gives it one when the flusher saves the bid.
    // (auctionId, seq) already names the bid uniquely.
    return reply.status(201).send({ auctionId, bidderId, amount, seq });
  }

  let result;
  try {
    result = await pool.query(
      `WITH updated AS (
         UPDATE auctions
         SET current_price = $2, highest_bidder = $3, bid_count = bid_count + 1
         WHERE id = $1
           AND status = 'active'
           AND ends_at > now()
           AND seller_id <> $3
           AND $2 >= CASE WHEN highest_bidder IS NULL THEN starting_price  -- first bid
                          ELSE current_price + 1                           -- later bids
                     END
         RETURNING id, bid_count
       )
       INSERT INTO bids (auction_id, bidder_id, amount, seq)
       SELECT id, $3, $2, bid_count FROM updated
       RETURNING id, seq`,
      [auctionId, amount, bidderId],
    );
  } catch (err: any) {
    // The foreign key on bidder_id rejects a user that does not exist.
    if (err.code === '23503') {
      throw new AppError(404, 'BIDDER_NOT_FOUND', `User ${bidderId} does not exist`);
    }
    throw err;
  }

  if (result.rowCount === 0) {
    // Nothing was updated, so a rule failed. Read the auction to find out which one.
    const { rows } = await pool.query(
      `SELECT status, ends_at > now() AS open, seller_id, starting_price, current_price, highest_bidder
       FROM auctions WHERE id = $1`,
      [auctionId],
    );
    const auction = rows[0];
    if (!auction) {
      throw new AppError(404, 'AUCTION_NOT_FOUND', `Auction ${auctionId} does not exist`);
    }
    if (auction.status !== 'active' || !auction.open) {
      throw new AppError(409, 'AUCTION_CLOSED', 'This auction is not accepting bids');
    }
    if (Number(auction.seller_id) === bidderId) {
      throw new AppError(403, 'OWN_AUCTION', 'You cannot bid on your own auction');
    }
    const minimum = auction.highest_bidder === null
      ? Number(auction.starting_price)
      : Number(auction.current_price) + 1;
    throw new AppError(409, 'BID_TOO_LOW', `Bid must be at least ${minimum}`);
  }

  const bid = result.rows[0];
  req.log.info({ event: 'bid.accepted', auctionId, bidderId, amount, seq: bid.seq });
  return reply.status(201).send({ id: Number(bid.id), auctionId, bidderId, amount, seq: bid.seq });
});

// ---------- Bids, PHASE 6: BID_IMPL=redis ----------
// The Lua script in src/bid.lua decides the bid and queues it in the "bids" stream.
// The flusher (src/flusher.ts) saves the stream to Postgres later, in batches.

// Users are never deleted, so once we have seen a user we can remember them.
// Checking here matters: a bid from an unknown user would be accepted by Redis,
// then rejected by the foreign key when the flusher saves it.
const knownUsers = new Set<number>();

async function checkBidderExists(bidderId: number) {
  if (knownUsers.has(bidderId)) return;
  const { rowCount } = await pool.query('SELECT 1 FROM users WHERE id = $1', [bidderId]);
  if (rowCount === 0) {
    throw new AppError(404, 'BIDDER_NOT_FOUND', `User ${bidderId} does not exist`);
  }
  knownUsers.add(bidderId);
}

// Any Redis error means we cannot decide bids right now: answer 503.
// Never fall back to Postgres: two places deciding bids at once could pick two winners.
function redisDown(err: any): never {
  logger.error({ event: 'redis.bid_failed', err: err.message });
  throw new AppError(503, 'BIDS_UNAVAILABLE', 'Bidding is unavailable, try again');
}

// Copy the auction from Postgres into Redis. load.lua does nothing if it is already there.
async function loadAuction(auctionId: number) {
  const { rows } = await pool.query(
    `SELECT status, seller_id, starting_price, current_price, highest_bidder, bid_count,
            (extract(epoch FROM ends_at) * 1000)::bigint AS ends_ms
     FROM auctions WHERE id = $1`,
    [auctionId],
  );
  const a = rows[0];
  if (!a) {
    throw new AppError(404, 'AUCTION_NOT_FOUND', `Auction ${auctionId} does not exist`);
  }
  // pg gives BIGINT as strings, which is exactly what Redis wants.
  await redis
    .loadAuction(`auction:${auctionId}`, a.status, a.seller_id, a.starting_price, a.current_price,
      a.highest_bidder ?? '', String(a.bid_count), a.ends_ms)
    .catch(redisDown);
}

// Returns the bid's seq if accepted, otherwise throws the matching error.
async function redisBid(auctionId: number, bidderId: number, amount: number): Promise<number> {
  await checkBidderExists(bidderId);

  const callScript = () =>
    redis
      .bid(`auction:${auctionId}`, 'bids', String(auctionId), String(bidderId), String(amount),
        String(config.BACKLOG_MAX))
      .catch(redisDown);

  let [code, value] = await callScript();
  if (code === 'NOT_LOADED') {
    await loadAuction(auctionId);
    [code, value] = await callScript();
  }

  switch (code) {
    case 'OK':
      return Number(value);
    case 'TOO_LOW':
      throw new AppError(409, 'BID_TOO_LOW', `Bid must be at least ${value}`);
    case 'CLOSED':
      throw new AppError(409, 'AUCTION_CLOSED', 'This auction is not accepting bids');
    case 'OWN_AUCTION':
      throw new AppError(403, 'OWN_AUCTION', 'You cannot bid on your own auction');
    case 'BACKLOG_FULL':
      throw new AppError(503, 'BACKLOG_FULL', 'Too many bids waiting to be saved, try again');
    default:
      // NOT_LOADED twice should never happen. Treat anything unexpected as an error.
      throw new Error(`Unexpected bid script result: ${code}`);
  }
}
